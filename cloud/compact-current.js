import {checkCompact} from './compact-archive.js';

// The score projection is owned by the same DO as the game. Capture it
// synchronously at the Firestore ledger revision before awaiting roster pages.
export function scoresAt(board,cut){
  const state=board?.state();
  if(!state?.seeded||state.source!==board.source||state.cursor!==cut.revision||(Object.hasOwn(cut,'walletEpoch')&&state.source!==JSON.stringify([cut.source.namespace,cut.walletEpoch,cut.upstreamImportFingerprint])))
    throw Error('Leaderboard has not reached the selected wallet revision');
  return {cycles:[...board.sql.exec('SELECT guild,reset_id AS id,reset_time AS time FROM leaderboard_cycles ORDER BY guild')],rows:[...board.sql.exec('SELECT guild,user,all_slot AS slot,all_duel AS duel,cycle_slot AS cycleSlot,cycle_duel AS cycleDuel FROM leaderboard_scores')]};
}
export async function currentCompact(source,readScores){
  const cut=await source.cut(),asOf=Date.parse(cut.readTime),players=[];
  const {rows,cycles=[]}=readScores(cut),scores=new Map(rows.map(({guild,user,...s})=>[guild+'/'+user,s]));
  if(rows.length!==scores.size)throw Error('Duplicate leaderboard owner');
  for await(const w of source.wallets(cut)){
    const id=w.guild+'/'+w.user,s=scores.get(id);if(!s)throw Error('Missing leaderboard owner');
    scores.delete(id);
    const d=w.duel??{records:[],active:null,unlocks:{}};
    const records=d.records.filter(r=>r.status==='playing');
    if(records.length!==(d.active?1:0)||records.some(r=>r.id!==d.active?.id))throw Error('Invalid active challenge');
    players.push({guild:w.guild,user:w.user,balance:w.balance,last_spin:w.last_spin,milestone:Number(w.milestone),sinceDeparture:w.sinceDeparture??0,
      scores:s,checkin:w.claimedDay?{day:w.claimedDay,cycleDay:w.checkin?.cycleDay??0}:null,
      duel:{records,active:d.active,unlocks:d.unlocks},duelReceipts:[],spins:[],grants:[],reversals:[],visits:[]});
  }
  if(scores.size)throw Error('Unmatched leaderboard owner');
  return checkCompact({format:3,environment:cut.environment,source:cut.source,revision:cut.revision,asOf,
    ...(Object.hasOwn(cut,'walletEpoch')?{sourceEpoch:cut.walletEpoch}:{}),historyStart:cut.revision,historyStartedAt:asOf,recordCounters:cut.recordCounters??{},cycles,upstreamImportFingerprint:cut.upstreamImportFingerprint,players,resets:[]});
}
