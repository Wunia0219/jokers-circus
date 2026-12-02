import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {generateKeyPairSync,sign} from 'node:crypto';
import {FirestoreDuelAnnouncements} from '../server/firestore/duel-announcements.js';

// Only replace the workerd base class. Exercise the actual scheduling methods
// with a fixed clock and asynchronous storage, without sending announcements.
const hook=registerHooks({resolve(specifier,context,next){
  if(specifier==='cloudflare:workers')return {url:'data:text/javascript,export class DurableObject {}',shortCircuit:true};
  return next(specifier,context);
}});
const {CircusProject}=await import('../cloud/worker.js');
hook.deregister();

test('an early alarm preserves the next highlight deadline while other queues are idle',async t=>{
  const now=100000;
  t.mock.method(Date,'now',()=>now);
  let alarm=null;
  const storage={sql:{exec:()=>[]},async getAlarm(){return alarm;},async setAlarm(value){alarm=value;}};
  const project=new CircusProject({storage},{DISCORD_CASINO_ENABLED:'true'});
  project.state=new Map([['casino-maintenance-at',now+600000],['highlights-dirty',true]]);
  project.instance={casinoMaintenanceChecked:true,highlights:{nextAttempt:now+12000},
    visits:{async sweep(){},async flush(){},nextDelay:()=>600000}};
  await project.runAlarm();
  assert.equal(alarm,now+12000);
  alarm=null;
  await Promise.all([project.schedule(1000),project.schedule(600000)]);
  assert.equal(alarm,now+1000);
});

test('a duel award arriving during an empty scan wakes the queue and respects a persisted retry',async()=>{
  let now=5000,scans=0;
  const entered=Promise.withResolvers(),empty=Promise.withResolvers();
  const queue=new FirestoreDuelAnnouncements({db:{runTransaction:work=>work({})}},{bot:{},clock:()=>now});
  queue.rows=async(tx,status)=>{
    if(status==='sending')return [];
    if(!tx&&++scans===1){entered.resolve();return empty.promise;}
    return [{occurred:now,nextAttempt:90000}];
  };
  const first=queue.flush();
  await entered.promise;queue.wake();empty.resolve([]);
  await first;assert.equal(queue.nextAttempt,6000);
  now=6000;await queue.flush();assert.equal(queue.nextAttempt,90000);
  queue.wake();await queue.flush();assert.equal(scans,2);assert.equal(queue.nextAttempt,90000);
});

test('a signed private command is acknowledged while the cold wallet is still loading',async t=>{
  const keys=generateKeyPairSync('ed25519'),cold=Promise.withResolvers(),jobs=[],edits=[];
  const client='100000000000000004',token='isolated-interaction-token';
  const env={DISCORD_CLIENT_ID:client,DISCORD_PUBLIC_KEY:keys.publicKey.export({type:'spki',format:'der'}).subarray(-32).toString('hex')};
  const project=new CircusProject({storage:{sql:{exec:()=>[]}},waitUntil:job=>jobs.push(job)},env);
  project.ready=()=>true;project.runtime=()=>cold.promise;
  t.mock.method(globalThis,'fetch',async(url,options)=>{edits.push({url,options});return new Response();});
  const payload=JSON.stringify({type:2,application_id:client,token,data:{name:'戲籌'}});
  const ts=String(Math.floor(Date.now()/1000));
  const signed=signature=>new Request('https://fixture.invalid/api/interactions',{method:'POST',body:payload,headers:{
    'x-signature-timestamp':ts,'x-signature-ed25519':signature}});
  assert.equal((await project.fetch(signed('00'.repeat(64)))).status,401);
  assert.equal(jobs.length,0);
  const reply=await project.fetch(signed(sign(null,Buffer.from(ts+payload),keys.privateKey).toString('hex')));
  assert.deepEqual(await reply.json(),{type:5,data:{flags:64}});assert.equal(jobs.length,1);assert.equal(edits.length,0);
  cold.reject(new Error('offline'));await Promise.all(jobs);
  assert.equal(edits.length,1);assert.equal(edits[0].options.method,'PATCH');
  assert.match(edits[0].options.body,/戲籌服務暫時無法使用/);
});

test('frequent alarms do not repeat a failed outbox scan during its recovery delay',async()=>{
  let now=5000,calls=0;
  const queue=new FirestoreDuelAnnouncements({},{bot:{},clock:()=>now});
  queue.rows=async()=>{calls++;throw Error('offline');};
  await assert.rejects(queue.flush(),/offline/);
  queue.wake();now+=1000;await queue.flush();assert.equal(calls,1);
  now+=29000;await assert.rejects(queue.flush(),/offline/);assert.equal(calls,2);
});
