import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync as read,writeFileSync as write,existsSync,mkdtempSync,unlinkSync,rmdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {parseEnv} from 'node:util';
import {operationsWebhook} from '../../monitor/discord.js';
const cfg='wrangler.compact-shadow-test.jsonc',config=JSON.parse(read(cfg));
assert.equal(config.name,'jokers-circus-compact-shadow-test');assert.equal(config.main,'cloud/compact-shadow-worker.js');
assert.deepEqual(config.durable_objects.bindings,[{name:'SHADOW',class_name:'CompactShadow'}]);
assert.equal(config.routes,undefined);assert.equal(config.services,undefined);
const env=parseEnv(read('.env.arcade-test.local','utf8')),path=resolve(env.GOOGLE_APPLICATION_CREDENTIALS);
const cred=JSON.parse(existsSync(path)?read(path):JSON.parse(read('data/backup-keys/cloud-worker-secrets.json')).GOOGLE_SERVICE_ACCOUNT_JSON);
assert.deepEqual([env.APP_ENV,env.FIRESTORE_NAMESPACE,env.FIRESTORE_PROJECT_ID,cred.project_id,cred.type],
 ['test','jokers-circus-arcade-test','slot-game-203db','slot-game-203db','service_account']);
const local='data/backup-keys/compact-shadow-test.json';
if(!existsSync(local))write(local,JSON.stringify({SHADOW_TOKEN:randomBytes(32).toString('hex'),ARCHIVE_KEY:randomBytes(32).toString('hex')}),{flag:'wx',mode:0o600});
const keys=JSON.parse(read(local));assert.ok(Object.values(keys).every(k=>/^[a-f0-9]{64}$/.test(k)));
const hook=read('data/backup-keys/monitor-webhook.txt','utf8').trim(),url=operationsWebhook(hook);url.search='';
const info=await fetch(url,{redirect:'error'}).then(r=>r.json());
assert.equal(info.guild_id,'1441097301685698703');assert.equal(info.channel_id,'1564187899019141140');
const dir=mkdtempSync('data/backup-keys/compact-deploy-'),file=join(dir,'worker-secrets.json');
try{
 write(file,JSON.stringify({...keys,TEST_SOURCE_JSON:JSON.stringify(cred),ALERT_WEBHOOK:hook}),{flag:'wx',mode:0o600});
 const out=spawnSync(process.execPath,['node_modules/wrangler/bin/wrangler.js','deploy','--config',cfg,'--secrets-file',file],{stdio:'inherit',windowsHide:true});
 if(out.status!==0)throw Error('Test deployment failed');
}finally{if(existsSync(file))unlinkSync(file);rmdirSync(dir);}
