// Ignore malformed or multi-range probes. A valid but unsatisfiable range gets 416.
export function audioRange(header,data){
  const match=/^bytes=(\d*)-(\d*)$/.exec(header||'');
  if(!match||(!match[1]&&!match[2]))return null;
  const first=match[1]?Number(match[1]):Math.max(0,data.length-Number(match[2]));
  const last=match[1]&&match[2]?Number(match[2]):data.length-1;
  if(!Number.isSafeInteger(first)||!Number.isSafeInteger(last)||first>=data.length||last<first){
    return {status:416,contentRange:`bytes */${data.length}`,body:null};
  }
  const end=Math.min(last,data.length-1);
  return {status:206,contentRange:`bytes ${first}-${end}/${data.length}`,body:data.subarray(first,end+1)};
}
