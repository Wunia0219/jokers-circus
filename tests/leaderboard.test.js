import {MemberCleanup} from '../cloud/member-cleanup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {leaderboardQuery,LEADERBOARD_PATH} from '../server/wallet/leaderboard.js';
import {LeaderboardNotices} from '../server/discord/leaderboard-announcement.js';
import {CasinoBot} from '../server/discord/casino-bot.js';
import {renderLeaderboardReceipt} from '../server/discord/casino-receipt.js';
import {CloudLeaderboard} from '../cloud/leaderboard.js';
import {handleFetch} from '../cloud/http-bridge.js';
import {createActivityHandler} from '../server/http/app-handler.js';
import {problem} from '../server/wallet/wallet-common.js';
import {memorySql,previewFixture,previewGuild as guild,previewRole as role,previewUser as user} from '../scripts/preview/leaderboard-fixtures.js';

const time='2026-11-01T12:00:00.000Z',otherGuild='100000000000000002';
const slot=(id,amount,overrides={})=>({id,guild,user:user(0),time,kind:'spin',reason:`下注 ${amount}／派彩 2000`,delta:2000-amount,...overrides});
const cycle=(board,game='total',page=1)=>board.page(guild,{period:'cycle',game,page});
const all=(board,game='total',page=1)=>board.page(guild,{period:'all',game,page});
const outbox=sql=>sql.exec('SELECT payload,status FROM leaderboard_outbox ORDER BY id').toArray()
  .map(({payload,status})=>({...JSON.parse(payload),status}));

test('name lookup failures keep scores, confirmed absence removes all scores and rejoin starts at zero',async t=>{
  const f=previewFixture();t.after(f.close);
  const {board}=f,who=user(0),state=new Map(),day=86400000;
  let verifiedGuild=true,now=day,reply=Response.json({user:{id:who}}),removed=0;
  const bot={verified:true,guild,verify:async()=>{if(!verifiedGuild)throw Error('guild access lost');},request:async path=>path.endsWith('/'+who)?reply.clone():Response.json({})};
  const store={playerWallets:async()=>({rows:[{user:who}],next:null}),walletRef:()=>who,read:async()=>({revision:4}),retireMember:async(g,u,revision,stillAbsent)=>{
    assert.equal(u,who);assert.equal(revision,4);assert.ok(stillAbsent());
    board.apply([{guild,user:u,id:board.state().cursor+1,kind:'member_left'}]);removed++;return true;
  }};
  const sweep=new MemberCleanup({bot,store,board,state,source:'sample',clock:()=>now});
  const scan=async()=>{state.delete(sweep.key('scan'));await sweep.work();};
  for(const [status,body] of [[200,{user:{id:who}}],[404,{code:10004}],[403,{}],[502,{}],[429,{}]]){
    reply=Response.json(body,{status});await scan();assert.equal(state.get(sweep.key(who)),undefined);now+=day;
  }
  reply=Response.json({code:10007},{status:404});await scan();now+=day-1;await scan();assert.equal(removed,0);
  sweep.confirmed(guild,who);now+=day;await scan();assert.equal(removed,0);now+=day;verifiedGuild=false;await scan();assert.equal(removed,0);
  verifiedGuild=true;await scan();assert.equal(removed,1);assert.equal(sweep.revokedAt(guild,who),now);
  const status=sweep.status();
  assert.equal(status.lastBatch.removed,1);assert.equal(status.lastBatch.absent,1);
  assert.equal(status.rankings.length,6);assert.ok(status.rankings.every(r=>r.ordered&&r.count===12));
  assert.ok(Number.isSafeInteger(status.withoutName));assert.ok(!JSON.stringify(status).includes(who));
  assert.equal(board.page(guild,{period:'all',game:'total',page:1}).count,12);
  board.apply([{guild,user:who,id:board.state().cursor+1,kind:'welcome'}]);
  for(const period of ['all','cycle'])for(const game of ['slot','duel','total']){
    const rows=[1,2].flatMap(page=>board.page(guild,{period,game,page}).rows);
    assert.equal(rows.find(r=>r.user===who)?.amount,0);
  }
});

test('rebuilding a leaderboard from immutable history honors departure and subsequent rejoin',t=>{
  const ledger=[slot(1,4000),{id:2,kind:'member_left',guild,user:user(0)},slot(3,100,{user:user(1)}),
    {id:4,kind:'welcome',guild,user:user(0)},slot(5,20)];
  for(const [through,expected] of [[3,undefined],[4,0],[5,20]]){
    const {sql,transaction,close}=memorySql();t.after(close);
    const b=new CloudLeaderboard({storage:{sql,transactionSync:transaction},store:{settings:{namespace:'rebuild'}},meta:{nextId:through}}).board;
    b.seed(ledger,through,[{guild,user:user(0)}]);
    for(const period of ['all','cycle'])assert.equal(b.page(guild,{period,game:'total',page:1}).rows.find(r=>r.user===user(0))?.amount,expected);
  }
});

test('six boards use committed stake, stable ties and ten rows per page',t=>{
  const fixture=previewFixture();t.after(fixture.close);
  const {board}=fixture;
  assert.equal(all(board).count,13);
  assert.deepEqual(all(board).rows.map(r=>r.rank),[1,2,3,4,5,6,7,8,9,10]);
  assert.deepEqual(all(board,'total',2).rows.map(r=>r.rank),[11,12,13]);
  for(const game of ['total','slot','duel']){
    assert.deepEqual(all(board,game).rows,cycle(board,game).rows);
    assert.equal(all(board,game).rows[0].amount,{total:36500,slot:25500,duel:11000}[game]);
  }
  const start=board.state().cursor;
  const tied=slot(start+1,25500,{user:user(13)});
  board.apply([tied,slot(start+2,4000,{kind:'grant'}),slot(start+3,200,{kind:'duel',delta:2000}),
    slot(start+4,200,{guild:otherGuild})]);
  board.apply([tied]);
  assert.deepEqual(all(board,'slot').rows.slice(0,2).map(r=>[r.user,r.amount]),[[user(0),25500],[user(13),25500]]);
  assert.equal(all(board,'duel').rows[0].amount,11000);
  assert.equal(board.page(otherGuild,{period:'all',game:'total',page:1}).rows[0].amount,200);
  assert.throws(()=>leaderboardQuery(new URLSearchParams({game:'constructor'})),{status:400});
  assert.throws(()=>leaderboardQuery(new URLSearchParams({page:'0'})),{status:400});
});

test('reset clears current scores once per guild reset and preserves lifetime totals',t=>{
  const fixture=previewFixture();t.after(fixture.close);
  const {board,sql}=fixture,before=all(board).rows,start=board.state().cursor;
  const reset={id:start+1,guild,user:user(0),kind:'reset',delta:0,time,reference:'monthly-a'};
  board.apply([reset,{...reset,id:start+2,user:user(1)}]);
  assert.deepEqual(all(board).rows,before);
  assert.equal(cycle(board).count,13);
  assert.ok(cycle(board).rows.every(row=>row.amount===0));
  assert.deepEqual(outbox(sql),[]);
  board.apply([slot(start+3,500,{user:user(1)})]);
  board.apply([reset]);
  assert.equal(cycle(board).rows[0].amount,500);
  assert.equal(cycle(board).lastReset,time);
  assert.equal(all(board).rows[0].amount,36500);
  assert.deepEqual(outbox(sql).map(e=>e.changes.map(c=>[c.period,c.game])),[[['cycle','total'],['cycle','slot']]]);
  assert.throws(()=>board.apply([slot(start+4,100),slot(start+6,100)]),/ledger gap/);
  assert.equal(cycle(board).rows[0].amount,500);
});

test('rank moves each send one grouped message and only ping the configured role',async t=>{
  const fixture=previewFixture();t.after(fixture.close);
  const {board,sql}=fixture;
  fixture.climb();fixture.promote();
  board.apply([slot(board.state().cursor+1,100,{user:user(0)})]); // #1 keeps the same rank
  board.apply([slot(board.state().cursor+1,50000,{user:user(13)})]); // No previous rank
  const events=outbox(sql);
  assert.equal(events.length,2);
  assert.ok(events.every(e=>e.sharedPeriod&&e.changes.length===2));
  assert.ok(events[0].changes.every(c=>c.previous===13&&c.current<=10));
  assert.ok(events.every(e=>e.changes.every(c=>c.previous>c.current)));
  const posts=[],cards=[];
  const bot=new CasinoBot({guild,channel:otherGuild,applicationId:user(0),leaderboardRoleId:role,fetchImpl:async(_,options)=>{
    const message=JSON.parse(options.body.get('payload_json'));
    const card=options.body.get('files[0]');
    assert.equal(card.name,'casino-leaderboard.png');
    cards.push(Buffer.from(await card.arrayBuffer()));
    posts.push(message);
    return Response.json({id:user(1),channel_id:otherGuild});
  }});
  bot.verified=true;
  const notices=new LeaderboardNotices({sql,source:'case',send:bot.sendLeaderboard.bind(bot)});
  await notices.flush();await notices.flush();
  assert.equal(posts.length,2);
  assert.notEqual(posts[0].nonce,posts[1].nonce);
  for(const post of posts){
    assert.equal(post.content,`<@&${role}>`);
    assert.deepEqual(post.allowed_mentions,{parse:[],roles:[role]});
    assert.equal(post.embeds.length,1);
    assert.equal(post.embeds[0].title,'排行榜 · 名次晉升');
    assert.equal(post.embeds[0].image.url,'attachment://casino-leaderboard.png');
    assert.equal(post.components[0].components[0].label,'開啟遊戲');
  }
  for(const [index,game] of ['slot','duel'].entries()){
    const {previous,current}=events[index].changes.find(change=>change.game===game);
    assert.ok(cards[index].equals(renderLeaderboardReceipt({previous,current,board:`shared-${game}`})),`the largest gain is on the ${game} board`);
    assert.ok(!cards[index].equals(renderLeaderboardReceipt({previous,current})),`the ${game} label is drawn in the attachment`);
  }
});

test('moves outside the top ten retain both positions and post one card with the test label',async t=>{
  const fixture=previewFixture();t.after(fixture.close);
  const {board,sql}=fixture;
  board.apply([slot(board.state().cursor+1,2100,{user:user(12)})]);
  const [event]=outbox(sql);
  assert.deepEqual(event.changes,[{period:'all',game:'total',previous:13,current:12},{period:'all',game:'slot',previous:13,current:12}]);
  const posts=[],cards=[];
  const bot=new CasinoBot({guild,channel:otherGuild,applicationId:user(0),leaderboardText:'@試運者',fetchImpl:async(url,options)=>{
    assert.ok(url.endsWith(`/channels/${otherGuild}/messages`));
    posts.push(JSON.parse(options.body.get('payload_json')));
    cards.push(Buffer.from(await options.body.get('files[0]').arrayBuffer()));
    return Response.json({id:user(1),channel_id:otherGuild});
  }});
  bot.verified=true;
  await new LeaderboardNotices({sql,source:'case',send:bot.sendLeaderboard.bind(bot)}).flush();
  assert.equal(posts.length,1);
  assert.equal(posts[0].content,'@試運者');
  assert.deepEqual(posts[0].allowed_mentions,{parse:[]});
  assert.match(posts[0].embeds[0].description,new RegExp(`<@${user(12)}>.*`));
  assert.match(posts[0].embeds[0].description,/第 13 名 → 第 12 名（\*\*上升 1 名\*\*）/);
  assert.match(posts[0].attachments[0].description,/上升 1 名/);
  assert.ok(cards[0].equals(renderLeaderboardReceipt({previous:13,current:12,board:'shared-total'})));
  assert.ok(!cards[0].equals(renderLeaderboardReceipt({previous:13,current:12})),'the total stakes label is drawn in the attachment');
});

test('one departure releases the combined changes after projection catches up',async t=>{
  const player=user(12);
  let start;
  const fixture=previewFixture({activeVisitStart:(g,u)=>g===guild&&u===player?start:undefined});
  t.after(fixture.close);
  const {board,sql}=fixture;
  start=board.state().cursor;
  const startRevision=start;
  const first=board.position(guild,'all','slot',player);
  const posts=[];
  const notices=new LeaderboardNotices({sql,source:'case',send:async message=>{
    posts.push(message);return {kind:'sent'};
  }});
  fixture.climb();
  await notices.flush();
  assert.equal(posts.length,0);
  assert.deepEqual(outbox(sql).map(event=>event.status),['held']);

  const finish=board.state().cursor+1;
  assert.equal(board.queueDeparture({guild,user:player,name:'離場當時的名稱',start:{revision:startRevision,rounds:0}},
    {revision:finish,rounds:2},time),true);
  start=undefined;
  board.remember(guild,player,'稍後的新名稱');
  board.releaseDepartures(finish-1);
  await notices.flush();
  assert.equal(posts.length,0);
  board.apply([slot(finish,10000,{user:player})]);
  board.releaseDepartures(finish);
  board.releaseDepartures(finish);
  await notices.flush();
  assert.equal(posts.length,1);
  assert.ok(posts[0].embeds[0].description.startsWith(`<@${player}>\n`)&&!posts[0].embeds[0].footer);
  const current=board.position(guild,'all','slot',player);
  assert.ok(posts[0].embeds[0].description.includes(`老虎機　第 ${first} 名 → 第 ${current} 名`));
  assert.deepEqual(outbox(sql),[]);
});

test('rank notices preserve retry deadlines and quarantine interrupted sends',async t=>{
  const fixture=previewFixture();t.after(fixture.close);
  const {sql}=fixture;
  fixture.climb();fixture.promote();
  let now=1000,attempts=0;
  const options={sql,source:'case',clock:()=>now,send:async()=>{
    attempts++;
    return attempts===1?{kind:'retry',delay:9000}:{kind:'sent'};
  }};
  await new LeaderboardNotices(options).flush();
  const restarted=new LeaderboardNotices(options);
  assert.equal(restarted.nextDelay(),9000);
  await restarted.flush();
  assert.equal(attempts,1);
  sql.exec("UPDATE leaderboard_outbox SET status='sending' WHERE id=(SELECT MAX(id) FROM leaderboard_outbox)");
  const afterInterruptedSend=new LeaderboardNotices(options);
  now=10000;
  await afterInterruptedSend.flush();
  assert.equal(attempts,2);
  assert.deepEqual(outbox(sql).map(event=>event.status),['uncertain']);
  assert.equal(afterInterruptedSend.nextDelay(),null);
});

test('interleaved wagers count only players overtaken, including ties at either end',t=>{
  const storage=memorySql();t.after(storage.close);
  const cloud=new CloudLeaderboard({storage:{sql:storage.sql,transactionSync:storage.transaction},
    store:{settings:{namespace:'test'}},meta:{nextId:0},wake(){}});
  const board=cloud.board;
  board.announcementGuild=guild;
  board.activeVisitStart=()=>0;
  board.seed([],0,Array.from({length:18},(_,i)=>({guild,user:user(i)})));
  board.apply([{id:1,guild,user:user(0),kind:'reset',time,reference:'test-reset'}]);
  for(let i=0;i<90;i++){
    const actor=user(i*7%18),bet=100*(1+i%3),game=i%3===1?'duel':'slot';
    const boards=['all','cycle'].flatMap(period=>['total',game].map(game=>({period,game})));
    const rank=({period,game})=>board.rows(guild,period,game,18).find(row=>row.user===actor).rank;
    const previous=boards.map(rank),id=i+2;
    board.apply([slot(id,bet,{user:actor,...(game==='duel'?{kind:'duel',delta:-bet}:{})})]);
    const actual=JSON.parse(storage.sql.exec('SELECT payload FROM leaderboard_outbox WHERE id=?',id).one().payload);
    assert.deepEqual(actual.changes,boards.map((b,j)=>({...b,previous:previous[j],current:rank(b)})));
  }
});

test('a burst of commits and concurrent page reads shares ranking work without Firestore access',async t=>{
  const storage=memorySql();t.after(storage.close);
  const wakes=[],queries=[];
  const sql={exec(query,...args){queries.push(query);return storage.sql.exec(query,...args);}};
  const cloud=new CloudLeaderboard({storage:{sql,transactionSync:storage.transaction},store:{settings:{namespace:'test'}},
    state:{get:()=>null},vault:{manifest:()=>({format:2,revision:0}),rows:()=>[]},meta:{nextId:0},
    clock:()=>1000,wake:delay=>wakes.push(delay)});
  await cloud.work();
  const session=i=>({guild,user:user(i)}),params=new URLSearchParams();
  const entries=Array.from({length:480},(_,i)=>slot(i+1,100,{user:user(i%160)}));
  for(const entry of entries.toReversed())cloud.commit([entry,entry]);
  await assert.rejects(cloud.page(session(0),params),{status:503});
  assert.deepEqual(wakes,[1000]);
  for(const cursor of [128,256,384,480]){
    await Promise.all([cloud.work(),cloud.work()]);
    assert.equal(cloud.board.state().cursor,cursor);
  }
  queries.length=0;
  const pages=await Promise.all(Array.from({length:160},(_,i)=>cloud.page(session(i),params)));
  assert.ok(pages.every(p=>p.count===160&&p.rows.every((r,i)=>r.rank===i+1&&r.amount===300)));
  assert.equal(queries.filter(query=>query.includes('LIMIT ? OFFSET ?')).length,1);
  const renamed=await cloud.page({...session(0),profile:{name:'新暱稱'}},params);
  assert.equal(renamed.rows[0].name,'新暱稱');
  assert.equal((await cloud.page({...session(0),guild:otherGuild},params)).count,0);
  assert.equal((await cloud.page(session(0),new URLSearchParams({game:'duel'}))).rows[0].amount,0);
  assert.equal((await cloud.page(session(0),new URLSearchParams({page:'2'}))).rows[0].rank,11);
  cloud.commit([slot(481,100,{user:user(159)})]);
  await cloud.work();
  assert.equal((await cloud.page(session(0),params)).rows[0].amount,400);
});

test('a burst exceeding the memory buffer backfills only the evicted documents',async t=>{
  const storage=memorySql();t.after(storage.close);
  const entries=Array.from({length:600},(_,i)=>slot(i+1,100,{user:user(i%150)}));
  const reads=[],reserved=[];
  const store={settings:{namespace:'test'},root:{collection:()=>({doc:Number})},db:{async batchGet(ids){
    reads.push(ids);
    return ids.map(id=>({exists:true,get:()=>JSON.stringify(entries[id-1]),data:()=>entries[id-1]}));
  }}};
  const cloud=new CloudLeaderboard({storage:{sql:storage.sql,transactionSync:storage.transaction},store,
    state:{get:()=>null},vault:{manifest:()=>({format:2,revision:0}),rows:()=>[]},meta:{nextId:0},
    wake(){},quota:{reserve:cost=>reserved.push(cost),observe(){}}});
  cloud.commit(entries);
  for(const cursor of [128,256,384,512,600]){
    await cloud.work();
    assert.equal(cloud.board.state().cursor,cursor);
  }
  assert.deepEqual(reads,[Array.from({length:88},(_,i)=>i+1)]);
  assert.deepEqual(reserved,[{reads:88}]);
  const rows=cloud.board.rows(guild,'all','total',150);
  assert.equal(rows.length,150);
  assert.ok(rows.every(row=>row.amount===400));
});

test('frequent alarms share a failed gap read and resume after the retry deadline',async t=>{
  const storage=memorySql();t.after(storage.close);
  const reads=[],reserved=[];
  let now=1000;
  const store={settings:{namespace:'test'},root:{collection:()=>({doc:Number})},db:{async batchGet(ids){
    reads.push(ids);
    if(reads.length===1)throw new Error('temporarily unavailable');
    return ids.map(id=>({exists:true,get:()=>JSON.stringify(slot(id,100)),data:()=>slot(id,100)}));
  }}};
  const cloud=new CloudLeaderboard({storage:{sql:storage.sql,transactionSync:storage.transaction},store,
    state:{get:()=>null},vault:{manifest:()=>({format:2,revision:0}),rows:()=>[]},meta:{nextId:1},
    clock:()=>now,wake(){},quota:{reserve:cost=>reserved.push(cost),observe(){}}});
  await assert.rejects(cloud.work(),/temporarily unavailable/);
  const wakes=[];
  cloud.wake=delay=>wakes.push(delay);
  cloud.observeMeta({nextId:2});
  assert.deepEqual(wakes,[]);
  cloud.commit([slot(2,200)]);
  for(now=2000;now<31000;now+=1000)await cloud.work();
  assert.deepEqual(reads,[[1]]);
  assert.equal(cloud.board.state().cursor,0);
  await Promise.all([cloud.work(),cloud.work()]);
  assert.deepEqual(reads,[[1],[1]]);
  assert.deepEqual(reserved,[{reads:1},{reads:1}]);
  assert.equal(all(cloud.board).rows[0].amount,300);
});

test('archive bootstraps quietly and the live projection recovers missing committed rows after restart',async t=>{
  const {sql,transaction,close}=memorySql();t.after(close);
  const storage={sql,transactionSync:transaction};
  const ledger=[slot(1,500),slot(2,1000),slot(3,2000)],fetches=[];
  const readDoc=id=>({exists:true,get:()=>JSON.stringify(ledger[id-1]),data:()=>ledger[id-1]});
  const store={settings:{namespace:'test'},root:{collection:()=>({doc:Number})},
    db:{batchGet:async ids=>{fetches.push(ids);return ids.map(readDoc);}}};
  const quota={reserve(){},observe(){}};
  const vault={manifest:()=>({format:2,revision:1}),rows:(_,table)=>table==='wallets'?[{guild,user:user(1)}]:ledger.slice(0,1)};
  const options={storage,state:{get:()=>null},vault,store,quota,wake(){}};
  const cloud=new CloudLeaderboard({...options,meta:{nextId:2}});
  await cloud.work();
  assert.equal(cloud.board.state().cursor,2);
  assert.deepEqual(fetches,[[2]]);
  assert.deepEqual(outbox(sql),[]);
  const restarted=new CloudLeaderboard({...options,meta:{nextId:3}});
  await restarted.work();
  assert.deepEqual(fetches,[[2],[3]]);
  const page=await restarted.page({guild,user:user(0),profile:{name:'樣本'}},new URLSearchParams());
  assert.deepEqual(page.rows,[{rank:1,amount:3500,name:'樣本'},{rank:2,amount:0,name:'Discord 名稱待同步'}]);
  const fresh=new CloudLeaderboard({...options,meta:{nextId:0,walletEpoch:'new'},vault:{manifest:()=>({format:2,revision:0}),rows:()=>[]}});
  await fresh.work();
  assert.equal(all(fresh.board).count,0);
});

test('the deployed projection backfills zero rows and preserves verified names and queued announcements',async t=>{
  const {sql,transaction,close}=memorySql();t.after(close);
  const ledger=[slot(1,1000),{id:2,guild,user:user(2),kind:'welcome'},{id:3,guild:otherGuild,user:user(3),kind:'welcome'}];
  const meta={nextId:3},store={settings:{namespace:'test'},root:{collection:()=>({doc:Number})},db:{batchGet:async ids=>ids.map(id=>({exists:true,get:()=>JSON.stringify(ledger[id-1]),data:()=>ledger[id-1]}))}};
  const options={storage:{sql,transactionSync:transaction},state:{get:()=>null},store,meta,quota:{reserve(){},observe(){}},wake(){},
    vault:{manifest:()=>({format:2,revision:1}),rows:(_,table)=>table==='wallets'?[{guild,user:user(1)}]:ledger.slice(0,1)}};
  const prior=new CloudLeaderboard(options);
  prior.board.seed(ledger,3);
  prior.board.remember(guild,user(0),'舊版已核對');
  sql.exec('DELETE FROM leaderboard_scores WHERE all_slot=0');
  sql.exec('INSERT INTO leaderboard_outbox(id,payload) VALUES(1,?)','{}');
  sql.exec('DELETE FROM leaderboard_projection');
  sql.exec('ALTER TABLE leaderboard_departures DROP COLUMN name');
  sql.exec('INSERT INTO leaderboard_departures VALUES(?,?,?,?,?)',100,guild,user(0),1,time);
  const upgraded=new CloudLeaderboard(options);
  assert.equal(sql.exec('SELECT name FROM leaderboard_departures WHERE id=100').one().name,null);
  await upgraded.work();
  assert.equal(upgraded.board.name(guild,user(0)),'舊版已核對');
  assert.equal(outbox(sql).length,1);
  assert.deepEqual(all(upgraded.board).rows.map(row=>[row.user,row.amount]),[[user(0),1000],[user(1),0],[user(2),0]]);
  for(const period of ['all','cycle'])for(const game of ['total','slot','duel'])assert.equal(upgraded.board.page(guild,{period,game,page:1}).count,3);
  assert.equal(upgraded.board.page(otherGuild,{period:'all',game:'total',page:1}).count,1);
  upgraded.board.remember(guild,user(4),'有登入、無錢包');
  assert.equal(all(upgraded.board).count,3);
  const newWallet={id:4,guild,user:user(5),kind:'welcome'};
  upgraded.commit([newWallet]);
  await upgraded.work();
  assert.equal(all(upgraded.board).count,4);
  assert.equal(outbox(sql).length,1);
});

test('a verified lookup-only bot resolves past players and does not enable announcements',async t=>{
  const {sql,transaction,close}=memorySql();t.after(close);
  let verifies=0,lookups=0;
  const memberBot={guild,verified:false,async verify(){verifies++;this.verified=true;},
    async request(path){lookups++;const id=path.split('/').at(-1);return id===user(0)?
      Response.json({nick:'群內暱稱',user:{id,username:'帳號名稱'}}):Response.json({user:{id,global_name:'顯示名稱'}});}};
  const cloud=new CloudLeaderboard({storage:{sql,transactionSync:transaction},state:{get:()=>null},store:{settings:{namespace:'test'}},
    meta:{nextId:0},memberBot,wake(){},vault:{manifest:()=>({format:2,revision:0}),rows:(_,table)=>table==='wallets'?[0,1,2].map(index=>({guild,user:user(index)})):[]}});
  await cloud.work();
  const session={guild,user:user(2),profile:{name:'登入已核對'}};
  const first=await cloud.page(session,new URLSearchParams());
  assert.deepEqual(first.rows.map(row=>row.name),['群內暱稱','顯示名稱','登入已核對']);
  await cloud.page(session,new URLSearchParams());
  assert.deepEqual([verifies,lookups],[1,2]);
  const roster=Array.from({length:20},(_,i)=>user(i+10));
  const names=await cloud.resolveNames(guild,roster);
  assert.equal(names.size,20);
  assert.ok(roster.every(id=>names.get(id)==='顯示名稱'));
  assert.equal(cloud.board.pageNames(guild,roster).size,0,'looking up historical IDs must not create ranking profiles');
  assert.equal(await cloud.name(otherGuild,user(0)),null);
  assert.equal(cloud.notices,null);
});

test('maintenance expires only orphan names and obsolete membership checks',t=>{
  const fixture=previewFixture();t.after(fixture.close);
  const {board,sql}=fixture,now=86400000,ranked=user(0),orphan=user(40),fresh=user(41);
  board.remember(guild,ranked,'舊的已知名稱',now);
  board.remember(guild,orphan,'已到期',now);
  board.remember(guild,fresh,'剛登入',now+1);
  board.pruneOrphanNames(now);
  assert.deepEqual([...board.pageNames(guild,[ranked,orphan,fresh]).keys()].sort(),[ranked,fresh].sort());

  const cleanup=new MemberCleanup({bot:{guild},board,source:'fixture'});
  sql.exec('CREATE TABLE cloud_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  const flags=[[cleanup.key(orphan),null],[cleanup.key(fresh),{missingAt:now,revision:7}],
    [cleanup.key('revoked:'+orphan),now-3600000],[cleanup.key('revoked:'+fresh),now-3599999],
    [cleanup.key('scan'),{after:fresh}],['unrelated',null]];
  for(const [key,value] of flags)sql.exec('INSERT INTO cloud_state VALUES(?,?)',key,JSON.stringify(value));
  cleanup.pruneExpiredChecks(now);
  const remaining=sql.exec('SELECT key FROM cloud_state').toArray().map(row=>row.key).sort();
  assert.deepEqual(remaining,[cleanup.key(fresh),cleanup.key('revoked:'+fresh),cleanup.key('scan'),'unrelated'].sort());
});

test('ranking pages keep a known display name while a slow Discord refresh runs',async t=>{
  const {sql,transaction,close}=memorySql();t.after(close);
  const pending=Promise.withResolvers(),jobs=[];
  const cloud=new CloudLeaderboard({storage:{sql,transactionSync:transaction},state:{get:()=>null},store:{settings:{namespace:'test'}},
    meta:{nextId:0},memberBot:{guild,verified:true,request:()=>pending.promise},wake(){},defer:job=>jobs.push(job),
    vault:{manifest:()=>({format:2,revision:0}),rows:(_,table)=>table==='wallets'?[{guild,user:user(0)}]:[]}});
  await cloud.work();
  cloud.board.remember(guild,user(0),'先前的暱稱',1);
  const session={guild,user:user(1)},query=new URLSearchParams();
  const page=await cloud.page(session,query);assert.equal(page.rows[0].name,'先前的暱稱');assert.equal(jobs.length,1);
  pending.resolve(Response.json({nick:'更新後的暱稱',user:{id:user(0)}}));await Promise.all(jobs);
  assert.equal((await cloud.page(session,query)).rows[0].name,'更新後的暱稱');
});

test('member lookups honor Discord retry-after while cached login names remain available',async t=>{
  const {sql,transaction,close}=memorySql();t.after(close);
  let now=1000,requests=0;
  const memberBot={guild,verified:true,async request(){
    requests++;
    return requests===1?new Response(null,{status:429,headers:{'Retry-After':'120'}}):
      Response.json({user:{id:user(0),username:'恢復查詢'}});
  }};
  const cloud=new CloudLeaderboard({storage:{sql,transactionSync:transaction},store:{settings:{namespace:'test'}},
    meta:{nextId:0},clock:()=>now,memberBot,wake(){}});
  assert.equal(await cloud.name(guild,user(0)),null);
  now+=60000;
  cloud.remember({guild,user:user(1),profile:{name:'已登入玩家'}});
  assert.equal(await cloud.name(guild,user(1)),'已登入玩家');
  assert.equal(await cloud.name(guild,user(0)),null);
  assert.equal(requests,1);
  now+=60000;
  assert.equal(await cloud.name(guild,user(0)),'恢復查詢');
  assert.equal(requests,2);
});

test('leaderboard HTTP reads use only the signed-in guild and respect the feature reveal gate',async()=>{
  let feature='hidden';
  const handler=createActivityHandler({wallet:{
    store:{walletEpoch:'test-epoch'},arcade:{read:()=>({feature})},
    service:{authorize:async authorization=>{
      if(authorization!=='Bearer verified')throw problem(401,'登入已過期');
      return {guild};
    }},
    leaderboard:{page:async(session,params)=>({guild:session.guild,...leaderboardQuery(params)})},
  }});
  const request=(query='',headers={},method='GET')=>handleFetch(handler,new Request(
    'https://activity.example'+LEADERBOARD_PATH+'?'+query,{headers,method}));
  const headers={Authorization:'Bearer verified','X-Wallet-Epoch':'test-epoch'};
  assert.equal((await request()).status,401);
  assert.equal((await request('',{Authorization:'Bearer verified'})).status,401);
  assert.equal((await request('',headers,'POST')).status,405);
  assert.equal((await request('game=duel',headers)).status,404);
  feature='open';
  const response=await request('period=cycle&game=duel&page=2&guild='+otherGuild,headers);
  assert.equal(response.headers.get('Cache-Control'),'no-store');
  assert.deepEqual(await response.json(),{guild,period:'cycle',game:'duel',page:2});
});
