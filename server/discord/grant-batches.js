import {discordRequestTime,problem,validateGrantAmount,walletValidation} from '../wallet/wallet-common.js';
import {recordLabel} from '../firestore/record-codes.js';
import {deliverGrantNotification} from './grant-notification.js';

export const BATCH_GRANT_SIZE=25;
export const GRANT_FORM_AGE=30*60_000;
const batchGrantRequestId=(draft,user)=>'batch-'+draft+'-'+user;
const localDrafts=new WeakMap();
const running=new WeakMap();

export function parseGrantAmount(input){
  const value=typeof input==='string'?input.trim():'';
  const amount=/^(?:[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/.test(value)?Number(value.replaceAll(',','')):NaN;
  validateGrantAmount(amount);
  return amount;
}

function memoryFor(store){
  if(!localDrafts.has(store)){
    const map=new Map();
    localDrafts.set(store,{
      get:key=>structuredClone(map.get(key)),
      set:(key,value)=>map.set(key,structuredClone(value)),
      delete:key=>map.delete(key),
      entries:prefix=>[...map].filter(([key])=>key.startsWith(prefix)),
    });
  }
  return localDrafts.get(store);
}

export function batchDraft(i,store,state,id){
  const guild=i.guild_id,actor=i.member.user.id,channel=i.channel_id||i.channel?.id;
  const prefix=`grant-batch:${guild}:${actor}:`,key=prefix+id;
  state??=memoryFor(store);
  if(!running.has(state))running.set(state,new Map());
  const active=running.get(state);
  const save=draft=>state.set(key,draft);
  const unavailable=()=>problem(400,'這份發放預覽已結束。請重新建立名單。','PANEL_EXPIRED');
  function get(){
    const draft=state.get(key);
    if(!draft||draft.cancelled||draft.channel!==channel)throw unavailable();
    return draft;
  }
  function editable(revision){
    const draft=get();
    if(draft.started||String(draft.revision)!==revision)throw problem(409,'這份名單已更新，請再確認一次。','GRANT_BATCH_CHANGED');
    return draft;
  }
  return {
    get,editable,
    create(rows,reason){
      const previous=state.get(key);
      if(previous)return get();
      walletValidation.reason(reason);
      const now=Date.now();
      for(const [old,draft] of state.entries(prefix)){
        if(draft.expires<=now&&!active.has(old))state.delete(old);
      }
      const draft={id,channel,rows,reason,revision:0,expires:discordRequestTime(id)+GRANT_FORM_AGE};
      save(draft);
      return draft;
    },
    revise(revision,players,reason){
      const draft=editable(revision);
      walletValidation.reason(reason);
      const previous=new Map(draft.rows.map(row=>[row.user,row]));
      draft.rows=players.map(({user,name})=>({
        user,name:name||previous.get(user)?.name,amount:previous.get(user)?.amount??null,
      }));
      draft.reason=reason;
      draft.revision++;
      save(draft);
      return draft;
    },
    edit(revision,amounts){
      const draft=editable(revision);
      let changed=false;
      for(const [index,amount] of amounts){
        const row=draft.rows[index];
        if(row.amount===amount)continue;
        row.amount=amount;
        changed=true;
      }
      if(changed){
        draft.revision++;
        save(draft);
      }
      return draft;
    },
    setNotification(revision,notify){
      const draft=editable(revision);
      if(Boolean(draft.notify)===notify)return draft;
      draft.notify=notify;
      draft.revision++;
      save(draft);
      return draft;
    },
    cancel(revision){
      const draft=editable(revision);
      save({channel,cancelled:true,expires:draft.expires});
    },
    confirm(revision,notifyGrant){
      const draft=get();
      if(String(draft.revision)!==revision)throw problem(409,'這份名單已更新，請再確認一次。','GRANT_BATCH_CHANGED');
      if(draft.rows.some(row=>row.amount===null))throw problem(400,'請先填好每位玩家的金額。','GRANT_BATCH_INPUT');
      if(active.has(key))return active.get(key);
      draft.started=true;
      save(draft);
      const task=Promise.resolve().then(async()=>{
        for(const row of draft.rows){
          if(row.result?.status==='done'||row.result?.status==='rejected')continue;
          const requestId=batchGrantRequestId(id,row.user);
          let result;
          try{
            result=await store.grant(guild,actor,row.user,row.amount,draft.reason,requestId,row.name);
          }catch(error){
            const rejected=error.walletProblem&&error.status>=400&&error.status<500&&error.status!==429;
            row.result=rejected?{status:'rejected',code:error.code}:{status:'unknown'};
            save(draft);
            if(!rejected)break;
            continue;
          }
          row.result={status:'done',record:recordLabel({...result.entry,recordCode:result.recordCode}),
            ...(draft.notify?{notice:'uncertain'}:{})};
          // Keep the receipt before delivering a public notice, so retries never resend it.
          save(draft);
          if(draft.notify){
            row.result.notice=await deliverGrantNotification(result,i,requestId,notifyGrant);
            save(draft);
          }
        }
        return draft;
      }).finally(()=>active.delete(key));
      active.set(key,task);
      return task;
    },
  };
}
