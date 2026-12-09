import {schema,restoreRows} from './compact-restore-rows.js';
import {currentCompact,scoresAt} from './compact-current.js';
import {advanceCompact} from './compact-daily.js';
import {isDeepStrictEqual} from 'node:util';
import {BACKUP_LIMIT_BYTES,BACKUP_MAX_PARTS} from './snapshot.js';

export function primaryStatus(state){
  const g=state.get('compact:retained')?.[0],m=state.get('compact:manifest:'+g);
  if(!m||m.format!==3)throw Error('Compact backup unavailable');
  return {format:3,generation:g,historyStart:m.header.historyStart,bytes:m.bytes,parts:m.parts,limitBytes:BACKUP_LIMIT_BYTES,limitParts:BACKUP_MAX_PARTS};
}
async function capture(rt){
  const source=rt.compactSource,cut=await source.cut(),board=rt.leaderboard;
  if(!board)throw Error('No leaderboard projection');
  if(board.board.state().cursor<cut.revision){board.target=Math.max(board.target,cut.revision);await board.work();}
  return currentCompact({...source,cut:async()=>cut},c=>scoresAt(board.board,c));
}
export async function compactStep(project,rt,start=false){
  const {state}=project,c=rt.copies,enabled=state.get('compact:primary');
  if(start&&enabled)return {complete:true,...primaryStatus(state)};
  if(!enabled&&!start)throw Error('Compact backup inactive');
  try{
    const s=start?await capture(rt):await advanceCompact(c.latest(),rt.compactSource,state.entries('compact-visits:').flatMap(([,list])=>list));
    let result;
    project.ctx.storage.transactionSync(()=>{
      result=c.publish(s);
      state.set('compact:primary',true);
      state.delete('backup-job');state.delete('backup-retry');
      state.set('backup-status',{ok:true,at:s.asOf,revision:s.revision,readTime:new Date(s.asOf).toISOString()});
    });
    return {complete:true,...result,...primaryStatus(state),wallets:s.players.length};
  }catch(error){
    if(enabled){const attempts=Math.min(16,(state.get('backup-retry')?.attempts||0)+1),at=Date.now();state.set('backup-retry',{attempts,at,nextAttempt:at+Math.min(1800000,60000*2**(attempts-1))});}
    throw error;
  }
}
export async function verifyCurrent(rt){
  const s=rt.copies.latest(),live=await capture(rt);
  if(!s||s.revision!==live.revision||!isDeepStrictEqual(s.source,live.source)||s.upstreamImportFingerprint!==live.upstreamImportFingerprint||s.sourceEpoch!==live.sourceEpoch||!isDeepStrictEqual(s.recordCounters,live.recordCounters)||!isDeepStrictEqual([...s.cycles].sort((a,b)=>a.guild.localeCompare(b.guild)),live.cycles))throw Error('Source moved since backup');
  const core=p=>[p.balance,p.last_spin,p.milestone,p.sinceDeparture,p.scores,p.checkin,p.duel.unlocks,p.duel.active,p.duel.records.filter(r=>r.status==='playing')];
  const walletMap=new Map(s.players.map(p=>[p.guild+'/'+p.user,p]));
  if(live.players.length!==walletMap.size||live.players.some(p=>!walletMap.has(p.guild+'/'+p.user)||!isDeepStrictEqual(core(p),core(walletMap.get(p.guild+'/'+p.user)))))throw Error('Restored wallet mismatch');
  const storage=rt.copies.storage,sql=storage.sql;
  storage.transactionSync(()=>{
    // Static, isolated drill tables. Never write any live game or backup table.
    const names=['metadata','wallets','receipts','resets'];
    const prefix=q=>q.replace(/\b(metadata|wallets|receipts|resets)\b/g,'compact_drill_$1');
    for(const stmt of schema.split(';').filter(Boolean))sql.exec(prefix(stmt));
    restoreRows({prepare:q=>({run:(...args)=>sql.exec(prefix(q),...args)})},s,new Map(live.players.map(p=>[p.guild+'/'+p.user,p.sinceDeparture])));
    const rows=[...sql.exec('SELECT guild,user,value FROM compact_drill_wallets')];
    if(rows.length!==live.players.length||rows.some(r=>!isDeepStrictEqual(core(JSON.parse(r.value)),core(walletMap.get(r.guild+'/'+r.user)))))throw Error('Isolated restore mismatch');
    const receipts=new Map(s.players.flatMap(p=>[...p.spins,...p.duelReceipts,...p.grants.map(g=>g.receipt),...p.reversals.map(r=>r.receipt)].map(o=>[p.guild+'/'+o.key,o])));
    for(const r of sql.exec('SELECT guild,key,fingerprint,result FROM compact_drill_receipts')){
      const id=r.guild+'/'+r.key,o=receipts.get(id);
      if(!o||r.fingerprint!==o.fingerprint||!isDeepStrictEqual(JSON.parse(r.result),o.result))throw Error('Invalid restored receipt');
      receipts.delete(id);
    }
    if(receipts.size)throw Error('Missing restored receipts');
    for(const t of names.reverse())sql.exec('DROP TABLE compact_drill_'+t);
    rt.copies.state.set('compact:drilled',rt.copies.generations()[0]);
  });
  return {verified:true,isolatedRestore:true,revision:s.revision,wallets:walletMap.size};
}
export function purgeLegacy(project,rt){
  const {state}=project,retained=rt.copies.generations();
  if(state.get('mode')!=='active'||!state.get('compact:primary')||retained.length<2||!retained.includes(state.get('compact:drilled'))||state.get('backup-job')||!project.ready())throw Error('Verified compact copies required');
  for(const g of retained)rt.copies.readGeneration(g);
  const sql=project.ctx.storage.sql;
  return project.ctx.storage.transactionSync(()=>{
    for(const table of ['backup_segments','backup_chunks'])sql.exec('DELETE FROM '+table+' WHERE rowid IN (SELECT rowid FROM '+table+' LIMIT 512)');
    const remaining=['backup_segments','backup_chunks'].reduce((n,t)=>n+[...sql.exec('SELECT COUNT(*) AS n FROM '+t)][0].n,0);
    if(!remaining){
      sql.exec("DELETE FROM cloud_state WHERE key GLOB 'backup:*'");state.delete('backup-latest');state.delete('backup-retained');
    }
    return {remaining,complete:!remaining};
  });
}
