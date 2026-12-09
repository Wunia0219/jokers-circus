import assert from 'node:assert/strict';
import {isDeepStrictEqual,parseEnv} from 'node:util';
import {readFileSync as read,writeFileSync as write,mkdirSync,mkdtempSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as wait} from 'node:timers/promises';
import {Sealer,CloudState} from '../../cloud/storage.js';
import {SnapshotVault,digest} from '../../cloud/snapshot.js';
import {compactSnapshot} from '../../cloud/compact-snapshot.js';
import {sealCompact,openCompact} from '../../cloud/compact-archive.js';
import {FirestoreRest} from '../../cloud/firestore-rest.js';
import {FirestoreWalletCore} from '../../server/firestore/wallet-core.js';
import {firestoreCompactSource} from '../../cloud/compact-daily.js';
import {restoreCompact} from '../../server/recovery/compact.js';
import {decodeCloudArchive} from '../../server/recovery/cloud-handoff.js';
import {scaleData,identity as demo} from '../../tests/helpers/compact-scale-data.js';

const [lane,action]=process.argv.slice(2);assert.ok(['live','scale','probe','network'].includes(lane)&&['start','verify','fault','fallback','status'].includes(action));
const origin='https://jokers-circus-compact-shadow-test.nini900219.workers.dev',base='backups/arcade-test/compact-shadow-20261208';
const secrets=JSON.parse(read('data/backup-keys/compact-shadow-test.json')),key=new Sealer(secrets.ARCHIVE_KEY);
const identity=lane==='network'?{projectId:'slot-game-203db',namespace:'compact-firestore-scale-20261208-test',environment:'test'}:lane!=='live'?demo:{projectId:'slot-game-203db',namespace:'jokers-circus-arcade-test',environment:'test'};
async function api(path,data){
 const r=await fetch(origin+'/'+lane+'/'+path,{method:data===undefined?'GET':'POST',redirect:'error',signal:AbortSignal.timeout(90000),
  headers:{Authorization:'Bearer '+secrets.SHADOW_TOKEN,'Content-Type':'application/json'},...(data===undefined?{}:{body:JSON.stringify(data)})});
 if(!r.ok)throw Error('Cloud shadow '+lane+'/'+path.split('?')[0]+' returned '+r.status);return r.json();
}
const safely=(p,v)=>write(p,JSON.stringify(v),{flag:'wx',mode:0o600});
if(action==='status'){console.log(JSON.stringify(await api('status')));process.exit();}
mkdirSync(base,{recursive:true});const work=mkdtempSync(join(base,lane+'-'+action+'-'));
let d,old,expected,ref;
async function source(){
 if(lane!=='live'){
  d=scaleData();if(lane==='network')for(const cut of [d.base,d.day,d.quiet])cut.legacy.source=identity;
  if(action==='start'){
   // Use the V2 writer, including encryption, then read back and audit its data.
   const db=new DatabaseSync(':memory:');
   try{const storage={sql:{exec:(q,...args)=>db.prepare(q).all(...args)},transactionSync:f=>f()};
    const vault=new SnapshotVault(storage,new CloudState(storage),key);vault.save('baseline',d.base.legacy);old=vault.load('baseline');
   }finally{db.close();}
  }else old=d.base.legacy;
 }else{
  const wrapped=JSON.parse(read(join(base,'verified-source.json')));assert.deepEqual(Object.fromEntries(Object.keys(identity).map(k=>[k,wrapped.source[k]])),identity);
  old=decodeCloudArchive(wrapped.archive,read('data/backup-keys/arcade-test-archive.key','utf8').trim(),'test');
 }
 expected=compactSnapshot(old,{identity});
}
if(action==='start'){
 await source();const s=await api('status');checkFresh(s);
 const input=sealCompact(expected,key);safely(join(work,'seed.json'),input);
 for(let i=0;i<input.chunks.length;i+=4)await api('stage',{generation:input.manifest.generation,start:i,chunks:input.chunks.slice(i,i+4)});
 await api('seed',input.manifest);
 if(lane!=='live'){
  const id=d.day.legacy.upstreamImportFingerprint,cuts=[d.day,d.quiet].map(c=>({revision:c.revision,readTime:c.readTime,source:identity,environment:'test',upstreamImportFingerprint:id}));
  if(lane!=='network')await api('fixture',{key:'cuts',rows:cuts});
  const delta=d.day.legacy.tables.ledger.slice(d.base.revision).map(e=>{
   const stored=d.entries.get(String(e.id)),k=stored.operationKey,op=JSON.parse(d.receipts.get(digest(e.guild+'\0'+k)).json);return {entry:e,key:k,op:{key:k,fingerprint:op.fingerprint,result:op.result}};
  });
  for(const [name,rows,stride] of [['changes',delta,40],['wallets',d.day.roster,2],['visits',d.day.visits,80]]){
   if(lane==='network'&&name!=='visits')continue;
   for(let i=0;i<rows.length;i+=stride)await api('fixture',{key:name+':'+String(i).padStart(4,'0'),rows:rows.slice(i,i+stride)});
  }
 }
 await api('arm',{});console.log(JSON.stringify({lane,armed:true,seedRevision:expected.revision,parts:input.manifest.parts}));
}else if(action==='fault'){
 await api('fault',{});const s=await api('status');assert.equal(s.mode,'failed');assert.equal(s.alert?.drill,true);safely(join(work,'status.json'),s);console.log(JSON.stringify({lane,faultRejected:true,alert:s.alert,copies:s.generations.length}));assert.equal(s.alert.status,'sent');
}else{
 let s=await api('status');
 if(action==='verify'){for(let i=0;i<32&&s.mode==='armed';i++){await wait(5000);s=await api('status');}assert.equal(s.successes,2);assert.equal(s.generations.length,2);}
 let gens=s.generations;
 if(action==='fallback'){
  const fallback=s.mode==='paused'?await api('selected',{}):await api('fallback',{});
  const selected=await api('selected',{});assert.equal(selected.generation,gens[1].generation);
  assert.equal(fallback.selected||fallback.generation,selected.generation);gens=[gens[1]];
 }
 await source();if(lane==='live'){
  const e=parseEnv(read('.env.arcade-test.local','utf8')),c=JSON.parse(existsSync(e.GOOGLE_APPLICATION_CREDENTIALS)?read(e.GOOGLE_APPLICATION_CREDENTIALS):JSON.parse(read('data/backup-keys/cloud-worker-secrets.json')).GOOGLE_SERVICE_ACCOUNT_JSON);
  assert.equal(c.project_id,identity.projectId);
  const db=new FirestoreRest({...identity,credentials:c,endpoint:'https://firestore.us.rep.googleapis.com',readOnly:true});
  ref=firestoreCompactSource(new FirestoreWalletCore({...identity,schemaVersion:2},{db,guildIds:['760012177326997544'],quota:{reserve(){},observe(){}}}));
 }
 const checks=[];
 for(const meta of gens){
  const query='?generation='+meta.generation,m=await api('manifest'+query),chunks=[];
  for(let i=0;i<m.parts;i+=4)chunks.push(...await api('page'+query+'&start='+i));
  const a={manifest:m,chunks},p=openCompact(a,key,'test');assert.deepEqual(p.source,identity);
  let roster;
  if(lane!=='live'){
   const cut=Date.parse(d.day.readTime)===p.asOf?d.day:d.quiet;const truth=compactSnapshot(cut.legacy,{visits:cut.visits});
   if(lane==='network'){assert.equal(p.revision,cut.revision);assert.ok(p.asOf>=Date.parse(cut.readTime));truth.asOf=p.asOf;}
   assert.ok(isDeepStrictEqual(p,truth),'Synthetic projection mismatch');roster=cut.roster;
  }else{
   const cut=await ref.cut();assert.equal(cut.revision,p.revision,'Independent current source advanced; use a matching historical cut');
   roster=[];for await(const w of ref.wallets(cut))roster.push(w);
   if(expected.revision===p.revision)assert.ok(isDeepStrictEqual({...expected,asOf:p.asOf},p),'Original verified archive differs');
  }
  const by=new Map(roster.map(w=>[w.guild+'/'+w.user,w]));assert.equal(by.size,p.players.length);
  const dbpath=join(work,meta.generation+'.sqlite');restoreCompact(a,key,identity,dbpath,new Map(roster.map(w=>[w.guild+'/'+w.user,w.sinceDeparture||0])));
  const db=new DatabaseSync(dbpath,{readOnly:true});try{
   const rows=db.prepare('SELECT value FROM wallets').all();assert.equal(rows.length,by.size);
   for(const row of rows){const w=JSON.parse(row.value),src=by.get(w.guild+'/'+w.user);assert.equal(w.balance,src.balance);assert.equal(w.checkin?.day??null,src.claimedDay??null);}
   assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  }finally{db.close();}
  checks.push({generation:meta.generation,revision:p.revision,wallets:by.size,parts:m.parts,bytes:m.bytes,restored:true});
 }
 const report={lane,action,checks,status:await api('status')};safely(join(work,'report.json'),report);console.log(JSON.stringify(report));
}
function checkFresh(s){assert.equal(s.mode,'empty','Shadow baseline already installed; inspect status before changing it');}
