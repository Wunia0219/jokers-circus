import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {REEL_STRIPS,roundFromStops} from '../../src/game/index.js';
import {taipeiDay} from '../../server/wallet/wallet-common.js';
import {settleDuel,duelIntent,duelDigest,duelKey} from '../../server/wallet/duel-settlement.js';
import {resetResult,compactResetResult,resetFingerprint} from '../../server/wallet/wallet-admin.js';
import {highlightEvent} from '../../server/firestore/highlight-data.js';
import {encodeHistory} from '../../server/firestore/schema.js';
import {digest} from '../../cloud/snapshot.js';
export const identity={projectId:'demo-jokers-circus',namespace:'scale-rehearsal-test',environment:'test'};
export function scaleData(){
 const guild='100000000000000001',actor='100000000000000002',wallets=Array.from({length:41},(_,i)=>({guild,user:String(100000000000000100n+BigInt(i)),balance:0,milestone:0,last_spin:0}));
 const duels=new Map(),days=new Map(),history=new Map(),ledger=[],operations=[],rounds=[],events=[],entries=new Map(),receipts=new Map(),legacyRounds=new Map();
 let now=Date.UTC(2026,10,1,2),n=0,spinNo=0;
 const key=()=>{const s=createHash('sha256').update('isolated-'+(++n)).digest('hex');return [s.slice(0,8),s.slice(8,12),s.slice(12,16),s.slice(16,20),s.slice(20,32)].join('-');};
 function add(w,kind,delta,reason,reference=null,who=w.user){
  const e={id:ledger.length+1,guild,user:w.user,kind,before:w.balance,after:w.balance+delta,delta,reason,reference,actor:who,time:new Date(++now).toISOString(),day:taipeiDay(now)};
  assert.ok(e.after>=0);w.balance=e.after;ledger.push(e);entries.set(String(e.id),{json:JSON.stringify(e),operationKey:null});return e;
 }
 function op(e,key,fingerprint,result,extra={}){
  operations.push({guild,key,fingerprint,result:JSON.stringify(result)});Object.assign(entries.get(String(e.id)),{operationKey:key},extra);
  receipts.set(digest(guild+'\0'+key),{json:JSON.stringify({fingerprint,result,...extra})});
 }
 function grant(w,amount){const e=add(w,'grant',amount,'synthetic grant',null,actor);op(e,'admin:'+key(),JSON.stringify([actor,w.user,amount,e.reason]),{entry:e});return e;}
 for(const w of wallets.slice(0,40))add(w,'test_seed',10000,'測試環境首次戲籌',null,null);
 const rid=key(),re=wallets.slice(0,40).map(w=>add(w,'reset',0,'管理員重設戲籌',rid,actor));
 for(const e of re){e.time=re[0].time;entries.get(String(e.id)).json=JSON.stringify(e);}
 op(re[0],'reset:'+rid,resetFingerprint(actor),compactResetResult(resetResult(actor,rid,re[0].time,re)));
 add(wallets[40],'test_seed',10000,'測試環境首次戲籌',null,null);
 for(const w of wallets){
  grant(w,100000);for(let j=0;j<10;j++){const g=grant(w,10+j);if(j<3){const e=add(w,'reversal',-g.delta,'synthetic undo',String(g.id),actor);op(e,'admin:'+key(),JSON.stringify([actor,g.id,e.reason]),{entry:e});}}
  const e=add(w,'checkin',1,'週簽到第 1 天'),checkin={version:1,cycleDay:1,rewards:[1,2,3,4,5,6,7]};
  op(e,'daily:'+w.user+':'+e.day,'daily',{entry:e,checkin});days.set(w.user,{claimedDay:e.day,checkin});
 }
 let highlightStops;
 function spin(){
  const i=++spinNo,w=wallets[i%wallets.length],req=key(),bet=20,stops=highlightStops&&i%60===0&&events.length<549?highlightStops:REEL_STRIPS.map((strip,j)=>(i*(j+2)+j)%strip.length),out=roundFromStops(bet,stops);
  const e=add(w,'spin',out.payout-bet,'下注 '+bet+'／派彩 '+out.payout,req);
  const r={...out,id:key(),time:e.time,bet,before:e.before,after:e.after,net:e.delta,milestone:false,recordCode:'P'+String(i).padStart(6,'0')};
  w.last_spin=now;const h=history.get(w.user)||[];op(e,'spin:'+w.user+':'+req,String(bet),{round:r,historyBase:h[0]?.sequence??0,historyRevision:e.id},i%2?{roundStorage:'operation-v1'}:{});
  h.unshift({sequence:e.id,round:r});h.length=Math.min(h.length,100);history.set(w.user,h);
  rounds.push({guild,user:w.user,id:r.id,data:JSON.stringify(r),created:now});if(!(i%2))legacyRounds.set(r.id,{json:JSON.stringify(r)});
  if(events.length<549){const h=highlightEvent(guild,'Synthetic',r,now);if(h){events.push(h);highlightStops??=stops;}}
 }
 function duel(w){
  const d=duels.get(w.user),intent=d?.active?duelIntent('hand',{requestId:key(),matchId:d.active.id,handIndex:d.active.index,move:'rock'}):duelIntent('begin',{characterId:'dealer',requestId:key()});
  const t=settleDuel(d,intent,now+1,()=>['win','win']),e=add(w,'duel',t.delta,t.reason,intent.requestId);
  op(e,duelKey(w.user,intent.requestId),JSON.stringify(intent),{entry:e,matchId:t.matchId,...(t.plan?{plan:t.plan,ruleVersion:t.ruleVersion}:{}),...(t.duel?{duel:t.duel}:{})});duels.set(w.user,t.state);
 }
 for(let i=0;i<41017;i++)spin();
 for(let i=0;ledger.length<58003;i++)duel(wallets[i%41]);
 assert.equal(operations.length,57923);
 function cut(){
  const roster=wallets.map(w=>({...w,...days.get(w.user),duel:structuredClone(duels.get(w.user)),historyCache:encodeHistory(history.get(w.user))}));
  const legacy={format:1,environment:'test',source:identity,revision:ledger.length,readTime:new Date(now).toISOString(),createdAt:now,upstreamImportFingerprint:'scale',tables:{settings:[{key:'environment',value:'test'}],wallets:wallets.map(w=>({...w,duelDigest:duelDigest(duels.get(w.user))})),ledger:[...ledger],operations:[...operations],rounds:[...rounds],highlight_events:[...events],highlight_boards:[{guild,message_id:null,started:0,total:0,entries:'[]',next_attempt:0}]}};
  return {legacy,roster,readTime:legacy.readTime,revision:ledger.length};
 }
 const base=cut();now+=86400000;
 for(let i=0;i<1000;i++){if(i%5)spin();else duel(wallets[(i/5)%41]);}
 const day=cut();now+=86400000;const quiet=cut();
 const grouped=new Map();
 for(const e of day.legacy.tables.ledger.slice(base.revision)){
  const ended=Date.parse(e.time),list=grouped.get(e.user)||[];
  list.push({guild:e.guild,user:e.user,from:e.id-1,through:e.id,opening:e.before,closing:e.after,started:ended-1,ended,
   slotRounds:Number(e.kind==='spin'),slotNet:e.kind==='spin'?e.delta:0,duelNet:e.kind==='duel'?e.delta:0,checkin:0,other:0});
  grouped.set(e.user,list.slice(-20));
 }
 base.visits=[];day.visits=quiet.visits=[...grouped.values()].flat();assert.equal(day.visits.length,820);
 return {base,day,quiet,entries,receipts,legacyRounds};
}
