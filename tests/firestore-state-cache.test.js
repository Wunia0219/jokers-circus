import test from 'node:test';
import assert from 'node:assert/strict';
import {FirestoreWalletCore} from '../server/firestore/wallet-core.js';
import {SettlementQueue} from '../server/wallet/settlement-queue.js';

const guild='100000000000000001',user='100000000000000002';
const wallet=(revision,balance=10000)=>({guild,user,revision,balance,last_spin:0,claimedDay:null,milestone:false,historyRevision:0});
function fixture(stateCacheMs){
 let now=100000,reads=0,remote=wallet(1),hold=null,blocked=false;
 const db={collection:path=>({doc:id=>ref(path+'/'+id)}),terminate:async()=>{}};
 function ref(path){return {path,collection:name=>({doc:id=>ref(path+'/'+name+'/'+id)}),get:async()=>{
  reads++;const data=structuredClone(remote);if(blocked)await new Promise(resolve=>hold=resolve);
  return {exists:true,get:()=>JSON.stringify(data)};
 }};}
 const store=new FirestoreWalletCore({projectId:'demo-test',namespace:'cache-test',environment:'test',schemaVersion:2},{db,quota:{reserve(){},observe(){},close(){}},guildIds:[guild],clock:()=>now,...(stateCacheMs===undefined?{}:{stateCacheMs})});
 return {store,advance:n=>now+=n,set:value=>remote=value,reads:()=>reads,block:()=>blocked=true,release:()=>{blocked=false;hold();}};
}

test('cloud-length lease reduces idle reads without sliding on cache hits; Node keeps five seconds',async()=>{
 for(const [ttl,expected] of [[undefined,5],[30000,3]]){
  const h=fixture(ttl);await h.store.readState(guild,user);
  for(let i=0;i<4;i++){h.advance(17500);await h.store.readState(guild,user);}
  assert.equal(h.reads(),expected);
 }
 const h=fixture(30000);await h.store.readState(guild,user);h.advance(29999);await h.store.readState(guild,user);assert.equal(h.reads(),1);
 h.advance(1);await h.store.readState(guild,user);assert.equal(h.reads(),2);
});

test('late reads return the newer local settlement and cannot replace it or renew its lease',async()=>{
 const h=fixture(30000);h.block();const pending=h.store.readState(guild,user);
 h.advance(100);h.store.cacheWallet(wallet(2,10500));h.release();
 assert.equal((await pending).balance,10500);assert.equal((await h.store.readState(guild,user)).revision,2);
 h.advance(29999);await h.store.readState(guild,user);assert.equal(h.reads(),1);
});

test('a slow departure receipt observes queued settlements and lets later settlements through',async()=>{
 const {store}=fixture(30000);
 const queue=store.settlementQueue=new SettlementQueue();
 const publish=revision=>store.cacheWallet({...wallet(revision),duel:{},summary:{game:{net:0,rounds:0,bet:0,payout:0}}});
 publish(2);
 const accepted=Promise.withResolvers(),reading=Promise.withResolvers(),page=Promise.withResolvers();
 const earlier=queue.run(async()=>{await accepted.promise;publish(4);});
 store.queryLedger=async(g,u,before,limit,filter)=>{
   reading.resolve({g,u,before,limit,filter});
   return page.promise;
 };
 const receipt=store.casinoAccount(guild,user,{revision:2});
 accepted.resolve();await earlier;
 assert.deepEqual(await reading.promise,{g:guild,u:user,before:5,limit:50,filter:{category:'other',after:2}});
 try{await queue.run(()=>publish(5));}
 finally{page.resolve([{id:4,kind:'duel',delta:2500}]);}
 const result=await receipt;
 assert.equal(result.revision,4);
 assert.deepEqual(result.duel,{entries:0,clears:1,bet:0,payout:2500,net:2500});
});

test('in-flight old reads cannot refill a cache invalidated after an unknown transaction outcome',async()=>{
 const h=fixture(30000);h.block();const pending=h.store.readState(guild,user);
 const rejected=assert.rejects(pending,{code:'FIRESTORE_UNAVAILABLE'});
 h.store.safe(new Error('ambiguous commit'));h.set(wallet(3,9900));h.release();await rejected;
 assert.equal(h.store.cache.size,0);assert.equal((await h.store.readState(guild,user)).balance,9900);
});

test('coalesced reads, clock rollback, shutdown and invalid lifetimes fail safely',async()=>{
 const h=fixture(30000);h.block();const a=h.store.readState(guild,user),b=h.store.readState(guild,user);h.release();await Promise.all([a,b]);assert.equal(h.reads(),1);
 h.advance(-1);await h.store.readState(guild,user);assert.equal(h.reads(),2);
 h.store.invalidateCache();h.block();const pending=h.store.readState(guild,user),rejected=assert.rejects(pending,{code:'FIRESTORE_UNAVAILABLE'});await h.store.close();h.release();await rejected;
 h.store.cacheWallet(wallet(4));assert.equal(h.store.cache.size,0,'late commits cannot repopulate a closed store');
 for(const value of [-1,30001,1.5,NaN])assert.throws(()=>fixture(value),/cache lifetime/);
});
