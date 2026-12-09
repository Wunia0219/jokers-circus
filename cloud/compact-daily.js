import {isDeepStrictEqual} from 'node:util';
import {digest} from './snapshot.js';
import {checkCompact} from './compact-archive.js';
import {retention,validateVisit} from './compact-snapshot.js';
import {replayDuel} from '../server/wallet/duel-settlement.js';
import {validRound} from '../server/sqlite/database-audit.js';
import {isOpeningKind} from '../server/wallet/wallet-opening.js';
import {resetReportRow,validResetOperation} from '../server/wallet/wallet-admin.js';
import {validDeparture} from '../server/wallet/membership.js';
import {validCheckinReceipt} from '../server/wallet/weekly-checkin.js';

const check=(v,msg)=>{if(!v)throw Error('Daily compact backup: '+msg);};
const owner=(g,u)=>g+'/'+u;
const push=(list,value,n)=>{list.push(value);if(list.length>n)list.shift();};
const extra=(e,o)=>Object.fromEntries(Object.entries(e).filter(([k])=>!Object.hasOwn(o.result.entry,k)));
const unpack=d=>{check(d?.exists,'missing document');return JSON.parse(d.get('json'));};

// Always pass a maintenance-scoped store. No Firestore writes; all pages are at
// the metadata document's readTime, including the final active-wallet roster.
export function firestoreCompactSource(store){
  const read=async(refs,readTime)=>{if(!refs.length)return [];
    store.quota.reserve({reads:refs.length});const docs=await store.db.batchGet(refs,readTime?{readTime}:{});
    store.quota.observe(Buffer.byteLength(JSON.stringify(docs.map(d=>d.data()))));return docs;};
  return {
    async cut(){const [doc]=await read([store.meta]),meta=unpack(doc);store.checkMeta(meta);
      return {environment:store.environment,source:{projectId:store.settings.projectId,namespace:store.settings.namespace,environment:store.environment},readTime:doc.readTime,revision:meta.nextId,walletEpoch:meta.walletEpoch??null,recordCounters:meta.recordCounters??{},upstreamImportFingerprint:meta.importFingerprint??null};},
    async *changes(first,cut){for(let start=first;start<=cut.revision;start+=20){
      const refs=Array.from({length:Math.min(20,cut.revision-start+1)},(_,i)=>store.root.collection('ledger').doc(String(start+i)));
      const docs=await read(refs,cut.readTime),items=docs.map(d=>({entry:unpack(d),key:d.get('operationKey'),roundStorage:d.get('roundStorage')}));
      const linked=items.filter(x=>x.key),ops=await read(linked.map(x=>store.root.collection('operations').doc(digest(x.entry.guild+'\0'+x.key))),cut.readTime);
      linked.forEach((x,i)=>{const o=unpack(ops[i]);x.op={key:x.key,fingerprint:o.fingerprint,result:o.result};
        if(x.entry.kind==='spin')check(o.roundStorage===x.roundStorage,'round storage');});
      const legacy=linked.filter(x=>x.entry.kind==='spin'&&x.roundStorage!=='operation-v1');
      const rounds=await read(legacy.map(x=>store.walletRef(x.entry.guild,x.entry.user).collection('rounds').doc(x.op.result.round.id)),cut.readTime);
      legacy.forEach((x,i)=>check(isDeepStrictEqual(x.op.result.round,unpack(rounds[i])),'original round'));
      yield* items;
    }},
    async *wallets(cut){let cursor;for(;;){
      let q=store.root.collection('wallets').orderBy('__name__').limit(20);if(cursor)q=q.startAfter(cursor);
      store.quota.reserve({reads:20});const page=await store.db.query(q,{readTime:cut.readTime});
      for(const d of page.docs){const w=unpack(d);store.quota.observe(Buffer.byteLength(JSON.stringify(w)));if(!w.closedAt)yield w;}
      if(page.size<20)break;cursor=page.docs.at(-1).id;
    }},
  };
}

function fresh(guild,user){
 return {guild,user,balance:0,last_spin:0,milestone:0,sinceDeparture:0,checkin:null,
   scores:{slot:0,duel:0,cycleSlot:0,cycleDuel:0},spins:[],grants:[],reversals:[],visits:[],
   duel:{records:[],unlocks:{},active:null},duelReceipts:[]};
}

// Start from a verified compact baseline. Old payloads are never re-read to
// build a new full-history candidate. The caller only publishes after success.
export async function advanceCompact(previous,source,visits=[]){
  checkCompact(previous);const s=structuredClone(previous),cut=await source.cut(),asOf=Date.parse(cut.readTime);
  check(isDeepStrictEqual(cut.source,s.source)&&cut.environment===s.environment&&cut.revision>=s.revision&&asOf>=s.asOf&&cut.upstreamImportFingerprint===s.upstreamImportFingerprint,'baseline identity/cut');
  if(Object.hasOwn(s,'sourceEpoch'))check(s.sourceEpoch===cut.walletEpoch,'wallet epoch changed');
  let cursor=s.revision;const players=new Map(s.players.map(p=>[owner(p.guild,p.user),p])),closures=new Map(),pendingResets=new Map();
  for await(const {entry:e,op} of source.changes(cursor+1,cut)){
    check(e.id===++cursor&&e.id<=cut.revision&&Number.isSafeInteger(e.delta)&&Number.isSafeInteger(e.after)&&e.after>=0&&e.before+e.delta===e.after,'ledger gap or delta');
    const k=owner(e.guild,e.user);let p=players.get(k);
    if(!p){check(isOpeningKind(e.kind)&&e.before===0,'missing opening');p=fresh(e.guild,e.user);p.sinceDeparture=closures.get(k)||0;players.set(k,p);}
    check(p.balance===e.before,'balance continuity');p.balance=e.after;
    if(e.kind==='member_left'){
      check(validDeparture(e),'departure');players.delete(k);closures.set(k,e.id);
      for(const r of s.resets)if(r.guild===e.guild)r.entries=r.entries.filter(x=>x.user!==e.user);
      continue;
    }
    if(e.kind==='reset'){
      const key=owner(e.guild,'reset:'+e.reference);
      let batch=pendingResets.get(key);
      if(!batch){check(op?.key==='reset:'+e.reference,'reset receipt');batch={op,entries:new Map()};pendingResets.set(key,batch);
        s.resets=s.resets.filter(r=>r.guild!==e.guild).concat(s.resets.filter(r=>r.guild===e.guild).slice(-(retention.reset-1)));
        const {actor,time,requestId}=op.result.reset;
        if(s.cycles)s.cycles=s.cycles.filter(c=>c.guild!==e.guild).concat({guild:e.guild,id:e.reference,time:e.time});
        s.resets.push({guild:e.guild,key:op.key,fingerprint:op.fingerprint,time,actor,requestId,entries:[]});
        for(const q of players.values())if(q.guild===e.guild)q.scores.cycleSlot=q.scores.cycleDuel=0;
      }
      batch.entries.set(e.id,e);s.resets.find(r=>r.guild===e.guild&&r.key==='reset:'+e.reference).entries.push(resetReportRow(e));continue;
    }
    if(isOpeningKind(e.kind))continue;
    check(op?.key&&op.result,'missing receipt');
    if(e.kind==='spin'){
      const r=op.result.round;check(op.key==='spin:'+e.user+':'+e.reference&&validRound({id:r.id,created:Date.parse(e.time)},r)&&r.before===e.before&&r.after===e.after,'round');
      push(p.spins,{...op,sequence:e.id},retention.spin);p.scores.slot+=r.bet;p.scores.cycleSlot+=r.bet;
    }else{
      check(['id','before','after','delta'].every(field=>op.result.entry?.[field]===e[field]),'receipt entry');
      if(e.kind==='duel'){
        p.duel=replayDuel(p.duel,{...op,guild:e.guild},op.result,e);
        if(e.delta<0){p.scores.duel-=e.delta;p.scores.cycleDuel-=e.delta;}
        const n=retention.duel+Number(!!p.duel.active);p.duel.records=p.duel.records.slice(0,n);
        const keep=new Set(p.duel.records.map(r=>r.id));p.duelReceipts=p.duelReceipts.filter(o=>keep.has(o.result.matchId));p.duelReceipts.push(op);
      }else if(e.kind==='grant'){
        check(e.delta>0&&op.key.startsWith('admin:')&&op.fingerprint===JSON.stringify([e.actor,e.user,e.delta,e.reason]),'grant receipt');
        push(p.grants,{receipt:op,details:extra(e,op),reversed:false},retention.grant);
      }
      else if(e.kind==='reversal'){const g=p.grants.find(x=>x.receipt.result.entry.id===Number(e.reference));
        check(e.delta<0&&op.key.startsWith('admin:')&&op.fingerprint===JSON.stringify([e.actor,Number(e.reference),e.reason]),'reversal receipt');
        if(g){check(!g.reversed&&g.receipt.result.entry.delta===-e.delta,'reversal');g.reversed=true;}
        push(p.reversals,{receipt:op,details:extra(e,op),originalAmount:-e.delta},retention.reversal);
      }else if(e.kind==='checkin'){
        check(op.key==='daily:'+e.user+':'+e.day&&op.fingerprint==='daily'&&(!op.result.checkin||validCheckinReceipt(op.result.checkin,e.delta)),'checkin');
        p.checkin={day:e.day,cycleDay:op.result.checkin?.cycleDay??0};
      }else check(e.kind==='test_fixture'&&s.environment==='test','unknown entry');
    }
  }
  for(const {op,entries} of pendingResets.values())check(validResetOperation({...op,guild:entries.values().next().value.guild},op.result,i=>entries.get(i)),'reset coverage');
  check(cursor===cut.revision,'incomplete ledger');const found=new Set();
  for await(const w of source.wallets(cut)){
    const k=owner(w.guild,w.user),p=players.get(k);
    check(!found.has(k)&&p&&p.balance===w.balance,'wallet balance/roster');found.add(k);
    // The authoritative wallet distinguishes a rejoin even if departure was before the baseline.
    if(previous.players.some(old=>owner(old.guild,old.user)===k)&&!closures.has(k))check(p.sinceDeparture===(w.sinceDeparture||0),'wallet lifetime');
    p.sinceDeparture=w.sinceDeparture||0;p.last_spin=w.last_spin;p.milestone=Number(w.milestone);
    const expected=w.duel??{records:[],active:null,unlocks:{}};
    // A current-state baseline deliberately omits completed pre-cut matches.
    // The retained list must still be an exact prefix of the authoritative
    // list. Every post-cut action was independently replayed above.
    const n=s.historyStart===undefined?retention.duel+Number(!!expected.active):p.duel.records.length;
    check(isDeepStrictEqual(p.duel,{...expected,records:expected.records.slice(0,n)}),'duel mismatch');
    check((w.claimedDay??null)===(p.checkin?.day??null)&&(w.checkin?.cycleDay??0)===(p.checkin?.cycleDay??0),'checkin mismatch');
  }
  check(found.size===players.size,'missing wallet');
  for(const v of [...visits].sort((a,b)=>a.ended-b.ended||a.through-b.through)){
    const p=players.get(owner(v.guild,v.user));if(!p||v.started<(s.historyStartedAt??0)||v.from<Math.max(p.sinceDeparture,s.historyStart??0)||v.ended>asOf||v.through>cursor)continue;
    validateVisit(v);if(!p.visits.some(x=>x.from===v.from&&x.through===v.through))push(p.visits,v,retention.visit);
  }
  if(s.historyStart!==undefined)s.recordCounters=cut.recordCounters??{};
  s.players=[...players.values()];s.revision=cursor;s.asOf=asOf;return checkCompact(s);
}
