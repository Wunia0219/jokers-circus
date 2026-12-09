// Publish only the immutable delta required by the seeded synthetic baseline.
// No existing game namespace is ever written. Every insertion is create-only.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {GoogleAccessToken,encodeValue} from '../../cloud/firestore-rest.js';
import {scaleData} from '../../tests/helpers/compact-scale-data.js';
import {digest} from '../../cloud/snapshot.js';
const project='slot-game-203db',namespace='compact-firestore-scale-20261208-test',base='https://firestore.us.rep.googleapis.com/v1/projects/'+project+'/databases/(default)/documents',root='projects/'+project+'/databases/(default)/documents/circus_wallet_v1/'+namespace;
const journal='backups/arcade-test/compact-shadow-20261208/synthetic-source-created.json';
const action=process.argv[2];assert.ok(['create','cleanup'].includes(action));
const cred=JSON.parse(JSON.parse(readFileSync('data/backup-keys/cloud-worker-secrets.json')).GOOGLE_SERVICE_ACCOUNT_JSON);
assert.equal(cred.project_id,project);const token=await new GoogleAccessToken(cred).get();
async function commit(writes){
 const res=await fetch(base+':commit',{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({writes})});
 if(!res.ok)throw Error('Synthetic namespace commit '+res.status+' '+(await res.json()).error?.status);return res.json();
}
if(action==='create'){
 assert.ok(!existsSync(journal),'Fixture already exists');const d=scaleData(),rows=new Map();
 const add=(path,fields)=>{assert.ok(!rows.has(path));rows.set(path,fields);};
 add('',{purpose:'compact-backup-scale-test',baseline:58003});
 for(const w of d.day.roster)add('/wallets/'+w.guild+'_'+w.user,{json:JSON.stringify(w)});
 for(const e of d.day.legacy.tables.ledger.slice(d.base.revision)){
  const src=d.entries.get(String(e.id));add('/ledger/'+e.id,src);
  const id=digest(e.guild+'\0'+src.operationKey),op=d.receipts.get(id);add('/operations/'+id,op);
  if(e.kind==='spin'&&src.roundStorage!=='operation-v1'){const rid=JSON.parse(op.json).result.round.id;add('/wallets/'+e.guild+'_'+e.user+'/rounds/'+rid,d.legacyRounds.get(rid));}
 }
 add('/meta/state',{json:JSON.stringify({version:2,environment:'test',status:'ready',nextId:d.day.revision,importFingerprint:'scale'})});
 const records=[...rows];assert.equal(records.length,2443);
 const created=[];writeFileSync(journal,JSON.stringify(created),{flag:'wx',mode:0o600});
 for(let i=0;i<records.length;i+=50){
  const batch=records.slice(i,i+50),v=await commit(batch.map(([path,data])=>({update:{name:root+path,fields:Object.fromEntries(Object.entries(data).map(([k,x])=>[k,encodeValue(x)]))},currentDocument:{exists:false}})));
  created.push(...batch.map(([path],j)=>({path,at:v.writeResults[j].updateTime})));writeFileSync(journal,JSON.stringify(created));
 }
 console.log(JSON.stringify({project,namespace,created:created.length,baseline:d.base.revision,revision:d.day.revision}));
}else{
 const created=JSON.parse(readFileSync(journal));assert.ok(created.length<=2443);
 // Only remove this run's named, unchanged fixture documents.
 assert.ok(created.every(r=>(r.path===''||/^\/(?:wallets\/[0-9_]+(?:\/rounds\/[\w-]+)?|operations\/[a-f0-9]{64}|ledger\/\d+|meta\/state)$/.test(r.path))&&typeof r.at==='string'));
 const matched=created.length;
 while(created.length){const rows=created.slice(-50);await commit(rows.map(r=>({delete:root+r.path,currentDocument:{updateTime:r.at}})));created.splice(-rows.length);writeFileSync(journal,JSON.stringify(created));}
 console.log(JSON.stringify({namespace,removedUnchanged:matched}));
}
