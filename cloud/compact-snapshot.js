import {auditSnapshot} from './snapshot.js';
import {replayDuel,duelKey} from '../server/wallet/duel-settlement.js';
import {resetEntryIds,resetReportRow} from '../server/wallet/wallet-admin.js';

export const retention=Object.freeze({spin:100,duel:30,visit:20,grant:10,reversal:3,reset:3,copies:2});
const owner=(guild,user)=>guild+'/'+user;
const last=(array,n)=>array.slice(-n);
const missingFields=(entry,cached)=>Object.fromEntries(Object.entries(entry).filter(([k])=>!Object.hasOwn(cached,k)));
const requireValue=(ok,message)=>{if(!ok)throw Error(message);};

// Project only an audited, single-revision input. No live reads or synthesized visits.
export function compactSnapshot(source,{visits=[],identity=source.source}={}){
  requireValue(identity?.environment===source.environment&&typeof identity.projectId==='string'&&typeof identity.namespace==='string','Expected source identity');
  auditSnapshot(source,source.environment);
  const {wallets,ledger,operations}=source.tables;
  const entries=new Map(ledger.map(e=>[e.id,e])),byKey=new Map(),byEntry=new Map();
  for(const op of operations){
    const result=JSON.parse(op.result),receipt={key:op.key,fingerprint:op.fingerprint,result};
    byKey.set(owner(op.guild,op.key),receipt);
    if(result.entry)byEntry.set(result.entry.id,receipt);
  }
  const players=new Map(),resets=new Map(),seenResets=new Set();
  for(const w of wallets){
    if(w.closedAt)continue;
    const {guild,user,balance,last_spin,milestone,sinceDeparture=0}=w;
    players.set(owner(guild,user),{guild,user,balance,last_spin,milestone,sinceDeparture,checkin:null,
      scores:{slot:0,duel:0,cycleSlot:0,cycleDuel:0},spins:[],grants:[],reversals:[],visits:[],
      duel:{records:[],unlocks:{},active:null},duelReceipts:[]});
  }
  for(const e of ledger.toSorted((a,b)=>a.id-b.id)){
    const p=players.get(owner(e.guild,e.user));
    if(e.kind==='reset'){
      const key='reset:'+e.reference,id=owner(e.guild,key);
      if(!seenResets.has(id)){
        seenResets.add(id);
        for(const q of players.values())if(q.guild===e.guild)q.scores.cycleSlot=q.scores.cycleDuel=0;
        const op=byKey.get(id),details=resetEntryIds(op.result).map(i=>entries.get(i))
          .filter(row=>{const w=players.get(owner(row.guild,row.user));return w&&row.id>w.sinceDeparture;}).map(resetReportRow);
        // Keep the surviving report rows; never re-emit an original receipt containing departed wallets.
        const {time,actor,requestId}=op.result.reset;
        resets.set(e.guild,last([...(resets.get(e.guild)||[]),{key,fingerprint:op.fingerprint,time,actor,requestId,entries:details}],retention.reset));
      }
    }
    if(!p||e.id<=p.sinceDeparture)continue;
    if(e.kind==='spin'){
      const op=byKey.get(owner(e.guild,'spin:'+e.user+':'+e.reference));
      p.spins=last([...p.spins,{...op,sequence:e.id}],retention.spin);
      p.scores.slot+=op.result.round.bet;p.scores.cycleSlot+=op.result.round.bet;
    }else if(e.kind==='duel'){
      const op=byKey.get(owner(e.guild,duelKey(e.user,e.reference)));
      p.duel=replayDuel(p.duel, {guild:e.guild,...op},op.result,e);
      if(e.delta<0){p.scores.duel-=e.delta;p.scores.cycleDuel-=e.delta;}
      const finished=p.duel.records.filter(r=>r.id!==p.duel.active?.id).slice(0,retention.duel);
      const keep=new Set(finished.map(r=>r.id));if(p.duel.active)keep.add(p.duel.active.id);
      p.duel.records=p.duel.records.filter(r=>keep.has(r.id));
      p.duelReceipts=p.duelReceipts.filter(r=>keep.has(r.result.matchId));
      p.duelReceipts.push(op);
    }else if(e.kind==='checkin'){
      p.checkin={day:e.day,cycleDay:byEntry.get(e.id).result.checkin?.cycleDay??0};
    }else if(e.kind==='grant'){
      const receipt=byEntry.get(e.id);
      p.grants=last([...p.grants,{receipt,details:missingFields(e,receipt.result.entry),reversed:false}],retention.grant);
    }else if(e.kind==='reversal'){
      const id=Number(e.reference),grant=p.grants.find(g=>g.receipt.result.entry.id===id);
      if(grant)grant.reversed=true;
      const receipt=byEntry.get(e.id);
      p.reversals=last([...p.reversals,{receipt,details:missingFields(e,receipt.result.entry),originalAmount:entries.get(id).delta}],retention.reversal);
    }
  }
  const cutoff=source.readTime?Date.parse(source.readTime):source.createdAt;
  for(const v of [...visits].sort((a,b)=>a.ended-b.ended||a.through-b.through)){
    const p=players.get(owner(v.guild,v.user));
    if(!p||v.from<p.sinceDeparture||v.through>source.revision||v.ended>cutoff)continue;
    validateVisit(v);
    if(!p.visits.some(r=>r.from===v.from&&r.through===v.through))p.visits=last([...p.visits,v],retention.visit);
  }
  return {format:3,source:{environment:identity.environment,projectId:identity.projectId,namespace:identity.namespace},environment:source.environment,revision:source.revision,asOf:cutoff,
    upstreamImportFingerprint:source.upstreamImportFingerprint??null,players:[...players.values()],
    resets:[...resets].flatMap(([guild,rows])=>rows.map(r=>({guild,...r})))};
}

export function validateVisit(v){
  for(const k of ['started','ended','from','through','opening','closing','slotRounds','slotNet','duelNet','checkin','other'])
    requireValue(Number.isSafeInteger(v[k]),'Invalid visit '+k);
  requireValue(v.ended>=v.started&&v.through>=v.from&&v.opening>=0&&v.closing>=0&&v.slotRounds>=0&&v.checkin>=0&&
    v.closing-v.opening===v.slotNet+v.duelNet+v.checkin+v.other,'Visit balance mismatch');
}
