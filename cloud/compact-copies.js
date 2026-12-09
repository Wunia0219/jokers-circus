import {isDeepStrictEqual} from 'node:util';
import {advanceCompact,firestoreCompactSource} from './compact-daily.js';
import {sealCompact,openCompact} from './compact-archive.js';
import {retention} from './compact-snapshot.js';

const DAY=86400000;
// Independent namespace: staged copies can never mark the production backup
// healthy or replace a legacy handoff/rollback archive.
export class CompactCopies {
  constructor(storage,state,sealer,identity){
    Object.assign(this,{storage,state,sealer,identity});this.sql=storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS compact_backup_parts(generation TEXT,part INTEGER,payload TEXT NOT NULL,PRIMARY KEY(generation,part))');
  }
  generations(){return this.state.get('compact:retained')||[];}
  manifest(g){if(!this.generations().includes(g))throw Error('Compact generation unavailable');return this.state.get('compact:manifest:'+g);}
  page(g,start,limit){return [...this.sql.exec('SELECT payload FROM compact_backup_parts WHERE generation=? AND part>=? ORDER BY part LIMIT ?',g,start,limit)].map(r=>r.payload);}
  latest(){
    const generation=this.generations()[0];if(!generation)return null;
    return this.readGeneration(generation);
  }
  readGeneration(generation){
    const manifest=this.state.get('compact:manifest:'+generation);
    const chunks=[...this.sql.exec('SELECT payload FROM compact_backup_parts WHERE generation=? ORDER BY part',generation)].map(r=>r.payload);
    return openCompact({manifest,chunks},this.sealer,this.identity.environment);
  }
  publish(snapshot){
    if(snapshot.environment!==this.identity.environment||!isDeepStrictEqual(snapshot.source,this.identity))throw Error('Compact source mismatch');
    const a=sealCompact(snapshot,this.sealer),g=a.manifest.generation;
    this.storage.transactionSync(()=>{
      const previous=this.generations(),last=this.state.get('compact:manifest:'+previous[0])?.header;
      if(last&&(!isDeepStrictEqual(last.source,snapshot.source)||last.upstreamImportFingerprint!==snapshot.upstreamImportFingerprint||snapshot.asOf<=last.asOf||snapshot.revision<last.revision))throw Error('Older or unrelated compact copy');
      a.chunks.forEach((chunk,i)=>this.sql.exec('INSERT INTO compact_backup_parts VALUES(?,?,?)',g,i,chunk));
      this.state.set('compact:manifest:'+g,a.manifest);
      if(!isDeepStrictEqual(this.readGeneration(g),snapshot))throw Error('Stored compact copy failed verification');
      const keep=[g,...previous];this.state.set('compact:retained',keep.slice(0,retention.copies));
      for(const old of keep.slice(retention.copies)){this.sql.exec('DELETE FROM compact_backup_parts WHERE generation=?',old);this.state.delete('compact:manifest:'+old);}
      this.state.delete('compact:retry');
    });
    return {revision:snapshot.revision,asOf:snapshot.asOf,parts:a.manifest.parts,bytes:a.manifest.bytes};
  }
  async daily(source,clock=Date.now){
    const now=clock(),last=this.state.get('compact:manifest:'+this.generations()[0])?.header;
    if(last&&now-last.asOf<DAY)return {due:false};
    const retry=this.state.get('compact:retry');if(retry?.next>now)return {retryAt:retry.next};
    try{
      // An audited migrated baseline can be installed with publish(). Fresh
      // isolated databases may also start at revision zero.
      const cut=await source.cut(),baseline=this.latest()??{format:3,environment:cut.environment,revision:0,asOf:0,
        source:this.identity,upstreamImportFingerprint:cut.upstreamImportFingerprint,players:[],resets:[]};
      const visits=this.state.entries('compact-visits:').flatMap(([,list])=>list);
      const snapshot=await advanceCompact(baseline,{cut:async()=>cut,changes:source.changes.bind(source),wallets:source.wallets.bind(source)},visits);
      return this.publish(snapshot);
    }catch(error){const attempts=Math.min(16,(retry?.attempts||0)+1);this.state.set('compact:retry',{attempts,next:now+Math.min(1800000,60000*2**(attempts-1))});throw error;}
  }
}
export const compactSourceFor=firestoreCompactSource;
