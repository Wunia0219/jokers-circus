import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {FirestoreRest} from '../../cloud/firestore-rest.js';
import {FirestoreWalletCore} from '../firestore/wallet-core.js';
import {materializeCompact} from './compact-firestore.js';
import {recoveredReceipt} from './compact.js';

// Gameplay drill only. Never import into an existing game namespace or contact a
// remote database. Historical replays use the read-only recovery database;
// only server-generated fresh actions below reach the settlement implementation.
export async function drillCompactWallet(filename,{quota,guildIds,weeklyRewards,clock=Date.now}){
  const emulator='127.0.0.1:8787',projectId='demo-jokers-circus';
  if(process.env.FIRESTORE_EMULATOR_HOST!==emulator)throw Error('Local demo emulator required');
  const settings={environment:'test',projectId,namespace:'rehearse-'+randomUUID()+'-test',schemaVersion:2,emulator};
  const local=new DatabaseSync(filename,{readOnly:true});
  try{
    const header=JSON.parse(local.prepare('SELECT value FROM metadata').get().value);
    if(header.environment!=='test'||header.format!==3)throw Error('Isolated test snapshot required');
    const db=new FirestoreRest(settings),store=new FirestoreWalletCore(settings,{db,quota,guildIds,weeklyRewards,clock,spinDelay:0});
    const {walletEpoch,recoveredAt}=await materializeCompact(local,store,header.source,clock);
    let interaction=0n;const snowflake=()=>String((BigInt(Math.max(clock(),recoveredAt+1)-1420070400000)<<22n)+(++interaction));
    const member=(g,u)=>{if(!local.prepare('SELECT 1 FROM wallets WHERE guild=? AND user=?').get(g,u))throw Error('Unknown restored wallet');};
    return {rawSpin:(g,u,bet,id)=>store.spin(g,u,bet,id,{compact:true}),close:()=>local.close(),state:(g,u)=>{member(g,u);return store.state(g,u);},
      history:(g,k,f)=>recoveredReceipt(local,g,k,f),
      spin:(g,u,bet)=>{member(g,u);return store.spin(g,u,bet,walletEpoch+'-'+randomUUID(),{compact:true});},
      reverse:(g,actor,id)=>store.reverse(g,actor,id,'隔離還原演練',snowflake()),
      hand:(g,u,matchId,handIndex,move)=>{member(g,u);return store.duelAction(g,u,'hand',{requestId:walletEpoch+'-'+randomUUID(),matchId,handIndex,move});},
      checkin:async(g,u)=>{member(g,u);if((await store.state(g,u,{compact:true})).claimed)throw Error('Already claimed today');return store.checkin(g,u,{day:new Date(clock()+28800000).toISOString().slice(0,10)});}};
  }catch(e){local.close();throw e;}
}
