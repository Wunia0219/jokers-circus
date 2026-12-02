import {playerLabel,playerMentions} from './player-display.js';
import {privateReply} from './bot-replies.js';
import {problem} from '../wallet/wallet-common.js';
import {recordLabel,validRecordCode} from '../firestore/record-codes.js';
import {grantNotificationStatus,revokeNotificationStatus,deletionStatus} from './grant-notification.js';

const id=s=>typeof s==='string'&&/^\d{17,20}$/.test(s);
const num=n=>n.toLocaleString('en-US');
const esc=s=>String(s).replace(/@/g,'＠').replace(/[\\`*_{}\[\]()<>~|#]/g,'\\$&');
const time=s=>new Date(s).toLocaleString('zh-TW',{timeZone:'Asia/Taipei',hour12:false});
const categories={r:['發放、收回與重設','rewards'],c:['週簽到','checkin'],s:['遊玩摘要','summary'],g:['逐局紀錄','game'],a:['全部變動','all']};
const periods={0:'全部期間',1:'今天',7:'近 7 天',30:'近 30 天'};
const row=(...components)=>({type:1,components:components.filter(Boolean)});
export function panelId(i,action,...args){
  const value=[i.panelPrefix??'jc',action,i.guild_id,i.member.user.id,...args.map(String)].join('|');
  if(value.length>100)throw problem(400,'面板資料過長，請重新開啟。','PANEL_INVALID');return value;
}
export function parsePanel(i){
  const value=i.data?.custom_id;if(typeof value!=='string'||value.length>100)throw problem(400,'請重新開啟管理面板。','PANEL_INVALID');
  const [prefix,action,guild,owner,...args]=value.split('|');
  if(prefix!==(i.panelPrefix??'jc')||!id(guild)||!id(owner))throw problem(400,'請重新開啟管理面板。','PANEL_INVALID');
  if(guild!==i.guild_id||owner!==i.member.user.id)throw problem(403,'請使用自己開啟的面板。','PANEL_OWNER');
  if((i.type===5)!==['gs','hs','vs','rs','ws'].includes(action))throw problem(400,'請重新開啟面板。','PANEL_INVALID');
  if(i.data.values&&(!Array.isArray(i.data.values)||i.data.values.length!==1||typeof i.data.values[0]!=='string'))throw problem(400,'請只選一個項目。','PANEL_INVALID');
  return {action,args};
}
export function deferWalletInteraction(i){
  if(i.type===2)return i.data?.type!==4&&i.data?.name!=='簽到';
  if(![3,5].includes(i.type))return false;
  return ['p','h','hc','hd','rp','rr','ra','rf','gs','hs','vs','rs','nd','ac','ws'].includes(i.data?.custom_id?.split('|')[1]);
}
const button=(i,label,action,args=[],style=2)=>({type:2,style,label,custom_id:panelId(i,action,...args)});
const home=i=>button(i,'返回管理面板','home');
const response=(i,env,title,description,fields=[],components=[],tone='info')=>{
  const result=privateReply(env,description,title,tone,fields);result.data.components=components;
  if(i.type===3&&((i.message?.flags||0)&64)){result.type=7;result.data.content='';delete result.data.flags;}return result;
};
export const launchControls=i=>[row(button(i,'開啟遊戲','go',[],1))];
export function adminPanel(i,env,arcade){return response(i,env,'戲籌管理','選擇下方功能。若要收回誤發戲籌，請先查詢該筆發放紀錄。',[],[
  row(button(i,'玩家戲籌','p'),button(i,'發放戲籌','gf',[],1),button(i,'查詢紀錄','hf')),
  row(button(i,'重設全群','reset',[],4)),
  ...(arcade?[row(...(arcade.canOperate(i.member.user.id)?[button(i,'遊戲營運','ao')]:[]),button(i,'查詢玩家回報','wf'))]:[]),
]);}
const text=(custom_id,placeholder,max_length=200,value)=>({type:4,custom_id,style:max_length===200?2:1,required:true,min_length:1,max_length,placeholder,...(value?{value}:{})});
const label=(name,component,description)=>({type:18,label:name,component,...(description?{description}:{})});
const userSelect=()=>label('玩家',{type:5,custom_id:'member',min_values:1,max_values:1,required:true,placeholder:'搜尋這個伺服器的玩家'});
const grantNotificationSelect=()=>label('要通知收到戲籌的玩家嗎？',{type:3,custom_id:'notify',min_values:1,max_values:1,required:true,options:[
  {label:'不通知本人',value:'no',default:true},
  {label:'通知本人',value:'yes'},
]},'選擇通知時，會在遊玩文字頻道公開發放數量與原因，並 @ 玩家。');
const select=(i,action,args,options,placeholder)=>row({type:3,custom_id:panelId(i,action,...args),min_values:1,max_values:1,placeholder,options});
const modal=(i,title,action,args,components)=>({type:9,data:{title,custom_id:panelId(i,action,...args),components}});
function request(i){if(!id(i.id))throw problem(400,'請重新開啟面板。','PANEL_INVALID');return i.id;}
function fresh(requestId,notBefore=0){
  if(!id(requestId))throw problem(400,'此操作已過期，請重新開啟面板。','PANEL_EXPIRED');
  const created=Number((BigInt(requestId)>>22n)+1420070400000n),age=Date.now()-created;
  if(created<notBefore||age< -60000||age>30*60000)throw problem(400,'此操作已過期，請重新開啟面板。','PANEL_EXPIRED');
}
function inputs(i){
  const fields=new Map(),resolved={users:{},members:{}};
  const visit=(nodes,depth=0)=>{
    if(depth>4||!Array.isArray(nodes)||nodes.length>25)throw problem(400,'表單格式不正確。','PANEL_INVALID');
    for(const c of nodes){
      if(c.resolved)for(const key of ['users','members'])Object.assign(resolved[key],c.resolved[key]);
      if(c.custom_id){if(fields.has(c.custom_id))throw problem(400,'表單欄位重複。','PANEL_INVALID');fields.set(c.custom_id,c);}
      if(c.component)visit([c.component],depth+1);if(c.components)visit(c.components,depth+1);
    }
  };
  visit(i.data.components);for(const key of ['users','members'])Object.assign(resolved[key],i.data.resolved?.[key]);
  const one=name=>{const c=fields.get(name);if(c?.values){if(c.values.length!==1)throw problem(400,'請只選一個項目。','PANEL_INVALID');return c.values[0];}return c?.value;};
  const member=()=>{
    const target=one('member');
    if(!id(target)||!resolved.members[target]||!resolved.users[target]||resolved.users[target].bot)throw problem(400,'請選擇本群真人玩家。','COMMAND_MEMBER');
    i.players.rememberResolved(resolved,target);
    return target;
  };
  return {one,member};
}
function integer(value){if(!/^[1-9]\d{0,15}$/.test(value||'')||!Number.isSafeInteger(Number(value)))throw problem(400,'請填寫正整數。','PANEL_NUMBER');return Number(value);}
async function report(i,env,result,page=1){
  const pages=Math.ceil(result.reset.count/20);if(!Number.isInteger(page)||page<1||page>pages)throw problem(400,'沒有此頁報表。','RESET_PAGE');
  const r=result.reset,rows=result.page?result.entries:result.entries.slice((page-1)*20,page*20);
  await i.players.load(rows.map(w=>w.user));
  return response(i,env,result.duplicate?'上次重設報表':'戲籌已重設',`${result.duplicate?'以下為上次重設的實際結果，這次沒有再次重設。':'本群所有已有錢包的玩家，已重設為 **10,000 戲籌**。'}\n\n重設時間：${time(r.time)}（台灣時間）\n玩家：${r.count} 位｜重設前總戲籌：**${BigInt(r.totalBefore).toLocaleString('en-US')}**\n下方為「重設前餘額 → 重設後餘額」，不隨後續遊玩變動。\n週簽到與遊玩歷史均保留。\n僅提供最近一次報表。\n\n第 ${page} / ${pages} 頁`,
    rows.map(w=>({name:`${num(w.before)} → ${num(w.after)} 戲籌`,value:i.players.label(w.user)})),[
      row(page>1&&button(i,'上一頁','rp',[r.requestId,page-1]),page<pages&&button(i,'下一頁','rp',[r.requestId,page+1]),home(i)),
    ]);
}
async function history(i,store,historyPage,target,category='r',days=0,before){
  if(!id(target)||!Object.hasOwn(categories,category)||!Object.hasOwn(periods,days))throw problem(400,'請重新選擇查詢條件。','AUDIT_FILTER');
  const [title,filter]=categories[category];let fields=[],next=null;
  let detail='';
  let rows=[];
  if(filter==='summary'){
    const [{game}]=await Promise.all([store.auditSummary(i.guild_id,target,days),i.players.load([target])]);detail='\n想看單局結果，可將分類切換為「逐局紀錄」。';
    fields=[{name:'遊玩局數',value:num(game.rounds),inline:true},{name:'總下注',value:num(game.bet),inline:true},{name:'總得獎',value:num(game.payout),inline:true},{name:'戲籌變化',value:`${game.net>=0?'+':''}${num(game.net)}`,inline:true}];
  }else{
    const [page,summary]=await Promise.all([
      store.auditHistory(i.guild_id,target,{category:filter,days,...(before?{before:integer(before)}:{})}),
      filter==='checkin'?store.auditSummary(i.guild_id,target,days):null,
    ]);
    ({rows,fields,next}=await historyPage(page,i.players,(i.message?.flags&COMPONENTS_V2)?3300:5600,target));
    detail=rows.length?'\n最新紀錄在上方，可切換分類與期間。':'\n這個範圍還沒有紀錄。';
    if(summary){const {checkin}=summary;detail+=`\n共簽到 ${num(checkin.days)} 天，領取 ${num(checkin.total)} 戲籌。`;}
  }
  const components=[
    select(i,'hc',[target,days],Object.entries(categories).map(([value,[name]])=>({label:name,value,default:value===category})),'紀錄分類'),
    select(i,'hd',[target,category],Object.entries(periods).map(([value,name])=>({label:name,value,default:Number(value)===Number(days)})),'查詢期間'),
    row(next&&button(i,'更早的紀錄','h',[target,category,days,next]),before&&button(i,'回到最新','h',[target,category,days]),button(i,'換一位玩家','hf'),home(i)),
  ];
  const grants=rows.filter(r=>r.kind==='grant'&&!r.reversal_id);
  if(grants.length)components.push(select(i,'rv',[],grants.map(r=>({label:`${recordLabel(r)} · ${num(r.delta)} 戲籌`,value:r.recordCode||String(r.id),description:String(r.reason).slice(0,100)})),'選擇一筆發放，收回誤發戲籌'));
  if(rows.some(r=>r.kind==='reset'))components.push(row(button(i,'上次重設報表','rf')));
  return response(i,store.environment,title,`${i.players.label(target)} · ${periods[days]}（台灣時間）`+detail,fields,components);
}
const gameModes={s:{key:'slot',name:'老虎機',options:{o:['open','開放'],m:['maintenance','維護']}},
  f:{key:'feature',name:'野球拳預告',options:{o:['open','揭曉'],h:['hidden','模糊預告']}},
  m:{key:'featureMaintenance',name:'野球拳維護',options:{o:['open','開放'],m:['maintenance','維護']}}};
function arcadePanel(i,env,state){
  return response(i,env,'遊戲營運','開啟維護會中斷遊戲並引導玩家返回大廳。重新開放後可確認已受理的操作。',[
    ...Object.values(gameModes).map(game=>({name:game.name,value:Object.values(game.options).find(([mode])=>mode===state[game.key])[1],inline:true})),
    ...(state.updatedAt?[{name:'最近更新',value:`${time(state.updatedAt)}（台灣時間）`}]:[]),
  ],[row(button(i,state.slot==='open'?'老虎機切維護':'開放老虎機','ap',['s',state.slot==='open'?'m':'o',state.revision]),
    button(i,state.feature==='hidden'?'揭曉野球拳':'顯示模糊預告','ap',['f',state.feature==='open'?'h':'o',state.revision],1),
    button(i,state.featureMaintenance==='open'?'野球拳切維護':'結束野球拳維護','ap',['m',state.featureMaintenance==='open'?'m':'o',state.revision],1)),row(home(i))]);
}
// Components V2 preserves the frame while Discord renders mentions as message components.
export const COMPONENTS_V2=1<<15;
const textDisplay=content=>({type:10,content});
export function framedReply(result){
  const {data}=result,embed=data.embeds[0];
  const sections=[textDisplay(`### ${embed.title}\n${embed.description}`)];
  if(embed.fields.length)sections.push(textDisplay(embed.fields.map(field=>`**${field.name}**\n${field.value}`).join('\n\n')));
  if(embed.footer)sections.push(textDisplay('-# '+embed.footer.text));
  return {...result,data:{...data,flags:(data.flags||0)|COMPONENTS_V2,embeds:null,content:null,
    components:[{type:17,accent_color:embed.color,components:sections},...(data.components??[])]}};
}

export async function walletRoster(i,store,after=''){
  const page=await store.playerWallets(i.guild_id,{after});
  await i.players.load(page.rows.map(w=>w.user));
  const fields=[];let remaining=3700,next=page.next;
  for(const w of page.rows){
    const field={name:`${num(w.balance)} 戲籌`,value:`${i.players.label(w.user)} · 已遊玩 ${num(w.rounds)} 局`};
    const length=field.name.length+field.value.length+5;
    if(length>remaining){next=page.rows[fields.length-1].user;break;}
    remaining-=length;fields.push(field);
  }
  const framed=framedReply(response(i,store.environment,'全群玩家戲籌',
    `本群已有錢包的玩家 · 查詢時間：${time(page.time)}（台灣時間）`+(fields.length?'':'\n目前還沒有玩家錢包。'),fields,[
      row(after&&button(i,'回到第一頁','p'),next&&button(i,'下一頁','p',[next]),home(i)),
    ]));
  // This report is private. List only these wallets so Discord can resolve the chips.
  framed.data.allowed_mentions=playerMentions(page.rows.slice(0,fields.length).map(w=>w.user));
  return framed;
}

export async function handlePanel(i,store,historyPage,parsed,{notifyGrant,removeGrantNotice,retryGrantNotice,arcade}={}){
  const {action,args}=parsed,env=store.environment,guild=i.guild_id,actor=i.member.user.id;
  if(action==='home')return adminPanel(i,env,arcade);
  if(['ao','ap','ac'].includes(action)){
    if(!arcade?.canOperate(actor))throw problem(403,'只有指定的遊戲營運管理員可以操作。','ARCADE_OPERATOR');
    if(action==='ao')return arcadePanel(i,env,arcade.read());
    const [gameCode,modeCode,revision,confirmation]=args;
    const game=Object.hasOwn(gameModes,gameCode)?gameModes[gameCode]:null;
    const choice=game&&Object.hasOwn(game.options,modeCode)?game.options[modeCode]:null;
    if(!choice||!/^\d+$/.test(revision??''))throw problem(400,'請重新選擇開關。','ARCADE_MODE');
    if(action==='ap'){
      const state=arcade.read();
      if(Number(revision)!==state.revision)throw problem(409,'開關已更新，請重新開啟遊戲營運面板。','ARCADE_REVISION');
      const reveal=gameCode==='f'&&state.feature==='hidden'&&modeCode==='o';
      return response(i,env,reveal?'揭曉野球拳':`${game.name}切換確認`,reveal?'確認後玩家會看到野球拳名稱與完整圖片，入場依維護狀態開放。':`確認將${game.name}切換為「${choice[1]}」。`,[],[
        row(button(i,reveal?'確認揭曉':'確認切換','ac',[gameCode,modeCode,state.revision,request(i)],4),button(i,'取消','ao')),
      ]);
    }
    fresh(confirmation);
    return arcadePanel(i,env,await arcade.change(actor,game.key,choice[0],Number(revision)));
  }
  if(['wf','ws'].includes(action)){
    if(!arcade)throw problem(404,'此環境未開放查詢。','SUPPORT_DISABLED');
    if(action==='wf')return modal(i,'查詢玩家回報','ws',[],[userSelect(),label('玩家提供的回報碼',text('code','S- 或 D- 開頭',82))]);
    const f=inputs(i),target=f.member(),code=/^([SD])-([-a-zA-Z0-9]{16,80})$/.exec((f.one('code')||'').trim());
    if(!code)throw problem(400,'回報碼格式有誤。','SUPPORT_INPUT');
    const found=await store.findWager(guild,target,code[1]==='S'?'spin':'duel',code[2]);
    return response(i,env,'玩家回報查詢',found.status==='committed'?
      `已確認 · 紀錄 ${esc(found.recordCode)}\n${time(found.time)}（台灣時間）\n${num(found.before)} → ${num(found.after)} 戲籌`:
      '目前沒有查到這筆原請求的入帳結果。請核對玩家、回報碼及發生時間。若玩家仍在原畫面，請先用原操作確認。',[],[row(home(i))]);
  }
  if(action==='p')return walletRoster(i,store,args[0]);
  if(action==='gf')return modal(i,'發放戲籌','gs',[request(i)],[userSelect(),label('數量',text('amount',`1～${num(store.grantMax)}`,String(store.grantMax).length)),label('發放原因',text('reason','例如活動獎勵',200,'活動獎勵')),...(store.grantNotificationsEnabled===false?[]:[grantNotificationSelect()])]);
  if(action==='hf')return modal(i,'查詢玩家紀錄','hs',[],[userSelect()]);
  if(action==='hs'){const f=inputs(i);return history(i,store,historyPage,f.member());}
  if(action==='gs'){
    fresh(args[0],store.resetAt);const f=inputs(i),target=f.member(),notify=f.one('notify')??'no';
    if(!['yes','no'].includes(notify))throw problem(400,'請重新選擇通知方式。','PANEL_INVALID');
    if(notify==='yes'&&store.grantNotificationsEnabled===false)throw problem(400,'測試服未啟用公開通知，請重新開啟表單。','PANEL_INVALID');
    await i.players.load([target]);
    const name=i.players.name(target);
    const r=await store.grant(guild,actor,target,integer(f.one('amount')),f.one('reason'),args[0],name);
    const recipient=playerLabel(target,r.recipientName??(r.duplicate?null:name));
    const notification=await grantNotificationStatus(notify==='yes',r,i,args[0],notifyGrant);
    return response(i,env,r.duplicate?'這筆已經發放過':'戲籌已發放',`${r.duplicate?'這筆已發放給 '+recipient+'，這次沒有再次發放。':'已發放 '+num(r.entry.delta)+' 戲籌給 '+recipient+'。'}\n本筆發放前後：${num(r.entry.before)} → **${num(r.entry.after)}**\n原因：${esc(f.one('reason'))}\n紀錄編號：${recordLabel({...r.entry,recordCode:r.recordCode})}\n\n${notification}`,[],[
      row(button(i,'查看玩家紀錄','h',[target,'r',0]),button(i,'收回這筆發放','rv',[r.recordCode||r.entry.id],4),button(i,'繼續發放','gf'),home(i)),
    ],r.duplicate?'warning':'success');
  }
  if(action==='rv'){
    const value=args[0]||i.data.values?.[0],entry=validRecordCode(value,'R')?value:String(integer(value));
    return modal(i,'收回誤發戲籌','vs',[entry,request(i)],[label(`收回發放 ${entry[0]==='R'?entry:'#'+entry}`,text('reason','請說明收回原因',200,'更正誤發'),'會收回該筆發放的完整金額，原始紀錄保留。')]);
  }
  if(action==='vs'){
    fresh(args[1],store.resetAt);const f=inputs(i),entry=validRecordCode(args[0],'R')?args[0]:integer(args[0]),r=await store.reverse(guild,actor,entry,f.one('reason'),args[1]);
    const notification=await revokeNotificationStatus(i,r,removeGrantNotice);
    return response(i,env,r.duplicate?'這筆已經收回過':'誤發戲籌已收回',`${r.duplicate?'這次沒有再次扣除戲籌。':'已收回 '+num(-r.entry.delta)+' 戲籌。'}\n對應發放：${r.referenceCode||'#'+r.entry.reference}\n本筆收回前後：${num(r.entry.before)} → **${num(r.entry.after)}**\n原因：${esc(f.one('reason'))}\n原始發放紀錄保留。\n\n${notification.message}`,[],[row(notification.retry&&r.entry.reference&&button(i,'重試刪除通知','nd',[r.entry.reference]),home(i))],'warning');
  }
  if(action==='nd'){
    const entry=integer(args[0]);let delivery;try{delivery=await retryGrantNotice?.(i,entry);}catch{delivery={kind:'retry'};}
    const notification=deletionStatus(delivery);
    return response(i,env,'撤回通知處理',notification.message,[],[row(notification.retry&&button(i,'重試刪除通知','nd',[entry]),home(i))],'warning');
  }
  if(action==='h')return history(i,store,historyPage,args[0],args[1],Number(args[2]),args[3]);
  if(action==='hc')return history(i,store,historyPage,args[0],i.data.values?.[0],Number(args[1]));
  if(action==='hd')return history(i,store,historyPage,args[0],args[1],Number(i.data.values?.[0]));
  if(action==='reset')return response(i,env,'重設全群戲籌','這會將本群所有已有錢包的玩家設為 **10,000 戲籌**。\n週簽到與遊玩歷史保留；確認時會記下每位玩家重設前的實際餘額。\n\n確認後會立即執行，請先核對玩家戲籌。',[],[
    row(button(i,'確認重設全群','ra',[request(i)],4),button(i,'上次重設報表','rf'),button(i,'取消','home')),
  ],'warning');
  if(action==='ra'){fresh(args[0],store.resetAt);return report(i,env,await store.resetWallets(guild,actor,args[0]));}
  // Legacy forms/selects also open the latest reset report.
  if(['rf','rs','rr'].includes(action))return report(i,env,await store.walletResetReport(guild,actor,undefined,{page:1}));
  if(action==='rp')return report(i,env,await store.walletResetReport(guild,actor,args[0],{page:Number(args[1])}),Number(args[1]));
  throw problem(400,'請重新開啟管理面板。','PANEL_INVALID');
}
