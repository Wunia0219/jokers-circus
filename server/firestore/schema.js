import {deflateRawSync,inflateRawSync} from 'node:zlib';
import {ledgerCategory as entryCategory} from './documents.js';

export {entryCategory};
export const sequenceKey=id=>String(id).padStart(16,'0');

// Schema 1 imports and live writes must populate the same four collections.
export function legacyLedgerIndex(entry){
  const category=entryCategory(entry.kind);
  return {id:sequenceKey(entry.id),collections:[
    'ledger',`entries-${category}`,`entries-${category}-${entry.day}`,`entries-all-${entry.day}`,
  ]};
}

const maxHistoryBytes=2*1024*1024;
export function encodeHistory(records){
  const json=JSON.stringify(records.slice(0,100));
  if(Buffer.byteLength(json)>maxHistoryBytes)throw new Error('History cache exceeds decoded size limit');
  return 'deflate-v1:'+deflateRawSync(json).toString('base64');
}
export function decodeHistory(value){
  if(typeof value!=='string'||!value.startsWith('deflate-v1:'))throw new Error('Invalid history cache codec');
  const rows=JSON.parse(inflateRawSync(Buffer.from(value.slice(11),'base64'),{maxOutputLength:maxHistoryBytes}).toString('utf8'));
  if(!Array.isArray(rows)||rows.length>100||rows.some((r,i)=>!Number.isSafeInteger(r.sequence)||r.sequence<1||!r.round?.id||(i&&rows[i-1].sequence<=r.sequence)))
    throw new Error('Invalid history cache');
  return rows;
}

// Schema 2 uses owner-prefixed single-field indexes on one ledger document.
export function ledgerIndex(entry){
  const owner=`${entry.guild}_${entry.user}:`,cat=entryCategory(entry.kind),id=sequenceKey(entry.id);
  return {ownerKey:owner+id,categoryKey:owner+cat+':'+id,
    dayKey:owner+entry.day+':'+id,categoryDayKey:owner+cat+':'+entry.day+':'+id};
}
export function ledgerRange(guild,user,{category='all',day}={}){
  const owner=`${guild}_${user}:`;
  return day?category==='all'?{field:'dayKey',prefix:owner+day+':'}:
    {field:'categoryDayKey',prefix:owner+category+':'+day+':'}:
    category==='all'?{field:'ownerKey',prefix:owner}:{field:'categoryKey',prefix:owner+category+':'};
}
