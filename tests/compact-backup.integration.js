import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {WalletStore} from '../server/wallet/wallet.js';
import {FirestoreWalletStore} from '../server/firestore/wallet.js';
import {firestoreImportPlan,importFirestore} from '../server/firestore/import.js';
import {FirestoreRest} from '../cloud/firestore-rest.js';
import {FirestoreWalletCore} from '../server/firestore/wallet-core.js';
import {snapshotForCloud} from '../server/recovery/cloud-handoff.js';
import {compactSnapshot} from '../cloud/compact-snapshot.js';
import {advanceCompact,firestoreCompactSource} from '../cloud/compact-daily.js';
import {CompactCopies} from '../cloud/compact-copies.js';
import {Sealer,CloudState} from '../cloud/storage.js';
import {sealCompact} from '../cloud/compact-archive.js';
import {restoreCompact,recoveredReceipt} from '../server/recovery/compact.js';
import {drillCompactWallet} from '../server/recovery/compact-emulator.js';

test('fixed Firestore readTime captures live transactions and membership, v3 restarts, rotates two daily copies and restores into isolation',async t=>{
 assert.equal(process.env.FIRESTORE_EMULATOR_HOST,'127.0.0.1:8787');
 mkdirSync('test-results/compact',{recursive:true});const dir=mkdtempSync('test-results/compact/emulator-'),file=join(dir,'source.sqlite');
 const guild='100000000000000001',user='100000000000000002',other='100000000000000003',projectId='demo-jokers-circus',namespace='compact-'+randomUUID()+'-test';
 const w=new WalletStore({filename:file,environment:'test',guildIds:[guild],spinDelay:0});w.grant(guild,user,user,100,'initial',randomUUID());w.close();
 const settings={environment:'test',schemaVersion:2,projectId,namespace,emulator:'127.0.0.1:8787',quota:{projectId,filename:join(dir,'usage.sqlite')}};
 const sdk=new FirestoreWalletStore(settings,{guildIds:[guild]}),plan=firestoreImportPlan(file,'test',{version:2});t.after(()=>sdk.close());await importFirestore(sdk,plan);
 const db=new FirestoreRest(settings),store=new FirestoreWalletCore(settings,{guildIds:[guild],db,quota:sdk.quota,spinDelay:0});await store.initialize();
 await store.settlementPolicy(true);
 const identity={environment:'test',projectId,namespace},source=firestoreCompactSource(store),baseline=compactSnapshot(snapshotForCloud(file,'test',{upstreamImportFingerprint:plan.fingerprint}),{identity});
 // The imported snapshot predates the emulator's first consistent read.

 const local=new DatabaseSync(':memory:');t.after(()=>local.close());
 const storage={sql:{exec:(q,...args)=>local.prepare(q).all(...args)},transactionSync(fn){local.exec('BEGIN');try{const v=fn();local.exec('COMMIT');return v;}catch(e){local.exec('ROLLBACK');throw e;}}};
 const state=new CloudState(storage),key=new Sealer(randomBytes(32).toString('hex')),copies=new CompactCopies(storage,state,key,identity);copies.publish(baseline);
 await store.state(guild,other,{compact:true});
 await store.resetWallets(guild,user,randomUUID());await store.checkin(guild,user);
 const matchId=randomUUID();await store.duelAction(guild,user,'begin',{requestId:matchId,characterId:'dealer'},{allowNew:()=>true,makePlan:()=>['win','win']});
 await store.duelAction(guild,user,'hand',{requestId:randomUUID(),matchId,handIndex:0,move:'rock'});
 const pre=await store.spin(guild,user,20,randomUUID(),{compact:true});
 const pinned=await source.cut(),request=randomUUID(),later=await store.spin(guild,user,20,request,{compact:true});
 const first=await advanceCompact(baseline,{...source,cut:async()=>pinned});
 assert.equal(first.revision,pinned.revision);assert.equal(first.players.find(p=>p.user===user).balance,pre.round.after);
 assert.equal(first.players.find(p=>p.user===user).spins.length,1);
 copies.publish(first);assert.deepEqual(copies.latest(),first);
 const oldWallet=await store.read(store.walletRef(guild,other));assert.equal(await store.retireMember(guild,other,oldWallet.revision,()=>true),true);
 const restarted=new CompactCopies(storage,new CloudState(storage),key,identity);
 assert.deepEqual(await restarted.daily(source,()=>first.asOf+1000),{due:false});
 const result=await restarted.daily(source,()=>first.asOf+86400001),snapshot=restarted.latest();
 assert.equal(result.revision,snapshot.revision);assert.equal(restarted.generations().length,2);
 assert.equal(snapshot.players.length,1);assert.equal(snapshot.players[0].spins.length,2);assert.equal(snapshot.players[0].balance,later.round.after);
 assert.equal(snapshot.resets[0].entries.length,1);
 const target=join(dir,'restored.sqlite');restoreCompact(sealCompact(snapshot,key),key,identity,target,new Map([[guild+'/'+user,0]]));
 const restored=new DatabaseSync(target,{readOnly:true});try{assert.deepEqual(recoveredReceipt(restored,guild,'spin:'+user+':'+request,'20').round,later.round);}finally{restored.close();}
 let gameTime=snapshot.asOf;
 const game=await drillCompactWallet(target,{quota:sdk.quota,guildIds:[guild],clock:()=>gameTime});try{
   const balance=later.round.after,current=await game.state(guild,user);
   assert.equal(current.balance,balance);assert.equal(current.history.length,2);assert.equal(current.claimed,true);
   assert.throws(()=>game.history(guild,'spin:'+user+':unknown','20'),/unavailable/);
   await assert.rejects(game.checkin(guild,user),/Already claimed/);assert.equal((await game.state(guild,user)).balance,balance);
   const grant=snapshot.players[0].grants.at(-1).receipt.result.entry;
   const reversal=await game.reverse(guild,user,grant.id);assert.equal(reversal.entry.after,balance-grant.delta);
   await assert.rejects(game.reverse(guild,user,grant.id),{code:'GRANT_REVERSED'});
   await assert.rejects(game.rawSpin(guild,user,20,randomUUID()),{code:'OLD_WALLET_REQUEST'});
   const fresh=await game.spin(guild,user,20);assert.equal(fresh.round.before,reversal.entry.after);
   assert.equal((await game.state(guild,user)).balance,fresh.round.after);
   const finished=await game.hand(guild,user,matchId,1,'paper');assert.equal(finished.entry.delta,2500);assert.equal(finished.entry.before,fresh.round.after);
   gameTime+=86400000;const claim=await game.checkin(guild,user);assert.equal(claim.checkin.cycleDay,2);
 }finally{game.close();}
 const retained=restarted.generations();await assert.rejects(restarted.daily({...source,cut:async()=>{throw Error('simulated source unavailable');}},()=>snapshot.asOf+86400001));
 assert.deepEqual(restarted.generations(),retained);assert.ok(state.get('compact:retry').next>snapshot.asOf+86400001);
});
