import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import {createArcadeHost} from '../src/platform/arcade-session.js';
import {createWalletClient} from '../src/platform/wallet-client.js';
import {SpinControls} from '../src/ui/reels/spin-controls.js';

const session=token=>({token,userId:'u',guildId:'g',environment:'production',walletEpoch:'epoch',
  expiresAt:new Date(Date.now()+3_600_000).toISOString()});
const unauthorized=()=>Response.json({error:'expired'},{status:401});
const success=()=>Response.json({round:{id:'round',bet:100},state:{balance:900,history:[]}});
const early=55*60_000;

function fixture(t,renew,send){
  const original=Object.getOwnPropertyDescriptor(globalThis,'location');
  Object.defineProperty(globalThis,'location',{configurable:true,value:new URL('https://activity.example/arcade/lobby.html')});
  const controller=new AbortController();
  t.after(()=>{
    controller.abort();
    if(original)Object.defineProperty(globalThis,'location',original);else delete globalThis.location;
  });
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-20T00:00:00Z')});
  const activity={session:session('initial')},calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push({auth:options.headers.get('Authorization'),body:options.body});
    return send(calls.length);
  });
  const host=createArcadeHost(activity,renew,{},{},{signal:controller.signal});
  const client=createWalletClient(activity.session,host.fetch,null,{wait:async()=>{}});
  return {activity,host,client,calls,controller,tick:async ms=>{t.mock.timers.tick(ms);await flush();}};
}

test('a failed early renewal keeps the old grant usable, reschedules and stops on lobby disposal',async t=>{
  let renewals=0;
  const h=fixture(t,async()=>{
    if(++renewals===1)throw new Error('offline');
    return {session:session('new')};
  },success);
  await h.tick(early-1);assert.equal(renewals,0);
  await h.tick(1);assert.equal(renewals,1);
  await h.client.spin(100,{recover:true});
  assert.equal(h.calls[0].auth,'Bearer initial');
  await h.tick(30_000);assert.equal(renewals,2);
  await h.client.spin(100,{recover:true});
  assert.equal(h.calls[1].auth,'Bearer new');
  await h.tick(early);assert.equal(renewals,3);
  h.controller.abort();await h.tick(early);assert.equal(renewals,3);
});

test('early renewal, concurrent spin and late heartbeat 401 share one login',async t=>{
  const login=Promise.withResolvers(),heartbeat=Promise.withResolvers();
  let renewals=0;
  const h=fixture(t,()=>{renewals++;return login.promise;},n=>n===1?heartbeat.promise:n===2?unauthorized():success());
  const pulse=h.host.fetch('/api/casino-visit',{headers:{}});
  await h.tick(early);
  const spin=h.client.spin(100,{recover:true});await flush();
  assert.equal(h.calls.length,2);
  login.resolve({session:session('new')});await spin;
  heartbeat.resolve(unauthorized());await pulse;
  assert.equal(renewals,1);
  assert.deepEqual(h.calls.map(c=>c.auth),['Bearer initial','Bearer initial','Bearer new','Bearer new']);
  assert.equal(h.calls[1].body,h.calls[2].body);
});

test('a stalled SDK cannot block the next renewal or replace a newer session later',async t=>{
  const stuck=Promise.withResolvers();let firstSignal;
  const h=fixture(t,async signal=>{
    if(firstSignal)return {session:session('fresh')};
    firstSignal=signal;return stuck.promise;
  },success);
  await h.tick(early);await h.tick(18_000);assert.ok(firstSignal.aborted);
  await h.tick(30_000);stuck.resolve({session:session('late')});await flush();
  assert.equal(h.activity.session.token,'fresh');
});

test('identity or ledger changes during renewal block automatic replay',async t=>{
  for(const field of ['guildId','userId','walletEpoch','environment']){
    await t.test(field,async t=>{
      const h=fixture(t,async()=>({session:{...session('unsafe'),[field]:'different'}}),unauthorized);
      await assert.rejects(h.client.spin(100,{recover:true}),{status:401});
      await assert.rejects(h.client.spin(100,{recover:true}),{status:401});
      assert.equal(h.calls.length,1);assert.equal(h.client.hasPending(),true);
      assert.equal(h.activity.session.token,'initial');
    });
  }
});

test('an expired session and a transient login failure recover the original spin',async t=>{
  let count=0;
  const h=fixture(t,async()=>{
    if(!count++)throw new Error('temporarily unavailable');
    return {session:session('new')};
  },n=>n<3?unauthorized():success());
  await h.client.spin(100,{recover:true});
  assert.equal(h.calls.length,3);
  assert.equal(new Set(h.calls.map(c=>c.body)).size,1);
  assert.equal(h.calls.at(-1).auth,'Bearer new');
  assert.equal(h.client.hasPending(),false);
});

test('AUTO waits for one settlement and respects stop or background during reconnection',async t=>{
  for(const action of ['continue','stop','hidden']){
    await t.test(action,async()=>{
      const release=Promise.withResolvers(),waiting=Promise.withResolvers(),requests=[],queued=[];
      let busy=false,round,notices=0;
      const client=createWalletClient(session('test'),async(path,{body})=>{
        requests.push(body);
        if(requests.length===1)return new Response('gateway',{status:502});
        if(requests.length===2)return new Response('{');
        return success();
      },null,{wait:async()=>{waiting.resolve();await release.promise;}});
      const controls=new SpinControls({
        isReady:()=>true,isBusy:()=>busy,onAutoChange:()=>{},stopReels:()=>{},
        schedule:fn=>queued.push(fn),cancel:()=>queued.pop(),
        startSpin:()=>{
          controls.beginRound();busy=true;
          round=client.spin(100,{recover:true,onRecovering:()=>notices++});
        },
      });
      controls.toggleAuto();await waiting.promise;
      assert.equal(queued.length,0);assert.equal(client.spin(500),round);
      if(action==='stop')controls.toggleAuto();
      if(action==='hidden'){controls.stopAuto();controls.stopCurrent();}
      release.resolve();await round;
      busy=false;controls.endRound();
      assert.equal(notices,1);assert.equal(requests.length,3);
      assert.equal(new Set(requests).size,1);assert.equal(JSON.parse(requests[0]).bet,100);
      assert.equal(controls.auto,action==='continue');assert.equal(queued.length,action==='continue'?1:0);
    });
  }
});

test('prolonged outage keeps a single pending wager across reload and respects hard refusals',async()=>{
  const data=new Map(),bodies=[],waits=[];
  const storage={getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};
  const a=createWalletClient(session('first'),async(path,{body})=>{
    bodies.push(body);throw new TypeError('offline');
  },storage,{wait:async ms=>waits.push(ms)});
  await assert.rejects(a.spin(100,{recover:true}),/網路/);
  assert.deepEqual(waits,[1000,2000,4000,8000,15000]);
  assert.equal(bodies.length,6);assert.equal(a.hasPending(),true);
  const throttled=createWalletClient(session('second'),async(path,{body})=>{
    bodies.push(body);return Response.json({error:'busy'},{status:429});
  },storage);
  await assert.rejects(throttled.spin(500,{recover:true}),{status:429});
  assert.equal(throttled.hasPending(),true);
  const b=createWalletClient(session('second'),async(path,{body})=>{bodies.push(body);return success();},storage);
  await b.spin(500,{recover:true});
  assert.equal(new Set(bodies).size,1);assert.equal(data.size,0);
  for(const [status,code] of [[401],[403],[409,'SLOT_MAINTENANCE'],[409],[429],[503,'FIRESTORE_BUDGET']]){
    let calls=0;
    const c=createWalletClient(session('test'),async()=>{calls++;return Response.json({code},{status});},null,
      {wait:async()=>assert.fail('must not retry a refusal')});
    await assert.rejects(c.spin(100,{recover:true}),{status});assert.equal(calls,1);
  }
});

test('a suspended retry does not submit the wager minutes later when the page wakes',async()=>{
  let time=0,calls=0;
  const client=createWalletClient(session('first'),async()=>{
    calls++;throw new TypeError('offline');
  },null,{clock:()=>time,wait:async()=>{time+=120_000;}});
  await assert.rejects(client.spin(100,{recover:true}),/網路/);
  assert.equal(calls,1);assert.equal(client.hasPending(),true);
});

test('a cooldown after a dropped response cannot extend automatic recovery past its deadline',async()=>{
  for(const wakeAt of [59_999,60_000,121_000]){
    let now=0;
    const requests=[];
    const client=createWalletClient(session('first'),async(path,{body})=>{
      requests.push(body);
      if(requests.length===1)throw new TypeError('offline');
      if(requests.length===2)return Response.json({code:'SPIN_COOLDOWN',retryAfterMs:500},{status:429});
      return success();
    },null,{clock:()=>now,wait:async ms=>{now=now===0?ms:wakeAt;}});
    const spin=client.spin(100,{recover:true});
    if(wakeAt<60_000)await spin;
    else{
      await assert.rejects(spin,/網路/);
      assert.equal(requests.length,2);
      assert.equal(client.hasPending(),true);
      await client.spin(500,{recover:true});
    }
    assert.equal(requests.length,3);
    assert.equal(new Set(requests).size,1);
    assert.equal(JSON.parse(requests[0]).bet,100);
    assert.equal(client.hasPending(),false);
  }
});
