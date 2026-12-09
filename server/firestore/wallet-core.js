import {freshAfterRestore} from '../wallet/recovery-requests.js';
import {randomInt,randomUUID,createHash} from 'node:crypto';
import {BETS,roundFromStops,REEL_STRIPS} from '../../src/game/index.js';
import {walletValidation,problem,taipeiDay,nextCheckin} from '../wallet/wallet-common.js';
import {checkinRewards,checkinReceipt,weeklyCheckinState} from '../wallet/weekly-checkin.js';
import {ledgerIndex,sequenceKey,encodeHistory,decodeHistory} from './schema.js';
import {highlightEvent,highlightEventPath,highlightEventIndex} from './highlight-data.js';
import {firestoreAdminWallets} from './admin-wallets.js';
import {firestoreWalletHistory} from './wallet-history.js';
import {unpack,zeroSummary,ledgerCategory} from './documents.js';
import {INITIAL_BALANCE,openingKind,openingReason,isOpeningKind} from '../wallet/wallet-opening.js';
import {nextRecordCode,validRecordCode} from './record-codes.js';
import {DUEL_LEDGER_KIND,duelFingerprint,duelIntent,duelKey,duelView,settleDuel} from '../wallet/duel-settlement.js';
import {duelNoticeId,duelNoticeIndex} from './duel-announcements.js';

import {MEMBER_LEFT,closedWallet,closedWalletId,dayCollection,departureReason} from '../wallet/membership.js';

const maxBalance=1_000_000_000_000,maxDocument=512*1024;
const digest=value=>createHash('sha256').update(value).digest('hex');
const packed=data=>({json:JSON.stringify(data)});

export class FirestoreWalletCore {
  constructor(settings,{guildIds=[],weeklyRewards,grantMax=100000,grantDaily=1000000,clock=Date.now,spinDelay=2000,stateCacheMs=5000,db,quota,settlementQueue}={}){
    if(!guildIds.length||guildIds.some(id=>!/^\d{17,20}$/.test(id)))throw new Error('Explicit guild allowlist required');
    for(const value of [grantMax,grantDaily])if(!Number.isSafeInteger(value)||value<=0||value>maxBalance)throw new Error('Invalid wallet limits');
    if(!Number.isInteger(stateCacheMs)||stateCacheMs<0||stateCacheMs>30000)throw new Error('Invalid wallet cache lifetime');
    Object.assign(this,{settings,environment:settings.environment,guildIds:new Set(guildIds),weeklyRewards:checkinRewards(weeklyRewards),grantMax,grantDaily,clock,spinDelay,stateCacheMs});
    this.cacheGeneration=0;
    this.backend='firestore';
    this.schemaVersion=settings.schemaVersion??1;
    if(![1,2].includes(this.schemaVersion))throw new Error('Invalid Firestore schema version');
    this.histories=new Map();
    if(!db||!quota)throw new Error('Firestore transport and persistent quota are required');
    this.db=db;this.quota=quota;this.settlementQueue=settlementQueue;this.quotaBatches=new WeakMap();
    this.root=this.db.collection('circus_wallet_v1').doc(settings.namespace);
    this.meta=this.root.collection('meta').doc('state');this.cache=new Map();this.pending=new Map();this.closed=false;this.ready=false;this.readyAt=0;
  }
  assertGuild=walletValidation.assertGuild;
  validate=walletValidation.validate;
  reason=walletValidation.reason;
  requestId=walletValidation.requestId;
  walletRef(guild,user){return this.root.collection('wallets').doc(guild+'_'+user);}
  closedRef(guild,user){return this.root.collection('wallets').doc(closedWalletId(guild,user));}
  async retireMember(guild,user,revision,stillAbsent){
    this.validate(guild,user);
    if(this.schemaVersion!==2)throw new Error('Membership cleanup requires v2');
    const task=async()=>{
      const entry=await this.db.runTransaction(async tx=>{
        const ref=this.walletRef(guild,user),[meta,wallet]=await this.readMany([this.meta,ref],tx);
        this.checkMeta(meta);
        if(!stillAbsent()||!Number.isSafeInteger(revision)||!wallet||wallet.revision!==revision)return null;
        if(wallet.guild!==guild||wallet.user!==user||!Number.isSafeInteger(wallet.balance)||wallet.balance<0||wallet.balance>maxBalance)throw new Error('Invalid wallet owner or balance');
        const now=this.clock(),id=meta.nextId+1;
        if(!Number.isSafeInteger(id))throw new Error('Invalid ledger revision');
        const row={id,guild,user,kind:MEMBER_LEFT,before:wallet.balance,delta:-wallet.balance,after:0,
          actor:null,reference:null,reason:departureReason,time:new Date(now).toISOString(),day:taipeiDay(now)};
        this.write(tx,this.root.collection('ledger').doc(String(id)),row,{create:true,index:{...ledgerIndex(row),operationKey:null}});
        this.write(tx,this.closedRef(guild,user),closedWallet(row),{create:true});
        tx.beforeCommit?.(()=>{if(!stillAbsent())throw new Error('Membership changed before commit');});
        this.quota.reserve({writes:2});tx.delete(ref);
        this.write(tx,this.meta,{...meta,nextId:id,memberDepartures:true});
        return row;
      },{maxAttempts:3});
      if(entry){this.invalidateCache();this.publishLedger([entry]);}
      return !!entry;
    };
    return this.settlementQueue?this.settlementQueue.run(task):task();
  }
  async read(ref,tx){
    // Covers SDK transport retries conservatively; transaction callbacks reserve anew.
    this.quota.reserve({reads:6});
    const snapshot=await (tx?tx.get(ref):ref.get());
    const data=unpack(snapshot);this.quota.observe(Buffer.byteLength(JSON.stringify(data)));
    return data;
  }
  async readMany(refs,tx){
    // Keep the same per-document retry allowance while sharing one transport
    // round trip. All reads still belong to the same atomic transaction.
    this.quota.reserve({reads:6*refs.length});
    const snapshots=await tx.getAll(...refs);
    const data=snapshots.map(unpack);
    this.quota.observe(data.reduce((bytes,row)=>bytes+Buffer.byteLength(JSON.stringify(row)),0));
    return data;
  }
  write(tx,ref,data,{create=false,index={}}={}){
    const body={...packed(data),...index},bytes=Buffer.byteLength(JSON.stringify(body));
    if(bytes>maxDocument)throw problem(503,'遊玩紀錄暫時無法儲存，請稍後再試。','FIRESTORE_DOCUMENT_LIMIT');
    // Count every attempted write and growth even when a transaction later aborts.
    const cost={writes:2},document={key:digest(this.settings.projectId+':'+ref.path),bytes:bytes*4+512};
    if(tx.beforeCommit&&this.quota.reserveBatch){
      let requests=this.quotaBatches.get(tx);
      if(!requests){requests=[];this.quotaBatches.set(tx,requests);tx.beforeCommit(()=>this.quota.reserveBatch(requests));}
      requests.push({cost,document});
    }else this.quota.reserve(cost,document);
    if(create)tx.create(ref,body);else tx.set(ref,body);
  }
  publishLedger(entries){
    if(!this.onLedgerCommit||!entries?.length)return;
    try{this.onLedgerCommit(entries);}
    catch{console.warn('Leaderboard ledger sync deferred');}
  }
  async initialize(){
    try{
      await this.db.runTransaction(async tx=>{
        const meta=await this.read(this.meta,tx);
        if(meta){this.checkMeta(meta);return;}
        this.write(tx,this.meta,{version:this.schemaVersion,environment:this.environment,status:'ready',nextId:0},{create:true});
      },{maxAttempts:3});
      this.ready=true;this.readyAt=this.clock();return this;
    }catch(error){this.ready=false;throw this.safe(error);}
  }
  checkMeta(meta){if(!meta||meta.version!==this.schemaVersion||meta.environment!==this.environment||meta.status!=='ready'||!Number.isSafeInteger(meta.nextId))throw problem(503,'帳號戲籌正在維護，請稍後再試。','FIRESTORE_SCHEMA');}
  async settlementPolicy(enabled){
    if(this.schemaVersion!==2||typeof enabled!=='boolean')throw new Error('Explicit v2 settlement policy required');
    const result=await this.db.runTransaction(async tx=>{
      const meta=await this.read(this.meta,tx);this.checkMeta(meta);
      if(meta.compactSettlements!==enabled){meta.compactSettlements=enabled;this.write(tx,this.meta,meta);}
      return {compactSettlements:enabled,nextId:meta.nextId,recordCounters:meta.recordCounters??{}};
    },{maxAttempts:3});
    this.invalidateCache();return result;
  }
  async isReady(){
    if(this.closed||this.quota.status().blocked)return false;
    if(this.ready&&this.clock()-this.readyAt<60000)return true;
    this.readyPending ||= (async()=>{
      try{this.checkMeta(await this.read(this.meta));this.ready=!this.closed;this.readyAt=this.clock();return this.ready;}
      catch{this.ready=false;return false;}
    })().finally(()=>{this.readyPending=null;});
    return this.readyPending;
  }
  safe(error){
    if(error.walletProblem)return error;
    this.invalidateCache();
    this.ready=false;
    return problem(503,'帳號戲籌暫時連不上，請稍後重試；未確認的操作請沿用原請求。','FIRESTORE_UNAVAILABLE');
  }
  snapshot(wallet,now=this.clock()){
    return {version:3,balance:wallet.balance,...(this.schemaVersion===2?{historyRevision:wallet.historyRevision}:{history:wallet.history}),milestones:wallet.milestone?[12000]:[],environment:this.environment,
      guildId:wallet.guild,...weeklyCheckinState(wallet.claimedDay,wallet.checkin,taipeiDay(now),this.weeklyRewards),nextCheckin:nextCheckin(now),revision:wallet.revision,
      spinCooldownMs:Math.max(0,wallet.last_spin+this.spinDelay-now),...(wallet.balanceReset?{balanceReset:wallet.balanceReset}:{})};
  }
  async completeState(guild,user,state){
    if(Array.isArray(state.history))return state;
    if(!state.historyRevision)return {...state,history:[]};
    const key=guild+':'+user+':'+state.historyRevision;
    if(!this.histories.has(key)){
      if(this.histories.size>=100)this.histories.delete(this.histories.keys().next().value);
      const promise=this.rounds(guild,user,{through:state.historyRevision,limit:100})
        .then(page=>page.rows.map(row=>row.round)).catch(error=>{this.histories.delete(key);throw error;});
      this.histories.set(key,promise);
    }
    return {...state,history:await this.histories.get(key)};
  }
  async state(guild,user,{compact=false}={}){
    const state=await this.readState(guild,user);
    return compact?state:this.completeState(guild,user,state);
  }
  async casinoAccount(guild,user,start){
    this.validate(guild,user);
    const readWallet=async()=>{
      if(this.closed)throw this.safe({});
      this.quota.reserve({});
      const cached=this.cache.get(guild+':'+user),age=cached?this.clock()-cached.at:-1;
      // Reuse the sole writer's committed wallet, with the same freshness bound
      // as readState. Expiry, clock rollback and invalidation force a fresh read.
      const wallet=cached&&age>=0&&age<this.stateCacheMs?cached.wallet:await this.read(this.walletRef(guild,user));
      if(!wallet||wallet.guild!==guild||wallet.user!==user||start&&start.revision<=wallet.sinceDeparture)throw problem(404,'本次造訪的錢包已不存在。','VISIT_WALLET_MISSING');
      return wallet;
    };
    // Capture the end revision after accepted settlements. Subsequent pages
    // read immutable ledger entries bounded by that revision.
    const wallet=await (this.settlementQueue?this.settlementQueue.run(readWallet):readWallet());
    const result={balance:wallet.balance,...wallet.summary.game,checkinTotal:wallet.summary.checkin?.total,revision:wallet.revision};
    if(Number.isSafeInteger(start?.revision)){
      const duel={entries:0,clears:0,bet:0,payout:0,net:0};
      let duelActions=0;
      let before=wallet.revision+1;
      while(wallet.duel&&before>start.revision+1){
        const rows=this.schemaVersion===2?await this.queryLedger(guild,user,before,50,{category:'other',after:start.revision}):await this.history(guild,user,before);
        for(const entry of rows){
          if(entry.id<=start.revision||entry.kind!==DUEL_LEDGER_KIND)continue;
          duelActions++;
          if(entry.delta<0){duel.entries++;duel.bet-=entry.delta;}
          if(entry.delta>0){duel.clears++;duel.payout+=entry.delta;}
        }
        if(rows.length<50)break;
        before=rows.at(-1).id;
      }
      duel.net=duel.payout-duel.bet;result.duel=duel;result.duelActions=duelActions;
    }
    return result;
  }
  async readState(guild,user){
    this.validate(guild,user);if(this.closed)throw this.safe({});
    this.quota.reserve({});const key=guild+':'+user,cached=this.cache.get(key);
    const age=cached?this.clock()-cached.at:-1;
    if(cached&&age>=0&&age<this.stateCacheMs)return this.snapshot(cached.wallet);
    if(this.pending.has(key))return this.pending.get(key);
    const readAt=this.clock(),generation=this.cacheGeneration;
    const promise=(async()=>{
      try{const wallet=await this.read(this.walletRef(guild,user));
        if(this.closed||generation!==this.cacheGeneration)throw new Error('Wallet read invalidated');
        if(!wallet)return (await this.transact(guild,user,{kind:'ensure'},{compact:true})).state;
        return this.snapshot(this.cacheWallet(wallet,{at:readAt}));
      }catch(error){throw this.safe(error);}
    })().finally(()=>this.pending.delete(key));this.pending.set(key,promise);return promise;
  }
  cacheWallet(wallet,{at=this.clock()}={}){
    if(this.closed)return wallet;
    const key=wallet.guild+':'+wallet.user,current=this.cache.get(key);
    if(current&&(current.wallet.revision>wallet.revision||current.wallet.revision===wallet.revision&&current.at>=at))return current.wallet;
    if(!current&&this.cache.size>=1000)this.cache.delete(this.cache.keys().next().value);
    this.cache.set(key,{wallet,at});return wallet;
  }
  invalidateCache(){this.cache.clear();this.cacheGeneration++;}
  record(tx,ref,entry){
    const id=String(entry.id).padStart(16,'0'),cat=ledgerCategory(entry.kind);
    for(const name of ['ledger',`entries-${cat}`,`entries-${cat}-${entry.day}`,`entries-all-${entry.day}`]){
      this.write(tx,ref.collection(name).doc(id),entry,{create:true,index:{id:entry.id}});
    }
  }
  transact(guild,user,operation,options){
    this.validate(guild,user);
    const task=()=>this.settle(guild,user,operation,options);
    return this.settlementQueue?this.settlementQueue.run(task):task();
  }
  async settle(guild,user,operation,{compact=false,profileName,duel=false,day:requestedDay,allowPlay}={}){
    this.validate(guild,user);if(this.closed)throw this.safe({});
    const ref=this.walletRef(guild,user);
    try{
      const result=await this.db.runTransaction(async tx=>{
        const now=this.clock(),day=taipeiDay(now),kind=operation.kind;
        if(kind==='checkin'&&requestedDay!==undefined&&requestedDay!==day)throw problem(409,'已跨日，請確認新的簽到日期。');
        const key=kind==='checkin'?`daily:${user}:${day}`:kind==='spin'?`spin:${user}:${operation.requestId}`:kind===DUEL_LEDGER_KIND?duelKey(user,operation.requestId):
          ['grant','reversal','fixture'].includes(kind)?`admin:${operation.requestId}`:null;
        const opRef=key?this.root.collection('operations').doc(digest(guild+'\0'+key)):null;
        const needsDay=kind==='spin'||kind==='checkin';
        const hint=needsDay?dayCollection(this.cache.get(guild+':'+user)?.wallet):'days';
        let dayRef=ref.collection(hint).doc(day);
        // Accepted rounds still read exactly four documents. Fetching the daily
        // total with the first batch removes another network round trip.
        const [meta,savedWallet,existing,savedDay]=await this.readMany([this.meta,ref,...(opRef?[opRef]:[]),...(needsDay?[dayRef]:[])],tx);this.checkMeta(meta);
        let wallet=savedWallet;
        const closed=!wallet&&meta.memberDepartures?await this.read(this.closedRef(guild,user),tx):null;
        if(closed&&(existing||!this.confirmMember||!await this.confirmMember(guild,user)))throw problem(403,'這個錢包已因退群關閉，請重新入群並登入。','MEMBER_LEFT');
        const since=wallet?.sinceDeparture||closed?.closedAt;
        if(since&&existing&&(existing.result.entry?.id??existing.result.historyRevision??0)<=since)
          throw problem(409,'此請求屬於退群前的錢包。','OLD_WALLET_REQUEST');
        if(existing){if(existing.fingerprint!==operation.fingerprint)throw problem(409,'此請求編號已用於其他操作。','REQUEST_CONFLICT');
          return {...existing.result,duplicate:true,state:wallet?this.snapshot(wallet,now):undefined,wallet};}
        freshAfterRestore(meta,kind,operation.requestId,{day,requestedDay,claimedDay:wallet?.claimedDay});
        if(allowPlay&&!allowPlay())throw problem(409,'野球拳維護中，請返回大廳。','DUEL_MAINTENANCE');
        const fresh=!wallet;
        wallet ||= {guild,user,balance:0,last_spin:0,milestone:false,claimedDay:null,revision:0,
          ...(this.schemaVersion===2?{historyRevision:0,historyCache:encodeHistory([])}:{history:[]}),summary:zeroSummary()};
        if(since)wallet.sinceDeparture=since;
        const scopeChanged=needsDay&&dayCollection(wallet)!==hint;
        if(scopeChanged)dayRef=ref.collection(dayCollection(wallet)).doc(day);
        const currentDay=scopeChanged?await this.read(dayRef,tx):savedDay;
        const adminRef=kind==='grant'?this.root.collection('adminDays').doc(guild+'_'+operation.actor+'_'+day):null;
        const adminDay=adminRef?(await this.read(adminRef,tx)||{used:0}):null;
        let original,reversalRef;
        if(kind==='reversal'){
          original=await this.read(this.root.collection('ledger').doc(String(operation.entryId)),tx);
          reversalRef=this.root.collection('reversals').doc(String(operation.entryId));
          const reversed=await this.read(reversalRef,tx);
          if(!original||original.id<=(since||0)||original.kind!=='grant'||original.guild!==guild||original.user!==user)throw problem(404,'找不到這筆管理員發放。','GRANT_MISSING');
          if(reversed)throw problem(409,'這筆發放已更正過。','GRANT_REVERSED');
        }
        if(kind==='spin'){
          if(operation.allowSpin&&!operation.allowSpin())throw problem(409,'老虎機暫停開放新回合。','SLOT_MAINTENANCE');
          const retryAfterMs=wallet.last_spin+this.spinDelay-now;
          if(retryAfterMs>0)throw Object.assign(problem(429,'轉輪尚未就緒，請稍後再試。','SPIN_COOLDOWN'),{retryAfterMs});
          if(wallet.balance+(fresh?INITIAL_BALANCE:0)<operation.bet)throw problem(409,'戲籌不足，請降低下注、簽到或聯絡管理員。');
        }
        if(adminDay&&adminDay.used+operation.amount>this.grantDaily)throw problem(409,'已超過這位管理員今日的發放額度。','GRANT_DAILY');
        const compactStorage=this.schemaVersion===2&&meta.compactSettlements===true;
        // The current day is already part of the authoritative wallet write.
        // Flush it once on a day transition, including a backward clock change.
        const pendingDay=wallet.pendingDay;
        const daySummary=needsDay?(pendingDay?.day===day?pendingDay.summary:(currentDay||zeroSummary())):null;
        const entries=[];
        const credit=(delta,entryKind,actor,reason,reference=null)=>{
          const before=wallet.balance,after=before+delta;
          if(!Number.isSafeInteger(after)||after<0||after>maxBalance){
            if(entryKind===DUEL_LEDGER_KIND)throw after<0
              ?problem(409,'入場需要 1,000 戲籌，目前戲籌不足。','DUEL_BALANCE_LOW')
              :problem(409,'目前戲籌已接近上限，暫時無法完成這次操作。請聯絡管理員。','DUEL_BALANCE_LIMIT');
            throw problem(409,'餘額不足或超出可記帳範圍。','BALANCE_LIMIT');
          }
          if(!Number.isSafeInteger(++meta.nextId))throw problem(503,'帳號戲籌正在維護，請稍後再試。','FIRESTORE_SCHEMA');
          const entry={id:meta.nextId,guild,user,kind:entryKind,delta,before,after,actor,reason,time:new Date(now).toISOString(),day,reference};
          wallet.balance=after;wallet.revision=entry.id;entries.push(entry);return entry;
        };
        if(fresh)credit(INITIAL_BALANCE,openingKind(this.environment),null,openingReason(this.environment));
        let answer={},round;
        const recordCode=(compactStorage||meta.recordCounters)?nextRecordCode(meta,kind):undefined;
        if(kind==='spin'){
          const outcome=operation.outcome,entry=credit(outcome.payout-operation.bet,'spin',user,`下注 ${operation.bet}／派彩 ${outcome.payout}`,operation.requestId);
          const milestone=entry.after>=12000&&!wallet.milestone;
          round={...outcome,id:operation.roundId,time:new Date(now).toISOString(),bet:operation.bet,before:entry.before,after:entry.after,net:entry.delta,milestone,...(recordCode?{recordCode}:{})};
          if(compactStorage){wallet.operationRoundsAfter??=wallet.historyRevision;wallet.legacyRoundThrough??=wallet.historyRevision;}
          wallet.last_spin=now;wallet.milestone ||= milestone;answer={round};
          if(this.schemaVersion===2){
            answer.historyBase=wallet.historyRevision;answer.historyRevision=entry.id;wallet.historyRevision=entry.id;
            wallet.historyCache=encodeHistory([{sequence:entry.id,round},...decodeHistory(wallet.historyCache)]);
          }
          else wallet.history=[round,...wallet.history].slice(0,100);
          for(const summary of [wallet.summary,daySummary]){summary.game.rounds++;summary.game.bet+=round.bet;summary.game.payout+=round.payout;summary.game.net=summary.game.payout-summary.game.bet;}
        }else if(kind==='checkin'){
          const checkin=checkinReceipt(wallet.claimedDay,wallet.checkin,day,this.weeklyRewards),amount=checkin.rewards[checkin.cycleDay-1];
          answer={entry:credit(amount,'checkin',user,`週簽到第 ${checkin.cycleDay} 天`),checkin};wallet.claimedDay=day;wallet.checkin=checkin;
          for(const summary of [wallet.summary,daySummary]){summary.checkin.days++;summary.checkin.total+=amount;}
        }else if(kind===DUEL_LEDGER_KIND){
          if(operation.intent.action==='begin'&&!wallet.duel?.active&&!operation.allowNew?.())throw problem(409,'目前暫停開放新場次。','DUEL_CLOSED');
          const transition=settleDuel(wallet.duel,operation.intent,now,operation.makePlan);
          wallet.duel=transition.state;
          answer={entry:credit(transition.delta,DUEL_LEDGER_KIND,user,transition.reason,operation.requestId),matchId:transition.matchId,
            ...(transition.duel?{duel:transition.duel}:{}),...(transition.plan?{plan:transition.plan,ruleVersion:transition.ruleVersion}:{})};
        }else if(kind==='grant')answer={entry:credit(operation.amount,'grant',operation.actor,operation.reason),...(operation.recipientName?{recipientName:operation.recipientName}:{})};
        else if(kind==='reversal')answer={entry:credit(-original.delta,'reversal',operation.actor,operation.reason,String(operation.entryId))};
        else if(kind==='fixture')answer={entry:credit(operation.balance-wallet.balance,'test_fixture',null,'本機驗收情境初始餘額')};
        if(recordCode&&answer.entry)answer.recordCode=recordCode;
        if(kind==='reversal'&&operation.originalCode)answer.referenceCode=operation.originalCode;
        if(needsDay&&(compactStorage||pendingDay))wallet.pendingDay={day,summary:daySummary};
        if(round&&!compactStorage&&wallet.operationRoundsAfter!==undefined)wallet.legacyRoundThrough=wallet.historyRevision;
        // The announcement outbox commits with the original settlement. A lost
        // HTTP response or restart cannot lose it; a replay never creates it twice.
        const announcement=round&&this.highlightsGuild===guild?highlightEvent(guild,profileName,round,now):null;
        if(announcement){meta.highlights=1;meta.highlightsRevision=meta.nextId;}
        const cleared=kind===DUEL_LEDGER_KIND&&answer.entry?.delta>0&&this.duelAnnouncementsGuild===guild?wallet.duel.records[0]:null;
        const duelNotice=cleared?{guild,user,name:profileName??null,matchId:cleared.id,characterId:cleared.characterId,wins:cleared.wins,reward:cleared.reward,occurred:now,status:'pending'}:null;
        // All transaction reads finish before the first write.
        if(closed){this.quota.reserve({writes:2});tx.delete(this.closedRef(guild,user));}
        if(entries.length){
          for(const entry of entries){
            if(this.schemaVersion===1)this.record(tx,ref,entry);
            this.write(tx,this.root.collection('ledger').doc(String(entry.id)),entry,{create:true,index:{operationKey:isOpeningKind(entry.kind)?null:key,
              ...(this.schemaVersion===2?ledgerIndex(entry):{}),
              ...(!isOpeningKind(entry.kind)&&recordCode?{recordCode,...(['grant','reversal'].includes(entry.kind)?{rewardKey:guild+':'+recordCode}:{})}:{}),
              ...(entry.kind==='reversal'&&answer.referenceCode?{referenceCode:answer.referenceCode}:{}),
              ...(entry.kind==='spin'&&compactStorage?{roundStorage:'operation-v1'}:{})}});
          }
          this.write(tx,this.meta,meta);this.write(tx,ref,wallet);
        }else if(fresh)this.write(tx,ref,wallet,{create:true});
        if(needsDay&&pendingDay&&pendingDay.day!==day)this.write(tx,ref.collection(dayCollection(wallet)).doc(pendingDay.day),pendingDay.summary);
        if(needsDay&&!compactStorage)this.write(tx,dayRef,daySummary);
        if(round&&!compactStorage)this.write(tx,ref.collection('rounds').doc(round.id),round,{create:true,index:this.schemaVersion===2?{sequence:wallet.historyRevision}:{}});
        if(adminRef)this.write(tx,adminRef,{used:adminDay.used+operation.amount});
        if(reversalRef)this.write(tx,reversalRef,{entryId:answer.entry.id,...(recordCode?{recordCode}:{})},{create:true});
        if(opRef)this.write(tx,opRef,{fingerprint:operation.fingerprint,result:answer,...(round&&compactStorage?{roundStorage:'operation-v1'}:{})},
          {create:true,index:round&&compactStorage?{roundKey:guild+'_'+user+':'+sequenceKey(wallet.historyRevision)}:{}});
        if(announcement)this.write(tx,this.db.doc(this.root.path+'/'+highlightEventPath(announcement)),announcement,{create:true,index:highlightEventIndex(announcement,user)});
        if(duelNotice)this.write(tx,this.root.collection('duelAnnouncements').doc(duelNoticeId(duelNotice)),duelNotice,{create:true,index:duelNoticeIndex(duelNotice)});
        return {...answer,state:this.snapshot(wallet,now),wallet,committedEntries:entries};
      },{maxAttempts:3});
      this.publishLedger(result.committedEntries);delete result.committedEntries;
      const settledWallet=result.wallet;
      if(settledWallet)this.cacheWallet(settledWallet);delete result.wallet;
      if(operation.kind===DUEL_LEDGER_KIND||duel){
        const {plan,ruleVersion,state,...receipt}=result;
        return {...receipt,...duelView(settledWallet,state,this.environment)};
      }
      if(!compact&&result.state)result.state=await this.completeState(guild,user,result.state);
      // Database round trips have already consumed part of the two-second
      // interval. Do not make the client wait that elapsed time a second time.
      if(result.state&&settledWallet)result.state.spinCooldownMs=Math.max(0,settledWallet.last_spin+this.spinDelay-this.clock());
      return result;
    }catch(error){throw this.safe(error);}
  }
  spin(guild,user,bet,requestId,options){
    this.validate(guild,user);if(!BETS.includes(bet))throw problem(400,'無效的下注或請求編號。');this.requestId(requestId);
    const stops=REEL_STRIPS.map(strip=>randomInt(strip.length));
    return this.transact(guild,user,{kind:'spin',bet,requestId,allowSpin:options?.allowSpin,fingerprint:String(bet),outcome:roundFromStops(bet,stops),roundId:randomUUID()},options);
  }
  checkin(guild,user,options){return this.transact(guild,user,{kind:'checkin',fingerprint:'daily'},options);}
  async duelState(guild,user){
    if(this.schemaVersion!==2)throw problem(503,'遊戲帳本尚未就緒。','DUEL_SCHEMA');
    await this.readState(guild,user);
    const wallet=this.cache.get(`${guild}:${user}`)?.wallet??await this.read(this.walletRef(guild,user));
    return duelView(wallet,this.snapshot(wallet),this.environment);
  }
  duelAction(guild,user,action,input,{allowNew,allowPlay,makePlan,profileName}={}){
    if(this.schemaVersion!==2)throw problem(503,'遊戲帳本尚未就緒。','DUEL_SCHEMA');
    const intent=duelIntent(action,input);
    return this.transact(guild,user,{kind:DUEL_LEDGER_KIND,intent,allowNew,makePlan,requestId:intent.requestId,fingerprint:duelFingerprint(intent)},{compact:true,allowPlay,profileName});
  }
  async findWager(guild,user,kind,requestId){
    this.validate(guild,user);this.requestId(requestId);
    if(!['spin','duel'].includes(kind))throw problem(400,'遊戲類型有誤。','SUPPORT_INPUT');
    const receipt=await this.read(this.root.collection('operations').doc(digest(guild+'\0'+`${kind}:${user}:${requestId}`)));
    if(!receipt)return {status:'unconfirmed'};
    const {entry,round,matchId}=receipt.result;
    return {status:'committed',...(round?{recordCode:round.recordCode??round.id,time:round.time,before:round.before,after:round.after,
      delta:round.net,bet:round.bet,payout:round.payout}:
      {recordCode:String(entry.id),time:entry.time,before:entry.before,after:entry.after,delta:entry.delta,matchId,reason:entry.reason})};
  }
  grant(guild,actor,user,amount,reason,requestId,recipientName){
    this.validate(guild,actor);this.validate(guild,user);this.reason(reason);this.requestId(requestId);
    if(!Number.isSafeInteger(amount)||amount<=0||amount>this.grantMax)throw problem(400,`單次發放限 1～${this.grantMax} 戲籌。`,'GRANT_AMOUNT');
    return this.transact(guild,user,{kind:'grant',amount,actor,reason,requestId,recipientName,fingerprint:JSON.stringify([actor,user,amount,reason])});
  }
  async reverse(guild,actor,entryId,reason,requestId){
    this.validate(guild,actor);this.reason(reason);this.requestId(requestId);
    let originalCode;
    if(typeof entryId==='string'){
      const code=entryId.trim().toUpperCase().replace(/^#/,'');
      if(validRecordCode(code,'R')){
        this.quota.reserve({reads:12});
        const rows=await this.root.collection('ledger').where('rewardKey','==',guild+':'+code).limit(2).get();
        this.quota.observe(Buffer.byteLength(JSON.stringify(rows.docs.map(doc=>doc.data()))));
        if(rows.size!==1)throw problem(404,'找不到這筆管理員發放。','GRANT_MISSING');
        entryId=unpack(rows.docs[0]).id;originalCode=code;
      }else if(/^[1-9]\d{0,15}$/.test(code))entryId=Number(code);
    }
    if(!Number.isSafeInteger(entryId)||entryId<1)throw problem(400,'無效的紀錄編號。','GRANT_MISSING');
    try{this.quota.reserve({reads:6});
      const doc=await this.root.collection('ledger').doc(String(entryId)).get(),original=unpack(doc);
      this.quota.observe(Buffer.byteLength(JSON.stringify(doc.data()??null)));originalCode ||= doc.get('recordCode');
      if(!original||original.guild!==guild||original.kind!=='grant')throw problem(404,'找不到這筆管理員發放。','GRANT_MISSING');
      return await this.transact(guild,original.user,{kind:'reversal',actor,entryId,originalCode,reason,requestId,fingerprint:JSON.stringify([actor,entryId,reason])});
    }catch(error){throw this.safe(error);}
  }
  ensureFixture(guild,user,balance,key){
    if(this.environment!=='test')throw new Error('Test fixtures are disabled');
    return this.transact(guild,user,{kind:'fixture',balance,requestId:'local-fixture-'+key,fingerprint:String(balance)});
  }
  status(){return {backend:'firestore',schemaVersion:this.schemaVersion,environment:this.environment,projectId:this.settings.projectId,namespace:this.settings.namespace,quota:this.quota.status(),ready:this.ready&&!this.closed};}
  async close(){if(this.closed)return;this.closed=true;this.invalidateCache();this.histories.clear();await this.db.terminate();this.quota.close();}
}
Object.assign(FirestoreWalletCore.prototype,firestoreAdminWallets,firestoreWalletHistory);
