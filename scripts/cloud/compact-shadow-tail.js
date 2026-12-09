// Capture numeric fields only. Drop request details, log bodies and headers.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {mkdirSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const label=process.argv[2]||'probe';assert.ok(['probe','network'].includes(label));
const proc=spawn(process.execPath,['node_modules/wrangler/bin/wrangler.js','tail','--config','wrangler.compact-shadow-test.jsonc','--format','json'],{stdio:['ignore','pipe','pipe'],windowsHide:true});
proc.stderr.resume();const file='test-results/compact-shadow/'+label+'-alarm-tail.json';mkdirSync('test-results/compact-shadow',{recursive:true});
let buf='',n=0;const rows=[],timeout=setTimeout(()=>proc.kill(),360000);
createInterface({input:proc.stdout}).on('line',line=>{
 if(line.startsWith('{'))buf='';else if(!buf)return;
 buf+=line+'\n';if(!line.startsWith('}')&&!(line.startsWith('{')&&line.trimEnd().endsWith('}')))return;
 let e;try{e=JSON.parse(buf);}catch{return;}finally{buf='';}
 n++;if(e.event?.request||e.event?.method)return;
 const row={at:e.eventTimestamp,outcome:e.outcome,cpuMs:e.cpuTime??e.cpuTimeMs,wallMs:e.wallTime??e.wallTimeMs,fields:Object.keys(e).filter(k=>/cpu|wall|mem/i.test(k)),triggerFields:Object.keys(e.event||{})};
 rows.push(row);writeFileSync(file,JSON.stringify({rows,events:n},null,2));console.log(row);
 if(rows.filter(r=>r.triggerFields.includes('scheduledTime')||r.triggerFields.includes('scheduledTimestamp')).length>=2)proc.kill();
});
proc.on('exit',()=>{clearTimeout(timeout);console.log('Tail ended. Events:',n,'non-HTTP:',rows.length);});
