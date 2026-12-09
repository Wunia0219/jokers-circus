import {readFileSync,writeFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {decodeCloudArchive} from '../../server/recovery/cloud-handoff.js';
import {Sealer} from '../../cloud/storage.js';
import {compactSnapshot} from '../../cloud/compact-snapshot.js';
import {sealCompact,openCompact} from '../../cloud/compact-archive.js';
import {restoreCompact} from '../../server/recovery/compact.js';

const [action,...args]=process.argv.slice(2);
const {values}=parseArgs({args,options:Object.fromEntries(['archive','key-file','environment','project','namespace','out','roster'].map(n=>[n,{type:'string'}]))});
for(const n of ['archive','key-file','environment','project','namespace','out'])if(!values[n])throw Error('Missing --'+n);
const identity={projectId:values.project,namespace:values.namespace,environment:values.environment};
if(!['test','production'].includes(identity.environment)||!identity.namespace.endsWith('-'+identity.environment))throw Error('Source environment/namespace mismatch');
const key=readFileSync(values['key-file'],'utf8').trim(),sealer=new Sealer(key),input=JSON.parse(readFileSync(values.archive,'utf8'));
if(action==='convert'){
  // The recovery downloader wraps a verified archive with its source. A
  // bare, unlabelled v2 archive cannot establish a project/namespace binding.
  if(!input.source||['projectId','namespace','environment'].some(k=>input.source[k]!==identity[k]))throw Error('Expected labelled archive for this source');
  const old=input.archive,full=decodeCloudArchive(old,key,identity.environment),s=compactSnapshot(full,{identity}),a=sealCompact(s,sealer);
  openCompact(a,sealer,identity.environment);
  writeFileSync(values.out,JSON.stringify(a),{flag:'wx',mode:0o600});
  console.log(JSON.stringify({revision:s.revision,old:{parts:old.manifest.parts,bytes:old.manifest.bytes},compact:{parts:a.manifest.parts,bytes:a.manifest.bytes}}));
}else if(action==='restore'){
  if(!values.roster)throw Error('Independent current wallet roster required');
  const roster=JSON.parse(readFileSync(values.roster,'utf8'));
  if(!roster.source||['projectId','namespace','environment'].some(k=>roster.source[k]!==identity[k])||!Array.isArray(roster.wallets))throw Error('Wrong roster source');
  const lifetimes=new Map();
  for(const w of roster.wallets){
    const k=w.guild+'/'+w.user;
    if(!/^\d{17,20}\/\d{17,20}$/.test(k)||!Number.isSafeInteger(w.sinceDeparture)||w.sinceDeparture<0||lifetimes.has(k))throw Error('Invalid roster');
    lifetimes.set(k,w.sinceDeparture);
  }
  restoreCompact(input.archive??input,sealer,identity,values.out,lifetimes);console.log('Isolated compact recovery database verified.');
}else throw Error('Expected convert or restore');
