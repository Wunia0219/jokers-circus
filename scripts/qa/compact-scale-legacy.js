// Build the old manifest with its original segmenter and encryption. Append
// boundaries are retained, without rewriting the growing manifest for each batch.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {scaleData} from '../../tests/helpers/compact-scale-data.js';
import {SnapshotVault} from '../../cloud/snapshot.js';
import {CloudState,Sealer} from '../../cloud/storage.js';
import {writeFileSync,mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';

const d=scaleData(),{tables,...header}=d.base.legacy;
const db=new DatabaseSync(':memory:');
try{
 const storage={sql:{exec:(q,...args)=>db.prepare(q).all(...args)},transactionSync:f=>f()};
 const vault=new SnapshotVault(storage,new CloudState(storage),new Sealer('c'.repeat(64)));
 const segments=[],opByKey=new Map(tables.operations.map(o=>[o.key,o])),rounds=new Map(tables.rounds.map(r=>[r.id,r]));
 const add=t=>segments.push(...vault.segments(t));
 add({settings:tables.settings});
 for(let i=0;i<tables.ledger.length;i+=20){
  const ledger=tables.ledger.slice(i,i+20),operations=[],selected=[];
  for(const e of ledger){const k=d.entries.get(String(e.id)).operationKey;if(!k)continue;
   const op=opByKey.get(k);assert.ok(op);operations.push(op);opByKey.delete(k);
   if(e.kind==='spin'){const id=JSON.parse(op.result).round.id;selected.push(rounds.get(id));rounds.delete(id);}
  }
  add({ledger,operations,rounds:selected});
 }
 assert.equal(opByKey.size,0);assert.equal(rounds.size,0);
 for(const k of ['wallets','highlight_events','highlight_boards'])for(let i=0;i<tables[k].length;i+=20)add({[k]:tables[k].slice(i,i+20)});
 function measure(parts,g){
  const m=vault.commit(g,header,parts);
  // Each encrypted chunk is base64; count its JSON quotes and separating comma.
  let bytes=Buffer.byteLength(JSON.stringify({manifest:m,chunks:[]}));
  for(let i=0;i<parts.length;i++)bytes+=Buffer.byteLength(JSON.stringify(vault.part(g,i,m)))+Number(i>0);
  return {parts:m.parts,bytes:m.bytes,archiveBytes:bytes};
 }
 const report={revision:header.revision,rows:Object.fromEntries(Object.entries(tables).map(([k,v])=>[k,v.length])),
  groupsOf20:measure(segments,'batch20'),singlePack:measure(vault.segments(tables),'packed')};
 mkdirSync('test-results/compact-scale',{recursive:true});const file=join(mkdtempSync('test-results/compact-scale/legacy-'),'report.json');
 writeFileSync(file,JSON.stringify(report,null,2));console.log(file,report);
}finally{db.close();}
