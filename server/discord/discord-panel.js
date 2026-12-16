import {playerLabel,playerName} from './player-display.js';
import {BOT_COLORS,privateReply} from './bot-replies.js';
import {discordRequestTime,problem} from '../wallet/wallet-common.js';
import {recordLabel,validRecordCode} from '../firestore/record-codes.js';
import {grantNotificationStatus,revokeNotificationStatus,deletionStatus} from './grant-notification.js';
import {BATCH_GRANT_SIZE,GRANT_FORM_AGE,batchDraft,parseGrantAmount} from './grant-batches.js';

const id=s=>typeof s==='string'&&/^\d{17,20}$/.test(s);
const num=n=>n.toLocaleString('en-US');
const esc=s=>String(s).replace(/<@!?\d{17,20}>/g,'玩家').replace(/@/g,'＠').replace(/[\\`*_{}\[\]()<>~|#]/g,'\\$&');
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
  if((i.type===5)!==['gs','hs','vs','rs','ws','gbs','gby','gbu','gbus'].includes(action))throw problem(400,'請重新開啟面板。','PANEL_INVALID');
  if(i.data.values&&(!Array.isArray(i.data.values)||i.data.values.length!==1||typeof i.data.values[0]!=='string'))throw problem(400,'請只選一個項目。','PANEL_INVALID');
  return {action,args};
}
export function deferWalletInteraction(i){
  if(i.type===2)return i.data?.type!==4&&i.data?.name!=='簽到';
  if(![3,5].includes(i.type))return false;
  return ['preview','balance','p','ph','h','hc','hd','rp','rr','ra','rf','gs','hs','vs','rs','nd','ac','ws','gbc'].includes(i.data?.custom_id?.split('|')[1]);
}
const primary=1,secondary=2,success=3,danger=4;
const button=(i,label,action,args=[],style=secondary)=>({type:2,style,label,custom_id:panelId(i,action,...args)});
const home=i=>button(i,'回主選單','home');
const response=(i,env,title,description,fields=[],components=[],tone='info')=>{
  const result=privateReply(env,description,title,tone,fields);result.data.components=components;
  if(i.type===3&&((i.message?.flags||0)&64)){result.type=7;result.data.content='';delete result.data.flags;}return result;
};
export const launchControls=i=>[row(button(i,'開啟遊戲','go',[],primary))];
export function balancePanel(i,env,state){
  const {day,nextReward}=state.weeklyCheckin;
  const checkin=state.claimed
    ?'今天已簽到，明天可領 **'+num(nextReward)+' 戲籌**。'
    :'今天可領 **'+num(state.daily)+' 戲籌**，請在遊戲內簽到。';
  return response(i,env,'我的戲籌','**'+num(state.balance)+' 戲籌**',[
    {name:'週簽到 · 第 '+day+' / 7 天',value:checkin+'\n漏簽會從第 1 天重新開始。'},
  ],[row(button(i,'開啟遊戲','go',[],primary),button(i,'更新餘額','balance'))]);
}
export function adminPanel(i,env,arcade){
  return panelCard(i,env,[
    textDisplay('## 戲籌管理\n發給多人時，可分別設定金額。'),
    row(button(i,'單人發放','gf',[],primary),button(i,'批次發放','gbf')),
    separator,textDisplay('**玩家查詢**'),
    row(button(i,'玩家餘額','p'),button(i,'查詢紀錄','hf'),arcade&&button(i,'查回報碼','wf')),
    separator,textDisplay('**全群管理**'),
    row(arcade?.canOperate(i.member.user.id)&&button(i,'遊戲營運','ao'),button(i,'重設報表','rf'),button(i,'重設全群','reset',[],danger)),
  ]);
}
const text=(custom_id,placeholder,max_length=200,value)=>({type:4,custom_id,style:max_length===200?2:1,required:true,min_length:1,max_length,placeholder,...(value?{value}:{})});
const label=(name,component,description)=>({type:18,label:name,component,...(description?{description}:{})});
const userSelect=(max=1,users=[])=>label('玩家',{
  type:5,custom_id:'member',min_values:1,max_values:max,required:true,placeholder:'搜尋玩家',
  ...(users.length?{default_values:users.map(id=>({id,type:'user'}))}:{}),
},max===1?undefined:`最多選 ${max} 人。`);
const noticeCopy='在遊玩頻道公開金額和原因，並 @ 玩家。';
const noticeOptions=notify=>[
  {label:'不通知玩家',value:'no',default:!notify},
  {label:'通知玩家',value:'yes',default:!!notify,description:noticeCopy},
];
const grantNotificationSelect=()=>label('通知方式',{type:3,custom_id:'notify',min_values:1,max_values:1,required:true,options:noticeOptions(false)},'通知玩家時，會'+noticeCopy);
const filterOptions=(entries,current)=>Object.entries(entries).map(([value,item])=>({
  label:Array.isArray(item)?item[0]:item,value,default:value===String(current),
}));
const filterInput=(name,key,entries,current)=>label(name,{type:3,custom_id:key,min_values:1,max_values:1,required:true,options:filterOptions(entries,current)});
const select=(i,action,args,options,placeholder)=>row({type:3,custom_id:panelId(i,action,...args),min_values:1,max_values:1,placeholder,options});
export function previewControls(i,choices,choice){
  return select(i,'preview',[],choices.map(({name,value})=>({label:name,value,default:choice===value})),'切換通知範例');
}
const modal=(i,title,action,args,components)=>({type:9,data:{title,custom_id:panelId(i,action,...args),components}});
function request(i){if(!id(i.id))throw problem(400,'請重新開啟面板。','PANEL_INVALID');return i.id;}
function fresh(requestId,notBefore=0){
  const created=discordRequestTime(requestId),age=Date.now()-created;
  if(created===null||created<notBefore||age< -60000||age>GRANT_FORM_AGE)throw problem(400,'此操作已過期，請重新開啟面板。','PANEL_EXPIRED');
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
  const members=(max=1)=>{
    const targets=fields.get('member')?.values;
    if(!Array.isArray(targets)||targets.length<1||targets.length>max||new Set(targets).size!==targets.length||
      targets.some(target=>!id(target)||!resolved.members[target]||!resolved.users[target]||resolved.users[target].bot))
      throw problem(400,'請選擇本群真人玩家。','COMMAND_MEMBER');
    for(const target of targets)i.players.rememberResolved(resolved,target);
    return targets;
  };
  return {one,members,member:()=>members()[0]};
}
function integer(value){if(!/^[1-9]\d{0,15}$/.test(value||'')||!Number.isSafeInteger(Number(value)))throw problem(400,'請填寫正整數。','PANEL_NUMBER');return Number(value);}
async function report(i,env,result,page=1){
  const pages=Math.ceil(result.reset.count/20);if(!Number.isInteger(page)||page<1||page>pages)throw problem(400,'沒有此頁報表。','RESET_PAGE');
  const r=result.reset,rows=result.page?result.entries:result.entries.slice((page-1)*20,page*20);
  await i.players.load(rows.map(w=>w.user));
  return response(i,env,result.duplicate?'上次重設報表':'戲籌已重設',
    `${result.duplicate?'這是上次的結果，沒有再次重設。':'每人已重設為 **10,000 戲籌**，簽到與遊玩紀錄已保留。'}\n`+
    `${time(r.time)}（台灣時間）\n${r.count} 人 · 重設前共 **${BigInt(r.totalBefore).toLocaleString('en-US')} 戲籌**\n\n重設前 → 重設後　·　第 ${page} / ${pages} 頁`,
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
    const [{game}]=await Promise.all([store.auditSummary(i.guild_id,target,days),i.players.load([target])]);detail=game.rounds?'':'\n這段期間沒有遊玩紀錄。';
    fields=[{name:'遊玩局數',value:num(game.rounds),inline:true},{name:'總下注',value:num(game.bet),inline:true},{name:'總得獎',value:num(game.payout),inline:true},{name:'戲籌變化',value:`${game.net>=0?'+':''}${num(game.net)}`,inline:true}];
  }else{
    const [page,summary]=await Promise.all([
      store.auditHistory(i.guild_id,target,{category:filter,days,...(before?{before:integer(before)}:{})}),
      filter==='checkin'?store.auditSummary(i.guild_id,target,days):null,
    ]);
    ({rows,fields,next}=await historyPage(page,i.players,(i.message?.flags&COMPONENTS_V2)?3300:5600,target));
    detail=rows.length?'':'\n這段期間沒有紀錄。';
    if(summary){const {checkin}=summary;detail+=`\n共簽到 ${num(checkin.days)} 天，領取 ${num(checkin.total)} 戲籌。`;}
  }
  const components=[
    select(i,'hc',[target,days],filterOptions(categories,category),'紀錄分類'),
    select(i,'hd',[target,category],filterOptions(periods,days),'查詢期間'),
    row(next&&button(i,'更早紀錄','h',[target,category,days,next]),before&&button(i,'回到最新','h',[target,category,days]),button(i,'換玩家','hf',[category,days]),home(i)),
  ];
  const grants=rows.filter(r=>r.kind==='grant'&&!r.reversal_id);
  if(grants.length)components.push(select(i,'rv',[],grants.map(r=>({label:`${recordLabel(r)} · ${num(r.delta)} 戲籌`,value:r.recordCode||String(r.id),description:String(r.reason).slice(0,100)})),'收回戲籌 · 選擇發放紀錄'));
  if(rows.some(r=>r.kind==='reset'))components.push(row(button(i,'重設報表','rf')));
  return response(i,store.environment,title,`${i.players.label(target)} · ${periods[days]}（台灣時間）`+detail,fields,components);
}
const gameModes={s:{key:'slot',name:'老虎機',options:{o:['open','開放'],m:['maintenance','維護']}},
  f:{key:'feature',name:'野球拳預告',options:{o:['open','已揭曉'],h:['hidden','模糊預告']}},
  m:{key:'featureMaintenance',name:'野球拳',options:{o:['open','開放'],m:['maintenance','維護']}}};
function arcadeAction(code,mode){
  if(code==='f')return mode==='o'?'揭曉野球拳':'改回模糊預告';
  return (mode==='m'?'暫停':'開放')+(code==='s'?'老虎機':'野球拳');
}
function arcadePanel(i,env,state){
  const controls=Object.entries(gameModes).map(([code,game])=>{
    const mode=Object.keys(game.options).find(key=>game.options[key][0]!==state[game.key]);
    return button(i,arcadeAction(code,mode),'ap',[code,mode,state.revision],mode==='m'?danger:mode==='o'?primary:secondary);
  });
  return response(i,env,'遊戲營運',state.updatedAt?'更新於 '+time(state.updatedAt)+'（台灣時間）':'目前的遊戲狀態',[
    ...Object.values(gameModes).map(game=>({name:game.name,value:Object.values(game.options).find(([mode])=>mode===state[game.key])[1],inline:true})),
  ],[row(controls[0],controls[2]),row(controls[1],home(i))]);
}
// Discord keeps Components V2 enabled when editing an existing card.
export const COMPONENTS_V2=1<<15;
const textDisplay=content=>({type:10,content});
export function framedReply(result){
  const {data}=result,embed=data.embeds[0];
  const sections=[textDisplay(`## ${embed.title}\n${embed.description}`)];
  if(embed.fields.length)sections.push(separator,textDisplay(embed.fields.map(field=>`**${field.name}**\n${field.value}`).join('\n\n')));
  sections.push(...(data.components??[]));
  if(embed.footer)sections.push(textDisplay('-# '+embed.footer.text));
  return {...result,data:{...data,flags:(data.flags||0)|COMPONENTS_V2,embeds:null,content:null,
    components:[{type:17,accent_color:embed.color,components:sections}]}};
}

const separator={type:14,divider:true,spacing:1};
const batchPageSize=5;
const amountField=(name,description,value,key='amount',required=true)=>label(name,
  {...text(key,'例如 250,000',21,value==null?undefined:num(value)),required,min_length:required?1:0},description);
const batchName=player=>playerName(player.name,'未知玩家',{markdown:false}).slice(0,36).toWellFormed();
const batchPlayerAmount=(player,index)=>amountField(
  batchName(player),undefined,player.amount,'amount'+index,false,
);
const batchTotal=rows=>rows.reduce((sum,r)=>sum+BigInt(r.amount??0),0n);
const batchReason=reason=>textDisplay('**發放原因**　'+esc(reason.replace(/\s+/g,' ')));
function batchPage(draft,value=0){
  const page=Number(value),count=Math.ceil(draft.rows.length/batchPageSize);
  if(!Number.isInteger(page)||page<0||page>=count)throw problem(400,'沒有此頁玩家。','GRANT_BATCH_INPUT');
  const start=page*batchPageSize;
  return {page,count,start,rows:draft.rows.slice(start,start+batchPageSize)};
}
function panelCard(i,env,sections,controls=[],tone='info'){
  const update=[3,5].includes(i.type)&&Boolean(i.message?.flags&64);
  const parts=[...sections,...controls,...(env==='test'?[textDisplay('-# 測試戲籌')]:[])];
  return {type:update?7:4,data:{
    flags:COMPONENTS_V2|(update?0:64),content:null,embeds:null,allowed_mentions:{parse:[]},
    components:[{type:17,accent_color:BOT_COLORS[tone],components:parts.slice(0,10)},...parts.slice(10)],
  }};
}
function batchHome(i,env,error){
  return panelCard(i,env,[
    textDisplay(`## 批次發放戲籌\n一次最多 ${BATCH_GRANT_SIZE} 人，可分別設定金額。`),
    ...(error?[textDisplay(esc(error))]:[]),
  ],[row(button(i,'選玩家','gbf',[],primary),home(i))],error?'warning':'info');
}
function batchAmounts(i,env,draft,value,error){
  if(draft.started)return batchPreview(i,env,draft,{error});
  const {id,revision,reason}=draft,{page,count,rows}=batchPage(draft,value),args=[id,revision,page];
  const filled=draft.rows.filter(player=>player.amount!==null).length;
  const complete=filled===draft.rows.length;
  const review={...button(i,'確認名單','gbv',[id],primary),disabled:!complete};
  return panelCard(i,env,[
    textDisplay(`## 填寫發放金額\n已填 ${filled} / ${draft.rows.length} 人 · 共 **${num(batchTotal(draft.rows))} 戲籌**`),
    batchReason(reason),separator,
    textDisplay(rows.map(player=>'**'+esc(batchName(player))+'**　'+
      (player.amount===null?'還沒填':'**'+num(player.amount)+' 戲籌**')).join('\n')),
    ...(error?[textDisplay('**請核對**　'+esc(error))]:[]),
    ...(count>1?[textDisplay('-# 第 '+(page+1)+' / '+count+' 頁')]:[]),
  ],[
    row(button(i,'填寫金額','gbp',args,complete?secondary:primary),draft.rows.length>1&&button(i,'全員同額','gba',args),button(i,'修改名單','gbe',args)),
    ...(count>1?[row(page>0&&button(i,'上一頁','gbl',[id,page-1]),page+1<count&&button(i,'下一頁','gbl',[id,page+1]))]:[]),
    row(review,button(i,'取消發放','gbx',args)),
  ],error?'warning':'info');
}
function batchPreview(i,env,draft,{error,canNotify=true}={}){
  const {id,rows,revision,started,reason,notify}=draft,args=[id,revision];
  const done=rows.filter(r=>r.result?.status==='done'),rejected=rows.filter(r=>r.result?.status==='rejected');
  const pending=rows.length-done.length-rejected.length;
  const notices={sent:'已通知',uncertain:'通知結果不明',cancelled:'已收回，未通知'};
  const noticeIssues=notify&&done.some(r=>r.result.notice!=='sent');
  const failures={BALANCE_LIMIT:'玩家的餘額會超過上限',MEMBER_LEFT:'玩家已離開伺服器',OLD_WALLET_REQUEST:'玩家的錢包已更新',REQUEST_CONFLICT:'這筆發放和原本的紀錄不一致'};
  const lines=rows.map(r=>{
    const player='**'+esc(batchName(r))+'**',amount=`**${num(r.amount)}**`;
    if(!started)return `${player}　+${amount}`;
    if(r.result?.status==='done'){
      const notice=notify?'　·　'+(notices[r.result.notice]||'通知未送出'):'';
      return `已入帳　${player}　+${amount}　·　${r.result.record}${notice}`;
    }
    if(r.result?.status==='rejected')return `發放失敗　${player}　${amount}　·　${failures[r.result.code]||'暫時無法發放'}`;
    return `${r.result?.status==='unknown'?'確認中':'還沒發放'}　${player}　${amount}`;
  });
  const sections=[
    textDisplay(started
      ?`## 發放結果\n**已發給 ${done.length} 人，共 ${num(batchTotal(done))} 戲籌**`+(rejected.length||pending?`\n失敗 ${rejected.length} 人 · 待處理 ${pending} 人`:notify?'':'\n未通知玩家')
      :`## 確認發放名單\n**${rows.length} 位玩家 · 共 ${num(batchTotal(rows))} 戲籌**`),
    batchReason(reason),
    separator,
  ];
  for(let start=0;start<lines.length;start+=8)sections.push(textDisplay(lines.slice(start,start+8).join('\n')));
  if(error)sections.push(textDisplay(`**請核對**　${esc(error)}`));
  if(started&&pending)sections.push(textDisplay('按「繼續發放」處理剩餘名單，已入帳的金額不會重複發放。'));
  if(noticeIssues)sections.push(textDisplay('請到遊玩頻道確認通知，請勿重複發放。'));
  if(!started)sections.push(separator,textDisplay(canNotify
    ?(notify?'**通知玩家**　'+noticeCopy:'**不通知玩家**　只發放戲籌。')
    :'目前無法發送通知。'));
  const controls=started
    ?[row(pending>0?button(i,'繼續發放','gbc',args,success):button(i,'再發一批','gbf',[],primary),button(i,'查詢紀錄','hf'),home(i))]
    :[...(canNotify?[select(i,'gbn',args,noticeOptions(notify),'選擇通知方式')]:[]),
      row(button(i,'發放給 '+rows.length+' 人','gbc',args,success),
      button(i,'修改金額','gbl',[id]),button(i,'取消發放','gbx',args))];
  return panelCard(i,env,sections,controls,error||rejected.length||noticeIssues||pending&&started?'warning':started?'success':'info');
}
async function handleGrantBatch(i,store,{action,args},state,notifyGrant,arcade){
  const env=store.environment,canNotify=store.grantNotificationsEnabled!==false;
  if(action==='gb'||action==='gbf')return modal(i,'批次發放','gbs',[request(i)],[
    userSelect(BATCH_GRANT_SIZE),
    label('發放原因',text('reason','例如：冬季活動排名獎勵')),
  ]);
  fresh(args[0],store.resetAt);
  const draft=batchDraft(i,store,state,args[0]),revision=args[1];
  try{
    if(action==='gbs'){
      const f=inputs(i),users=f.members(BATCH_GRANT_SIZE);
      const rows=users.map(user=>({user,amount:null,name:i.players.name(user)}));
      return batchAmounts(i,env,draft.create(rows,f.one('reason')));
    }
    if(action==='gbc')return batchPreview(i,env,await draft.confirm(revision,canNotify?notifyGrant:undefined));
    if(action==='gbx'){draft.cancel(revision);return adminPanel(i,env,arcade);}
    if(action==='gbl')return batchAmounts(i,env,draft.get(),args[1]);
    if(action==='gbv'){
      const saved=draft.get();
      return saved.rows.some(player=>player.amount===null)
        ?batchAmounts(i,env,saved,0,'請先填好每位玩家的金額。')
        :batchPreview(i,env,saved,{canNotify});
    }
    if(action==='gbn'){
      const choice=i.data.values?.[0];
      if(!canNotify||!['yes','no'].includes(choice))throw problem(400,'請重新選擇通知方式。','PANEL_INVALID');
      return batchPreview(i,env,draft.setNotification(revision,choice==='yes'),{canNotify});
    }
    const saved=draft.editable(revision);
    const {page,start,rows}=batchPage(saved,args[2]);
    if(action==='gbe')return modal(i,'修改名單和原因','gbus',args,[
      userSelect(BATCH_GRANT_SIZE,saved.rows.map(r=>r.user)),
      label('發放原因',text('reason','例如：活動獎勵',200,saved.reason)),
    ]);
    if(action==='gbus'){
      const f=inputs(i),users=f.members(BATCH_GRANT_SIZE);
      const updated=draft.revise(revision,users.map(user=>({user,name:i.players.name(user)})),f.one('reason'));
      return batchAmounts(i,env,updated,Math.min(page,Math.ceil(updated.rows.length/batchPageSize)-1));
    }
    if(action==='gba'){
      const amount=saved.rows[0].amount,common=saved.rows.every(player=>player.amount===amount)?amount:undefined;
      return modal(i,'全員同額','gby',args,[
        amountField('每人發多少？','將覆蓋全部 '+saved.rows.length+' 人的金額。',common),
      ]);
    }
    if(action==='gby'){
      const amount=parseGrantAmount(inputs(i).one('amount'));
      return batchAmounts(i,env,draft.edit(revision,saved.rows.map((_,index)=>[index,amount])),page);
    }
    if(action==='gbp')return modal(i,'每位玩家發多少？','gbu',args,rows.map((player,index)=>batchPlayerAmount(player,start+index)));
    if(action==='gbu'){
      const f=inputs(i);
      const updates=rows.flatMap((_,index)=>{
        const number=start+index,value=f.one('amount'+number);
        return typeof value!=='string'?[]:[[number,value.trim()?parseGrantAmount(value):null]];
      });
      return batchAmounts(i,env,draft.edit(revision,updates),page);
    }
  }catch(error){
    if(error.code==='GRANT_BATCH_CHANGED'||action==='gbus'&&['REASON_REQUIRED','COMMAND_MEMBER'].includes(error.code)||['gby','gbu'].includes(action)&&error.code==='GRANT_AMOUNT'){
      const saved=draft.get();
      if(['gbc','gbn'].includes(action)&&saved.rows.every(player=>player.amount!==null))
        return batchPreview(i,env,saved,{canNotify,error:error.message});
      return batchAmounts(i,env,saved,error.code==='GRANT_BATCH_CHANGED'?0:args[2],error.message);
    }
    if(action==='gbs'&&['REASON_REQUIRED','COMMAND_MEMBER'].includes(error.code))
      return batchHome(i,env,error.message);
    throw error;
  }
  throw problem(400,'請重新開啟面板。','PANEL_INVALID');
}

export async function walletRoster(i,store,after=''){
  const page=await store.playerWallets(i.guild_id,{after});
  await i.players.load(page.rows.map(w=>w.user));
  const lines=[],options=[];
  let remaining=3700,next=page.next;
  for(const w of page.rows){
    const summary=`${num(w.balance)} 戲籌 · ${num(w.rounds)} 局`;
    const line=`**${i.players.label(w.user)}**　${summary}`;
    if(line.length+1>remaining){next=options.at(-1).value;break;}
    remaining-=line.length+1;
    lines.push(line);
    options.push({label:playerName(i.players.name(w.user),'未知玩家',{markdown:false}),value:w.user,description:summary});
  }
  return panelCard(i,store.environment,[
    textDisplay('## 玩家餘額\n'+time(page.time)+'（台灣時間）'),separator,
    textDisplay(lines.join('\n')||'還沒有玩家建立錢包。'),
  ],[
    ...(options.length?[select(i,'ph',[],options,'選玩家查看紀錄')]:[]),
    row(after&&button(i,'第一頁','p'),next&&button(i,'下一頁','p',[next]),home(i)),
  ]);
}

export async function handlePanel(i,store,historyPage,parsed,{notifyGrant,removeGrantNotice,retryGrantNotice,arcade,grantBatchState}={}){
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
      const title=arcadeAction(gameCode,modeCode);
      const detail=gameCode==='f'
        ?modeCode==='o'?'玩家會看到名稱和完整圖片。維護期間仍無法進入。':'玩家只會看到模糊預告。'
        :modeCode==='m'?'遊戲會立即中斷，玩家將返回大廳。':'結束維護，恢復遊戲服務。';
      return response(i,env,title+'？',detail,[],[
        row(button(i,'確認'+title,'ac',[gameCode,modeCode,state.revision,request(i)],modeCode==='m'?danger:success),button(i,'取消','ao')),
      ],modeCode==='m'?'warning':'info');
    }
    fresh(confirmation);
    return arcadePanel(i,env,await arcade.change(actor,game.key,choice[0],Number(revision)));
  }
  if(['wf','ws'].includes(action)){
    if(!arcade)throw problem(404,'此環境未開放查詢。','SUPPORT_DISABLED');
    if(action==='wf')return modal(i,'查回報碼','ws',[],[userSelect(),label('回報碼',text('code','S- 或 D- 開頭',82))]);
    const f=inputs(i),target=f.member(),code=/^([SD])-([-a-zA-Z0-9]{16,80})$/.exec((f.one('code')||'').trim());
    if(!code)throw problem(400,'回報碼格式有誤。','SUPPORT_INPUT');
    const found=await store.findWager(guild,target,code[1]==='S'?'spin':'duel',code[2]);
    const player=i.players.label(target),committed=found.status==='committed';
    return response(i,env,committed?'已入帳':'查無入帳紀錄',committed?
      `${player} · ${esc(found.recordCode)}\n${num(found.before)} → **${num(found.after)} 戲籌**\n${time(found.time)}（台灣時間）`:
      player+' · 請核對回報碼與時間，並請玩家在原畫面確認結果。',[],[
      row(button(i,'再查一筆','wf',[],primary),button(i,'查看紀錄','h',[target,'g',0]),home(i)),
    ],committed?'success':'warning');
  }
  if(action==='ph')return history(i,store,historyPage,i.data.values?.[0]);
  if(action==='p')return walletRoster(i,store,args[0]);
  if(action.startsWith('gb'))return handleGrantBatch(i,store,parsed,grantBatchState,notifyGrant,arcade);
  if(action==='gf')return modal(i,'單人發放戲籌','gs',[request(i)],[userSelect(),amountField('發放金額','送出後立即入帳。'),label('發放原因',text('reason','例如：活動獎勵',200,'活動獎勵')),...(store.grantNotificationsEnabled===false?[]:[grantNotificationSelect()])]);
  if(action==='hf')return modal(i,'查詢紀錄','hs',[],[
    userSelect(),filterInput('紀錄分類','category',categories,args[0]??'r'),filterInput('查詢期間','period',periods,args[1]??0),
  ]);
  if(action==='hs'){
    const f=inputs(i);
    return history(i,store,historyPage,f.member(),f.one('category')??'r',Number(f.one('period')??0));
  }
  if(action==='gs'){
    fresh(args[0],store.resetAt);const f=inputs(i),target=f.member(),notify=f.one('notify')??'no';
    if(!['yes','no'].includes(notify))throw problem(400,'請重新選擇通知方式。','PANEL_INVALID');
    if(notify==='yes'&&store.grantNotificationsEnabled===false)throw problem(400,'測試服未啟用公開通知，請重新開啟表單。','PANEL_INVALID');
    await i.players.load([target]);
    const name=i.players.name(target);
    const r=await store.grant(guild,actor,target,parseGrantAmount(f.one('amount')),f.one('reason'),args[0],name);
    const recipient=playerLabel(target,r.recipientName??(r.duplicate?null:name));
    const notification=await grantNotificationStatus(notify==='yes',r,i,args[0],notifyGrant);
    return response(i,env,r.duplicate?'這筆已經發放過':'戲籌已發放',
      `**${recipient}**　+${num(r.entry.delta)} 戲籌\n`+
      (r.duplicate?'這次沒有再次發放。\n':'')+
      `餘額　${num(r.entry.before)} → **${num(r.entry.after)}**\n原因　${esc(f.one('reason'))}\n紀錄　${recordLabel({...r.entry,recordCode:r.recordCode})}\n\n${notification.message}`,[],[
      row(button(i,'再發一筆','gf',[],primary),button(i,'查看紀錄','h',[target,'r',0])),
      row(button(i,'收回這筆','rv',[r.recordCode||r.entry.id],danger),home(i)),
    ],r.duplicate||notification.warning?'warning':'success');
  }
  if(action==='rv'){
    const value=args[0]||i.data.values?.[0],entry=validRecordCode(value,'R')?value:String(integer(value));
    return modal(i,'收回誤發戲籌','vs',[entry,request(i)],[label(`收回發放 ${entry[0]==='R'?entry:'#'+entry}`,text('reason','請說明收回原因',200,'更正誤發'),'送出後會收回全額，保留發放紀錄。')]);
  }
  if(action==='vs'){
    fresh(args[1],store.resetAt);const f=inputs(i),entry=validRecordCode(args[0],'R')?args[0]:integer(args[0]),r=await store.reverse(guild,actor,entry,f.one('reason'),args[1]);
    const notification=await revokeNotificationStatus(i,r,removeGrantNotice);
    return response(i,env,r.duplicate?'這筆已經收回過':'誤發戲籌已收回',`${r.duplicate?'這次沒有再次扣除戲籌。':'已收回 '+num(-r.entry.delta)+' 戲籌。'}\n原紀錄　${r.referenceCode||'#'+r.entry.reference}\n餘額　${num(r.entry.before)} → **${num(r.entry.after)}**\n原因：${esc(f.one('reason'))}\n原始發放紀錄保留。\n\n${notification.message}`,[],[row(notification.retry&&r.entry.reference&&button(i,'重試刪除通知','nd',[r.entry.reference],primary),button(i,'查詢紀錄','hf'),home(i))],notification.retry||r.duplicate?'warning':'success');
  }
  if(action==='nd'){
    const entry=integer(args[0]);let delivery;try{delivery=await retryGrantNotice?.(i,entry);}catch{delivery={kind:'retry'};}
    const notification=deletionStatus(delivery);
    return response(i,env,'刪除通知',notification.message,[],[row(notification.retry&&button(i,'重試刪除通知','nd',[entry],primary),home(i))],notification.retry?'warning':'info');
  }
  if(action==='h')return history(i,store,historyPage,args[0],args[1],Number(args[2]),args[3]);
  if(action==='hc')return history(i,store,historyPage,args[0],i.data.values?.[0],Number(args[1]));
  if(action==='hd')return history(i,store,historyPage,args[0],args[1],Number(i.data.values?.[0]));
  if(action==='reset')return response(i,env,'重設全群戲籌？','所有玩家的現有餘額將立即改為 **10,000 戲籌**。\n簽到與遊玩紀錄會保留。確認前請先核對餘額。',[],[
    row(button(i,'確認重設全群','ra',[request(i)],danger),button(i,'取消','home')),
    row(button(i,'玩家餘額','p'),button(i,'重設報表','rf')),
  ],'warning');
  if(action==='ra'){fresh(args[0],store.resetAt);return report(i,env,await store.resetWallets(guild,actor,args[0]));}
  // Legacy forms/selects also open the latest reset report.
  if(['rf','rs','rr'].includes(action))return report(i,env,await store.walletResetReport(guild,actor,undefined,{page:1}));
  if(action==='rp')return report(i,env,await store.walletResetReport(guild,actor,args[0],{page:Number(args[1])}),Number(args[1]));
  throw problem(400,'請重新開啟管理面板。','PANEL_INVALID');
}
