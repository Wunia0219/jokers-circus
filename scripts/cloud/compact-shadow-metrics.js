// Only query the deployed test Worker. Never print or persist login credentials,
// request headers, logs, wallet data or the raw events.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,writeFileSync,existsSync,readFileSync} from 'node:fs';
const cfg='wrangler.compact-shadow-test.jsonc',worker='jokers-circus-compact-shadow-test';
const wr=(args)=>JSON.parse(execFileSync(process.execPath,['node_modules/wrangler/bin/wrangler.js',...args,'--json','--config',cfg],{encoding:'utf8',stdio:['ignore','pipe','ignore']}));
const token=wr(['auth','token']).token;assert.ok(token);
const base='https://api.cloudflare.com/client/v4',headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
async function call(path,body){const res=await fetch(base+path,{method:body?'POST':'GET',headers,redirect:'error',...(body?{body:JSON.stringify(body)}:{})});
 const v=await res.json();if(!res.ok||v.success===false)throw Error('Cloudflare API '+res.status+' '+JSON.stringify(v.errors)?.slice(0,600));return v;}
const list=(await call('/accounts?per_page=2')).result;assert.equal(list.length,1);const id=list[0].id;
const to=Date.now(),from=process.argv[2]?Date.parse(process.argv[2]):to-3600000;assert.ok(Number.isSafeInteger(from)&&from<to&&to-from<86400000);
let telemetryError;const result=(await call('/accounts/'+id+'/workers/observability/telemetry/query',{
 queryId:'compact-shadow-alarm',timeframe:{from,to},view:'events',limit:100,
 parameters:{datasets:['cloudflare-workers'],filters:[{key:'$workers.scriptName',operation:'eq',type:'string',value:worker},{key:'$workers.eventType',operation:'eq',type:'string',value:'alarm'}],filterCombination:'and'}}).catch(e=>{telemetryError=e.message;return {result:{events:[]}};})).result;
const events=result.events?.events||result.events||[];assert.ok(Array.isArray(events));
const alarms=events.flatMap(e=>{const w=e.$workers||e.source?.$workers;if(w?.scriptName!==worker||w?.eventType!=='alarm')return [];
 return [{at:e.timestamp,cpuMs:w.cpuTimeMs,wallMs:w.wallTimeMs,outcome:w.outcome,object:w.durableObjectId,fields:Object.keys(w).filter(k=>/cpu|wall|memory/i.test(k))}];});
const q=async query=>await call('/graphql',{query});
const prefix='AccountWorkersInvocationsAdaptive',types=await q('{ a:__type(name:"'+prefix+'Quantiles"){fields{name}} b:__type(name:"AccountDurableObjectsInvocationsAdaptiveGroupsQuantiles"){fields{name}} }');
const fields=types.data?.a?.fields?.map(v=>v.name)||[],mem=fields.filter(k=>/Memory|Heap/i.test(k));
const query='{viewer{accounts(filter:{accountTag:"'+id+'"}){ workersInvocationsAdaptive(limit:1,filter:{scriptName:"'+worker+'",datetime_geq:"'+new Date(from).toISOString()+'",datetime_lt:"'+new Date(to).toISOString()+'"}){sum{requests} quantiles{'+(mem.length?mem.join(' '):'cpuTimeP99')+'}}}}}';
const g=await q(query),ns=(await call('/accounts/'+id+'/workers/durable_objects/namespaces?per_page=100')).result.find(n=>n.script===worker&&n.class==='CompactShadow');assert.ok(ns);
const eventStats=await q('{viewer{accounts(filter:{accountTag:"'+id+'"}){workersInvocationsAdaptive(limit:30,filter:{scriptName:"'+worker+'",datetime_geq:"'+new Date(from).toISOString()+'"}){dimensions{eventType status} sum{requests} quantiles{cpuTimeP50 memoryUsageBytesP99}}}}}');
const period='datetime_geq:"'+new Date(from).toISOString()+'",datetime_lt:"'+new Date(to).toISOString()+'"';
const objectList=(await call('/accounts/'+id+'/workers/durable_objects/namespaces/'+ns.id+'/objects?limit=20')).result.map(o=>o.id);
assert.ok(objectList.length>0&&objectList.every(o=>/^[a-f0-9]{64}$/i.test(o)));
const filter='objectId_in:'+JSON.stringify(objectList)+','+period;
const kinds=(await q('{viewer{accounts(filter:{accountTag:"'+id+'"}){durableObjectsInvocationsAdaptiveGroups(limit:50,filter:{'+filter+'}){dimensions{type status} sum{requests errors}}}}}')).data?.viewer?.accounts?.[0]?.durableObjectsInvocationsAdaptiveGroups;
const type=kinds?.find(r=>/alarm/i.test(r.dimensions.type))?.dimensions.type||'alarm';
console.log('Object invocation types',kinds);
const graph=await q('{viewer{accounts(filter:{accountTag:"'+id+'"}){ durableObjectsInvocationsAdaptiveGroups(limit:50,filter:{'+filter+',type:"'+type+'"}){dimensions{datetime name objectId status type} sum{requests errors} quantiles{cpuTimeP50 wallTimeP50}}}}}');
const describe=await q('{a:__type(name:"AccountDurableObjectsInvocationsAdaptiveGroupsQuantiles"){fields{name description}} }');
const doData=graph.data?.viewer?.accounts?.[0]?.durableObjectsInvocationsAdaptiveGroups;
const dims=(await q('{__type(name:"AccountDurableObjectsPeriodicGroupsDimensions"){fields{name}}}')).data?.__type?.fields.map(f=>f.name)||[];
const memQuery=await q('{viewer{accounts(filter:{accountTag:"'+id+'"}){durableObjectsPeriodicGroups(limit:50,filter:{'+filter+'}){dimensions{objectId '+(dims.includes('name')?'name':'')+'} quantiles{memoryUsageBytesP50 memoryUsageBytesP90 memoryUsageBytesP99 memoryUsageBytesP999} sum{rowsRead rowsWritten}}}}}');
const report={objectAlarmEvents:doData,objectErrors:graph.errors?.map(e=>e.message),units:describe.data?.a?.fields.filter(f=>['cpuTimeP50','wallTimeP50'].includes(f.name)),worker,from,to,alarms,telemetryError,workersMemoryFields:mem,serviceMetrics:g.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive,errors:g.errors?.map(x=>x.message),introspectionErrors:types.errors?.map(x=>x.message)};
report.objectMemory=memQuery.data?.viewer?.accounts?.[0]?.durableObjectsPeriodicGroups||[];report.objectMemoryErrors=memQuery.errors?.map(e=>e.message);
const trace='test-results/compact-shadow/network-alarm-tail.json';
if(existsSync(trace)){
 const {rows}=JSON.parse(readFileSync(trace));if(rows.length===2){
  const start=new Date(rows[0].at-30000).toISOString(),end=new Date(Math.min(to,rows[1].at+rows[1].wallMs+5*60000)).toISOString();
  const focused=await q('{viewer{accounts(filter:{accountTag:"'+id+'"}){durableObjectsPeriodicGroups(limit:20,filter:{namespaceId:"'+ns.id+'",name:"network",datetime_geq:"'+start+'",datetime_lt:"'+end+'"}){dimensions{name objectId} quantiles{memoryUsageBytesP50 memoryUsageBytesP99 memoryUsageBytesP999} sum{rowsRead rowsWritten}}}}}');
  report.networkMemory=focused.data?.viewer?.accounts?.[0]?.durableObjectsPeriodicGroups;report.networkMemoryErrors=focused.errors?.map(e=>e.message);
  if(report.networkMemory?.length&&!report.objectMemory.some(v=>v.dimensions.name==='network'))report.objectMemory.push(...report.networkMemory);
  const during=await q('{viewer{accounts(filter:{accountTag:"'+id+'"}){durableObjectsPeriodicGroups(limit:200,filter:{namespaceId:"'+ns.id+'",name:"network",datetime_geq:"'+start+'",datetime_lt:"'+end+'"}){dimensions{datetime name} quantiles{memoryUsageBytesP99} sum{rowsRead rowsWritten}}}}}');
  report.networkMemoryTimes=during.data?.viewer?.accounts?.[0]?.durableObjectsPeriodicGroups?.map(v=>({...v,alarm:rows.findIndex(r=>Date.parse(v.dimensions.datetime)>=r.at-1000&&Date.parse(v.dimensions.datetime)<=r.at+r.wallMs+1000)+1}));
 }
}
report.workerEventTypes=eventStats.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
mkdirSync('test-results/compact-shadow',{recursive:true});writeFileSync('test-results/compact-shadow/platform-metrics.json',JSON.stringify(report,null,2));
if(report.objectMemory.length)writeFileSync('test-results/compact-shadow/platform-samples-'+to+'.json',JSON.stringify(report,null,2));
console.log(JSON.stringify(report));
