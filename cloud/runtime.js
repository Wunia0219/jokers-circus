import {FirestoreWalletCore} from '../server/firestore/wallet-core.js';
import {rememberVisit,visitKey} from './compact-visits.js';
import {CompactCopies,compactSourceFor} from './compact-copies.js';
import {FirestoreHighlights} from '../server/firestore/highlights-core.js';
import {SettlementQueue} from '../server/wallet/settlement-queue.js';
import {WalletService} from '../server/wallet/wallet-service.js';
import {highlightSettings} from '../server/discord/highlights.js';
import {createActivityHandler} from '../server/http/app-handler.js';
import {CloudBackup} from './backup.js';
import {commandChannels,testCommandProfile} from '../server/discord/discord-channel-scope.js';
import {CasinoBot,casinoBotSettings} from '../server/discord/casino-bot.js';
import {FirestoreRest} from './firestore-rest.js';
import {CloudSessions,CloudLoginLimit,Sealer} from './storage.js';
import {SnapshotVault} from './snapshot.js';
import {CloudQuota} from './quota.js';
import {CasinoVisits} from '../server/discord/casino-visits.js';
import {walletSettings} from '../server/wallet/settings.js';
import {cloudIdentity} from './config.js';
import {cloudFetch} from './fetch.js';
import {GrantNotifications} from '../server/discord/grant-notification.js';
import {arcadeControls,arcadeEnabled,operatorEnabled,readArcade} from './arcade-controls.js';
import {FirestoreDuelAnnouncements} from '../server/firestore/duel-announcements.js';
import {MemberCleanup} from './member-cleanup.js';
import {CloudLeaderboard} from './leaderboard.js';

export async function createCloudRuntime(project){
  const settings=cloudIdentity(project.env),saved=project.state.get('source');if(!saved||saved.projectId!==settings.projectId||saved.namespace!==settings.namespace||project.quota.identity().projectId!==settings.projectId)throw new Error('Handoff is required');
  const credentials=JSON.parse(project.env.GOOGLE_SERVICE_ACCOUNT_JSON||'null');if(credentials?.type!=='service_account'||credentials.project_id!==settings.projectId||!credentials.private_key||!credentials.client_email)throw new Error('Credentials mismatch');
  const sealer=new Sealer(project.env.CLOUD_ENCRYPTION_KEY),vault=new SnapshotVault(project.ctx.storage,project.state,sealer);
  const transport=()=>new FirestoreRest({...settings,credentials,fetchImpl:cloudFetch,endpoint:project.env.FIRESTORE_ENDPOINT}),{adminRoles,...options}=walletSettings(project.env,{cloud:true});
  // This sole writer refreshes wallets after every committed operation.
  const store=new FirestoreWalletCore(settings,{...options,db:transport(),quota:project.quota,settlementQueue:new SettlementQueue(),stateCacheMs:30000});
  // Never initialize an empty remote namespace from a public request.
  const meta=await store.read(store.meta);store.checkMeta(meta);store.walletEpoch=meta.walletEpoch;store.resetAt=meta.resetAt;store.ready=true;store.readyAt=Date.now();
  const hs=highlightSettings(project.env,store);
  const bot=hs?.botSettings?new CasinoBot({...hs.botSettings,fetchImpl:cloudFetch}):null;
  const highlights=hs?new FirestoreHighlights(new FirestoreWalletCore(settings,{...options,db:transport(),quota:new CloudQuota(project.ctx.storage,project.state,{scope:'highlights'})}),{...hs,bot,fetchImpl:cloudFetch}):null;
  if(hs)store.highlightsGuild=hs.guild;
  const duelAnnouncements=bot?new FirestoreDuelAnnouncements(highlights.store,{bot}):null;
  if(bot)store.duelAnnouncementsGuild=bot.guild;
  const backup=new CloudBackup(new FirestoreWalletCore(settings,{...options,db:transport(),quota:new CloudQuota(project.ctx.storage,project.state,{scope:'maintenance'})}),project.state,vault);
  const copies=new CompactCopies(project.ctx.storage,project.state,sealer,{environment:settings.environment,projectId:settings.projectId,namespace:settings.namespace});
  const compactSource=compactSourceFor(backup.store);
  let compactDaily;
  if(settings.environment==='test'&&project.env.COMPACT_BACKUP_SHADOW==='true'){
    const source=compactSource;let running;
    compactDaily=()=>running??=copies.daily(source).finally(()=>{running=null;});
  }
  const commandChannelIds=commandChannels(project.env);
  const notices=new GrantNotifications({bot,commandChannelIds,state:project.state});
  const arcade=arcadeEnabled(project.env)&&store.schemaVersion===2?arcadeControls(project,store):null;
  const memberSettings=arcade&&!bot?casinoBotSettings(project.env,store,{lookupOnly:true}):null;
  const leaderboard=arcade?new CloudLeaderboard({
    storage:project.ctx.storage,state:project.state,vault,store,meta,bot,
    memberBot:memberSettings?new CasinoBot({...memberSettings,fetchImpl:cloudFetch}):bot,
    activeVisitStart:(guild,user)=>visits?.startRevision(guild,user),
    quota:backup.store.quota,wake:delay=>project.ctx.waitUntil(project.schedule(delay).catch(()=>{})),
    defer:work=>project.ctx.waitUntil(project.track(work)),
  }):null;
  if(leaderboard)leaderboard.compactCopies=copies;
  const members=leaderboard?.memberBot?new MemberCleanup({bot:leaderboard.memberBot,store,board:leaderboard.board,state:project.state,source:leaderboard.source}):null;
  if(members){
    leaderboard.onConfirmedMember=(guild,user)=>members.confirmed(guild,user);
    store.confirmMember=async(guild,user)=>await members.membership(guild,user)==='present';
  }
  const visits=bot?new CasinoVisits({state:project.state,bot,readAccount:(guild,user,start)=>store.casinoAccount(guild,user,start),
    onFinish:(visit,end,time)=>{
      rememberVisit(project.state,visit,end,time);
      return leaderboard?.queueDeparture(visit,end,time);
    },transaction:work=>project.ctx.storage.transactionSync(work),
    wake:()=>project.ctx.waitUntil(project.schedule(1000)),warn:message=>console.warn(message)}):null;
  store.onLedgerCommit=entries=>{
    for(const entry of entries)if(entry.kind==='member_left')project.state.delete(visitKey(entry.guild,entry.user));
    leaderboard?.commit(entries);
  };
  const service=new WalletService(store,{fetchImpl:cloudFetch,sessions:new CloudSessions(project.ctx.storage,sealer),onProfile:session=>{members?.confirmed(session.guild,session.user);leaderboard?.remember(session);},
    revokedAt:members?.revokedAt.bind(members)});
  const slotOpen=arcade||operatorEnabled(project.env)?()=>readArcade(project.state).slot==='open':undefined;
  const testProfile=testCommandProfile(project.env);
  const simpleTestCommands=testProfile==='test-simple',testCommands=testProfile!==null;
  const previewAllCG=settings.environment==='test'&&arcade!==null&&project.env.ARCADE_CG_PREVIEW_ALL==='true';
  if(testCommands&&!bot)store.grantNotificationsEnabled=false;
  const commandEffects=testCommands?{arcade:simpleTestCommands?null:arcade,panelPrefix:'jct',casinoPreview:true}:null;
  const wallet={store,service,visits,arcade,leaderboard,slotOpen,previewAllCG,commandEffects,commandChannelIds,grantBatchState:project.state,notifyGrant:notices.notify.bind(notices),removeGrantNotice:notices.remove.bind(notices),retryGrantNotice:notices.retry.bind(notices),adminRoles,highlights:highlights?{enqueue:(session,id,round)=>{if(highlights.enqueue(session,id,round)){project.state.set('highlights-dirty',true);project.ctx.waitUntil(project.schedule(bot?1000:10000));}}}:null};
  const handler=createActivityHandler({fetchImpl:cloudFetch,clientId:project.env.DISCORD_CLIENT_ID,clientSecret:project.env.DISCORD_CLIENT_SECRET,publicKey:project.env.DISCORD_PUBLIC_KEY,wallet,loginLimiter:new CloudLoginLimit(project.state),defer:p=>project.ctx.waitUntil(project.track(p)),operations:{isReady:()=>project.ready(),recordRequest:()=>{}}});
  wallet.duelAnnouncementWake=()=>{if(duelAnnouncements){duelAnnouncements.wake();project.ctx.waitUntil(project.schedule(1000));}};
  return {settings,store,service,highlights,duelAnnouncements,visits,backup,compactDaily,copies,compactSource,vault,leaderboard,members,handler,wallet};
}
