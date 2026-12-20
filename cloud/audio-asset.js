import {audioRange} from '../server/http/audio-range.js';

// Workers Static Assets may ignore Range. Supply byte ranges for mobile audio.
export async function audioAsset(request,assets){
  if(request.method==='HEAD')return assets.fetch(request);
  const incoming=request.headers,headers=new Headers(incoming);
  headers.delete('range');headers.delete('if-range');
  const asset=await assets.fetch(new Request(request,{method:'GET',headers}));
  if(asset.status!==200)return asset;
  const data=new Uint8Array(await asset.arrayBuffer()),out=new Headers(asset.headers);
  out.set('Accept-Ranges','bytes');out.set('Content-Length',String(data.length));
  const validator=incoming.get('if-range');
  const matches=!validator||validator===out.get('etag')||validator===out.get('last-modified');
  const range=request.method==='GET'&&matches&&audioRange(incoming.get('range'),data);
  if(!range)return new Response(data,{headers:out});
  out.set('Content-Range',range.contentRange);
  out.set('Content-Length',String(range.body?.length??0));
  return new Response(range.body,{status:range.status,headers:out});
}
