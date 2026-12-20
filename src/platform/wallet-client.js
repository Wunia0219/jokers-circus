import {recoveryRequest,recoveryEpoch} from './recovery-request.js';
import {createWalletSync} from './wallet-sync.js';

const recoveryDelays=[1000,2000,4000,8000,15000];
const transientStatus=status=>[408,500,502,503,504,520,521,522,523,524].includes(status);
const interrupted=()=>Object.assign(new Error('網路中斷，請再按 SPIN 確認上一局，不會重複下注。'),{transient:true});

const pendingKey=session=>`kemet-pending:${session.guildId}:${session.userId}${session.walletEpoch?":"+session.walletEpoch:""}`;
function readPending(session,storage){
  try{
    const pending=JSON.parse(storage?.getItem(pendingKey(session))||'null');
    return Number.isInteger(pending?.bet)&&typeof pending?.requestId==='string'&&/^[-a-zA-Z0-9]{16,80}$/.test(pending.requestId)?pending:null;
  }catch{return null;}
}
export function hasPendingSpin(session){
  try{return !!readPending(session,globalThis.sessionStorage);}catch{return false;}
}

export function createWalletClient(session,fetchImpl=fetch,storage=globalThis.sessionStorage,{clock=()=>performance.now(),wait=delay=>new Promise(resolve=>globalThis.setTimeout(resolve,delay))}={}){
  const key=pendingKey(session);
  let pending=readPending(session,storage),nextSpinAt=0,spinPromise=null,statePromise=null,latestState=null;
  const validDelay=value=>Number.isFinite(value)&&value>0&&value<=60000;
  const persist=()=>{try{if(pending)storage?.setItem(key,JSON.stringify(pending));else storage?.removeItem(key);}catch{}};
  async function request(path,body,{deferHistory=false,recover=false}={}){
    let response;
    try{response=await fetchImpl(path,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${session.token}`,'X-Wallet-View':'compact-v1',...(session.walletEpoch?{'X-Wallet-Epoch':session.walletEpoch}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(20000),cache:'no-store'});}
    catch(error){if(error?.status===401)throw error;throw interrupted();}
    let data;
    try{data=await response.json();}
    catch{
      if(response.ok||transientStatus(response.status))throw interrupted();
      throw Object.assign(new Error('服務回應中斷，請稍後重試。'),{status:response.status});
    }
    if(!response.ok){
      const error=new Error(data?.error||'服務暫時無法使用。');error.status=response.status;
      error.transient=transientStatus(response.status)&&!data?.code;
      if(!data)throw error;
      if(['FIRESTORE_BUDGET','SLOT_MAINTENANCE'].includes(data.code))error.code=data.code;
      if(response.status===429&&['SPIN_COOLDOWN','SETTLEMENT_BUSY'].includes(data.code)&&validDelay(data.retryAfterMs))Object.assign(error,{code:data.code,retryAfterMs:data.retryAfterMs});
      throw error;
    }
    if(recover&&(!data?.round?.id||data.round.bet!==body.bet||!data.state))throw interrupted();
    // Relative server time avoids depending on the player's device clock.
    if(validDelay(data?.state?.spinCooldownMs))nextSpinAt=Math.max(nextSpinAt,clock()+data.state.spinCooldownMs);
    const synchronized=sync(data).then(update=>{
      if(update.state&&(!latestState||(update.state.revision||0)>=(latestState.revision||0)))latestState=update.state;
      return update;
    });
    if(!deferHistory||!data.round||!data.state)return synchronized;
    // Confirmed settlement must not wait for older history.
    synchronized.catch(()=>{});
    let history=data.state.history||latestState?.history||[];
    if(!data.state.history&&data.historyRevision===data.state.historyRevision){
      history=[data.round,...history.filter(round=>round.id!==data.round.id)].slice(0,100);
    }
    return {...data,state:{...data.state,history,historyBefore:latestState?.historyBefore||0},synchronized};
  }
  const loadRounds=options=>request('/api/rounds?'+new URLSearchParams(options));
  const sync=createWalletSync(loadRounds);
  async function requestSpin(bet,options={}){
    const resuming=!!pending;
    pending ||= {bet,requestId:recoveryRequest(session.walletEpoch,crypto.randomUUID())};persist();
    let cooldowns=0,retries=0;
    const recoveryDeadline=clock()+60_000;
    try{
      for(;;){
        let remaining;
        while((remaining=nextSpinAt-clock())>0)await wait(remaining);
        // A cooldown can outlast the recovery window while the tab is suspended.
        if(retries && clock()>=recoveryDeadline)throw interrupted();
        try{const data=await request('/api/spin',pending,options);pending=null;persist();return data;}
        catch(error){
          if(error.code==='SPIN_COOLDOWN'&&cooldowns<2){
            cooldowns++;
            nextSpinAt=Math.max(nextSpinAt,clock()+error.retryAfterMs+25);
            continue;
          }
          if(options.recover&&error.transient&&retries<recoveryDelays.length&&clock()<recoveryDeadline){
            if(retries===0)options.onRecovering?.();
            await wait(recoveryDelays[retries++]);
            continue;
          }
          throw error;
        }
      }
    }catch(error){
      // An intervening throttle or permission error cannot disprove an earlier commit.
      const uncertain=(resuming||retries>0)&&[403,429].includes(error.status);
      if(!uncertain&&error.code!=='SETTLEMENT_BUSY'&&[400,403,409,429].includes(error.status)){
        pending=null;persist();
      }
      throw error;
    }
  }
  return {
    state(){
      statePromise ||= request('/api/wallet').finally(()=>{statePromise=null;});
      return statePromise;
    },
    ledger:()=>request('/api/ledger'),
    rounds:before=>loadRounds({before,limit:50}),
    checkin:()=>request('/api/checkin',recoveryEpoch(session.walletEpoch)?{day:new Date(Date.now()+28800000).toISOString().slice(0,10)}:{}),
    spin(bet,options){
      spinPromise ||= requestSpin(bet,options).finally(()=>{spinPromise=null;});
      return spinPromise;
    },
    hasPending:()=>!!pending,
    supportCode:()=>pending?'S-'+pending.requestId:null,
  };
}
