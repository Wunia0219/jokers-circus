import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {walletSettings} from '../server/wallet/settings.js';
import {checkinRewards} from '../server/wallet/weekly-checkin.js';
import {commandChannels,testCommandProfile} from '../server/discord/discord-channel-scope.js';
import {CasinoBot,casinoBotSettings} from '../server/discord/casino-bot.js';
import {highlightAnnouncement} from '../server/discord/highlight-card.js';
import {casinoPreviewCommand} from '../server/discord/casino-preview.js';
import {visitMessage} from '../server/discord/casino-visits.js';
import {handleCommand} from '../server/discord/commands.js';
import {completeDeferredCommand} from '../server/discord/deferred-command.js';
import {highlightSettings} from '../server/discord/highlights.js';
const guild='100000000000000001',channel='100000000000000002',applicationId='100000000000000003',token='isolated-bot-token-'.repeat(3);
test('arcade release configs share commands, rewards and notices while keeping test mentions inert',async()=>{
  async function exercise(stage){
    const config=JSON.parse(readFileSync(new URL('../wrangler.arcade-'+stage+'.jsonc',import.meta.url),'utf8'));
    const env=config.vars;
    assert.equal(env.APP_ENV,stage);
    assert.equal(env.ARCADE_RELEASE_ENABLED,'true');
    assert.equal(testCommandProfile(env),stage==='test'?'test-parity':null);
    assert.equal(env.ARCADE_CG_PREVIEW_ALL==='true',stage==='test');
    const settings=walletSettings(env,{cloud:true});
    const {botSettings:bot}=highlightSettings({...env,DISCORD_BOT_TOKEN:token},{
      guildIds:new Set(settings.guildIds),assertGuild:id=>assert.deepEqual(settings.guildIds,[id]),
    });
    assert.deepEqual(commandChannels(env),[bot.channel]);
    const posts=[];
    const sender=new CasinoBot({...bot,fetchImpl:async(url,options)=>{
      if(url.endsWith('/users/@me'))return Response.json({id:bot.applicationId,bot:true});
      if(url.endsWith('/channels/'+bot.channel))return Response.json({id:bot.channel,guild_id:bot.guild,type:0});
      assert.ok(url.endsWith('/channels/'+bot.channel+'/messages'));
      posts.push(JSON.parse(options.body instanceof FormData?options.body.get('payload_json'):options.body));
      return Response.json({id:'100000000000000004',channel_id:bot.channel});
    }});
    const win=highlightAnnouncement({name:'Player',user:'100000000000000009',tier:'mega',multiplier:100});
    assert.equal((await sender.send(win,'win:1')).kind,'sent');
    assert.equal((await sender.sendLeaderboard({embeds:[{title:'排行榜'}]},'promotion:1')).kind,'sent');
    return {bot,posts,rewards:checkinRewards(settings.weeklyRewards),roles:settings.adminRoles};
  }
  const live=await exercise('production'),qa=await exercise('test');
  for(const key of ['applicationId','guild','channel'])assert.notEqual(qa.bot[key],live.bot[key]);
  assert.deepEqual(qa.rewards,live.rewards);
  assert.deepEqual(qa.roles,live.roles);
  assert.deepEqual(qa.posts[0],live.posts[0]);
  assert.match(live.bot.leaderboardRoleId,/^\d{17,20}$/);
  assert.deepEqual(live.posts[1].allowed_mentions,{parse:[],roles:[live.bot.leaderboardRoleId]});
  assert.deepEqual(qa.posts[1],{...live.posts[1],content:'@試運者',allowed_mentions:{parse:[]}});
});
function fixture({identity=applicationId,destination=guild,send}={}){
  const calls=[];let now=1000;
  const bot=new CasinoBot({guild,channel,applicationId,token,clock:()=>now,fetchImpl:async(url,options)=>{
    calls.push({url,options});assert.equal(options.headers.Authorization,'Bot '+token);assert.equal(options.redirect,'error');
    if(url.endsWith('/users/@me'))return Response.json({id:identity,bot:true});
    if(url.endsWith('/channels/'+channel))return Response.json({id:channel,guild_id:destination,type:0});
    return send?send(options):Response.json({id:'100000000000000004',channel_id:channel});
  }});return {bot,calls,advance(ms){now+=ms;}};
}
test('bot REST posts individual wins and pings only the verified recipient',async()=>{
  const recipient='100000000000000009',f=fixture(),payload=highlightAnnouncement({name:'@everyone',user:recipient,tier:'mega',multiplier:100});
  assert.equal('flags' in payload,false);assert.doesNotMatch(JSON.stringify(payload),/10 分鐘/);
  assert.equal(payload.embeds[0].image.url,'attachment://mega-win.png');
  assert.equal((await f.bot.send(payload,'win:1')).kind,'sent');assert.equal((await f.bot.send(payload,'win:1')).kind,'sent');
  const posts=f.calls.filter(c=>c.options.method==='POST').map(c=>JSON.parse(c.options.body.get('payload_json')));
  assert.equal(posts[0].nonce,posts[1].nonce);assert.equal(posts[0].enforce_nonce,true);assert.deepEqual(posts[0].allowed_mentions,{parse:[],users:[recipient]});assert.equal('username' in posts[0],false);
  assert.ok(posts[0].content.includes(`<@${recipient}>`));assert.doesNotMatch(posts[0].content,/@everyone/);
  assert.equal(posts[0].components[0].components[0].label,'開啟遊戲');
  assert.equal(posts[0].components[0].components[0].style,1);
  await f.bot.send({content:'@everyone <@&100000000000000099>',allowed_mentions:{parse:['everyone','roles','users'],roles:['100000000000000099'],users:['bad',recipient,recipient]}},'negative');
  const last=JSON.parse(f.calls.at(-1).options.body);assert.deepEqual(last.allowed_mentions,{parse:[],users:[recipient]});
  assert.equal(last.components,undefined);
});
test('simultaneous notifications share verification and retain separate deliveries',async()=>{
  const {bot,calls}=fixture();
  const results=await Promise.all(['one','two'].map(id=>bot.send({content:id},id)));
  assert.deepEqual(results.map(r=>r.kind),['sent','sent']);
  assert.equal(calls.filter(c=>c.url.endsWith('/users/@me')).length,1);
  assert.equal(calls.filter(c=>c.url.endsWith('/channels/'+channel)).length,1);
  assert.equal(calls.filter(c=>c.options.method==='POST').length,2);
});
test('wrong bot or guild never receives a message',async()=>{
  for(const options of [{identity:'100000000000000008'},{destination:'100000000000000009'}]){
    const f=fixture(options);assert.equal((await f.bot.send({content:'test'},'one')).kind,'retry');assert.equal(f.calls.some(c=>c.options.method==='POST'),false);
  }
});
test('new cards upload only to the original private reply, with accessible text and the rendered image',async()=>{
  const user='100000000000000009';
  const interaction={type:2,application_id:applicationId,token:'isolated-interaction-token',guild_id:guild,
    channel_id:channel,member:{user:{id:user}},data:{name:'推播預覽',options:[{name:'樣式',value:'exit-mixed'}]}};
  const wallet={store:{environment:'test',backend:'firestore',validate:(g,u)=>assert.deepEqual([g,u],[guild,user])},
    commandChannelIds:[channel],casinoPreview:true};
  const handle=(i,w=wallet)=>handleCommand(i,w.store,[],w.commandChannelIds,w);
  assert.equal((await handle(interaction)).data.flags,64);
  for(const [i,w] of [[{...interaction,channel_id:user},wallet],
    [interaction,{...wallet,store:{...wallet.store,environment:'production'}}],
    [interaction,{...wallet,casinoPreview:false}],
    [{...interaction,data:{...interaction.data,options:[{name:'樣式',value:'loss'}]}},wallet]]){
    assert.equal((await handle(i,w)).data.previewCard,undefined);
  }
  const samples={
    'exit-mixed':['本次戲籌變化 +2,400','老虎機 12 局：−600','野球拳 入場 2 場 · 通關 1 場：+3,000'],
    'timeout-receipt':['本次戲籌變化 +2,400','老虎機 12 局：−600','野球拳 入場 2 場 · 通關 1 場：+3,000'],
    'exit-slot':['本次戲籌變化 −850','老虎機 18 局：−850'],
    'exit-duel':['本次戲籌變化 0','野球拳 入場 5 場 · 通關 1 場：0'],
    'clear-dealer':['命運荷官','累積 2 勝','2,500'], 'clear-youran':['優然','累積 3 勝','5,000'],
    'clear-xiache':['夏澄','累積 5 勝','10,000'], 'clear-selo':['瑟洛','累積 7 勝','25,000'],
    'clear-wanshi':['萬世','累積 9 勝','50,000'],
  };
  const uploads=new Set();
  for(const [choice,fragments] of Object.entries(samples)){
    const i={...interaction,data:{...interaction.data,options:[{name:'樣式',value:choice}]}};
    assert.equal(await completeDeferredCommand(i,wallet,{fetchImpl:async(url,options)=>{
      assert.equal(url,`https://discord.com/api/v10/webhooks/${applicationId}/${i.token}/messages/@original`);
      assert.equal(options.method,'PATCH');
      const data=JSON.parse(options.body.get('payload_json'));
      assert.deepEqual(data.allowed_mentions,{parse:[]});
      assert.equal(data.previewCard,undefined);
      const receipt=choice.startsWith('exit-')||choice==='timeout-receipt',filename=receipt?'casino-arcade-receipt.png':`${choice}.webp`;
      if(choice==='timeout-receipt')assert.match(data.content,/暫時離開賭場/);
      assert.equal(data.arcadeReceipt,undefined);
      assert.equal(data.embeds[0].image.url,`attachment://${filename}`);
      assert.equal(data.components[0].components[0].label,'開啟遊戲');
      const alt=data.attachments[0].description;
      for(const fragment of fragments)assert.ok(alt.includes(fragment),alt);
      const file=options.body.get('files[0]'),bytes=Buffer.from(await file.arrayBuffer());
      assert.equal(file.name,filename);assert.equal(file.type,receipt?'image/png':'image/webp');
      if(receipt)assert.equal(bytes.toString('hex',0,8),'89504e470d0a1a0a');
      else{assert.equal(bytes.toString('ascii',0,4),'RIFF');assert.equal(bytes.toString('ascii',8,16),'WEBPVP8L');}
      assert.ok(bytes.length<512*1024);
      uploads.add(bytes.toString('base64'));
      return Response.json({});
    }}),true);
  }
  assert.equal(uploads.size,8);
});

test('timeout and leaderboard previews are private and use complete sample content without pings',async()=>{
  const user='100000000000000009';
  const store={environment:'test',backend:'firestore',validate(){}};
  const preview=async(choice,channelId=channel)=>(await handleCommand({type:2,guild_id:guild,channel_id:channelId,
    member:{user:{id:user}},data:{name:'推播預覽',options:[{name:'樣式',value:choice}]}},store,[],[channel],{casinoPreview:true})).data;
  const choices=casinoPreviewCommand.options[0].choices;
  assert.ok(choices.length<=25);
  assert.deepEqual(choices.filter(choice=>choice.value.startsWith('leaderboard-')).map(choice=>choice.value),['leaderboard-promotion']);
  const expected={'timeout-idle':/暫時離開賭場.*這次還沒下注/,'timeout-receipt':/暫時離開賭場/,
    'leaderboard-entry':/第 12 名 → 第 10 名（\*\*上升 2 名\*\*）/,'leaderboard-promotion':/第 6 名 → 第 2 名（\*\*上升 4 名\*\*）/};
  for(const [choice,copy] of Object.entries(expected)){
    assert.equal(choices.filter(option=>option.value===choice).length,choice==='leaderboard-entry'?0:1);
    const result=await preview(choice);
    assert.equal(result.flags,64);
    assert.deepEqual(result.allowed_mentions,{parse:[]});
    if(!choice.startsWith('leaderboard-')){
      assert.match(result.content,copy);
      assert.equal(Boolean(result.arcadeReceipt),choice==='timeout-receipt');
      continue;
    }
    assert.equal(result.content,'@試運者');
    const [embed]=result.embeds;
    assert.equal(embed.title,'排行榜 · 名次晉升');
    assert.match(embed.description,copy);
    assert.ok(embed.description.startsWith(`名稱待同步（<@${user}>）\n`));
    assert.equal(embed.image.url,'attachment://casino-leaderboard.png');
    assert.equal(result.leaderboardReceipt.previous-result.leaderboardReceipt.current,choice==='leaderboard-entry'?2:4);
    assert.equal(result.leaderboardReceipt.board,choice==='leaderboard-entry'?'cycle-total':'cycle-slot');
    if(choice==='leaderboard-promotion'){
      assert.deepEqual(embed.description.split('\n').slice(1),['','**月排名**',
        '總投入　第 8 名 → 第 5 名（**上升 3 名**）','老虎機　第 6 名 → 第 2 名（**上升 4 名**）',
        '','**總排名**','老虎機　第 12 名 → 第 11 名（**上升 1 名**）']);
      assert.equal(result.leaderboardReceipt.description,'月排名 · 老虎機　第 6 名 → 第 2 名（上升 4 名）');
    }
    assert.doesNotMatch(JSON.stringify(result),/<@&/);
    assert.equal((await preview(choice,user)).content,undefined);
  }
});

test('existing casino visit receipts still send through the bot',async()=>{
  const f=fixture();
  const start={net:0,rounds:0,bet:0,payout:0,balance:1506};
  assert.equal((await f.bot.send(visitMessage({name:'測試玩家',start},
    {net:1498,rounds:43,bet:2000,payout:3498,balance:3004},'closed'),'visit:receipt')).kind,'sent');
  const sent=JSON.parse(f.calls.at(-1).options.body.get('payload_json'));
  assert.equal(sent.enforce_nonce,true);assert.ok(sent.nonce);
});
test('framed previews launch for any member in the game channel without granting chips',async()=>{
  const user='100000000000000009', anotherMember='100000000000000008';
  const store={environment:'test',backend:'firestore',validate:(g,u)=>{
    assert.equal(g,guild);
    assert.ok([user,anotherMember].includes(u));
  }};
  const interaction={type:2,guild_id:guild,channel_id:channel,member:{user:{id:user}},
    data:{name:'推播預覽'}};
  for(const choice of ['big','super','mega','exit-mixed','exit-slot','exit-duel','clear-wanshi','grant','enter','idle']){
    const preview=await handleCommand({...interaction,data:{...interaction.data,options:[{name:'樣式',value:choice}]}},
      store,[],[channel],{casinoPreview:true});
    assert.equal(preview.data.flags,64);
    assert.deepEqual(preview.data.allowed_mentions,{parse:[]});
    if(['enter','idle','exit-mixed','exit-slot','exit-duel'].includes(choice)){
      assert.ok(preview.data.content.includes(`<@${user}>`));
      assert.doesNotMatch(preview.data.content,/測試玩家/);
      assert.match(preview.data.content,choice==='enter'?/入場/:/離場/);
      assert.equal(preview.data.content.includes('這次還沒下注'),choice==='idle');
    }
    if(['enter','idle','grant'].includes(choice)){
      assert.equal(preview.data.components.length,1);
      assert.equal(preview.data.components[0].components[0].type,3);
      continue;
    }
    const button=preview.data.components[0].components[0];
    assert.equal(button.label,'開啟遊戲');
    assert.equal(button.style,1);
    const click={...interaction,type:3,member:{user:{id:anotherMember}},
      data:{component_type:2,custom_id:button.custom_id}};
    assert.deepEqual(await handleCommand(click,store,[],[channel]),{type:12});
    assert.equal((await handleCommand({...click,channel_id:anotherMember},store,[],[channel])).type,4);
    assert.equal((await handleCommand(click,store)).type,4);
    assert.equal((await handleCommand({...click,type:5},store,[],[channel])).type,4);
  }
});
test('provider rate limits are honored without shortening long waits; uncertain network writes are quarantined',async()=>{
  const f=fixture({send:()=>Response.json({retry_after:900},{status:429})});
  assert.equal((await f.bot.send({content:'test'},'one')).delay,900000);const n=f.calls.length;f.advance(1000);assert.equal((await f.bot.send({},'two')).kind,'retry');assert.equal(f.calls.length,n);
  const lost=fixture({send:()=>{throw new Error('network');}});assert.equal((await lost.bot.send({},'one')).kind,'uncertain');
});
test('feature requires explicit bot configuration and defaults off',()=>{
  const store={guildIds:new Set([guild]),assertGuild:g=>assert.equal(g,guild)};
  assert.equal(casinoBotSettings({},store),null);assert.throws(()=>casinoBotSettings({DISCORD_CASINO_ENABLED:'true'},store));
  const settings=casinoBotSettings({DISCORD_CASINO_ENABLED:'true',DISCORD_CLIENT_ID:applicationId,DISCORD_CASINO_CHANNEL_ID:channel,DISCORD_BOT_TOKEN:token},store);assert.equal(settings.guild,guild);
});
test('test parity enables only the configured text channel and the test role mention',async()=>{
  const role='100000000000000009',other='100000000000000008';
  const store={guildIds:new Set([guild]),assertGuild:g=>assert.equal(g,guild)};
  const env={APP_ENV:'test',DISCORD_COMMAND_PROFILE:'test-parity',DISCORD_CASINO_ENABLED:'true',
    DISCORD_CASINO_GUILD_ID:guild,DISCORD_CLIENT_ID:applicationId,DISCORD_CASINO_CHANNEL_ID:channel,
    DISCORD_COMMAND_CHANNEL_IDS:channel,DISCORD_BOT_TOKEN:token,DISCORD_LEADERBOARD_ROLE_ID:role};
  const off={...env,DISCORD_CASINO_ENABLED:'false'};
  assert.equal(casinoBotSettings(off,store),null);
  assert.throws(()=>highlightSettings({...off,DISCORD_HIGHLIGHTS_WEBHOOK_URL:'https://discord.com/api/webhooks/'+other+'/fixture'},store));
  for(const changes of [{DISCORD_COMMAND_PROFILE:'test-simple'},{DISCORD_COMMAND_CHANNEL_IDS:''},
    {DISCORD_COMMAND_CHANNEL_IDS:other},{DISCORD_COMMAND_CHANNEL_IDS:channel+','+other}]){
    assert.throws(()=>casinoBotSettings({...env,...changes},store),/sole test guild and command channel/);
  }
  assert.throws(()=>casinoBotSettings(env,{...store,guildIds:new Set([guild,other])}),/sole test guild and command channel/);
  const settings=casinoBotSettings(env,store),posts=[];
  assert.equal(settings.leaderboardRoleId,role);
  let type=5;
  const bot=new CasinoBot({...settings,fetchImpl:async(url,options)=>{
    const path=new URL(url).pathname;
    if(path.endsWith('/users/@me'))return Response.json({id:applicationId,bot:true});
    if(path.endsWith('/channels/'+channel))return Response.json({id:channel,guild_id:guild,type});
    assert.equal(path,'/api/v10/channels/'+channel+'/messages');
    posts.push(JSON.parse(options.body));
    return Response.json({id:other,channel_id:channel});
  }});
  assert.equal((await bot.sendLeaderboard({},'test:one')).kind,'retry');
  assert.equal(posts.length,0);
  type=0;
  assert.equal((await bot.sendLeaderboard({},'test:one')).kind,'sent');
  assert.equal(posts[0].content,`<@&${role}>`);
  assert.deepEqual(posts[0].allowed_mentions,{parse:[],roles:[role]});
});
test('the grant preview attaches the sample receipt to the private reply without a ping',async()=>{
  const user='100000000000000009';
  const interaction={type:2,application_id:applicationId,token:'isolated-interaction-token',guild_id:guild,
    channel_id:channel,member:{user:{id:user}},data:{name:'推播預覽',options:[{name:'樣式',value:'grant'}]}};
  const wallet={store:{environment:'test',backend:'firestore',validate:()=>{}},commandChannelIds:[channel],casinoPreview:true};
  assert.equal(await completeDeferredCommand(interaction,wallet,{fetchImpl:async(url,options)=>{
    assert.match(url,/\/messages\/@original$/);
    assert.equal(options.method,'PATCH');
    const data=JSON.parse(options.body.get('payload_json'));
    assert.match(data.content,/名稱待同步（<@100000000000000009>）/);
    assert.deepEqual(data.allowed_mentions,{parse:[]});
    assert.equal(data.embeds[0].image.url,'attachment://casino-grant.png');
    assert.equal(data.attachments[0].description,'這次獲得 +500 戲籌');
    assert.equal(data.components.length,1);
    assert.equal(data.components[0].components[0].placeholder,'切換通知範例');
    assert.equal(options.body.get('files[0]').type,'image/png');
    return Response.json({});
  }}),true);
});

test('private preview menu replaces old attachments, respects scope and never posts a notification',async()=>{
  const user='100000000000000009';
  const store={environment:'test',backend:'firestore',validate:()=>{}};
  const i={type:2,guild_id:guild,channel_id:channel,member:{user:{id:user}},data:{name:'推播預覽',options:[{name:'樣式',value:'grant'}]}};
  const open=await handleCommand(i,store,[],[channel],{casinoPreview:true});
  const menu=open.data.components[0].components[0];
  assert.equal(menu.options.find(o=>o.default).value,'grant');
  assert.ok(menu.options.length<=25);
  const interaction={...i,type:3,message:{flags:64},data:{custom_id:menu.custom_id,values:['enter']}};
  const switched=await handleCommand(interaction,store,[],[channel],{casinoPreview:true});
  assert.equal(switched.type,7);
  assert.deepEqual(switched.data.attachments,[]);
  assert.deepEqual(switched.data.allowed_mentions,{parse:[]});
  assert.equal(switched.data.components.at(-1).components[0].options.find(o=>o.default).value,'enter');
  for(const [input,env] of [[{...interaction,member:{user:{id:applicationId}}},store],[interaction,{...store,environment:'production'}]]){
    const denied=await handleCommand(input,env,[],[channel],{casinoPreview:true});
    assert.equal(denied.data.embeds[0].color,0xc85c76);
    assert.deepEqual(denied.data.components,[]);
  }
});
