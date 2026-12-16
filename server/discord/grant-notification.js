import {playerMention,playerMentions,playerLabel} from './player-display.js';
import {GRANT_RECEIPT_NAME,receiptColors} from './casino-receipt.js';

const escapeText=value=>String(value).replace(/@/g,'＠').replace(/[\\`*_{}\[\]()<>~|#]/g,'\\$&');

export function grantAnnouncement({name, user, amount, reason, recordCode}) {
  return {
    content:`${playerLabel(user,name,{nativeMention:true})}，你收到 **${amount.toLocaleString('en-US')} 戲籌**！`,
    embeds:[{title:'戲籌已發放',description:`發放原因：${escapeText(reason)}`,color:receiptColors.even,image:{url:'attachment://'+GRANT_RECEIPT_NAME},footer:{text:'紀錄編號：'+recordCode}}],
    grantReceipt:{amount},
    allowed_mentions:playerMentions([user]),
  };
}

// Reuse the verified casino bot and its configured game channel. The form can
// choose whether to notify, but cannot choose a destination or message payload.
export class GrantNotifications {
  constructor({bot,commandChannelIds,state}){Object.assign(this,{bot,commandChannelIds,state});this.pending=new Map();}
  key(guild,id){if(!/^\d{17,20}$/.test(guild)||!/^[1-9]\d{0,15}$/.test(String(id)))throw new Error('Invalid grant notice identity');return `grant-notice:${guild}:${id}`;}
  run(key,work){const task=(this.pending.get(key)||Promise.resolve()).catch(()=>{}).then(work);this.pending.set(key,task);return task.finally(()=>{if(this.pending.get(key)===task)this.pending.delete(key);});}
  valid(interaction){return this.bot&&this.bot.guild===interaction.guild_id&&this.commandChannelIds.includes(this.bot.channel);}
  async notify(interaction,result,requestId){
    const bot=this.bot;
    const entry=result.entry;
    if(!this.valid(interaction))return {kind:'unavailable'};
    if(result.duplicate||entry?.kind!=='grant'||entry.guild!==bot.guild||entry.actor!==interaction.member.user.id||!playerMention(entry.user))return {kind:'unavailable'};
    const key=this.key(entry.guild,entry.id);
    return this.run(key,async()=>{
      const saved=this.state.get(key);if(saved)return {kind:saved.revoked?'cancelled':'uncertain'};
      const notice={guild:entry.guild,entryId:entry.id,user:entry.user,channel:bot.channel,applicationId:bot.applicationId,status:'sending',revoked:false};
      this.state.set(key,notice); // Persist intent before POST; never blindly repost after a crash.
      let delivery;try{delivery=await bot.send(grantAnnouncement({
        user:entry.user,name:result.recipientName,amount:entry.delta,reason:entry.reason,recordCode:result.recordCode||'#'+entry.id,
      }),`grant:${entry.guild}:${requestId}`);}catch{delivery={kind:'uncertain'};}
      this.state.set(key,{...notice,status:delivery.kind,...(delivery.kind==='sent'?{messageId:delivery.messageId}:{})});return delivery;
    });
  }
  async remove(interaction,result){
    const entry=result.entry;
    if(!this.valid(interaction)||entry?.kind!=='reversal'||entry.guild!==interaction.guild_id||entry.actor!==interaction.member.user.id)return {kind:'unavailable'};
    const key=this.key(entry.guild,entry.reference);
    return this.run(key,async()=>{
      let notice=this.state.get(key);
      if(!notice){this.state.set(key,{guild:entry.guild,entryId:Number(entry.reference),user:entry.user,revoked:true,status:'legacy'});return {kind:'legacy'};}
      if(notice.user!==entry.user)return {kind:'unavailable'};
      notice={...notice,revoked:true};this.state.set(key,notice);return this.erase(key,notice);
    });
  }
  async retry(interaction,id){
    if(!this.valid(interaction))return {kind:'unavailable'};
    const key=this.key(interaction.guild_id,id);
    return this.run(key,async()=>{const notice=this.state.get(key);return notice?.revoked?this.erase(key,notice):{kind:'unavailable'};});
  }
  async erase(key,notice){
    if(notice.status==='deleted')return {kind:'deleted'};
    if(!notice.messageId)return {kind:['sending','uncertain'].includes(notice.status)?'uncertain':notice.status==='legacy'?'legacy':'none'};
    if(notice.guild!==this.bot.guild||notice.channel!==this.bot.channel||notice.applicationId!==this.bot.applicationId)return {kind:'unavailable'};
    const result=await this.bot.removeMessage(notice.messageId);
    this.state.set(key,{...notice,status:result.kind==='deleted'?'deleted':'delete-pending'});return result;
  }
}

export function createGrantNotifier(bot,commandChannelIds){
  const values=new Map(),state={get:key=>values.get(key),set:(key,value)=>values.set(key,value)};
  const notices=new GrantNotifications({bot,commandChannelIds,state});return notices.notify.bind(notices);
}

export async function deliverGrantNotification(result,interaction,requestId,notifyGrant){
  if(result.duplicate)return 'uncertain';
  try{
    const delivery=await notifyGrant?.(interaction,result,requestId);
    return delivery?.kind||'unavailable';
  }catch{return 'uncertain';}
}

export async function grantNotificationStatus(notify,result,interaction,requestId,notifyGrant){
  if(result.duplicate)return {message:'未重複通知。請到遊玩頻道確認。'};
  if(!notify)return {message:'未通知玩家。'};
  const delivery=await deliverGrantNotification(result,interaction,requestId,notifyGrant);
  if(delivery==='sent')return {message:'已在遊玩頻道通知玩家。'};
  if(delivery==='cancelled')return {message:'這筆已收回，未通知玩家。',warning:true};
  if(delivery==='uncertain')return {message:'戲籌已入帳。請到遊玩頻道確認通知，請勿重新發放。',warning:true};
  return {message:'戲籌已入帳，通知未送出。請勿重新發放。',warning:true};
}

export async function revokeNotificationStatus(interaction,result,remove){
  let delivery;try{delivery=await remove?.(interaction,result);}catch{delivery={kind:'retry'};}
  return deletionStatus(delivery);
}
export function deletionStatus(delivery){
  if(delivery?.kind==='deleted')return {message:'對應的 @ 通知已刪除。',retry:false};
  if(delivery?.kind==='none')return {message:'本筆未發送通知，無需刪除。',retry:false};
  if(delivery?.kind==='uncertain')return {message:'戲籌已收回，但原通知送達狀態不明，請人工確認遊玩頻道。',retry:false};
  if(!delivery||delivery.kind==='legacy')return {message:'查無通知紀錄，請到遊玩頻道確認。',retry:false};
  return {message:'通知尚未刪除。重試只會刪除通知，不會再扣款。',retry:true};
}
