import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,generateKeyPairSync,sign} from 'node:crypto';
import {WalletStore} from '../server/wallet/wallet.js';
import {handleCommand,commandDefinitions} from '../server/discord/commands.js';
import {panelId,deferWalletInteraction} from '../server/discord/discord-panel.js';
import {createActivityServer} from '../server/http/app.js';
import {createGrantNotifier,GrantNotifications} from '../server/discord/grant-notification.js';
import {CasinoBot} from '../server/discord/casino-bot.js';
import {CloudState} from '../cloud/storage.js';
const guild='100000000000000001',actor='100000000000000002',target='100000000000000003',channel='100000000000000004';
let serial=0n;
const snowflake=(offset=0)=>String((BigInt(Date.now()+offset)-1420070400000n)<<22n|(++serial%4194304n));
const base=()=>({type:2,id:snowflake(),guild_id:guild,channel_id:channel,member:{user:{id:actor},permissions:'8',roles:[]},data:{name:'戲籌管理'}});
const component=(custom_id,values)=>({...base(),type:3,message:{flags:64},data:{custom_id,...(values?{values}:{})}});
const contents=components=>components.flatMap(c=>[c,...contents(c.components??[])]);
const control=(r,name)=>contents(r.data.components).find(c=>c.label===name||c.placeholder===name);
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
  const panel=await perform(base()),roster=await perform(click(panel,'玩家餘額'));
  assert.equal(panel.data.flags,64|32768);assert.doesNotMatch(frameText(panel.data),/測試戲籌/);
  assert.doesNotMatch(frameText(roster.data),/只有你看得到/);
  assert.match(frameText(roster.data),/群內暱稱/);
  assert.match(frameText(roster.data),/未知玩家/);
  assert.doesNotMatch(frameText(roster.data),/\d{17,20}|<@/);
  assert.equal(roster.data.components[0].type,17);
  assert.deepEqual(roster.data.allowed_mentions,{parse:[]});
  const direct=await perform(click(roster,'選玩家查看紀錄',[target]));
  assert.match(frameText(direct.data),/群內暱稱.*管理員/s);
  const history=await perform(form(await perform(click(panel,'查詢紀錄')),{member:target}));
  assert.match(history.data.embeds[0].description,/群內暱稱/);
  assert.ok(history.data.embeds[0].fields.some(row=>row.value.includes('管理員')));
  leaderboard.resolveNames=async()=>{throw Error('Discord unavailable');};
  const confirm=await perform(click(panel,'重設全群'));
  const report=await perform(click(confirm,'確認重設全群'));
  const saved=await perform(click(confirm,'重設報表'));
  assert.deepEqual(saved.data.components[0].components.slice(1),report.data.components[0].components.slice(1));
  assert.match(frameText(report.data),/未知玩家/);
  assert.doesNotMatch(frameText(report.data),/\d{17,20}|<@/);
  assert.deepEqual(saved.data.allowed_mentions,{parse:[]});
});

test('successful reversal deletes the corresponding notice; deletion retry never repeats settlement',async t=>{
  const s=fixture(t);for(const method of ['grant','reverse']){const original=s[method].bind(s);s[method]=(...args)=>{const r=original(...args);return {...r,entry:s.db.prepare('SELECT * FROM ledger WHERE id=?').get(r.entry.id)};};}
  const values=new Map();let deletion='retry',deletes=0;
  const notices=new GrantNotifications({bot:{guild,channel,applicationId:actor,send:async()=>({kind:'sent',messageId:target}),removeMessage:async()=>{deletes++;return {kind:deletion};}},commandChannelIds:[channel],state:{get:k=>values.get(k),set:(k,v)=>values.set(k,v)}});
  const effects={notifyGrant:notices.notify.bind(notices),removeGrantNotice:notices.remove.bind(notices),retryGrantNotice:notices.retry.bind(notices)},perform=i=>handleCommand(i,s,[],[channel],effects);
  const panel=await perform(base()),modal=await perform(click(panel,'單人發放')),granted=await perform(form(modal,{member:target,amount:'500',reason:'test',notify:'yes'}));
  const revoke=await perform(click(granted,'收回這筆')),submission=form(revoke,{reason:'更正'}),reversed=await perform(submission);
  assert.equal(s.state(guild,target).balance,10000);assert.match(reversed.data.embeds[0].description,/尚未刪除/);assert.equal(deletes,1);
  deletion='deleted';const retried=await perform(click(reversed,'重試刪除通知'));assert.match(retried.data.embeds[0].description,/通知已刪除/);assert.equal(s.state(guild,target).balance,10000);assert.equal(deletes,2);
  await perform(submission);assert.equal(deletes,2);assert.equal(s.db.prepare("SELECT COUNT(*) n FROM ledger WHERE kind='reversal'").get().n,1);
  const next=await perform(click(panel,'單人發放')),again=await perform(form(next,{member:target,amount:'500',reason:'test',notify:'yes'}));s.spin(guild,target,20,'after-grant-spin-0001');
  // Force the debit to fail. A financial failure must never invoke deletion.
  s.reverse=()=>{throw Object.assign(new Error('balance unavailable'),{status:409});};await perform(form(await perform(click(again,'收回這筆')),{reason:'test'}));assert.equal(deletes,2);
});

test('two simple slash roots open a private zero-read menu; only the game awards checkin',async()=>{
  assert.deepEqual(commandDefinitions.map(c=>[c.name,c.options]),[['戲籌',[]],['戲籌管理',[]]]);
  const s={environment:'production',validate:()=>{},state:()=>assert.fail('menu must not load wallets'),checkin:()=>assert.fail('retired command must not award')};
  const panel=await run(base(),s);assert.equal(panel.data.flags,64|32768);assert.deepEqual(panel.data.allowed_mentions,{parse:[]});
  assert.deepEqual(contents(panel.data.components).filter(c=>c.type===2).map(c=>c.label),['單人發放','批次發放','玩家餘額','查詢紀錄','重設報表','重設全群']);
  const retired=base();retired.data.name='簽到';const r=await run(retired,s);assert.equal(r.data.embeds[0].title,'請在遊戲內簽到');
  const go=click(r,'開啟遊戲');go.member.permissions='0';assert.deepEqual(await run(go,s),{type:12});
  for(const name of ['單人發放','查詢紀錄'])assert.equal((await run(click(panel,name),s)).type,9);
});

test('batch player selection clears expired cloud drafts without touching open drafts or issuing chips',async t=>{
  const store=fixture(t),state=new CloudState({sql:{exec:(sql,...args)=>store.db.prepare(sql).all(...args)}});
  const perform=i=>handleCommand(i,store,[],[channel],{panelPrefix:'jct',grantBatchState:state});
  const prefix=`grant-batch:${guild}:${actor}:`,expired=prefix+snowflake(-31*60000);
  const open=prefix+snowflake(),other=`grant-batch:${guild}:${target}:${snowflake(-31*60000)}`;
  state.set(expired,{channel,expires:Date.now()-60000});
  state.set(open,{channel,expires:Date.now()+60000});
  state.set(other,{channel,expires:Date.now()-60000});
  const menu=await perform(base()),modal=await perform(click(menu,'批次發放'));
  const submission=form(modal,{member:target,reason:'活動獎勵'});
  submission.message={flags:64|32768};
  const picker=submission.data.components[0].component;
  picker.values.push(actor);
  picker.resolved.members[target]={nick:'小棉'};
  picker.resolved.members[actor]={nick:'眠月'};
  picker.resolved.users[actor]={id:actor};
  const amounts=await perform(submission);
  assert.match(frameText(amounts.data),/已填 0 \/ 2 人.*小棉.*眠月/s);
  assert.equal(state.get(expired),null);
  assert.ok(state.get(open)&&state.get(other));
  assert.equal(state.entries(prefix).length,2);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM ledger').get().n,0);
  const editor=await perform(click(amounts,'全員同額'));
  const filled=await perform(form(editor,{amount:'200,000'}));
  const preview=await perform(click(filled,'確認名單'));
  assert.match(frameText(preview.data),/共 400,000/);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM ledger').get().n,0);
});

test('batch preview validates and edits amounts before confirming, with no duplicate credits on concurrent confirmation',async t=>{
  const s=fixture(t),other='100000000000000005',perform=i=>run(i,s);
  const panel=await perform(base()),modal=await perform(click(panel,'批次發放'));
  const submit=form(modal,{member:target,reason:'冬季活動'});
  submit.message={flags:64|32768};
  const picker=submit.data.components[0].component;
  picker.values.push(other);
  picker.resolved.members[target]={nick:'第一位玩家'};
  picker.resolved.members[other]={nick:'第二位玩家'};
  picker.resolved.users[other]={id:other,username:'other'};
  assert.equal(modal.data.components[0].component.max_values,25);
  assert.equal(modal.data.components.length,2,'start with players and reason only');
  const amounts=await perform(submit);
  assert.ok(control(amounts,'確認名單').disabled);
  assert.match(frameText(amounts.data),/已填 0 \/ 2 人/);
  assert.match(frameText(amounts.data),/第一位玩家/);
  assert.doesNotMatch(frameText(amounts.data),new RegExp(target+'|'+other));
  const sync=await perform(click(amounts,'全員同額'));
  const common=await perform({...form(sync,{amount:'250,000'}),message:submit.message});
  assert.match(frameText(common.data),/共 \*\*500,000/);
  const page=await perform(click(common,'填寫金額'));
  assert.deepEqual(page.data.components.map(c=>[c.label,c.component.value]),[['第一位玩家','250,000'],['第二位玩家','250,000']]);
  assert.ok(page.data.components.every(c=>c.description===undefined));
  assert.equal(control(common,'改金額'),undefined);
  assert.equal((await perform(click(common,'全員同額'))).data.components[0].component.value,'250,000');
  const adjusted=await perform({...form(page,{amount1:'850,000'}),message:submit.message});
  const preview=await perform(click(adjusted,'確認名單')),old=click(preview,'發放給 2 人');
  assert.equal(preview.type,7);
  assert.match(frameText(preview.data),/2 位玩家 · 共 1,100,000/);
  assert.match(frameText(preview.data),/第二位玩家/);
  assert.doesNotMatch(frameText(preview.data),new RegExp(target+'|'+other));
  assert.deepEqual(preview.data.allowed_mentions,{parse:[]});
  const editList=await perform(click(preview,'修改金額'));
  const updatedPage=await perform(click(editList,'填寫金額'));
  const afterEdit=await perform({...form(updatedPage,{amount0:'250,000',amount1:'870,000'}),message:submit.message});
  assert.match(frameText(afterEdit.data),/共 \*\*1,120,000/);
  assert.match(frameText((await perform(old)).data),/名單已更新/);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM ledger').get().n,0);
  const finalPreview=await perform(click(afterEdit,'確認名單'));
  const confirmation=click(finalPreview,'發放給 2 人');
  const denied=structuredClone(confirmation);denied.member.permissions='0';
  assert.match(frameText((await perform(denied)).data),/管理員/);
  assert.equal(deferWalletInteraction(confirmation),true);
  const results=await Promise.all([perform(confirmation),perform({...confirmation,id:snowflake()})]);
  assert.ok(results.every(r=>/已發給 2 人，共 1,120,000/.test(frameText(r.data))));
  assert.match(frameText(results[0].data),/第一位玩家.*第二位玩家/s);
  assert.doesNotMatch(frameText(results[0].data),new RegExp(target+'|'+other));
  assert.equal(s.state(guild,target).balance,260000);
  assert.equal(s.state(guild,other).balance,880000);
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM ledger WHERE kind='grant'").get().n,2);
});

test('batch retry resolves an unknown commit and continues on the same per-player request IDs',async t=>{
  const s=fixture(t),other='100000000000000005',third='100000000000000006';
  let notifications=0;
  const perform=i=>run(i,s,()=>{notifications++;return {kind:'sent'};});
  const modal=await perform(click(await perform(base()),'批次發放'));
  const submit=form(modal,{member:target,reason:'批次測試'}),picker=submit.data.components[0].component;
  for(const user of [other,third]){
    picker.values.push(user);picker.resolved.members[user]={};picker.resolved.users[user]={id:user};
  }
  const grant=s.grant.bind(s),attempts=[];
  s.grant=(...args)=>{
    const result=grant(...args);
    attempts.push(args[2]);
    if(args[2]===other&&!result.duplicate)throw new Error('reply lost after transaction');
    return result;
  };
  const list=await perform(submit),sync=await perform(click(list,'全員同額'));
  assert.match(frameText(list.data),/未知玩家/);
  assert.doesNotMatch(frameText(list.data),new RegExp(target+'|'+other+'|'+third));
  const amounts=await perform(form(sync,{amount:'100'})),preview=await perform(click(amounts,'確認名單'));
  const partial=await perform(click(preview,'發放給 3 人'));
  assert.match(frameText(partial.data),/已發給 1 人.*戲籌.*\n失敗 0 人 · 待處理 2 人/);
  assert.match(frameText(partial.data),/確認中/);
  const result=await perform(click(partial,'繼續發放'));
  assert.match(frameText(result.data),/已發給 3 人，共 300 戲籌/);
  assert.deepEqual(attempts,[target,other,other,third]);
  assert.equal(notifications,0);
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM ledger WHERE kind='grant'").get().n,3);
});

test('batch notification is opt-in, uses confirmed receipts and reports failures without resending',async t=>{
  const s=fixture(t),other='100000000000000005',third='100000000000000006',notices=[];
  const perform=i=>run(i,s,async(_,result,requestId)=>{
    const entry=s.db.prepare('SELECT user,delta FROM ledger WHERE id=? AND kind=?').get(result.entry.id,'grant');
    assert.ok(entry);
    notices.push([entry.user,entry.delta,requestId]);
    return {kind:entry.user===other?'retry':'sent'};
  });
  const modal=await perform(click(await perform(base()),'批次發放'));
  const submit=form(modal,{member:target,reason:'活動獎勵'}),picker=submit.data.components[0].component;
  for(const user of [other,third]){
    picker.values.push(user);picker.resolved.members[user]={};picker.resolved.users[user]={id:user};
  }
  const list=await perform(submit),editor=await perform(click(list,'填寫金額'));
  const amounts=await perform(form(editor,{amount0:'200,000',amount1:'250,000',amount2:'1,000,000,000,000'}));
  const preview=await perform(click(amounts,'確認名單')),stale=click(preview,'發放給 3 人');
  assert.equal(control(preview,'選擇通知方式').options.find(o=>o.default).value,'no');
  const optedIn=await perform(click(preview,'選擇通知方式',['yes']));
  assert.equal(control(optedIn,'選擇通知方式').options.find(o=>o.default).value,'yes');
  assert.match(frameText((await perform(stale)).data),/名單已更新/);
  assert.deepEqual(notices,[]);
  const confirm=click(optedIn,'發放給 3 人'),receipt=await perform(confirm);
  assert.match(frameText(receipt.data),/已發給 2 人，共 450,000 戲籌/);
  assert.match(frameText(receipt.data),/已通知/);
  assert.match(frameText(receipt.data),/通知未送出/);
  assert.deepEqual(notices.map(([user,amount])=>[user,amount]),[[target,200000],[other,250000]]);
  assert.equal(new Set(notices.map(([, ,key])=>key)).size,2);
  await perform({...confirm,id:snowflake()});
  assert.equal(notices.length,2);
});

test('batch amount pages show named fields and sync includes players on other pages',async t=>{
  const store=fixture(t),perform=i=>run(i,store);
  const panel=await perform(base()),home=await perform(click(panel,'批次發放'));
  const submit=form(home,{member:target,reason:'多人活動'});
  const {values,resolved}=submit.data.components[0].component;
  for(let index=1;index<=5;index++){
    const user=String(100000000000000100n+BigInt(index));
    values.push(user);resolved.members[user]={nick:'玩家 '+index};resolved.users[user]={id:user};
  }
  const list=await perform(submit),next=await perform(click(list,'下一頁'));
  const page=await perform(click(next,'填寫金額'));
  assert.deepEqual(page.data.components.map(c=>c.label),['玩家 5']);
  const sync=await perform(click(next,'全員同額'));
  const adjusted=await perform(form(sync,{amount:'250000'}));
  assert.match(frameText(adjusted.data),/已填 6 \/ 6 人 · 共 \*\*1,500,000/);
  const first=await perform(click(adjusted,'上一頁')),firstPage=await perform(click(first,'填寫金額'));
  assert.deepEqual(firstPage.data.components.map(c=>c.component.value),Array(5).fill('250,000'));
  const invalid=await perform(form(firstPage,{amount0:'abc'}));
  assert.match(frameText(invalid.data),/正整數/);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM ledger').get().n,0);
});

test('roster advances and returns to the first page without scanning skipped rows or writing the database',async t=>{
  const s=fixture(t);for(let n=0;n<43;n++)s.state(guild,String(100000000000000100n+BigInt(n)));
  const writes=s.db.prepare('SELECT COUNT(*) n FROM ledger').get().n,panel=await run(base(),s),first=await run(click(panel,'玩家餘額'),s);
  const second=await run(click(first,'下一頁'),s),third=await run(click(second,'下一頁'),s);
  const rows=r=>control(r,'選玩家查看紀錄').options.map(o=>o.value);assert.equal(rows(third).length,3);assert.equal(control(third,'下一頁'),undefined);
  const again=await run(click(third,'第一頁'),s);
  assert.deepEqual(rows(again),rows(first));assert.match(frameText((await run(click(again,'回主選單'),s)).data),/戲籌管理/);
  assert.equal(control(again,'第一頁'),undefined);assert.equal(s.db.prepare('SELECT COUNT(*) n FROM ledger').get().n,writes);
  assert.equal(new Set([first,second,third].flatMap(rows)).size,43);
  assert.equal(first.type,7);assert.equal(first.data.flags,32768);
});

test('long names fit a full page of player choices and the next page resumes at the following wallet',async t=>{
  const s=fixture(t),users=Array.from({length:23},(_,i)=>String(10000000000000000000n+BigInt(i)));
  const wallets=users.map(user=>({user,balance:Number.MAX_SAFE_INTEGER,rounds:Number.MAX_SAFE_INTEGER}));
  s.playerWallets=(_guild,{after})=>{
    const remaining=wallets.filter(w=>w.user>after),rows=remaining.slice(0,20);
    return {rows,next:remaining.length>rows.length?rows.at(-1).user:null,time:new Date().toISOString()};
  };
  const perform=i=>handleCommand(i,s,[],[channel],{leaderboard:{resolveNames:async(g,ids)=>new Map(ids.map(id=>[id,'🥳'.repeat(48)]))}});
  const panel=await perform(base()),first=await perform(click(panel,'玩家餘額')),next=await perform(click(first,'下一頁'));
  for(const r of [first,next])assert.ok(frameText(r.data).length<=4000);
  assert.deepEqual(first.data.allowed_mentions,{parse:[]});
  const displayed=[first,next].flatMap(r=>control(r,'選玩家查看紀錄').options.map(o=>o.value));
  assert.deepEqual(displayed,users);
});

test('native forms resolve guild players and use the original form request for financial deduplication',async t=>{
  const s=fixture(t),panel=await run(base(),s),modal=await run(click(panel,'單人發放'),s);
  assert.equal(modal.type,9);assert.ok(modal.data.components.every(c=>c.type===18));assert.equal(modal.data.components[0].component.type,5);
  assert.equal(modal.data.components.length,4);
  const notification=modal.data.components[3];assert.equal(notification.label,'通知方式');assert.equal(notification.component.type,3);
  assert.deepEqual(notification.component.options.map(o=>[o.label,o.value,!!o.default]),[['不通知玩家','no',true],['通知玩家','yes',false]]);
  const submission=form(modal,{member:target,amount:'500',reason:'活動獎勵'}),grant=await run(submission,s);assert.match(grant.data.embeds[0].description,/10,000 → \*\*10,500/);
  s.spin(guild,target,20,randomUUID());const balance=s.state(guild,target).balance;
  submission.id=snowflake();const retry=await run(submission,s);assert.match(retry.data.embeds[0].description,/沒有再次發放/);assert.equal(s.state(guild,target).balance,balance);
  const reverseModal=await run(click(grant,'收回這筆'),s),reverse=form(reverseModal,{reason:'更正誤發'});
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
    const modal=await run(click(panel,'單人發放'),s),fields={member:target,amount:'100',reason:'quiet'};
    if(preference)fields.notify=preference;
    const r=await run(form(modal,fields),s,notify);assert.match(r.data.embeds[0].description,/未通知玩家/);
  }
  assert.equal(posts.length,0);
  const modal=await run(click(panel,'單人發放'),s),submission=form(modal,{member:target,amount:'500',reason:'@everyone <@&100000000000000099> **活動**',notify:'yes'});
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
  assert.match(replay.data.embeds[0].description,/收件者 ＠everyone/);
  assert.doesNotMatch(replay.data.embeds[0].description,new RegExp('後來改名|'+target+'|<@'));
  assert.equal(posts.length,1);
  assert.doesNotMatch(JSON.stringify(posts[0].embeds),/@everyone|<@&|10,700/);
  assert.match(results.find(r=>r.data.embeds[0].title==='戲籌已發放').data.embeds[0].description,/已在遊玩頻道通知玩家/);
  await run({...submission,id:snowflake()},s,notify);assert.equal(posts.length,1);
});

test('invalid choices and unauthorized grant forms never mutate or send notifications',async t=>{
  const s=fixture(t),panel=await run(base(),s),modal=await run(click(panel,'單人發放'),s);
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
    const modal=await run(click(panel,'單人發放'),s),submission=form(modal,{member:target,amount:'100',reason:'test',notify:'yes'});
    const r=await run(submission,s,notify);assert.equal(r.data.embeds[0].title,'戲籌已發放');assert.match(r.data.embeds[0].description,/戲籌已入帳/);assert.doesNotMatch(JSON.stringify(r),/private-provider-token/);
    await run(submission,s,notify);assert.equal(calls,1);
  }
  const modal=await run(click(panel,'單人發放'),s),quiet=form(modal,{member:target,amount:'100',reason:'test',notify:'no'});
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
  const panel=await run(base(),s),modal=await run(click(panel,'單人發放'),s),submission=form(modal,{member:target,amount:'500',reason:'活動獎勵',notify:'yes'});
  assert.deepEqual(await send(submission),{type:5,data:{flags:64}});assert.equal(notices,1);assert.equal(patches.length,0);
  finishNotify({kind:'sent'});await server.drainCommands();assert.equal(patches[0].embeds[0].title,'戲籌已發放');assert.deepEqual(patches[0].allowed_mentions,{parse:[]});
  assert.deepEqual(await send({...submission,id:snowflake()}),{type:5,data:{flags:64}});await server.drainCommands();assert.equal(notices,1);assert.equal(patches[1].embeds[0].title,'這筆已經發放過');assert.equal(s.state(guild,target).balance,10500);
});

test('reset card captures actual balances at confirmation, preserves progress and cannot reset subsequent play twice',async t=>{
  const s=fixture(t);s.checkin(guild,target);const weekly=s.state(guild,target).weeklyCheckin,panel=await run(base(),s);
  const confirmation=await run(click(panel,'重設全群'),s);assert.equal(s.state(guild,target).balance,10500);
  s.grant(guild,actor,target,500,'just before reset',randomUUID());
  const confirmed=click(confirmation,'確認重設全群'),r=await run(confirmed,s);assert.match(frameText(r.data),/11,000 → 10,000/);
  assert.deepEqual(s.state(guild,target).weeklyCheckin,weekly);assert.equal(s.state(guild,target).balance,10000);
  s.spin(guild,target,20,randomUUID());const balance=s.state(guild,target).balance;
  confirmed.id=snowflake();const repeat=await run(confirmed,s);assert.match(frameText(repeat.data),/沒有再次重設/);assert.equal(s.state(guild,target).balance,balance);
  assert.equal(frameText(repeat.data).split('重設後')[1],frameText(r.data).split('重設後')[1]);
  const modal=await run(click(panel,'查詢紀錄'),s),history=await run(form(modal,{member:target}),s),reset=history.data.embeds[0].fields.find(f=>f.name.includes('重設'));
  assert.doesNotMatch(JSON.stringify(reset),/[+-]1,?000/);
  const report=await run(click(history,'重設報表'),s);
  assert.deepEqual(report.data.embeds[0].fields.map(f=>f.name),['11,000 → 10,000 戲籌']);
});

test('history filtering and pagination use buttons and retain within Discord component and text limits',async t=>{
  const s=fixture(t);for(let n=0;n<12;n++)s.grant(guild,actor,target,1,'*'.repeat(200),randomUUID());
  const panel=await run(base(),s),modal=await run(click(panel,'查詢紀錄'),s),first=await run(form(modal,{member:target}),s),next=await run(click(first,'更早紀錄'),s);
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
  const first=await perform(form(modal,{member:target})),second=await perform(click(first,'更早紀錄'));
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
  assert.equal(deferWalletInteraction(click(card,'重設報表')),true);
  const empty=await run(click(card,'重設報表'),s);assert.match(frameText(empty.data),/還沒有重設報表/);
  assert.deepEqual(contents(empty.data.components).filter(c=>c.type===2).map(c=>c.label),['回主選單']);
  for(let n=0;n<21;n++)s.state(guild,String(100000000000000100n+BigInt(n)));
  s.resetWallets(guild,actor,randomUUID());const result=await run(click(card,'重設報表'),s);
  assert.equal(result.type,7);assert.match(frameText(result.data),/上次重設報表/);assert.equal(frameText(result.data).match(/→ 10,000 戲籌/g).length,20);
  assert.doesNotMatch(frameText(result.data),/報表編號/);
  const next=click(result,'下一頁'),page=await run(next,s);assert.equal(frameText(page.data).match(/→ 10,000 戲籌/g).length,1);assert.match(frameText(page.data),/第 2 \/ 2 頁/);
  s.resetWallets(guild,actor,randomUUID());assert.match(frameText((await run(next,s)).data),/已有更新的重設報表/);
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
  for(const [interaction,pattern]of bad)assert.match(JSON.stringify((await run(interaction,s)).data),pattern);
  assert.equal(s.history(guild,target).filter(r=>r.kind==='reset').length,0);
  assert.throws(()=>panelId(base(),'h','x'.repeat(100)),{code:'PANEL_INVALID'});
});

test('resetting a test ledger invalidates previously opened mutation cards',async t=>{
 const s=fixture(t);s.state(guild,target);
 const panel=await run(base(),s),confirmation=await run(click(panel,'重設全群'),s);
 s.resetAt=Date.now()+1;
 assert.match(frameText((await run(click(confirmation,'確認重設全群'),s)).data),/重新開啟/);
 assert.equal(s.history(guild,target).filter(r=>r.kind==='reset').length,0);
});

test('signed Firestore callbacks acknowledge updates immediately, while forms and launch remain synchronous',async t=>{
  const key=generateKeyPairSync('ed25519'),application='100000000000000009',publicKey=key.publicKey.export({type:'spki',format:'der'}).subarray(-32).toString('hex');
  let resolveRoster,patch;const store={backend:'firestore',environment:'production',validate:()=>{},playerWallets:()=>new Promise(resolve=>{resolveRoster=resolve;}),walletResetReport:async()=>{throw Object.assign(new Error('empty'),{code:'RESET_MISSING'});}};
  const server=createActivityServer({clientId:application,publicKey,wallet:{store,commandChannelIds:[channel]},fetchImpl:async(url,options)=>{patch=JSON.parse(options.body);return Response.json({});}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const send=async i=>{const body=JSON.stringify({...i,application_id:application,token:'fixture-token-1234567890'}),timestamp=String(Math.floor(Date.now()/1000));
    return (await fetch(`http://127.0.0.1:${server.address().port}/api/interactions`,{method:'POST',headers:{'x-signature-timestamp':timestamp,'x-signature-ed25519':sign(null,Buffer.concat([Buffer.from(timestamp),Buffer.from(body)]),key.privateKey).toString('hex')},body})).json();};
  const panel=await run(base(),store),roster=click(panel,'玩家餘額');assert.equal(deferWalletInteraction(roster),true);
  assert.deepEqual(await send(roster),{type:6});assert.equal(patch,undefined);
  resolveRoster({rows:[],next:null,previous:null,time:new Date().toISOString()});await server.drainCommands();assert.match(frameText(patch),/還沒有玩家/);assert.equal(patch.flags,32768);assert.equal(patch.embeds,null);assert.equal(patch.content,null);
  const confirm=await run(click(panel,'重設全群'),store);assert.deepEqual(await send(click(confirm,'重設報表')),{type:6});await server.drainCommands();
  assert.match(frameText(patch),/還沒有重設報表/);assert.deepEqual(contents(patch.components).filter(c=>c.type===2).map(c=>c.label),['回主選單']);
  assert.equal((await send(click(panel,'單人發放'))).type,9);
  const retired=base();retired.data.name='簽到';assert.equal((await send(retired)).type,4);
  assert.deepEqual(await send(component(panelId(base(),'go'))),{type:12});
});

test('balance refresh is private, owner-bound and never grants a check-in',async t=>{
  const store=fixture(t),player=base();
  player.data.name='戲籌';player.member.permissions='0';
  const card=await run(player,store);
  assert.equal(control(card,'開啟遊戲').style,1);
  assert.equal(control(card,'戲籌管理'),undefined);
  assert.match(card.data.embeds[0].fields[0].value,/今天可領/);
  const refresh=click(card,'更新餘額');refresh.member.permissions='0';
  assert.ok(deferWalletInteraction(refresh));
  store.checkin(guild,actor);
  const current=await run(refresh,store);
  assert.equal(current.type,7);
  assert.match(current.data.embeds[0].description,/10,500/);
  assert.match(current.data.embeds[0].fields[0].value,/今天已簽到/);
  refresh.member.user.id=target;
  assert.equal((await run(refresh,store)).data.embeds[0].color,0xc85c76);
  assert.equal(store.history(guild,target).length,0);
});

test('balance cards only offer launch and refresh, even for administrators and wallet managers',async t=>{
  const store=fixture(t),role='100000000000000009';
  for(const [permissions,roles] of [['0',[]],['8',[]],['0',[role]]]){
    const player=base();
    Object.assign(player.member,{permissions,roles});
    const perform=i=>handleCommand({...i,member:player.member},store,[role],[channel]);
    player.data.name='戲籌';
    const card=await perform(player);
    for(const result of [card,await perform(click(card,'更新餘額'))]){
      assert.deepEqual(contents(result.data.components).filter(c=>c.type===2).map(c=>c.label),['開啟遊戲','更新餘額']);
    }
    const menu=await perform(base());
    if(permissions==='8'||roles.length)assert.match(frameText(menu.data),/玩家查詢/);
    else assert.match(menu.data.embeds[0].description,/需要管理員/);
  }
});

test('batch roster edits retain amounts by player and invalidate the old confirmation',async t=>{
  const store=fixture(t),perform=i=>run(i,store);
  const other='100000000000000005',extra='100000000000000006';
  const players=(modal,ids,reason)=>{
    const entry=form(modal,{member:ids[0],reason}),picker=entry.data.components[0].component;
    picker.values=ids;
    for(const user of ids){
      picker.resolved.members[user]={nick:user===target?'甲':user===other?'乙':'丙'};
      picker.resolved.users[user]={id:user};
    }
    return entry;
  };
  const modal=await perform(click(await perform(base()),'批次發放'));
  assert.equal(modal.type,9);
  const list=await perform(players(modal,[target,other],'原原因'));
  const filled=await perform(form(await perform(click(list,'填寫金額')),{amount0:'100',amount1:'200'}));
  const review=await perform(click(filled,'確認名單')),stale=click(review,'發放給 2 人');
  assert.equal(control(review,'發放給 2 人').style,3);
  const revise=await perform(click(filled,'修改名單'));
  assert.deepEqual(revise.data.components[0].component.default_values.map(o=>o.id),[target,other]);
  assert.equal(revise.data.components[1].component.value,'原原因');
  const revised=await perform(players(revise,[other,extra],'新原因'));
  assert.match(frameText(revised.data),/新原因.*乙.*200.*丙.*還沒填/s);
  assert.doesNotMatch(frameText(revised.data),/甲|原原因/);
  assert.equal(control(revised,'確認名單').disabled,true);
  assert.match(frameText((await perform(stale)).data),/名單已更新/);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM ledger').get().n,0);
  const cancelled=await perform(click(revised,'取消發放'));
  assert.ok(control(cancelled,'批次發放'));
  assert.match(frameText((await perform(stale)).data),/已過期/);
});

test('query filters survive player changes and maintenance confirms an explicit action',async t=>{
  const store=fixture(t),arcade={canOperate:u=>u===actor,read:()=>({slot:'open',feature:'hidden',featureMaintenance:'maintenance',revision:1})};
  const perform=i=>handleCommand(i,store,[],[channel],{arcade});
  const menu=await perform(base());
  assert.equal(control(menu,'重設全群').style,4);
  const modal=await perform(click(menu,'查詢紀錄'));
  const submission=form(modal,{member:target});
  for(const [custom_id,value] of [['category','s'],['period','7']])submission.data.components.push({type:18,component:{type:3,custom_id,values:[value]}});
  const result=await perform(submission);
  assert.equal(result.data.embeds[0].title,'遊玩摘要');
  assert.match(result.data.embeds[0].description,/近 7 天/);
  const change=await perform(click(result,'換玩家'));
  assert.deepEqual(change.data.components.slice(1).map(c=>c.component.options.find(o=>o.default).value),['s','7']);
  const controls=await perform(click(menu,'遊戲營運'));
  const stop=await perform(click(controls,'暫停老虎機')),open=await perform(click(controls,'開放野球拳'));
  assert.equal(control(stop,'確認暫停老虎機').style,4);
  assert.equal(control(open,'確認開放野球拳').style,3);
  assert.equal(control(stop,'取消').style,2);
  assert.match(frameText(stop.data),/中斷/);
});
