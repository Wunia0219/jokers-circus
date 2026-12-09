import {DurableObject} from 'cloudflare:workers';
import {timingSafeEqual} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {CloudState,Sealer} from './storage.js';
import {CompactCopies} from './compact-copies.js';
import {advanceCompact,firestoreCompactSource} from './compact-daily.js';
import {FirestoreRest} from './firestore-rest.js';
import {FirestoreWalletCore} from '../server/firestore/wallet-core.js';
import {cloudFetch} from './fetch.js';
import {operationsWebhook,postNotification} from '../monitor/discord.js';

const origins='jokers-circus-compact-shadow-test.nini900219.workers.dev';
const ids={live:{projectId:'slot-game-203db',namespace:'jokers-circus-arcade-test',environment:'test'},scale:{projectId:'demo-jokers-circus',namespace:'scale-rehearsal-test',environment:'test'}};
ids.probe=ids.scale;
ids.network={projectId:'slot-game-203db',namespace:'compact-firestore-scale-20261208-test',environment:'test'};
const check=(v)=>{if(!v)throw Error('Shadow condition refused');};
const json=(data,status=200)=>Response.json(data,{status,headers:{'cache-control':'no-store'}});
const uuid=v=>typeof v==='string'&&/^[a-f0-9-]{36}$/.test(v);
export class CompactShadow extends DurableObject{
 constructor(ctx,env){super(ctx,env);this.state=new CloudState(ctx.storage);this.sql=ctx.storage.sql;}
 copies(lane){
  return new CompactCopies(this.ctx.storage,this.state,new Sealer(this.env.ARCHIVE_KEY),ids[lane]);
 }
 status(lane){
  const c=this.copies(lane);
  return {lane,mode:this.state.get('mode')||'empty',successes:this.state.get('successes')||0,metrics:this.state.get('metrics')||[],
   alert:this.state.get('alert'),generations:c.generations().map(g=>{const m=this.state.get('compact:manifest:'+g);return {generation:g,revision:m.header.revision,asOf:m.header.asOf,bytes:m.bytes,parts:m.parts};})};
 }
 async notify(drill){
  if(this.state.get('alert'))return;
  this.state.set('alert',{drill,status:'sending',at:Date.now()});
  const payload={content:drill?'【測試演練】Joker’s Circus 新版備份已拒絕損壞的候選備份。舊備份保留，正式遊戲與排程未受影響。':'【雲端測試服】新版備份未能完成，測試排程已停下。舊備份保留，正式服未切換。',allowed_mentions:{parse:[]}};
  const out=await postNotification(operationsWebhook(this.env.ALERT_WEBHOOK),payload);
  this.state.set('alert',{drill,status:out.status,at:Date.now()});
 }
 async generate(lane,step){
  const c=this.copies(lane),prev=c.latest();check(prev);
  const counts={reads:0,responseBytes:0};let source,visits=[];
  if(lane==='live'||lane==='network'){
   const cred=JSON.parse(this.env.TEST_SOURCE_JSON);check(cred.project_id===ids.live.projectId);
   const db=new FirestoreRest({...ids[lane],credentials:cred,endpoint:'https://firestore.us.rep.googleapis.com',readOnly:true,fetchImpl:cloudFetch});
   source=firestoreCompactSource(new FirestoreWalletCore({...ids[lane],schemaVersion:2},{guildIds:[lane==='live'?'760012177326997544':'100000000000000001'],db,quota:{
    reserve({reads}){counts.reads+=reads;check(counts.reads<=(lane==='live'?200:3000));},observe(n){counts.responseBytes+=n;}}}));
   if(lane==='network')visits=this.state.entries('fixture:visits:').flatMap(([,rows])=>rows);
  }else{
   const st=this.state,meta=st.get('fixture:cuts')[step-1];
   source={cut:async()=>meta,async *changes(first,cut){for(const [,batch] of st.entries('fixture:changes:'))for(const item of batch)if(item.entry.id>=first&&item.entry.id<=cut.revision)yield item;},
    async *wallets(){for(const [,rows] of st.entries('fixture:wallets:'))yield*rows;}};
   visits=st.entries('fixture:visits:').flatMap(([,rows])=>rows);
  }
  const next=await advanceCompact(prev,source,visits);check(next.asOf>prev.asOf);
  return {next,counts};
 }
 async alarm(){
  // Alarms are serialized by the platform. Allow status reads during network
  // I/O; the durable state transition below is a single synchronous commit.
   if(this.state.get('mode')!=='armed')return;
   const lane=this.state.get('lane'),step=(this.state.get('successes')||0)+1,start=Date.now();check(step<=2);
   try{
    const {next,counts}=await this.generate(lane,step);
    if(step===1)await this.ctx.storage.setAlarm(Date.now()+60000);
    this.ctx.storage.transactionSync(()=>{
     const result=this.copies(lane).publish(next);
     this.state.set('metrics',[...(this.state.get('metrics')||[]),{step,at:start,elapsedMs:Date.now()-start,...result,...counts}]);
     this.state.set('successes',step);
     if(step===2)this.state.set('mode','complete');
    });
    // The edge clock is frozen during synchronous JS. Yield to the timer
    // before recording elapsed time; this value includes timer scheduling.
    if(lane==='probe'||lane==='network'){await scheduler.wait(1);const m=this.state.get('metrics');m.at(-1).elapsedMs=Date.now()-start;this.state.set('metrics',m);}
   }catch{this.state.set('mode','failed');await this.notify(false);}
 }
 async handle(req){
  const u=new URL(req.url),[,lane,action]=u.pathname.split('/');check(ids[lane]);
  const c=this.copies(lane),gens=c.generations();
  if(req.method==='GET'){
   if(action==='status')return json(this.status(lane));
   const g=u.searchParams.get('generation');check(gens.includes(g));
   const m=this.state.get('compact:manifest:'+g);
   if(action==='manifest')return json(m);
   if(action==='page'){const i=Number(u.searchParams.get('start'));check(Number.isSafeInteger(i)&&i>=0&&i<m.parts);
    return json([...this.sql.exec('SELECT payload FROM compact_backup_parts WHERE generation=? AND part>=? ORDER BY part LIMIT 4',g,i)].map(r=>r.payload));}
   return json({},404);
  }
  check(req.method==='POST');const b=await req.json();
  if(action==='stage'){
   check(!gens.length&&uuid(b.generation)&&Number.isInteger(b.start)&&b.start>=0&&Array.isArray(b.chunks)&&b.chunks.length<=6&&b.start+b.chunks.length<=256);
   const existing=this.state.get('staging');check(!existing||existing===b.generation);this.state.set('staging',b.generation);
   this.ctx.storage.transactionSync(()=>b.chunks.forEach((s,j)=>{check(typeof s==='string'&&s.length<600000);this.sql.exec('INSERT OR REPLACE INTO compact_backup_parts VALUES(?,?,?)',b.generation,j+b.start,s);}));
  }else if(action==='seed'){
   check(!gens.length&&b.generation===this.state.get('staging')&&isDeepStrictEqual(b.header.source,ids[lane])&&b.parts>0&&b.parts<=256);
   this.ctx.storage.transactionSync(()=>{this.state.set('compact:manifest:'+b.generation,b);c.readGeneration(b.generation);this.state.set('compact:retained',[b.generation]);this.state.set('lane',lane);this.state.set('mode','seeded');});
  }else if(action==='fixture'){
   check(lane!=='live'&&this.state.get('mode')==='seeded'&&/^(cuts|(changes|wallets|visits):\d{4})$/.test(b.key)&&Array.isArray(b.rows));this.state.set('fixture:'+b.key,b.rows);
  }else if(action==='arm'){
   check(this.state.get('mode')==='seeded'&&gens.length===1);this.state.set('mode','armed');await this.ctx.storage.setAlarm(Date.now()+5000);
  }else if(action==='fault'){
   check(lane==='live'&&gens.length===2&&this.state.get('mode')==='complete'&&!this.state.get('alert'));
   const next=c.latest();next.asOf=Math.max(Date.now(),next.asOf+1);
   // Corrupt one candidate ciphertext before SQL readback. The normal publish
   // verification must abort its transaction, preserving both prior generations.
   const seal=c.sealer.seal.bind(c.sealer);let changed=false;c.sealer.seal=(...args)=>{const s=seal(...args);if(changed)return s;changed=true;return (s[0]==='A'?'B':'A')+s.slice(1);};
   const before=[...this.sql.exec('SELECT count(*) n FROM compact_backup_parts')][0].n;
   let rejected=false;try{c.publish(next);}catch{rejected=true;}
   check(rejected&&changed&&isDeepStrictEqual(c.generations(),gens)&&before===[...this.sql.exec('SELECT count(*) n FROM compact_backup_parts')][0].n);
   this.state.set('mode','failed');await this.notify(true);
  }else if(action==='fallback'){
   check(gens.length===2&&['failed','complete'].includes(this.state.get('mode')));
   c.readGeneration(gens[1]);this.state.set('mode','paused');this.state.set('fallback',gens[1]);await this.ctx.storage.deleteAlarm();
   return json({paused:true,selected:gens[1]});
  }else if(action==='selected'){
   check(this.state.get('mode')==='paused');return json({generation:this.state.get('fallback')});
  }else return json({},404);
  return json({ok:true});
 }
 async fetch(req){try{return await this.ctx.blockConcurrencyWhile(()=>this.handle(req));}catch{return json({error:'shadow refused'},409);}}
}
export default {fetch(req,env){
 const u=new URL(req.url),token=req.headers.get('Authorization')?.replace(/^Bearer /,'');
 if(u.hostname!==origins||!/^\/(live|scale|probe|network)\/[a-z]+$/.test(u.pathname)||!/^\w{64}$/.test(env.SHADOW_TOKEN||'')||!/^[a-f0-9]{64}$/.test(token||'')||!timingSafeEqual(Buffer.from(token),Buffer.from(env.SHADOW_TOKEN)))return new Response(null,{status:404});
 if(req.method==='POST'&&(!/^\d+$/.test(req.headers.get('Content-Length')||'')||Number(req.headers.get('Content-Length'))>1024*1024))return new Response(null,{status:413});
 const lane=u.pathname.split('/')[1];return env.SHADOW.get(env.SHADOW.idFromName(lane)).fetch(req);
}};
