import {advanceCompact} from '../cloud/compact-daily.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {compactFixture} from './helpers/compact-fixture.js';
import {compactSnapshot} from '../cloud/compact-snapshot.js';
import {openCompact} from '../cloud/compact-archive.js';
import {openCompactRepository,restoreCompact,recoveredReceipt,reversibleGrant} from '../server/recovery/compact.js';
import {CloudState,Sealer} from '../cloud/storage.js';
import {SnapshotVault} from '../cloud/snapshot.js';
import {rememberVisit,visitKey} from '../cloud/compact-visits.js';
import {settleDuel} from '../server/wallet/duel-settlement.js';
import {weeklyCheckinState,DEFAULT_CHECKIN_REWARDS} from '../server/wallet/weekly-checkin.js';

const sealer=()=>new Sealer(randomBytes(32).toString('hex'));
function dir(){mkdirSync('test-results/compact',{recursive:true});return mkdtempSync('test-results/compact/run-');}
function legacy(snapshot,key,incremental=false){
  const sql=new DatabaseSync(':memory:');
  try{
    const storage={sql:{exec:(q,...a)=>sql.prepare(q).all(...a)},transactionSync:f=>f()};
    const v=new SnapshotVault(storage,new CloudState(storage),key);
    let m;
    if(!incremental)m=v.save('baseline',snapshot);
    else{
      const t=snapshot.tables,ops=new Map(),reset=new Map(),spins=new Map(),rounds=new Map(t.rounds.map(r=>[r.guild+'/'+r.user+'/'+r.id,r]));
      for(const o of t.operations){
        const result=JSON.parse(o.result);
        if(result.entry)ops.set(result.entry.id,o);
        else if(result.round)spins.set(o.guild+'/'+o.key,o);
        else if(result.reset)reset.set(o.guild+'/'+result.reset.requestId,o);
      }
      v.save('baseline',{...snapshot,tables:{ledger:[],settings:t.settings}});
      const used=new Set();
      for(let i=0;i<t.ledger.length;i+=20){
        const ledger=t.ledger.slice(i,i+20),operations=[],selected=[];
        for(const e of ledger){
          const o=ops.get(e.id)??spins.get(e.guild+'/spin:'+e.user+':'+e.reference)??reset.get(e.guild+'/'+e.reference);
          if(!o||used.has(o))continue;
          used.add(o);operations.push(o);
          if(e.kind==='spin')selected.push(rounds.get(e.guild+'/'+e.user+'/'+JSON.parse(o.result).round.id));
        }
        v.append('baseline',{ledger,operations,rounds:selected});
      }
      for(const k of ['wallets','highlight_events','highlight_boards'])for(let i=0;i<t[k].length;i+=20)v.append('baseline',{[k]:t[k].slice(i,i+20)});
      m=v.manifest('baseline');
    }
    v.audit('baseline');
    return {parts:m.parts,bytes:m.bytes,wireBytes:Buffer.byteLength(JSON.stringify(v.archive('baseline')))};
  }finally{sql.close();}
}
test('restore an authenticated compact backup to a fresh database and compare both formats at the identical revision',()=>{
 const f=compactFixture(),key=sealer(),s=compactSnapshot(f.snapshot,{visits:f.visits}),repository=openCompactRepository(join(dir(),'vault.sqlite'),key,'test');
 let archive;try{archive=repository.publish(s);}finally{repository.close();}
 const p=s.players[0],q=s.players[1],[u,u2,closed]=f.users;
 assert.equal(s.players.length,2);assert.deepEqual(s.players.map(w=>w.balance),f.snapshot.tables.wallets.slice(0,2).map(w=>w.balance));
 assert.equal(p.spins.length,100);assert.equal(q.spins.length,100);assert.deepEqual(p.spins.map(o=>o.result.round),f.snapshot.tables.rounds.filter(r=>r.user===u).slice(-100).map(r=>JSON.parse(r.data)));
 assert.deepEqual(p.scores,{slot:904*20,cycleSlot:900*20,duel:36000,cycleDuel:36000});assert.deepEqual(q.scores,{slot:6000,cycleSlot:6000,duel:0,cycleDuel:0});
 assert.equal(s.resets.length,3);assert.ok(s.resets.every(r=>r.entries.length===2));assert.equal(p.duel.records.length,31);
 assert.deepEqual(p.duel.records,f.duel.records.slice(0,31));assert.deepEqual(p.duel.active,f.duel.active);assert.deepEqual(p.duel.unlocks,f.duel.unlocks);
 assert.equal(p.duelReceipts.length,92);assert.deepEqual(p.visits,f.visits.slice(-20));assert.equal(q.visits.length,0);
 assert.deepEqual(p.checkin,{day:f.snapshot.tables.ledger.filter(e=>e.kind==='checkin').at(-1).day,cycleDay:3});
 assert.equal(p.grants.length,10);assert.equal(p.reversals.length,3);
 assert.ok(!JSON.stringify(s).includes(closed));assert.ok(f.snapshot.tables.highlight_events.length);assert.ok(!JSON.stringify(s).includes('highlight_events'));
 const target=join(dir(),'restored.sqlite'),lifetimes=new Map(s.players.map(w=>[w.guild+'/'+w.user,w.sinceDeparture]));
 restoreCompact(archive,key,s.source,target,lifetimes);
 const db=new DatabaseSync(target,{readOnly:true});try{
   const row=JSON.parse(db.prepare('SELECT value FROM wallets WHERE guild=? AND user=?').get(f.guild,u).value);
   assert.equal(row.balance,p.balance);assert.deepEqual(row.scores,p.scores);assert.deepEqual(row.visits,p.visits);
   assert.deepEqual(row.checkin,p.checkin);assert.deepEqual(row.duel,p.duel);
   const today=weeklyCheckinState(row.checkin.day,{version:1,cycleDay:row.checkin.cycleDay,rewards:DEFAULT_CHECKIN_REWARDS},row.checkin.day,DEFAULT_CHECKIN_REWARDS);assert.equal(today.claimed,true);
   const next={action:'hand',requestId:'fixture-resume-hand-0001',handIndex:row.duel.active.index,matchId:row.duel.active.id,move:'rock'};
   assert.deepEqual(settleDuel(row.duel,next,s.asOf+1).delta,settleDuel(f.duel,next,s.asOf+1).delta);
   for(const o of [...p.spins,...p.duelReceipts,...p.grants.map(g=>g.receipt),...p.reversals.map(r=>r.receipt)])assert.deepEqual(recoveredReceipt(db,f.guild,o.key,o.fingerprint),o.result);
   const report=recoveredReceipt(db,f.guild,s.resets[0].key,s.resets[0].fingerprint);
   assert.deepEqual(report.entries,s.resets[0].entries);assert.equal(report.reset.count,2);assert.equal(report.reset.requestId,s.resets[0].requestId);
   const old=f.snapshot.tables.operations.find(o=>o.key.startsWith('spin:'));assert.throws(()=>recoveredReceipt(db,f.guild,old.key,old.fingerprint),/unavailable/);
   assert.throws(()=>recoveredReceipt(db,f.guild,p.spins[0].key,'wrong'),/conflict/);
   assert.throws(()=>reversibleGrant(db,f.guild,u,f.grants[4].id));assert.throws(()=>reversibleGrant(db,f.guild,u,f.grants[0].id));assert.ok(reversibleGrant(db,f.guild,u,f.grants.at(-1).id));
   assert.equal(db.prepare('SELECT COUNT(*) n FROM wallets').get().n,2);
 }finally{db.close();}
 assert.throws(()=>restoreCompact(archive,key,s.source,target,lifetimes),/EEXIST/);
 // A subsequent departure/rejoin invalidates this old wallet even if the player is currently in the guild.
 const fenced=join(dir(),'fenced.sqlite');lifetimes.set(f.guild+'/'+u,s.revision+1);lifetimes.delete(f.guild+'/'+u2);restoreCompact(archive,key,s.source,fenced,lifetimes);
 const empty=new DatabaseSync(fenced);try{assert.equal(empty.prepare('SELECT count(*) n FROM wallets').get().n,0);for(const r of empty.prepare('SELECT value FROM resets').all())assert.deepEqual(JSON.parse(r.value).entries,[]);}finally{empty.close();}
 const packedLegacy=legacy(f.snapshot,key),before=legacy(f.snapshot,key,true),m=archive.manifest,after={parts:m.parts,bytes:m.bytes,wireBytes:Buffer.byteLength(JSON.stringify(archive))};
 for(const k of Object.keys(before))assert.ok(before[k]>after[k],k);
 const reduction=Object.fromEntries(Object.keys(before).map(k=>[k,Number((100*(1-after[k]/before[k])).toFixed(2))]));
 const report={scope:'deterministic isolated fixture, same source revision; v2 incrementally appends batches of 20; packedLegacy is also reported; v3 includes new visits',revision:s.revision,walletsInSource:f.snapshot.tables.wallets.length,walletsRestored:s.players.length,sourceRounds:f.snapshot.tables.rounds.length,retainedRounds:p.spins.length+q.spins.length,before,packedLegacy,after,reduction};
 writeFileSync('test-results/compact/comparison.json',JSON.stringify(report,null,2)+'\n');console.log(report);
});
test('failed candidates never rotate away the prior two successful copies, wrong key/owner and damaged archives refuse restore',()=>{
 const f=compactFixture(),s=compactSnapshot(f.snapshot),key=sealer(),d=dir(),path=join(d,'copies.sqlite'),r=openCompactRepository(path,key,'test');
 try{
   for(let i=0;i<3;i++)r.publish({...s,asOf:s.asOf+i});
   const latest=r.latest();assert.throws(()=>r.publish({...s,asOf:s.asOf-1}));assert.deepEqual(r.latest(),latest);
   const bad=structuredClone(s);bad.players[0].grants.push(bad.players[0].grants[0]);assert.throws(()=>r.publish(bad));assert.deepEqual(r.latest(),latest);
   const db=new DatabaseSync(path);try{assert.equal(db.prepare('SELECT count(*) n FROM copies').get().n,2);}finally{db.close();}
   assert.throws(()=>openCompact(latest,key,'production'));assert.throws(()=>openCompact(latest,sealer(),'test'));
   const broken=structuredClone(latest);broken.chunks[0]=broken.chunks[0].slice(4);const t=join(d,'bad.sqlite');
   assert.throws(()=>restoreCompact(broken,key,s.source,t,new Map()));assert.equal(existsSync(t),false);
   assert.throws(()=>restoreCompact(latest,key,s.source,t));assert.equal(existsSync(t),false);
   const tampered=structuredClone(latest);tampered.manifest.header.revision++;assert.throws(()=>openCompact(tampered,key,'test'));
 }finally{r.close();}
});
test('completed visits are capped, separated from administrative balance changes, idempotent, empty visits are omitted',()=>{
 const state=new Map(),start={balance:1000,rounds:0,net:0,checkinTotal:15},v={guild:'g',user:'u',started:1,start};
 for(let i=0;i<22;i++){start.revision=i*3;const end={balance:1140,net:20,rounds:1,checkinTotal:35,revision:i*3+3};
   for(let j=0;j<2;j++)rememberVisit(state,v,end,new Date(2+i).toISOString());}
 const records=state.get(visitKey('g','u'));assert.equal(records.length,20);assert.equal(records[0].from,6);assert.equal(records[0].other,100);
 rememberVisit(state,v,{...start},new Date().toISOString());assert.equal(state.get(visitKey('g','u')).length,20);
});

test('cold daily capture agrees with the audited migration for every retained receipt and all wallet fields',async()=>{
 const f=compactFixture(),t=f.snapshot.tables,expected=compactSnapshot(f.snapshot,{visits:f.visits});
 const cut={environment:'test',source:expected.source,revision:f.snapshot.revision,readTime:f.snapshot.readTime,upstreamImportFingerprint:'fixture'};
 const byKey=new Map(),byEntry=new Map(),resetSeen=new Set();
 for(const o of t.operations){const op={key:o.key,fingerprint:o.fingerprint,result:JSON.parse(o.result)};byKey.set(o.key,op);if(op.result.entry)byEntry.set(op.result.entry.id,op);}
 const changes=t.ledger.map(entry=>{
   let op=byEntry.get(entry.id);
   if(entry.kind==='spin')op=byKey.get('spin:'+entry.user+':'+entry.reference);
   if(entry.kind==='reset'&&!resetSeen.has(entry.reference)){op=byKey.get('reset:'+entry.reference);resetSeen.add(entry.reference);}
   return {entry,op};
 });
 const source={cut:async()=>cut,changes:()=>changes,wallets:()=>t.wallets.filter(w=>!w.closedAt).map(w=>({...w,...(w.user===f.users[0]?{duel:f.duel,claimedDay:expected.players[0].checkin.day,checkin:{cycleDay:3}}:{})}))};
 const baseline={...expected,revision:0,asOf:0,players:[],resets:[]};
 assert.deepEqual(await advanceCompact(baseline,source,f.visits),expected);
 await assert.rejects(advanceCompact(baseline,{...source,changes:()=>changes.slice(1)}),/ledger gap/);
 await assert.rejects(advanceCompact(baseline,{...source,wallets:()=>[]}),/missing wallet/);
 await assert.rejects(advanceCompact(baseline,{...source,cut:async()=>({...cut,source:{...cut.source,namespace:'another-test'}})}),/baseline identity/);
});
import {compactStep,verifyCurrent,purgeLegacy} from '../cloud/compact-primary.js';
import {CompactCopies} from '../cloud/compact-copies.js';
import {Leaderboard} from '../server/wallet/leaderboard.js';

test('direct cut, isolated restore, new-only grant and bounded legacy cleanup preserve live rows',async()=>{
  const f=compactFixture(),expected=compactSnapshot(f.snapshot),p=expected.players[0],{guild,user}=p;
  const d=new DatabaseSync(':memory:'),storage={sql:{exec:(q,...args)=>{const r=d.prepare(q).all(...args);r.toArray=()=>r;return r;}},transactionSync(fn){d.exec('SAVEPOINT nested');try{const x=fn();d.exec('RELEASE nested');return x;}catch(e){d.exec('ROLLBACK TO nested; RELEASE nested');throw e;}}};
  try{
    const state=new CloudState(storage),project={state,ctx:{storage},ready:()=>true};state.set('mode','active');
    const board=new Leaderboard({sql:storage.sql,transaction:storage.transactionSync.bind(storage),source:'src'});board.initialize(10);
    const a=p.scores;storage.sql.exec('INSERT INTO leaderboard_scores VALUES(?,?,?,?,?,?)',guild,user,a.slot,a.duel,a.cycleSlot,a.cycleDuel);
    storage.sql.exec('UPDATE leaderboard_state SET seeded=1,cursor=10');
    const wallet={guild,user,balance:3500,milestone:true,last_spin:1,duel:f.duel,claimedDay:'2026-12-01',checkin:{cycleDay:1}};
    let n=10,ts=Date.now(),changes=[];
    const rt={leaderboard:{board},copies:new CompactCopies(storage,state,sealer(),expected.source),compactSource:{
      cut:async()=>({source:expected.source,environment:'test',upstreamImportFingerprint:'fixture',revision:n,readTime:new Date(ts).toISOString()}),
      wallets:()=>[wallet],changes:(first)=>{assert.equal(first,11);return changes;}}};
    new SnapshotVault(storage,state,sealer());storage.sql.exec("INSERT INTO backup_segments VALUES('prior','x')");state.set('backup:prior',{});
    state.set('backup-latest','prior');state.set('backup-job',{generation:'old'});state.set('backup-retry',{attempts:2});
    const first=await compactStep(project,rt,true),s=rt.copies.latest();assert.equal(first.revision,10);
    assert.equal(s.players[0].duel.records.length,Number(!!f.duel.active));assert.deepEqual(s.players[0].duel.unlocks,f.duel.unlocks);
    assert.deepEqual(s.players[0].scores,a);assert.deepEqual(s.players[0].grants,[]);assert.equal(state.get('backup-job'),null);
    assert.throws(()=>purgeLegacy(project,rt));assert.ok((await verifyCurrent(rt)).isolatedRestore);
    const entry={guild,user,id:11,kind:'grant',actor:user,before:3500,after:3501,delta:1,reason:'gift',time:new Date(++ts).toISOString()};
    changes=[{entry,op:{key:'admin:sample-000000000000',fingerprint:JSON.stringify([user,user,1,'gift']),result:{entry}}}];
    n=11;wallet.balance++;storage.sql.exec('UPDATE leaderboard_state SET cursor=11');
    await compactStep(project,rt);assert.equal(rt.copies.latest().players[0].grants[0].receipt.result.entry.id,11);
    assert.ok((await verifyCurrent(rt)).verified);
    assert.deepEqual(purgeLegacy(project,rt),{remaining:0,complete:true});assert.equal(state.get('backup-latest'),null);assert.equal(rt.copies.generations().length,2);
    wallet.balance--;await assert.rejects(verifyCurrent(rt),/mismatch/);
  }finally{d.close();}
});
