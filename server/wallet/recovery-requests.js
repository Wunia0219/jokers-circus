import {recoveryEpoch} from '../../src/platform/recovery-request.js';
import {problem} from './wallet-common.js';

// Existing retained receipts are checked before this guard. Recovery never
// upgrades an unknown old ID to a newly accepted operation.
export function freshAfterRestore(meta,kind,id,{day,requestedDay,claimedDay}={}){
  if(!recoveryEpoch(meta.walletEpoch))return;
  if(kind==='ensure')return;
  if(kind==='checkin'){
    if(requestedDay===day&&claimedDay!==day)return;
  }else if(['spin','duel'].includes(kind)){
    if(typeof id==='string'&&id.startsWith(meta.walletEpoch+'-')&&/^[a-f0-9-]{36}$/i.test(id.slice(meta.walletEpoch.length+1)))return;
  }else if(['grant','reversal','reset'].includes(kind)&&/^\d{17,20}$/.test(id||'')){
    if(Number.isSafeInteger(meta.recoveredAt)&&Number(BigInt(id)>>22n)+1420070400000>meta.recoveredAt)return;
  }
  throw problem(409,'此筆請求不在還原後可執行的範圍。','OLD_WALLET_REQUEST');
}
