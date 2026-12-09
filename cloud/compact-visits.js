import {retention,validateVisit} from './compact-snapshot.js';
export const visitKey=(guild,user)=>'compact-visits:'+guild+':'+user;

// Called in the same Durable Object transaction that finishes the visit.
// Old in-flight visits lack the entry counters and are deliberately not backfilled.
export function rememberVisit(state,visit,end,ended){
  const start=visit.start;
  if(!Number.isSafeInteger(visit.started)||!Number.isSafeInteger(start.checkinTotal)||!Number.isSafeInteger(end.checkinTotal))return;
  const checkin=end.checkinTotal-start.checkinTotal,slotRounds=end.rounds-start.rounds,slotNet=end.net-start.net,duelNet=end.duel?.net||0;
  if(!slotRounds&&!checkin&&!end.duelActions&&!end.duel?.entries&&!end.duel?.clears)return;
  const v={guild:visit.guild,user:visit.user,started:visit.started,ended:Date.parse(ended),from:start.revision,through:end.revision,
    opening:start.balance,closing:end.balance,slotRounds,slotNet,duelNet,checkin,other:end.balance-start.balance-slotNet-duelNet-checkin};
  validateVisit(v);
  const key=visitKey(v.guild,v.user),previous=state.get(key)||[];
  if(previous.some(p=>p.from===v.from&&p.through===v.through))return;
  state.set(key,[...previous,v].slice(-retention.visit));
}
