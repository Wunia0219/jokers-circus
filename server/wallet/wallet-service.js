import { createHash, randomBytes } from 'node:crypto';
import { problem } from './wallet-common.js';

const hash = token=>createHash('sha256').update(token).digest('hex');
export const MAX_SESSION_MS=3600000;
const displayName=(member,user=member.user)=>member.nick||user?.global_name||user?.username;
function checkMember(member,user){
  if(member.user?.id!==user||member.user?.bot||member.pending)throw problem(403,'請先完成此伺服器的加入／規則驗證。');
  return member;
}
export class WalletService {
  constructor(store,{fetchImpl=globalThis.fetch.bind(globalThis),clock=Date.now,sessions=new Map(),onProfile,revokedAt}={}) {Object.assign(this,{store,fetchImpl,clock,sessions,onProfile,revokedAt});}
  rememberProfile({guild,user,profile}){
    this.store.confirmReturnedMember?.(guild,user);
    try{this.onProfile?.({guild,user,profile});}catch{console.warn('Leaderboard profile sync deferred');}
  }
  async discord(path,token){
    let response;
    try{response=await this.fetchImpl('https://discord.com/api/v10'+path,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(8000),redirect:'error'});}
    catch{throw problem(503,'Discord 身分服務暫時無法使用，請稍後重試。');}
    if(!response.ok)throw problem(response.status===401||response.status===403||response.status===404?401:503,'無法確認 Discord 帳號或伺服器成員資格，請重新開啟活動。');
    return response.json();
  }
  async member(guild,user,accessToken){
    return checkMember(await this.discord(`/users/@me/guilds/${guild}/member`,accessToken),user);
  }
  async create(token,guild){
    this.store.assertGuild(guild);
    if(!String(token.scope).split(' ').includes('guilds.members.read'))throw problem(403,'請重新授權伺服器成員資格。');
    const [user,member]=await Promise.all([this.discord('/users/@me',token.access_token),this.discord(`/users/@me/guilds/${guild}/member`,token.access_token)]);
    this.store.validate(guild,user.id);
    checkMember(member,user.id);
    if(this.sessions.prune)this.sessions.prune(this.clock());
    else for(const [key,session] of this.sessions)if(session.expires<=this.clock())this.sessions.delete(key);
    if(this.sessions.size>=10000)throw problem(503,'登入人數已達服務容量，請稍後再試。');
    const sessionToken=randomBytes(32).toString('base64url');
    const expires=this.clock()+Math.min(MAX_SESSION_MS,Math.max(0,Number(token.expires_in)||0)*1000);
    if(expires<=this.clock())throw problem(401,'Discord 授權已過期，請重新開啟活動。');
    const session={createdAt:this.clock(),guild,user:user.id,walletEpoch:this.store.walletEpoch,profile:{name:displayName(member,user)||'玩家'},expires,accessToken:token.access_token,checked:this.clock(),count:0,window:this.clock()};
    this.sessions.set(hash(sessionToken),session);
    this.rememberProfile(session);
    return {token:sessionToken,expiresAt:new Date(expires).toISOString(),userId:user.id,guildId:guild,environment:this.store.environment,...(this.store.walletEpoch?{walletEpoch:this.store.walletEpoch}:{})};
  }
  revoked(session){const cutoff=this.revokedAt?.(session.guild,session.user);return cutoff!=null&&cutoff>=(session.createdAt??0);}
  async authorize(header){
    const token=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(header||'')?.[1];
    const key=token&&hash(token);
    const session=key&&this.sessions.get(key);
    if(!session||this.revoked(session)||session.walletEpoch!==this.store.walletEpoch||session.expires<=this.clock()){if(key)this.sessions.delete(key);throw problem(401,'登入已過期，請重新開啟活動。');}
    this.store.assertGuild(session.guild);
    if(this.clock()-session.window>=60000){session.window=this.clock();session.count=0;}
    session.count++;this.sessions.set(key,session);
    if(session.count>120)throw problem(429,'操作過於頻繁，請稍後再試。');
    if(this.clock()-session.checked<=300000)return session;
    let member;
    try{member=await this.member(session.guild,session.user,session.accessToken);}
    catch(error){if(error.status!==503)this.sessions.delete(key);throw error;}
    // Another in-flight membership check may have revoked this session.
    // A late successful response must not recreate it in persistent storage.
    const current=this.sessions.get(key);
    if(!current||this.revoked(current)||current.expires<=this.clock())throw problem(401,'登入已過期，請重新開啟活動。');
    current.profile.name=displayName(member)||current.profile.name;current.checked=this.clock();
    this.sessions.set(key,current);
    this.rememberProfile(current);
    return current;
  }
}
