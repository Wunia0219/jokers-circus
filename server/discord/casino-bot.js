import {createHash} from 'node:crypto';
import {playerMentions} from './player-display.js';
import {discordMessageBody} from './discord-message-body.js';
import {withAnnouncementLaunch} from './announcement-launch.js';
import {previewArt} from './casino-preview-art.js';
import {commandChannels,TEST_PARITY_PROFILE} from './discord-channel-scope.js';
const snowflake=value=>/^\d{17,20}$/.test(value||'');

export function casinoBotSettings(env,store,{lookupOnly=false}={}){
  const token=env.DISCORD_BOT_TOKEN?.trim();
  if(lookupOnly&&!token)return null;
  if(!lookupOnly&&(!env.DISCORD_CASINO_ENABLED||env.DISCORD_CASINO_ENABLED==='false'))return null;
  if(!lookupOnly&&env.DISCORD_CASINO_ENABLED!=='true')throw new Error('Invalid casino notification switch');
  const guild=env.DISCORD_CASINO_GUILD_ID?.trim()||(store.guildIds.size===1?[...store.guildIds][0]:''),channel=env.DISCORD_CASINO_CHANNEL_ID?.trim(),applicationId=env.DISCORD_CLIENT_ID;
  store.assertGuild(guild);
  const test=env.APP_ENV==='test';
  if(test){
    const channels=commandChannels(env);
    if(env.DISCORD_COMMAND_PROFILE!==TEST_PARITY_PROFILE||store.guildIds.size!==1||channels.length!==1||channels[0]!==channel)
      throw new Error('Test casino bot must use the sole test guild and command channel');
  }
  if(!snowflake(channel)||!snowflake(applicationId)||!/^[-\w.]{30,200}$/.test(token||''))throw new Error('Casino bot configuration is incomplete');
  const role=env.DISCORD_LEADERBOARD_ROLE_ID?.trim();
  const leaderboardRoleId=!lookupOnly&&(test||env.APP_ENV==='production')&&snowflake(role)?role:null;
  const leaderboardText=!lookupOnly&&test?env.DISCORD_LEADERBOARD_TEXT?.trim()||null:null;
  return {guild,channel,applicationId,token,leaderboardRoleId,leaderboardText,textOnly:test};
}

// REST delivery does not require a Gateway connection or an online presence.
// Never log upstream response bodies, headers or credentials.
export class CasinoBot {
  constructor({guild,channel,applicationId,token,leaderboardRoleId=null,leaderboardText=null,textOnly=false,fetchImpl=fetch,clock=Date.now}){Object.assign(this,{guild,channel,applicationId,token,leaderboardRoleId,leaderboardText,textOnly,fetchImpl,clock});this.verified=false;this.blockedUntil=0;}
  request(path,options={}){return this.fetchImpl('https://discord.com/api/v10'+path,{...options,headers:{...options.headers,Authorization:'Bot '+this.token},signal:AbortSignal.timeout(8000),redirect:'error'});}
  verify(){
    return this.verification??=this.verifyDestination().finally(()=>{this.verification=null;});
  }
  async verifyDestination(){
    const identity=await this.request('/users/@me');const bot=identity.ok?await identity.json():null;
    if(bot?.id!==this.applicationId||bot.bot!==true)throw new Error('Bot identity mismatch');
    const response=await this.request('/channels/'+this.channel),channel=response.ok?await response.json():null;
    if(channel?.id!==this.channel||channel.guild_id!==this.guild||!(channel.type===0||!this.textOnly&&channel.type===5))throw new Error('Bot destination mismatch');
    this.verified=true;
  }
  async sendLeaderboard(payload,eventId){
    const content=snowflake(this.leaderboardRoleId)?`<@&${this.leaderboardRoleId}>`:this.leaderboardText;
    if(!content)return {kind:'uncertain'};
    return this.send({...payload,content},eventId,{leaderboard:true});
  }
  async send(payload,eventId,{leaderboard=false}={}){
    if(this.blockedUntil>this.clock())return {kind:'retry',delay:this.blockedUntil-this.clock()};
    if(!this.verified){try{await this.verify();}catch{return {kind:'retry',delay:300000};}}
    const nonce=createHash('sha256').update(eventId).digest('hex').slice(0,24);
    let response;
    const allowed_mentions=leaderboard?{parse:[],...(snowflake(this.leaderboardRoleId)?{roles:[this.leaderboardRoleId]}:{})}:playerMentions(payload.allowed_mentions?.users);
    const message=withAnnouncementLaunch({...payload,allowed_mentions,nonce,enforce_nonce:true});
    try{response=await this.request('/channels/'+this.channel+'/messages',{method:'POST',...discordMessageBody(message,previewArt)});}
    catch{return {kind:'uncertain'};}
    const reset=Number(response.headers.get('X-RateLimit-Reset-After'));
    if(response.headers.get('X-RateLimit-Remaining')==='0'&&Number.isFinite(reset)&&reset>0)this.blockedUntil=this.clock()+Math.ceil(reset*1000);
    if(response.ok){
      let message;try{message=await response.json();}catch{}
      return snowflake(message?.id)&&message.channel_id===this.channel?{kind:'sent',messageId:message.id}:{kind:'uncertain'};
    }
    if(response.status===429){
      let body;try{body=await response.json();}catch{}
      const seconds=Number(body?.retry_after??response.headers.get('Retry-After'));
      const delay=Number.isFinite(seconds)&&seconds>0?Math.min(Number.MAX_SAFE_INTEGER-this.clock(),Math.ceil(seconds*1000)):60000;
      this.blockedUntil=Math.max(this.blockedUntil,this.clock()+delay);return {kind:'retry',delay};
    }
    if([400,401,403,404].includes(response.status)){this.verified=false;return {kind:'retry',delay:300000};}
    return {kind:'uncertain'};
  }
  async removeMessage(messageId){
    if(!snowflake(messageId))return {kind:'unavailable'};
    if(this.blockedUntil>this.clock())return {kind:'retry'};
    if(!this.verified){try{await this.verify();}catch{return {kind:'retry'};}}
    try{
      const response=await this.request('/channels/'+this.channel+'/messages/'+messageId,{method:'DELETE'});
      if(response.status===204||response.status===404)return {kind:'deleted'};
      if(response.status===429){let body;try{body=await response.json();}catch{}const seconds=Number(body?.retry_after??response.headers.get('Retry-After'));this.blockedUntil=this.clock()+(Number.isFinite(seconds)&&seconds>0?Math.min(300000,Math.ceil(seconds*1000)):60000);}
      if([401,403].includes(response.status))this.verified=false;
      return {kind:'retry'};
    }catch{return {kind:'retry'};} // DELETE is idempotent, unlike an uncertain POST.
  }
}
