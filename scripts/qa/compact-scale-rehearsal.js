import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {createServer} from 'node:http';
import {createServer as tcp} from 'node:net';
import {mkdirSync,mkdtempSync,writeFileSync,openSync,closeSync,readFileSync} from 'node:fs';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {resolve,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {build} from 'esbuild';
import {scaleData,identity} from '../../tests/helpers/compact-scale-data.js';
import {compactSnapshot} from '../../cloud/compact-snapshot.js';
import {openCompact} from '../../cloud/compact-archive.js';
import {Sealer} from '../../cloud/storage.js';
import {restoreCompact} from '../../server/recovery/compact.js';
import {encodeValue} from '../../cloud/firestore-rest.js';

const root=resolve('test-results/compact-scale');mkdirSync(root,{recursive:true});
const dir=mkdtempSync(join(root,'run-'));mkdirSync(join(dir,'storage'));console.log('Run:',dir);
const exe=resolve('node_modules/@cloudflare/workerd-windows-64/bin/workerd.exe');
const traceGC=process.argv.includes('--trace-gc');
const report={runtime:execFileSync(exe,['--version'],{encoding:'utf8'}).trim(),processArch:process.arch,traceGC,scope:'synthetic, loopback Firestore REST fixture, standalone workerd with disk-backed Durable Object',phases:[]};
const save=()=>writeFileSync(join(dir,'report.json'),JSON.stringify(report,null,2));
const d=scaleData(),prefix='projects/'+identity.projectId+'/databases/(default)/documents/circus_wallet_v1/'+identity.namespace+'/';
let current=d.base,calls=0,sourceBytes=0;
const document=(name,fields)=>({name,fields:Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,encodeValue(v)]))});
const host=createServer(async(req,res)=>{try{
 assert.equal(req.method,'POST');const parts=[];for await(const p of req)parts.push(p);const body=JSON.parse(Buffer.concat(parts)),cut=current,readTime=cut.readTime;
 let rows;
 if(req.url.endsWith(':batchGet')){
  rows=body.documents.map(name=>{assert.ok(name.startsWith(prefix));const path=name.slice(prefix.length),[table,id]=path.split('/');let fields;
   if(path==='meta/state'){assert.equal(body.readTime,undefined);fields={json:JSON.stringify({version:2,environment:'test',status:'ready',nextId:cut.revision,importFingerprint:'scale'})};}
   else {assert.equal(body.readTime,readTime);
    if(table==='ledger'){assert.ok(Number(id)<=cut.revision);fields=d.entries.get(id);}
    else if(table==='operations')fields=d.receipts.get(id);
    else if(table==='wallets'&&path.split('/')[2]==='rounds')fields=d.legacyRounds.get(path.split('/')[3]);}
   assert.ok(fields,'missing synthetic document '+table);return {found:document(name,fields),readTime};
  });
 }else {assert.ok(req.url.endsWith(':runQuery'));assert.equal(body.readTime,readTime);const q=body.structuredQuery;assert.equal(q.from[0].collectionId,'wallets');
  const after=q.startAt?.values[0].referenceValue||'';rows=cut.roster.map(w=>[prefix+'wallets/'+w.guild+'_'+w.user,w]).filter(([name])=>name>after).slice(0,q.limit).map(([name,w])=>({document:document(name,{json:JSON.stringify(w)}),readTime}));
 }
 const data=JSON.stringify(rows);calls++;sourceBytes+=Buffer.byteLength(data);res.writeHead(200,{'Content-Type':'application/json'});res.end(data);
 }catch(e){console.error('fixture refused',e.message);res.writeHead(400);res.end('{}');}});
async function port(){const s=tcp();s.listen(0,'127.0.0.1');await once(s,'listening');const n=s.address().port;await new Promise(r=>s.close(r));return n;}
async function heapProbe(port){
 const list=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json(),target=list.find(x=>x.webSocketDebuggerUrl&&x.id.includes('bench'))||list.find(x=>x.webSocketDebuggerUrl);
 assert.ok(target,'Missing inspector target '+JSON.stringify(list));const ws=new WebSocket(target.webSocketDebuggerUrl);await once(ws,'open');
 let id=0,busy=false,active=true,samples=0,usedBytes=0,allocatedBytes=0,backingBytes=0,usedPlusBacking=0;
 ws.addEventListener('message',e=>{const msg=JSON.parse(e.data);if(!msg.id)return;busy=false;if(msg.result?.usedSize!=null){const r=msg.result;samples++;usedBytes=Math.max(usedBytes,r.usedSize);allocatedBytes=Math.max(allocatedBytes,r.totalSize);backingBytes=Math.max(backingBytes,r.backingStorageSize??0);usedPlusBacking=Math.max(usedPlusBacking,r.usedSize+(r.backingStorageSize??0));}});
 const sample=()=>{if(active&&!busy){busy=true;ws.send(JSON.stringify({id:++id,method:'Runtime.getHeapUsage'}));}};sample();const timer=setInterval(sample,20);
 return async()=>{sample();for(let i=0;i<50&&busy;i++)await delay(5);active=false;clearInterval(timer);ws.close();return {target:target.id,samples,usedBytes,allocatedBytes,backingBytes,usedPlusBacking};};
}
const counters=pid=>JSON.parse(execFileSync('python',['scripts/qa/helpers/worker-process-counters.py',String(pid)],{encoding:'utf8',windowsHide:true}));
await build({entryPoints:['tests/fixtures/compact-scale-worker.js'],bundle:true,format:'esm',platform:'node',external:['cloudflare:workers'],outfile:join(dir,'worker.mjs'),logLevel:'silent'});
host.listen(0,'127.0.0.1');await once(host,'listening');const hostPort=host.address().port;
const v2=Object.fromEntries(Object.entries(d.base.legacy.tables).map(([k,rows])=>[k,{rows:rows.length,rowBytes:rows.reduce((n,r)=>n+Buffer.byteLength(JSON.stringify(r)),0)}]));
report.fixture={tables:v2,rowsBytes:Object.values(v2).reduce((n,r)=>n+r.rowBytes,0),operationsMix:'Evenly spread across 41 active wallets; 50% of slot rounds use a separate legacy round read; simulated daily delta is 800 spins and 200 duel actions.'};save();
try{for(const [name,cut] of [['cold',d.base],['daily',d.day],['quiet',d.quiet]]){
 current=cut;const expected=compactSnapshot(cut.legacy,{visits:cut.visits}),http=await port(),ins=await port(),origin='http://127.0.0.1:'+http;
 const cfg=`using W = import "/workerd/workerd.capnp"; const config :W.Config = ( ${traceGC?'v8Flags=["--trace-gc-nvp"],':''} services = [
 (name="bench",worker=(compatibilityDate="2026-07-30",compatibilityFlags=["nodejs_compat"],modules=[(name="worker.mjs",esModule=embed "worker.mjs")],bindings=[(name="BENCH",durableObjectNamespace="Bench")],durableObjectNamespaces=[(className="Bench",uniqueKey="isolated-scale-only",enableSql=true)],durableObjectStorage=(localDisk="disk"),globalOutbound="source")),
 (name="disk",disk=(path="storage",writable=true)),(name="source",external=(address="127.0.0.1:${hostPort}",http=()))],sockets=[(name="http",address="127.0.0.1:${http}",http=(),service="bench")]);`;
 writeFileSync(join(dir,'config.capnp'),cfg);const logfile=join(dir,name+'.log'),fd=openSync(logfile,'w'),child=spawn(exe,['serve','config.capnp','--inspector-addr','127.0.0.1:'+ins],{cwd:dir,stdio:['ignore',fd,fd],windowsHide:true});closeSync(fd);
 let stopHeap;
 try{
  let ready=false;for(let i=0;i<120;i++){if(child.exitCode!=null)throw Error(readFileSync(logfile,'utf8').slice(-800));try{if((await fetch(origin+'/ready')).ok){ready=true;break;}}catch{}await delay(100);}assert.ok(ready,'Worker was not ready');
  if(name==='daily')assert.equal((await fetch(origin+'/visits',{method:'POST',body:JSON.stringify(cut.visits)})).status,200);
  stopHeap=await heapProbe(ins);calls=sourceBytes=0;
  const b=counters(child.pid),start=performance.now();const response=await fetch(origin+'/run?at='+Date.parse(cut.readTime),{signal:AbortSignal.timeout(14*60000)});
  const out=await response.text(),wallMs=performance.now()-start,a=counters(child.pid),heap=await stopHeap();stopHeap=null;
  const record={name,revision:cut.revision,delta:name==='cold'?cut.revision:name==='daily'?1000:0,wallMs:Math.round(wallMs),processCpuMs:Math.round(a.cpuMs-b.cpuMs),baselineWorkingSet:b.workingSet,peakWorkingSet:a.peakWorkingSet,heap,sourceRequests:calls,sourceResponseBytes:sourceBytes,status:response.status};
  if(traceGC){
   const matches=[...readFileSync(logfile,'utf8').matchAll(/"start_object_size":(\d+)|\btotal_size_before=(\d+)/g)];
   record.gc={events:matches.length,maxHeapBeforeGC:matches.reduce((m,v)=>Math.max(m,Number(v[1]??v[2])),0)};
   assert.ok(record.gc.events>0,'Runtime supplied no GC heap counters');
  }
  report.phases.push(record);save();assert.equal(response.status,200,out.slice(0,300)+' '+readFileSync(logfile,'utf8').slice(-600));
  Object.assign(record,JSON.parse(out));assert.equal(record.result.revision,cut.revision);
  const archive=await (await fetch(origin+'/archive')).json();record.archiveBytes=Buffer.byteLength(JSON.stringify(archive));
  const key=new Sealer('c'.repeat(64));assert.ok(isDeepStrictEqual(openCompact(archive,key,'test'),expected),'Stored snapshot differs from independent projection');assert.equal(record.copies,name==='cold'?1:2);
  const file=join(dir,name+'-restored.sqlite');restoreCompact(archive,key,identity,file,new Map(expected.players.map(p=>[p.guild+'/'+p.user,p.sinceDeparture])));
  const sql=new DatabaseSync(file,{readOnly:true});try{assert.equal(sql.prepare('SELECT count(*) n FROM wallets').get().n,41);for(const p of expected.players){const w=JSON.parse(sql.prepare('SELECT value FROM wallets WHERE guild=? AND user=?').get(p.guild,p.user).value);for(const k of ['balance','scores','duel','checkin'])assert.deepEqual(w[k],p[k]);}}finally{sql.close();}
  record.restoreVerified=true;record.retained={spins:expected.players.reduce((a,p)=>a+p.spins.length,0),completed:expected.players.reduce((a,p)=>a+p.duel.records.filter(r=>r.status!=='playing').length,0),active:expected.players.filter(p=>p.duel.active).length,visits:expected.players.reduce((a,p)=>a+p.visits.length,0),duelReceipts:expected.players.reduce((a,p)=>a+p.duelReceipts.length,0)};
  assert.ok(heap.samples>0);save();console.log(name,JSON.stringify(record));
 }finally{if(stopHeap)await stopHeap();const end=child.exitCode==null?once(child,'exit'):null;child.kill();if(end)await end;}
}}finally{host.closeAllConnections();host.close();save();}
