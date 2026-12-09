import {randomUUID} from 'node:crypto';
import {digest,BACKUP_LIMIT_BYTES,BACKUP_MAX_PARTS} from './snapshot.js';
import {validRound} from '../server/sqlite/database-audit.js';
import {retention,validateVisit} from './compact-snapshot.js';

const lists={spins:retention.spin,grants:retention.grant,reversals:retention.reversal,visits:retention.visit,duelReceipts:Infinity};
const id=s=>typeof s==='string'&&/^\d{17,20}$/.test(s);
const uint=n=>Number.isSafeInteger(n)&&n>=0;
const assert=(value,message)=>{if(!value)throw Error('Compact archive: '+message);};
export function checkCompact(s){
  if(s.recordCounters)assert(Object.entries(s.recordCounters).every(([k,v])=>['P','R'].includes(k)&&uint(v)),'record counters');
  assert(s.historyStart===undefined||(uint(s.historyStart)&&s.historyStart<=s.revision),'history boundary');
  assert(s.source?.environment===s.environment&&typeof s.source.projectId==='string'&&typeof s.source.namespace==='string'&&s.format===3&&['test','production'].includes(s.environment)&&uint(s.revision)&&uint(s.asOf),'header');
  const seen=new Set(),opKeys=new Set(),owners=new Map(),resetCounts=new Map();
  function receipt(guild,o){
    const key=guild+'/'+o?.key;assert(o&&typeof o.key==='string'&&typeof o.fingerprint==='string'&&o.result&&!opKeys.has(key),'receipt');opKeys.add(key);
  }
  for(const p of s.players){
    const key=p.guild+'/'+p.user;assert(id(p.guild)&&id(p.user)&&!seen.has(key)&&uint(p.balance)&&uint(p.last_spin)&&[0,1].includes(p.milestone)&&uint(p.sinceDeparture)&&p.sinceDeparture<=s.revision,'wallet');seen.add(key);owners.set(key,p);
    assert(['slot','duel','cycleSlot','cycleDuel'].every(k=>uint(p.scores[k]))&&p.scores.slot>=p.scores.cycleSlot&&p.scores.duel>=p.scores.cycleDuel,'scores');
    assert(!p.checkin||(/^\d{4}-\d\d-\d\d$/.test(p.checkin.day)&&uint(p.checkin.cycleDay)&&p.checkin.cycleDay<=7),'checkin');
    for(const [key,cap] of Object.entries(lists))assert(Array.isArray(p[key])&&p[key].length<=cap,'retention '+key);
    const matches=new Set(p.duel.records.map(r=>r.id)),active=p.duel.active?.id;
    assert(matches.size===p.duel.records.length&&p.duel.records.filter(r=>r.status!=='playing').length<=retention.duel&&
      p.duel.records.every(r=>(r.status==='playing')===(r.id===active))&&(!active||matches.has(active)),'matches');
    for(const o of p.spins){receipt(p.guild,o);const r=o.result.round;assert(uint(o.sequence)&&o.sequence>p.sinceDeparture&&o.sequence<=s.revision&&o.key.startsWith('spin:'+p.user+':')&&o.fingerprint===String(r.bet)&&validRound({id:r.id,created:Date.parse(r.time)},r),'spin');}
    for(const g of p.grants){const o=g.receipt;receipt(p.guild,o);const e={...g.details,...o.result.entry};assert(e.user===p.user&&e.guild===p.guild&&e.kind==='grant'&&typeof g.reversed==='boolean','grant');}
    for(const r of p.reversals){const o=r.receipt;receipt(p.guild,o);const e={...r.details,...o.result.entry},g=p.grants.find(x=>x.receipt.result.entry.id===Number(e.reference));assert(e.user===p.user&&e.guild===p.guild&&e.kind==='reversal'&&r.originalAmount===-e.delta&&(!g||g.reversed),'reversal');}
    for(const o of p.duelReceipts){receipt(p.guild,o);assert(o.key.startsWith('duel:'+p.user+':')&&matches.has(o.result.matchId),'duel receipt');}
    for(const v of p.visits){validateVisit(v);assert(v.guild===p.guild&&v.user===p.user&&v.through<=s.revision&&v.ended<=s.asOf,'visit');}
  }
  for(const r of s.resets){
    const count=(resetCounts.get(r.guild)||0)+1;resetCounts.set(r.guild,count);
    assert(count<=retention.reset&&r.key==='reset:'+r.requestId&&!opKeys.has(r.guild+'/'+r.key),'reset');opKeys.add(r.guild+'/'+r.key);
    for(const e of r.entries){const p=owners.get(r.guild+'/'+e.user);assert(p&&e.id>p.sinceDeparture&&e.id<=s.revision&&uint(e.before)&&e.after-e.before===e.delta,'reset owner');}
  }
  return s;
}
function* records(s){
  for(const p of s.players){
    const {spins,grants,reversals,visits,duelReceipts,...wallet}=p;
    yield ['wallet',wallet];
    for(const [kind,list] of Object.entries({spins,grants,reversals,visits,duelReceipts}))
      for(const row of list)yield [kind,p.guild,p.user,row];
  }
  for(const r of s.resets)yield ['reset',r];
}
export function sealCompact(s,sealer){
  checkCompact(s);
  const {players,resets,...header}=s,generation=randomUUID(),segments=[],chunks=[];
  let batch=[],length=2,total=0;
  const flush=()=>{if(!batch.length)return;const text=JSON.stringify(batch),bytes=Buffer.byteLength(text),i=segments.length;
    total+=bytes;assert(total<=BACKUP_LIMIT_BYTES&&i<BACKUP_MAX_PARTS,'capacity');
    segments.push({bytes,rows:batch.length,hash:digest(text)});chunks.push(sealer.seal(text,'compact-v3:'+generation+':'+i));batch=[];length=2;};
  for(const row of records(s)){const size=Buffer.byteLength(JSON.stringify(row));assert(size<=512*1024,'oversize row');
    if(batch.length&&length+size+1>64000)flush();length+=size+Number(!!batch.length);batch.push(row);}
  flush();
  const manifest={format:3,generation,header,segments,parts:segments.length,bytes:total};
  return {manifest:{...manifest,authentication:sealer.authenticate(manifest,'compact-v3-manifest')},chunks};
}
export function openCompact(archive,sealer,environment){
  const {authentication,...m}=archive.manifest;
  assert(m.format===3&&m.header.format===3&&m.header.environment===environment&&m.parts===m.segments.length&&m.parts===archive.chunks.length&&m.parts<=BACKUP_MAX_PARTS&&m.bytes<=BACKUP_LIMIT_BYTES&&authentication===sealer.authenticate(m,'compact-v3-manifest'),'manifest');
  const players=new Map(),resets=[];let total=0;
  for(let i=0;i<m.parts;i++){
    const t=sealer.open(archive.chunks[i],'compact-v3:'+m.generation+':'+i),p=m.segments[i],n=Buffer.byteLength(t);
    assert(n===p.bytes&&digest(t)===p.hash,'segment');total+=n;const rows=JSON.parse(t);assert(rows.length===p.rows,'rows');
    for(const [type,a,b,c] of rows){
      if(type==='wallet'){const k=a.guild+'/'+a.user;assert(!players.has(k),'duplicate wallet');players.set(k,{...a,...Object.fromEntries(Object.keys(lists).map(k=>[k,[]]))});}
      else if(type==='reset')resets.push(a);
      else {const wallet=players.get(a+'/'+b);assert(wallet&&Object.hasOwn(lists,type),'row owner');wallet[type].push(c);}
    }
  }
  assert(total===m.bytes,'total');return checkCompact({...m.header,players:[...players.values()],resets});
}
