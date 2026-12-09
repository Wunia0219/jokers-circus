import {roundFromStops,REEL_STRIPS} from '../../src/game/index.js';
import {taipeiDay} from '../../server/wallet/wallet-common.js';
import {duelDigest,duelKey,settleDuel,duelIntent} from '../../server/wallet/duel-settlement.js';
import {resetFingerprint,resetResult,compactResetResult} from '../../server/wallet/wallet-admin.js';
import {departureReason} from '../../server/wallet/membership.js';
import {highlightEvent} from '../../server/firestore/highlight-data.js';
import {validateVisit} from '../../cloud/compact-snapshot.js';

export function compactFixture(){
 const guild='100000000000000001',users=['100000000000000011','100000000000000012','100000000000000013'],actor='100000000000000090';
 const tables={settings:[{key:'environment',value:'test'}],wallets:[],ledger:[],operations:[],rounds:[],highlight_events:[],highlight_boards:[]};
 const wallets=users.map(user=>({guild,user,balance:0,last_spin:0,milestone:0})),[a,b,c]=wallets;
 let seq=0,now=Date.UTC(2026,10,1,2);const key=()=>('fixture-'+String(++seq).padStart(12,'0'));
 const entry=(w,kind,delta,reason,reference=null,who=w.user)=>{
   now++;const e={id:tables.ledger.length+1,guild,user:w.user,kind,before:w.balance,delta,after:w.balance+delta,actor:who,reason,reference,time:new Date(now).toISOString(),day:taipeiDay(now)};
   if(e.after<0)throw Error('fixture funds');w.balance=e.after;tables.ledger.push(e);return e;
 };
 const op=(key,fingerprint,result)=>tables.operations.push({guild,key,fingerprint,result:JSON.stringify(result)});
 for(const w of wallets)entry(w,'test_seed',10000,'測試環境首次戲籌',null,null);
 const grants=[];
 function grant(w,amount){const e=entry(w,'grant',amount,'fixture',null,actor);op('admin:'+key(),JSON.stringify([actor,w.user,amount,'fixture']),{entry:e});return e;}
 function reverse(w,e){const r=entry(w,'reversal',-e.delta,'undo',String(e.id),actor);op('admin:'+key(),JSON.stringify([actor,e.id,'undo']),{entry:r});}
 function spin(w,i){
   const bet=20,rid=key(),out=roundFromStops(bet,REEL_STRIPS.map((s,j)=>(i*(j+2)+j)%s.length));
   const e=entry(w,'spin',out.payout-bet,'下注 '+bet+'／派彩 '+out.payout,rid);
   const r={...out,id:key(),time:e.time,bet,before:e.before,after:e.after,net:e.delta,milestone:false};
   w.last_spin=now;op('spin:'+w.user+':'+rid,String(bet),{round:r,historyRevision:e.id});
   tables.rounds.push({guild,user:w.user,id:r.id,data:JSON.stringify(r),created:now});
   const highlight=highlightEvent(guild,'fixture',r,now);if(highlight)tables.highlight_events.push(highlight);
 }
 function reset(){
   const requestId=key(),rows=wallets.map(w=>entry(w,'reset',10000-w.balance,'管理員重設戲籌',requestId,actor));
   for(const e of rows)e.time=rows[0].time;
   op('reset:'+requestId,resetFingerprint(actor),compactResetResult(resetResult(actor,requestId,rows[0].time,rows)));
 }
 let duel;function action(input){
   const {action,...fields}=input,intent=duelIntent(action,{...fields,requestId:key()}),t=settleDuel(duel,intent,now+1,()=>['win','win']);
   const e=entry(a,'duel',t.delta,t.reason,intent.requestId),result={entry:e,matchId:t.matchId,
     ...(t.plan?{plan:t.plan,ruleVersion:t.ruleVersion}:{}),...(t.duel?{duel:t.duel}:{})};
   op(duelKey(a.user,intent.requestId),JSON.stringify(intent),result);duel=t.state;return intent.requestId;
 }
 for(let i=0;i<4;i++){spin(a,i);reset();}
 for(const w of wallets)grant(w,100000);
 const visits=[];for(let i=0;i<1200;i++){
   const w=i%4?a:b,from=tables.ledger.length,opening=w.balance,started=now;spin(w,i);
   if(i%4&&i<120){const v={guild,user:w.user,from,through:tables.ledger.length,opening,closing:w.balance,started,ended:now,slotRounds:1,slotNet:w.balance-opening,duelNet:0,checkin:0,other:0};validateVisit(v);visits.push(v);}
 }
 for(let i=0;i<14;i++)grants.push(grant(a,10+i));
 for(const i of [4,5,6,0])reverse(a,grants[i]);
 const rewards=[1,2,3,4,5,6,7];
 for(let i=0;i<3;i++){now+=86400000;const e=entry(a,'checkin',rewards[i],'fixture');op('daily:'+a.user+':'+e.day,'daily',{entry:e,checkin:{version:1,cycleDay:i+1,rewards}});}
 for(let i=0;i<35;i++){
   const matchId=action({action:'begin',characterId:'dealer'});
   action({action:'hand',matchId,move:'rock',handIndex:0});
   action({action:'hand',matchId,move:'rock',handIndex:1});
 }
 const matchId=action({action:'begin',characterId:'dealer'});action({action:'hand',matchId,move:'rock',handIndex:0});a.duelDigest=duelDigest(duel);
 const close=entry(c,'member_left',-c.balance,departureReason,null,null);c.closedAt=close.id;c.last_spin=c.milestone=0;
 tables.wallets=wallets;
 const snapshot={format:1,source:{environment:'test',projectId:'demo-jokers-circus',namespace:'fixture-test'},environment:'test',createdAt:now,readTime:new Date(now).toISOString(),upstreamImportFingerprint:'fixture',revision:tables.ledger.length,tables};
 return {snapshot,visits,guild,users,duel,grants};
}

