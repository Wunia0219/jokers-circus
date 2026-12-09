import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {encodeHistory,ledgerIndex,sequenceKey} from '../firestore/schema.js';
import {zeroSummary} from '../firestore/documents.js';
import {digest} from '../../cloud/snapshot.js';
import {resetIndex,resetResult} from '../wallet/wallet-admin.js';

// A recovery target is a separate, fresh Firestore namespace. This function
// neither changes routing nor releases the source writer.
export async function materializeCompact(local,store,expectedSource,clock=Date.now){
    const db=store.db,header=JSON.parse(local.prepare('SELECT value FROM metadata').get().value);
    if(header.format!==3||!isDeepStrictEqual(header.source,expectedSource)||header.environment!==store.environment||
       store.settings.projectId!==expectedSource.projectId||store.settings.namespace===expectedSource.namespace||
       !new RegExp('^rehearse-[a-f0-9-]{36}-'+header.environment+'$').test(store.settings.namespace))throw Error('Recovery target/source mismatch');
    if((await db.batchGet([store.meta]))[0].exists)throw Error('Recovery target already initialized');
    const writes=[],queue=(ref,data,index={})=>writes.push({ref,data,index});
    for(const {value} of local.prepare('SELECT value FROM wallets').all()){
      const p=JSON.parse(value),{guild,user}=p,ops=new Map(local.prepare('SELECT key,fingerprint,result FROM receipts WHERE guild=? AND user=?').all(guild,user).map(o=>[o.key,{fingerprint:o.fingerprint,result:JSON.parse(o.result)}]));
      const rounds=p.spins.map(({key,sequence})=>({sequence,round:ops.get(key).result.round})).reverse();
      const seq=new Map(p.spins.map(s=>[s.key,s.sequence]));
      for(const [key,op] of ops){
        const n=seq.get(key);
        queue(store.root.collection('operations').doc(digest(guild+'\0'+key)),{...op,...(n?{roundStorage:'operation-v1'}:{})},n?{roundKey:guild+'_'+user+':'+sequenceKey(n)}:{});
      }
      const summary=zeroSummary();
      for(const {round:r} of rounds){summary.game.rounds++;summary.game.bet+=r.bet;summary.game.net+=r.net;summary.game.payout+=r.payout;}
      queue(store.walletRef(guild,user),{guild,user,balance:p.balance,milestone:!!p.milestone,last_spin:p.last_spin,revision:header.revision,
        sinceDeparture:p.sinceDeparture,historyRevision:rounds[0]?.sequence??0,operationRoundsAfter:0,legacyRoundThrough:0,historyCache:encodeHistory(rounds),
        claimedDay:p.checkin?.day??null,...(p.checkin?.cycleDay?{checkin:{version:1,cycleDay:p.checkin.cycleDay,rewards:store.weeklyRewards}}:{}),duel:p.duel,summary});
      for(const r of p.reversals){
        const o=ops.get(r.key),e={...r.details,...o.result.entry};
        queue(store.root.collection('ledger').doc(String(e.id)),e,{...ledgerIndex(e),operationKey:r.key,...(o.result.recordCode?{recordCode:o.result.recordCode,rewardKey:guild+':'+o.result.recordCode}:{})});
      }
      for(const g of p.grants){
        const o=ops.get(g.key),e={...g.details,...o.result.entry};
        queue(store.root.collection('ledger').doc(String(e.id)),e,{...ledgerIndex(e),operationKey:g.key,...(o.result.recordCode?{recordCode:o.result.recordCode,rewardKey:guild+':'+o.result.recordCode}:{})});
        if(g.reversed)queue(store.root.collection('reversals').doc(String(e.id)),{alreadyReversed:true});
      }
    }
    for(const {value} of local.prepare('SELECT value FROM resets').all()){
      const r=JSON.parse(value), result=resetResult(r.actor,r.requestId,r.time,r.entries);
      queue(store.root.collection('operations').doc(digest(r.guild+'\0'+r.key)),{fingerprint:r.fingerprint,result},r.entries.length?resetIndex(r.guild,result):{});
    }
    // Namespace is unguessable and every document is create-only; meta becomes ready last.
    for(let i=0;i<writes.length;i+=20)await db.runTransaction(async tx=>{
      for(const w of writes.slice(i,i+20))store.write(tx,w.ref,w.data,{create:true,index:w.index});
    });
    const walletEpoch='r3-'+randomUUID().replaceAll('-',''),recoveredAt=clock();
    await db.runTransaction(async tx=>store.write(tx,store.meta,{environment:header.environment,version:2,status:'ready',nextId:header.revision,
      memberDepartures:true,compactSettlements:true,recordCounters:header.recordCounters??{P:header.revision,R:header.revision},walletEpoch,recoveredAt},{create:true}));
    return {walletEpoch,recoveredAt,revision:header.revision};
}
