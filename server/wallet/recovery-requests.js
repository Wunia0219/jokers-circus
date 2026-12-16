import {recoveryEpoch} from '../../src/platform/recovery-request.js';
import {batchGrantTime,discordRequestTime,problem} from './wallet-common.js';

// Existing retained receipts are checked before this guard. Recovery never
// upgrades an unknown old ID to a newly accepted operation.
export function freshAfterRestore(meta,kind,id,{day,requestedDay,claimedDay}={}){
  if(!recoveryEpoch(meta.walletEpoch))return;
  if(kind==='ensure')return;
  if(kind==='checkin'){
    if(requestedDay===day&&claimedDay!==day)return;
  }else if(['spin','duel'].includes(kind)){
    if(typeof id==='string'&&id.startsWith(meta.walletEpoch+'-')&&/^[a-f0-9-]{36}$/i.test(id.slice(meta.walletEpoch.length+1)))return;
  }else if(['grant','reversal','reset'].includes(kind)){
    const time=discordRequestTime(id)??(kind==='grant'?batchGrantTime(id):null);
    if(time!==null&&Number.isSafeInteger(meta.recoveredAt)&&time>meta.recoveredAt)return;
  }
  throw problem(409,'此筆請求不在還原後可執行的範圍。','OLD_WALLET_REQUEST');
}
