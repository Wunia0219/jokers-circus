import {schema,restoreRows} from '../../cloud/compact-restore-rows.js';
import {DatabaseSync} from 'node:sqlite';
import {openSync,closeSync,linkSync,unlinkSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {openCompact,sealCompact} from '../../cloud/compact-archive.js';
import {retention} from '../../cloud/compact-snapshot.js';
import {resetResult} from '../wallet/wallet-admin.js';

// Local encrypted backup repository. Only validated generations enter rotation.
export function openCompactRepository(path,sealer,environment){
  const db=new DatabaseSync(path);
  db.exec('CREATE TABLE IF NOT EXISTS copies(id INTEGER PRIMARY KEY, data TEXT NOT NULL)');
  return {close:()=>db.close(),latest:()=>{const r=db.prepare('SELECT data FROM copies ORDER BY id DESC LIMIT 1').get();return r?JSON.parse(r.data):null;},
    publish(snapshot){
      const archive=sealCompact(snapshot,sealer);
      db.exec('BEGIN IMMEDIATE');
      try{
        const row=db.prepare('SELECT data FROM copies ORDER BY id DESC LIMIT 1').get();
        if(row){
          const prior=openCompact(JSON.parse(row.data),sealer,environment);
          if(!isDeepStrictEqual(prior.source,snapshot.source)||prior.upstreamImportFingerprint!==snapshot.upstreamImportFingerprint||snapshot.asOf<prior.asOf||snapshot.revision<prior.revision)throw Error('Incompatible backup baseline');
          if(snapshot.asOf===prior.asOf){
            if(!isDeepStrictEqual(prior,snapshot))throw Error('Conflicting snapshot at same cut');
            db.exec('COMMIT');return JSON.parse(row.data);
          }
        }
        const inserted=db.prepare('INSERT INTO copies(data) VALUES(?)').run(JSON.stringify(archive));
        const saved=JSON.parse(db.prepare('SELECT data FROM copies WHERE id=?').get(inserted.lastInsertRowid).data);
        if(!isDeepStrictEqual(openCompact(saved,sealer,environment),snapshot))throw Error('Stored compact copy failed verification');
        db.prepare('DELETE FROM copies WHERE id NOT IN (SELECT id FROM copies ORDER BY id DESC LIMIT ?)').run(retention.copies);
        db.exec('COMMIT');return archive;
      }catch(e){db.exec('ROLLBACK');throw e;}
    }};
}

// A newly created isolation database; never overlays the live writer or revives
// a pre-departure wallet. The caller supplies independently checked wallet lifetimes.
export function restoreCompact(archive,sealer,identity,target,lifetimes){
  if(!(lifetimes instanceof Map))throw Error('Current wallet lifetimes required');
  const s=openCompact(archive,sealer,identity?.environment);
  if(!isDeepStrictEqual(s.source,identity))throw Error('Unexpected recovery source');
  const tmp=target+'.partial-'+randomUUID();
  closeSync(openSync(tmp,'wx',0o600));
  try{
    const db=new DatabaseSync(tmp);
    try{
      db.exec('PRAGMA foreign_keys=ON; BEGIN;'+schema);
      restoreRows(db,s,lifetimes);
      db.exec('COMMIT');
      if(db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok'||db.prepare('PRAGMA foreign_key_check').all().length)throw Error('Restored database invalid');
    }finally{db.close();}
    linkSync(tmp,target);
  }finally{unlinkSync(tmp);}
}

// A recovered historical request may only look up an existing receipt.
// Unknown keys never enter the normal new-transaction path.
export function recoveredReceipt(db,guild,key,fingerprint){
  const row=db.prepare('SELECT fingerprint,result FROM receipts WHERE guild=? AND key=?').get(guild,key);
  if(row){if(row.fingerprint!==fingerprint)throw Error('Request conflict');return JSON.parse(row.result);}
  const report=db.prepare('SELECT value FROM resets WHERE guild=? AND key=?').get(guild,key);
  if(report){const r=JSON.parse(report.value);if(r.fingerprint!==fingerprint)throw Error('Request conflict');return resetResult(r.actor,r.requestId,r.time,r.entries);}
  throw Error('Historical request unavailable');
}
export function reversibleGrant(db,guild,user,entryId){
  const row=db.prepare('SELECT value FROM wallets WHERE guild=? AND user=?').get(guild,user);
  const grant=row&&JSON.parse(row.value).grants.find(g=>g.entryId===entryId);
  if(!grant||grant.reversed)throw Error('Grant missing or already reversed');
  return grant;
}
