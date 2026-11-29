import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,generateKeyPairSync,sign} from 'node:crypto';
import {WalletStore} from '../server/wallet/wallet.js';
import {handleCommand,commandDefinitions} from '../server/discord/commands.js';
import {panelId,deferWalletInteraction} from '../server/discord/discord-panel.js';
import {createActivityServer} from '../server/http/app.js';
import {createGrantNotifier,GrantNotifications} from '../server/discord/grant-notification.js';
import {CasinoBot} from '../server/discord/casino-bot.js';
const guild='100000000000000001',actor='100000000000000002',target='100000000000000003',channel='100000000000000004';
let serial=0n;
const snowflake=(offset=0)=>String((BigInt(Date.now()+offset)-1420070400000n)<<22n|(++serial%4194304n));
const base=()=>({type:2,id:snowflake(),guild_id:guild,channel_id:channel,member:{user:{id:actor},permissions:'8',roles:[]},data:{name:'戲籌管理'}});
const component=(custom_id,values)=>({...base(),type:3,message:{flags:64},data:{custom_id,...(values?{values}:{})}});
const control=(r,name)=>r.data.components.flatMap(row=>row.components).find(c=>c.label===name||c.placeholder===name);
const click=(r,name,values)=>({...component(control(r,name).custom_id,values),message:{flags:64|(r.data.flags||0)}});
const frameText=data=>data.components[0].components.map(c=>c.content).join('\n');
const form=(r,fields,rootResolved=false)=>({...base(),type:5,data:{custom_id:r.data.custom_id,
  components:Object.entries(fields).map(([custom_id,value])=>({type:18,component:custom_id==='member'?{type:5,custom_id,values:[value],...(!rootResolved?{resolved:{members:{[value]:{}},users:{[value]:{id:value}}}}:{})}:custom_id==='notify'?{type:3,custom_id,values:Array.isArray(value)?value:[value]}:{type:4,custom_id,value}})),
  ...(rootResolved?{resolved:{members:{[fields.member]:{}},users:{[fields.member]:{id:fields.member}}}}:{})}});
function fixture(t){const s=new WalletStore({guildIds:[guild],environment:'production',spinDelay:0});t.after(()=>s.close());return s;}
const run=(i,s,notifyGrant)=>handleCommand(i,s,[],[channel],{notifyGrant});

test('wallets, history and reset reports identify players even when a guild lookup fails',async t=>{
  const store=fixture(t),other='100000000000000005';
  store.grant(guild,actor,target,10,'test',randomUUID());
  store.state(guild,other);
  const leaderboard={resolveNames:async(g,ids)=>{
    assert.equal(g,guild);
    return new Map(ids.map(id=>[id,id===target?'群內暱稱':null]));
  }};
  const perform=i=>handleCommand({...i,member:{...i.member,nick:'管理員'}},store,[],[channel],{leaderboard});
  const panel=await perform(base()),roster=await perform(click(panel,'玩家戲籌'));
  assert.equal(panel.data.flags,64);assert.equal(panel.data.embeds[0].footer,undefined);
  assert.doesNotMatch(frameText(roster.data),/只有你看得到/);
  const labels=frameText(roster.data).split('\n').map(line=>line.split(' · ')[0]);
  assert.ok(labels.includes(`<@${target}>`));
  assert.ok(labels.includes(`<@${other}> 名稱待同步（ID ${other}）`));
  assert.equal(roster.data.components[0].type,17);assert.doesNotMatch(frameText(roster.data),/群內名稱|群內暱稱/);
  assert.deepEqual(roster.data.allowed_mentions,{parse:[],users:[target,other]});
  const history=await perform(form(await perform(click(panel,'查詢紀錄')),{member:target}));
  assert.ok(history.data.embeds[0].description.includes(`<@${target}>`));
  assert.ok(history.data.embeds[0].fields.some(row=>row.value.includes(`<@${actor}>`)));
  leaderboard.resolveNames=async()=>{throw Error('Discord unavailable');};
  const confirm=await perform(click(panel,'重設全群'));
  const report=await perform(click(confirm,'確認重設全群'));
  const saved=await perform(click(confirm,'上次重設報表'));
  assert.deepEqual(saved.data.embeds[0].fields,report.data.embeds[0].fields);
  assert.ok(saved.data.embeds[0].fields.some(row=>row.value===`<@${target}> 名稱待同步（ID ${target}）`));
  assert.deepEqual(saved.data.allowed_mentions,{parse:[]});
});

test('successful reversal deletes the corresponding notice; deletion retry never repeats settlement',async t=>{
  const s=fixture(t);for(const method of ['grant','reverse']){const original=s[method].bind(s);s[method]=(...args)=>{const r=original(...args);return {...r,entry:s.db.prepare('SELECT * FROM ledger WHERE id=?').get(r.entry.id)};};}
  const values=new Map();let deletion='retry',deletes=0;
  const notices=new GrantNotifications({bot:{guild,channel,applicationId:actor,send:async()=>({kind:'sent',messageId:target}),removeMessage:async()=>{deletes++;return {kind:deletion};}},commandChannelIds:[channel],state:{get:k=>values.get(k),set:(k,v)=>values.set(k,v)}});
  const effects={notifyGrant:notices.notify.bind(notices),removeGrantNotice:notices.remove.bind(notices),retryGrantNotice:notices.retry.bind(notices)},perform=i=>handleCommand(i,s,[],[channel],effects);
  const panel=await perform(base()),modal=await perform(click(panel,'發放戲籌')),granted=await perform(form(modal,{member:target,amount:'500',reason:'test',notify:'yes'}));
  const revoke=await perform(click(granted,'收回這筆發放')),submission=form(revoke,{reason:'更正'}),reversed=await perform(submission);
  assert.equal(s.state(guild,target).balance,10000);assert.match(reversed.data.embeds[0].description,/尚未刪除/);assert.equal(deletes,1);
  deletion='deleted';const retried=await perform(click(reversed,'重試刪除通知'));assert.match(retried.data.embeds[0].description,/通知已刪除/);assert.equal(s.state(guild,target).balance,10000);assert.equal(deletes,2);
  await perform(submission);assert.equal(deletes,2);assert.equal(s.db.prepare("SELECT COUNT(*) n FROM ledger WHERE kind='reversal'").get().n,1);
  const next=await perform(click(panel,'發放戲籌')),again=await perform(form(next,{member:target,amount:'500',reason:'test',notify:'yes'}));s.spin(guild,target,20,'after-grant-spin-0001');
  // Force the debit to fail. A financial failure must never invoke deletion.
  s.reverse=()=>{throw Object.assign(new Error('balance unavailable'),{status:409});};await perform(form(await perform(click(again,'收回這筆發放')),{reason:'test'}));assert.equal(deletes,2);
});

test('two simple slash roots open a private zero-read menu; only the game awards checkin',async()=>{
  assert.deepEqual(commandDefinitions.map(c=>[c.name,c.options]),[['戲籌',[]],['戲籌管理',[]]]);
  const s={environment:'production',grantMax:1000,validate:()=>{},state:()=>assert.fail('menu must not load wallets'),checkin:()=>assert.fail('retired command must not award')};
  const panel=await run(base(),s);assert.equal(panel.data.flags,64);assert.deepEqual(panel.data.allowed_mentions,{parse:[]});
  assert.deepEqual(panel.data.components.flatMap(r=>r.components.map(c=>c.label)),['玩家戲籌','發放戲籌','查詢紀錄','重設全群']);
  const retired=base();retired.data.name='簽到';const r=await run(retired,s);assert.equal(r.data.embeds[0].title,'請在遊戲內簽到');
  const go=click(r,'開啟遊戲');go.member.permissions='0';assert.deepEqual(await run(go,s),{type:12});
  for(const name of ['發放戲籌','查詢紀錄'])assert.equal((await run(click(panel,name),s)).type,9);
});

test('roster advances and returns to the first page without scanning skipped rows or writing the database',async t=>{
  const s=fixture(t);for(let n=0;n<43;n++)s.state(guild,String(100000000000000100n+BigInt(n)));
  const writes=s.db.prepare('SELECT COUNT(*) n FROM ledger').get().n,panel=await run(base(),s),first=await run(click(panel,'玩家戲籌'),s);
  const second=await run(click(first,'下一頁'),s),third=await run(click(second,'下一頁'),s);
  const rows=r=>frameText(r.data).split('\n').filter(line=>line.includes('已遊玩'));assert.equal(rows(third).length,3);assert.equal(control(third,'下一頁'),undefined);
  const again=await run(click(third,'回到第一頁'),s);
  assert.deepEqual(rows(again),rows(first));assert.match(frameText((await run(click(again,'返回管理面板'),s)).data),/戲籌管理/);
  assert.equal(control(again,'回到第一頁'),undefined);assert.equal(s.db.prepare('SELECT COUNT(*) n FROM ledger').get().n,writes);
  assert.equal(new Set([first,second,third].flatMap(rows)).size,43);
  assert.equal(first.type,7);assert.equal(first.data.flags,32768);
});

test('long names fit a full page of native mentions and the next page resumes at the following wallet',async t=>{
  const s=fixture(t),users=Array.from({length:23},(_,i)=>String(10000000000000000000n+BigInt(i)));
  const wallets=users.map(user=>({user,balance:Number.MAX_SAFE_INTEGER,rounds:Number.MAX_SAFE_INTEGER}));
  s.playerWallets=(_guild,{after})=>{
    const remaining=wallets.filter(w=>w.user>after),rows=remaining.slice(0,20);
    return {rows,next:remaining.length>rows.length?rows.at(-1).user:null,time:new Date().toISOString()};
  };
  const perform=i=>handleCommand(i,s,[],[channel],{leaderboard:{resolveNames:async(g,ids)=>new Map(ids.map(id=>[id,'🥳'.repeat(48)]))}});
  const panel=await perform(base()),first=await perform(click(panel,'玩家戲籌')),next=await perform(click(first,'下一頁'));
  for(const r of [first,next])assert.ok(frameText(r.data).length<=4000);
  assert.equal(first.data.allowed_mentions.users.length,20);
  const displayed=[first,next].flatMap(r=>[...frameText(r.data).matchAll(/<@(\d+)>/g)].map(m=>m[1]));
  assert.deepEqual(displayed,users);
});

test('native forms resolve guild players and use the original form request for financial deduplication',async t=>{
  const s=fixture(t),panel=await run(base(),s),modal=await run(click(panel,'發放戲籌'),s);
  assert.equal(modal.type,9);assert.ok(modal.data.components.every(c=>c.type===18));assert.equal(modal.data.components[0].component.type,5);
  assert.equal(modal.data.components.length,4);
  const notification=modal.data.components[3];assert.equal(notification.label,'要通知收到戲籌的玩家嗎？');assert.equal(notification.component.type,3);
  assert.deepEqual(notification.component.options.map(o=>[o.label,o.value,!!o.default]),[['不通知本人','no',true],['通知本人','yes',false]]);
  const submission=form(modal,{member:target,amount:'500',reason:'活動獎勵'}),grant=await run(submission,s);assert.match(grant.data.embeds[0].description,/10,000 → \*\*10,500/);
  s.spin(guild,target,20,randomUUID());const balance=s.state(guild,target).balance;
  submission.id=snowflake();const retry=await run(submission,s);assert.match(retry.data.embeds[0].description,/沒有再次發放/);assert.equal(s.state(guild,target).balance,balance);
  const reverseModal=await run(click(grant,'收回這筆發放'),s),reverse=form(reverseModal,{reason:'更正誤發'});
  const reversed=await run(reverse,s);assert.match(reversed.data.embeds[0].description,/原始發放紀錄保留/);const after=s.state(guild,target).balance;
  reverse.id=snowflake();assert.match((await run(reverse,s)).data.embeds[0].description,/沒有再次扣除/);assert.equal(s.state(guild,target).balance,after);
  const queryModal=await run(click(panel,'查詢紀錄'),s),history=await run(form(queryModal,{member:target},true),s);
  assert.match(JSON.stringify(history.data.embeds[0].fields),/已收回/);
  const malformed=form(modal,{member:target,amount:'0',reason:'bad'});assert.match((await run(malformed,s)).data.embeds[0].description,/正整數/);
  const bot=form(queryModal,{member:target});bot.data.components[0].component.resolved.users[target].bot=true;
  assert.match((await run(bot,s)).data.embeds[0].description,/真人/);
});

test('grant notices opt in, use committed amounts, ping only the recipient and do not repeat on concurrent submissions',async t=>{
  const s=fixture(t),posts=[],applicationId='100000000000000009';
  // The cloud store returns the full committed ledger row; SQLite's public
  // result has only the amount/balances. Adapt this fixture to the cloud shape.
  const grant=s.grant.bind(s);s.grant=(...args)=>{const r=grant(...args);return {...r,entry:{...s.db.prepare('SELECT * FROM ledger WHERE id=?').get(r.entry.id)}};};
  const bot=new CasinoBot({guild,channel,applicationId,token:'fixture-bot-token',fetchImpl:async(url,options)=>{
    if(url.endsWith('/users/@me'))return Response.json({id:applicationId,bot:true});
    if(url.endsWith('/channels/'+channel))return Response.json({id:channel,guild_id:guild,type:0});
    assert.equal(url,'https://discord.com/api/v10/channels/'+channel+'/messages');
    assert.ok(options.body instanceof FormData);
    const image=options.body.get('files[0]');assert.equal(image.name,'casino-grant.png');
    assert.equal(Buffer.from(await image.arrayBuffer()).subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    posts.push(JSON.parse(options.body.get('payload_json')));return Response.json({id:snowflake(),channel_id:channel});
  }}),notify=createGrantNotifier(bot,[channel]),panel=await run(base(),s);
  for(const preference of [undefined,'no']){
    const modal=await run(click(panel,'發放戲籌'),s),fields={member:target,amount:'100',reason:'quiet'};
    if(preference)fields.notify=preference;
    const r=await run(form(modal,fields),s,notify);assert.match(r.data.embeds[0].description,/未通知本人/);
  }
  assert.equal(posts.length,0);
  const modal=await run(click(panel,'發放戲籌'),s),submission=form(modal,{member:target,amount:'500',reason:'@everyone <@&100000000000000099> **活動**',notify:'yes'});
  const selected=submission.data.components[0].component.resolved;
  selected.members[target].nick='收件者 @everyone';
  selected.users[target].global_name='另一個名字';
  const results=await Promise.all([run(submission,s,notify),run({...submission,id:snowflake()},s,notify)]);
  assert.equal(s.state(guild,target).balance,10700);assert.equal(posts.length,1);
  assert.ok(results.some(r=>r.data.embeds[0].title==='這筆已經發放過'));
  assert.ok(results.every(r=>r.data.flags===64));assert.deepEqual(posts[0].allowed_mentions,{parse:[],users:[target]});
  assert.match(posts[0].content,new RegExp(`<@${target}>.*500`));assert.equal(posts[0].enforce_nonce,true);
  assert.ok(posts[0].content.startsWith(`<@${target}>，`));assert.match(posts[0].embeds[0].footer.text,/^紀錄編號：\S+$/);
  selected.members[target].nick='後來改名';
  const replay=await run({...submission,id:snowflake()},s,notify);
  assert.ok(replay.data.embeds[0].description.includes(`<@${target}>`));
  assert.doesNotMatch(replay.data.embeds[0].description,/收件者|後來改名|當時名稱/);
  assert.equal(posts.length,1);
  assert.doesNotMatch(JSON.stringify(posts[0].embeds),/@everyone|<@&|10,700/);
  assert.match(results.find(r=>r.data.embeds[0].title==='戲籌已發放').data.embeds[0].description,/已在遊玩文字頻道發送通知/);
  await run({...submission,id:snowflake()},s,notify);assert.equal(posts.length,1);
});

test('invalid choices and unauthorized grant forms never mutate or send notifications',async t=>{
  const s=fixture(t),panel=await run(base(),s),modal=await run(click(panel,'發放戲籌'),s);
  for(const notify of ['bad',['yes','no']]){
    const r=await run(form(modal,{member:target,amount:'500',reason:'test',notify}),s,()=>assert.fail('must not notify'));
    assert.equal(r.data.embeds[0].title,'請重新開啟面板');
  }
  const submission=form(modal,{member:target,amount:'500',reason:'test',notify:'yes'});
  const unauthorized=[i=>{i.member.permissions='0';},i=>{i.channel_id=target;},i=>{i.member.user.id=target;},i=>{i.guild_id=target;},i=>{i.data.custom_id=panelId(base(),'gs',snowflake(-31*60000));}];
  for(const mutate of unauthorized){const i=structuredClone(submission);mutate(i);assert.notEqual((await run(i,s,()=>assert.fail('must not notify'))).data.embeds[0].title,'戲籌已發放');}
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM ledger WHERE kind='grant'").get().n,0);
});

test('notification failures leave committed grants intact and retries cannot resend or turn a quiet grant into a notice',async t=>{
  const s=fixture(t),panel=await run(base(),s);
  for(const kind of ['retry','uncertain','unavailable','throw']){
    let calls=0;const notify=()=>{calls++;if(kind==='throw')throw new Error('private-provider-token');return {kind};};
    const modal=await run(click(panel,'發放戲籌'),s),submission=form(modal,{member:target,amount:'100',reason:'test',notify:'yes'});
    const r=await run(submission,s,notify);assert.equal(r.data.embeds[0].title,'戲籌已發放');assert.match(r.data.embeds[0].description,/戲籌已入帳/);assert.doesNotMatch(JSON.stringify(r),/private-provider-token/);
    await run(submission,s,notify);assert.equal(calls,1);
  }
  const modal=await run(click(panel,'發放戲籌'),s),quiet=form(modal,{member:target,amount:'100',reason:'test',notify:'no'});
  await run(quiet,s,()=>assert.fail('quiet'));
  quiet.data.components.find(c=>c.component.custom_id==='notify').component.values=['yes'];
  await run(quiet,s,()=>assert.fail('must not notify an existing quiet grant'));
  assert.equal(s.state(guild,target).balance,10500);
});

test('signed grant submissions acknowledge before notifying and preserve private results on HTTP redelivery',async t=>{
  const s=fixture(t);s.backend='firestore';
  const application='100000000000000009',key=generateKeyPairSync('ed25519'),publicKey=key.publicKey.export({type:'spki',format:'der'}).subarray(-32).toString('hex');
  let finishNotify,notices=0;const patches=[];
  const server=createActivityServer({clientId:application,publicKey,wallet:{store:s,commandChannelIds:[channel],notifyGrant:()=>{notices++;return new Promise(resolve=>{finishNotify=resolve;});}},fetchImpl:async(url,options)=>{
    assert.ok(url.endsWith('/messages/@original'));assert.equal(options.method,'PATCH');patches.push(JSON.parse(options.body));return Response.json({});
  }});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const send=async i=>{const raw=JSON.stringify({...i,application_id:application,token:'isolated-fixture-token'}),timestamp=String(Math.floor(Date.now()/1000));
    const r=await fetch(`http://127.0.0.1:${server.address().port}/api/interactions`,{method:'POST',headers:{'x-signature-timestamp':timestamp,'x-signature-ed25519':sign(null,Buffer.from(timestamp+raw),key.privateKey).toString('hex')},body:raw});return r.json();};
  const panel=await run(base(),s),modal=await run(click(panel,'發放戲籌'),s),submission=form(modal,{member:target,amount:'500',reason:'活動獎勵',notify:'yes'});
  assert.deepEqual(await send(submission),{type:5,data:{flags:64}});assert.equal(notices,1);assert.equal(patches.length,0);
  finishNotify({kind:'sent'});await server.drainCommands();assert.equal(patches[0].embeds[0].title,'戲籌已發放');assert.deepEqual(patches[0].allowed_mentions,{parse:[]});
  assert.deepEqual(await send({...submission,id:snowflake()}),{type:5,data:{flags:64}});await server.drainCommands();assert.equal(notices,1);assert.equal(patches[1].embeds[0].title,'這筆已經發放過');assert.equal(s.state(guild,target).balance,10500);
});

test('reset card captures actual balances at confirmation, preserves progress and cannot reset subsequent play twice',async t=>{
  const s=fixture(t);s.checkin(guild,target);const weekly=s.state(guild,target).weeklyCheckin,panel=await run(base(),s);
  const confirmation=await run(click(panel,'重設全群'),s);assert.equal(s.state(guild,target).balance,10500);
  s.grant(guild,actor,target,500,'just before reset',randomUUID());
  const confirmed=click(confirmation,'確認重設全群'),r=await run(confirmed,s);assert.match(r.data.embeds[0].fields[0].name,/11,000 → 10,000/);
  assert.deepEqual(s.state(guild,target).weeklyCheckin,weekly);assert.equal(s.state(guild,target).balance,10000);
  s.spin(guild,target,20,randomUUID());const balance=s.state(guild,target).balance;
  confirmed.id=snowflake();const repeat=await run(confirmed,s);assert.match(repeat.data.embeds[0].description,/沒有再次重設/);assert.equal(s.state(guild,target).balance,balance);
  assert.deepEqual(repeat.data.embeds[0].fields,r.data.embeds[0].fields);
  const modal=await run(click(panel,'查詢紀錄'),s),history=await run(form(modal,{member:target}),s),reset=history.data.embeds[0].fields.find(f=>f.name.includes('重設'));
  assert.doesNotMatch(JSON.stringify(reset),/[+-]1,?000/);
  const report=await run(click(history,'上次重設報表'),s);
  assert.deepEqual(report.data.embeds[0].fields,r.data.embeds[0].fields);
});

test('history filtering and pagination use buttons and retain within Discord component and text limits',async t=>{
  const s=fixture(t);for(let n=0;n<12;n++)s.grant(guild,actor,target,1,'*'.repeat(200),randomUUID());
  const panel=await run(base(),s),modal=await run(click(panel,'查詢紀錄'),s),first=await run(form(modal,{member:target}),s),next=await run(click(first,'更早的紀錄'),s);
  assert.equal(first.data.embeds[0].fields.length,10);assert.equal(next.data.embeds[0].fields.length,2);
  assert.equal(new Set([...first.data.embeds[0].fields,...next.data.embeds[0].fields].map(f=>f.name)).size,12);
  const category=control(next,'紀錄分類'),summary=await run(component(category.custom_id,['s']),s);assert.equal(summary.data.embeds[0].fields[0].value,'0');
  const period=control(summary,'查詢期間'),today=await run(component(period.custom_id,['1']),s);assert.match(today.data.embeds[0].description,/今天/);
  const card=first.data.embeds[0],size=card.author.name.length+card.title.length+card.description.length+(card.footer?.text.length??0)+card.fields.reduce((n,f)=>n+f.name.length+f.value.length,0);assert.ok(size<6000);assert.ok(first.data.components.length<=5);
  for(const r of [panel,modal,first,next,summary,today])for(const row of r.data.components)for(const c of row.components||[row.component])if(c.custom_id)assert.ok(c.custom_id.length<=100);
});

test('escaped history fields paginate at the last displayed transaction without losing rows',async t=>{
  const store=fixture(t),ids=Array.from({length:12},(_,i)=>9007199254740991-i);
  store.auditHistory=(_guild,_target,{before})=>({
    rows:ids.filter(id=>!before||id<before).map(id=>({
      id,actor,kind:'grant',recordCode:'R'+id,reversalCode:'R'+id,reversal_id:id,
      time:new Date().toISOString(),before:999999900000,after:1000000000000,delta:100000,reason:'*'.repeat(200),
    })),next:null,
  });
  const perform=i=>run({...i,member:{...i.member,nick:'*'.repeat(32)}},store);
  const panel=await perform(base()),modal=await perform(click(panel,'查詢紀錄'));
  const first=await perform(form(modal,{member:target})),second=await perform(click(first,'更早的紀錄'));
  const records=[];
  for(const response of [first,second]){
    const card=response.data.embeds[0];
    assert.ok([card.title,card.description,card.author.name,card.footer?.text,...card.fields.flatMap(f=>[f.name,f.value])].join('').length<=6000);
    records.push(...card.fields.map(f=>f.name));
  }
  assert.equal(records.length,12);
  assert.equal(new Set(records).size,12);
});

test('last-report button opens directly without an ID form; stale pagination cannot switch into another reset',async t=>{
  const s=fixture(t),panel=await run(base(),s),card=await run(click(panel,'重設全群'),s);
  assert.equal(deferWalletInteraction(click(card,'上次重設報表')),true);
  const empty=await run(click(card,'上次重設報表'),s);assert.equal(empty.data.embeds[0].title,'還沒有重設報表');
  assert.deepEqual(empty.data.components.flatMap(r=>r.components.map(c=>c.label)),['返回管理面板']);
  for(let n=0;n<21;n++)s.state(guild,String(100000000000000100n+BigInt(n)));
  s.resetWallets(guild,actor,randomUUID());const result=await run(click(card,'上次重設報表'),s);
  assert.equal(result.type,7);assert.equal(result.data.embeds[0].title,'上次重設報表');assert.equal(result.data.embeds[0].fields.length,20);
  assert.doesNotMatch(result.data.embeds[0].description,/報表編號/);
  const next=click(result,'下一頁'),page=await run(next,s);assert.equal(page.data.embeds[0].fields.length,1);assert.match(page.data.embeds[0].description,/第 2 \/ 2 頁/);
  s.resetWallets(guild,actor,randomUUID());assert.equal((await run(next,s)).data.embeds[0].title,'已有更新的重設報表');
});

test('every callback rechecks channel, owner, guild, role, form type and mutation expiry before any write',async t=>{
  const s=fixture(t);s.state(guild,target);const panel=await run(base(),s),confirmation=await run(click(panel,'重設全群'),s),ok=click(confirmation,'確認重設全群');
  const bad=[];let i=structuredClone(ok);i.channel_id=target;bad.push([i,/<#100000000000000004>/]);
  i=structuredClone(ok);i.member.permissions='0';bad.push([i,/需要管理員/]);
  i=structuredClone(ok);i.member.user.id=target;bad.push([i,/別人的面板/]);
  i=structuredClone(ok);i.guild_id=target;bad.push([i,/有開放遊戲/]);
  i=component(panelId(base(),'ra',snowflake(-31*60000)));bad.push([i,/重新開啟表單或確認卡/]);
  i=structuredClone(ok);i.type=5;i.data.components=[];bad.push([i,/重新輸入 \/戲籌管理/]);
  i=structuredClone(ok);i.data.custom_id='x'.repeat(101);bad.push([i,/重新輸入 \/戲籌管理/]);
  for(const [interaction,pattern]of bad)assert.match((await run(interaction,s)).data.embeds[0].description,pattern);
  assert.equal(s.history(guild,target).filter(r=>r.kind==='reset').length,0);
  assert.throws(()=>panelId(base(),'h','x'.repeat(100)),{code:'PANEL_INVALID'});
});

test('resetting a test ledger invalidates previously opened mutation cards',async t=>{
 const s=fixture(t);s.state(guild,target);
 const panel=await run(base(),s),confirmation=await run(click(panel,'重設全群'),s);
 s.resetAt=Date.now()+1;
 assert.match((await run(click(confirmation,'確認重設全群'),s)).data.embeds[0].description,/重新開啟/);
 assert.equal(s.history(guild,target).filter(r=>r.kind==='reset').length,0);
});

test('signed Firestore callbacks acknowledge updates immediately, while forms and launch remain synchronous',async t=>{
  const key=generateKeyPairSync('ed25519'),application='100000000000000009',publicKey=key.publicKey.export({type:'spki',format:'der'}).subarray(-32).toString('hex');
  let resolveRoster,patch;const store={backend:'firestore',environment:'production',validate:()=>{},grantMax:1000,playerWallets:()=>new Promise(resolve=>{resolveRoster=resolve;}),walletResetReport:async()=>{throw Object.assign(new Error('empty'),{code:'RESET_MISSING'});}};
  const server=createActivityServer({clientId:application,publicKey,wallet:{store,commandChannelIds:[channel]},fetchImpl:async(url,options)=>{patch=JSON.parse(options.body);return Response.json({});}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const send=async i=>{const body=JSON.stringify({...i,application_id:application,token:'fixture-token-1234567890'}),timestamp=String(Math.floor(Date.now()/1000));
    return (await fetch(`http://127.0.0.1:${server.address().port}/api/interactions`,{method:'POST',headers:{'x-signature-timestamp':timestamp,'x-signature-ed25519':sign(null,Buffer.concat([Buffer.from(timestamp),Buffer.from(body)]),key.privateKey).toString('hex')},body})).json();};
  const panel=await run(base(),store),roster=click(panel,'玩家戲籌');assert.equal(deferWalletInteraction(roster),true);
  assert.deepEqual(await send(roster),{type:6});assert.equal(patch,undefined);
  resolveRoster({rows:[],next:null,previous:null,time:new Date().toISOString()});await server.drainCommands();assert.match(frameText(patch),/還沒有玩家/);assert.equal(patch.flags,32768);assert.equal(patch.embeds,null);assert.equal(patch.content,null);
  const confirm=await run(click(panel,'重設全群'),store);assert.deepEqual(await send(click(confirm,'上次重設報表')),{type:6});await server.drainCommands();
  assert.equal(patch.embeds[0].title,'還沒有重設報表');assert.deepEqual(patch.components.flatMap(r=>r.components.map(c=>c.label)),['返回管理面板']);
  assert.equal((await send(click(panel,'發放戲籌'))).type,9);
  const retired=base();retired.data.name='簽到';assert.equal((await send(retired)).type,4);
  assert.deepEqual(await send(component(panelId(base(),'go'))),{type:12});
});
