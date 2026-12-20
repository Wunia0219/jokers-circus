export const ARCADE_SLOT_PATH='/arcade/slot';
export function canReturnToLobby({ready,busy,claiming,pending}){
  return !!ready&&!busy&&!claiming&&!pending;
}

export function arcadeHost(){
  try{
    if(window.parent!==window&&window.parent.location.origin===location.origin)return window.parent.__circusArcade;
  }catch{}
  return null;
}

const RENEW_EARLY_MS=5*60_000;
const RENEW_RETRY_MS=30_000;

export function createArcadeHost(activity,renew,frame,music,{entryLoading,onMaintenance,signal}={}){
  let renewal,timer,identityError;
  function scheduleRenewal(retry=false){
    clearTimeout(timer);
    if(signal?.aborted||identityError)return;
    const remaining=Math.min(60*60_000,Date.parse(activity.session.expiresAt)-Date.now());
    if(!Number.isFinite(remaining))return;
    // Short-lived grants renew halfway through. Bound the interval for skewed clocks.
    const lead=Math.min(RENEW_EARLY_MS,remaining/2);
    const delay=retry||remaining<=0?RENEW_RETRY_MS:Math.max(5_000,remaining-lead);
    timer=setTimeout(()=>void refresh().catch(()=>{}),delay);
  }
  async function updateSession(){
    clearTimeout(timer);
    const timeout=new AbortController();
    const attempt=signal?AbortSignal.any([signal,timeout.signal]):timeout.signal;
    const deadline=setTimeout(()=>timeout.abort(),18_000);
    try{
      const next=await Promise.race([
        renew(attempt),
        new Promise((_,reject)=>attempt.addEventListener('abort',()=>reject(attempt.reason),{once:true})),
      ]);
      attempt.throwIfAborted();
      const {session}=activity;
      if(!next.session?.token||next.session.environment!==session.environment||next.session.userId!==session.userId||
        next.session.guildId!==session.guildId||next.session.walletEpoch!==session.walletEpoch||next.session.discordTest){
        identityError=Object.assign(new Error('登入資訊已更新，請關閉遊戲後重新開啟。'),{status:401});
        throw identityError;
      }
      activity.session=next.session;
      scheduleRenewal();
    }catch(error){
      // A transient background failure must not invalidate a still-usable grant.
      scheduleRenewal(true);
      throw error;
    }finally{clearTimeout(deadline);}
  }
  function refresh(){
    renewal ||= updateSession().finally(()=>{renewal=null;});
    return renewal;
  }
  signal?.addEventListener('abort',()=>clearTimeout(timer),{once:true});
  scheduleRenewal();
  const owns=child=>child===frame.contentWindow&&child.location.origin===location.origin&&child.location.pathname===new URL(frame.src).pathname;
  return Object.freeze({
    music,
    connect(child){
      if(!owns(child))throw new Error('遊戲連線範圍不符。');
      return activity;
    },
    entryLoading(child){return owns(child)?entryLoading?.():null;},
    async fetch(path,options){
      const target=new URL(path,location.href);
      if(target.origin!==location.origin||!target.pathname.startsWith('/api/'))throw new Error('遊戲連線範圍不符。');
      if(identityError)throw identityError;
      const sentSession=activity.session;
      const send=()=>{
        const headers=new Headers(options.headers);
        headers.set('Authorization','Bearer '+activity.session.token);
        return fetch(target,{...options,headers});
      };
      let response=await send();
      if(response.status===401&&!signal?.aborted){
        if(identityError)throw identityError;
        // A late 401 from the old grant can reuse a completed renewal.
        if(activity.session===sentSession)await refresh();
        signal?.throwIfAborted();
        options.signal?.throwIfAborted();
        response=await send();
      }
      if(onMaintenance&&response.status===409){
        const {code}=await response.clone().json().catch(()=>({}));
        if(code==='SLOT_MAINTENANCE'||code==='DUEL_MAINTENANCE')onMaintenance();
      }
      return response;
    },
    back(child){
      if(owns(child))frame.dispatchEvent(new Event('return-to-lobby'));
    },
  });
}
