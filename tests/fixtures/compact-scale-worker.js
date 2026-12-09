import {DurableObject} from 'cloudflare:workers';
import {CloudState,Sealer} from '../../cloud/storage.js';
import {CompactCopies} from '../../cloud/compact-copies.js';
import {cloudFetch} from '../../cloud/fetch.js';
import {visitKey} from '../../cloud/compact-visits.js';
import {CloudQuota,QUOTA_LIMITS} from '../../cloud/quota.js';
import {FirestoreRest} from '../../cloud/firestore-rest.js';
import {firestoreCompactSource} from '../../cloud/compact-daily.js';
import {FirestoreWalletCore} from '../../server/firestore/wallet-core.js';
const identity={projectId:'demo-jokers-circus',namespace:'scale-rehearsal-test',environment:'test'};
export class Bench extends DurableObject{
 async fetch(req){
  const state=new CloudState(this.ctx.storage),copies=new CompactCopies(this.ctx.storage,state,new Sealer('c'.repeat(64)),identity);
  const path=new URL(req.url).pathname;
  if(path==='/ready'){
   if(!state.get('quota-identity'))new CloudQuota(this.ctx.storage,state).seed({projectId:identity.projectId,exportedAt:Date.now(),enforcement:'notify-only',scopes:Object.fromEntries(Object.entries(QUOTA_LIMITS).map(([k,v])=>[k,{limits:v,growth:0,usage:[],documents:[],monthlyEgress:[]}]))},identity.projectId);
   return Response.json({ok:true});
  }
  if(path==='/archive'){
   const g=copies.generations()[0],manifest=state.get('compact:manifest:'+g);
   return Response.json({manifest,chunks:[...this.ctx.storage.sql.exec('SELECT payload FROM compact_backup_parts WHERE generation=? ORDER BY part',g)].map(r=>r.payload)});
  }
  if(path==='/visits'&&req.method==='POST'){
   const grouped=new Map();
   for(const v of await req.json()){const key=visitKey(v.guild,v.user),list=grouped.get(key)||[];list.push(v);grouped.set(key,list);}
   for(const [key,list] of grouped)state.set(key,list);
   return Response.json({wallets:grouped.size});
  }
  if(path!=='/run')return new Response(null,{status:404});
  const quota=new CloudQuota(this.ctx.storage,state,{scope:'maintenance'}),before=quota.totals().reads;
  const db=new FirestoreRest({...identity,emulator:'127.0.0.1:8787',readOnly:true,fetchImpl:cloudFetch});
  const store=new FirestoreWalletCore({...identity,schemaVersion:2},{db,guildIds:['100000000000000001'],quota});
  const cutClock=Number(new URL(req.url).searchParams.get('at'));
  const result=await copies.daily(firestoreCompactSource(store),()=>cutClock);
  return Response.json({result,reads:quota.totals().reads-before,copies:copies.generations().length});
 }
}
export default {fetch(request,env){return env.BENCH.get(env.BENCH.idFromName('isolated')).fetch(request);}};
