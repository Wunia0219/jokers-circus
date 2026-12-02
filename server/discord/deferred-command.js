import {handleCommand} from './commands.js';
import {setTimeout as delay} from 'node:timers/promises';
import {discordMessageBody} from './discord-message-body.js';
import {privateReply} from './bot-replies.js';

export const validInteractionToken=token=>typeof token==='string'&&/^[-A-Za-z0-9._]{16,2048}$/.test(token);
export const deferredReply=i=>i.type===3&&((i.message?.flags||0)&64)?{type:6}:{type:5,data:{flags:64}};

// Acknowledge before cloud I/O, then edit only the original private command reply.
// Never re-run settlement when delivery fails; PATCH retries reuse the same result.
export async function completeDeferredCommand(interaction,wallet,{loadWallet,fetchImpl=fetch,wait=delay,warn=()=>console.warn('Discord command reply unavailable')}={}){
  if(loadWallet){
    try{wallet=await loadWallet();}catch{wallet=null;}
  }
  const result=wallet?await handleCommand(interaction,wallet.store,wallet.adminRoles,wallet.commandChannelIds,wallet):
    privateReply(null,'戲籌服務暫時無法使用，請稍後重試。','戲籌暫時連不上','warning');
  const {flags,...body}=result.data;
  const art=body.previewCard?(await import('./casino-preview-art.js')).previewArt:undefined;
  const editFlags=(flags||0)&(4|32768); // Webhook edits accept only SUPPRESS_EMBEDS and IS_COMPONENTS_V2.
  const message=discordMessageBody({content:'',...body,...(editFlags?{flags:editFlags}:{})},art);
  const url=`https://discord.com/api/v10/webhooks/${interaction.application_id}/${interaction.token}/messages/@original`;
  for(let attempt=0;attempt<3;attempt++){
    let response;
    try{
      response=await fetchImpl(url,{method:'PATCH',...message,signal:AbortSignal.timeout(8000),redirect:'error'});
      if(response.ok)return true;
    }catch{}
    if(response&&[400,401,403,404].includes(response.status))break;
    if(attempt<2){
      const retry=Number(response?.headers?.get('Retry-After'));
      if(response?.status===429&&Number.isFinite(retry)&&retry>10)break;
      await wait(response?.status===429&&Number.isFinite(retry)&&retry>0?Math.ceil(retry*1000):1000);
    }
  }
  warn();return false;
}
