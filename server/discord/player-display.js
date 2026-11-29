const snowflake=value=>typeof value==='string'&&/^\d{17,20}$/.test(value);
export const playerMention=user=>snowflake(user)?`<@${user}>`:null;
// Only verified session/outbox IDs may notify; display names never do.
export function playerMentions(users=[]){
  const selected=[...new Set((Array.isArray(users)?users:[]).filter(snowflake))].slice(0,100);
  return selected.length?{parse:[],users:selected}:{parse:[]};
}

export function playerName(value, fallback='玩家'){
  const name=Array.from(String(value||fallback)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f]/g,'')
    .replace(/@/g,'＠').replace(/</g,'＜').replace(/>/g,'＞').trim()).slice(0,48).join('')||fallback;
  return name.replace(/[\\`*_{}\[\]()~|]/g,'\\$&');
}

export function playerLabel(user,name,{nativeMention=false}={}){
  const label=playerName(name,'');
  if(!snowflake(user))return label||'名稱待同步';
  if(label)return playerMention(user);
  return nativeMention?`名稱待同步（${playerMention(user)}）`:`${playerMention(user)} 名稱待同步（ID ${user}）`;
}

// Discord supplies resolved member data at the root or on the modal's user select.
// Keep these names scoped to this interaction; older reports use the guild lookup.
export function commandPlayers(interaction,leaderboard){
  const names=new Map(),guild=interaction.guild_id;
  function remember(member,user){
    const name=member?.nick||user?.global_name||user?.username;
    if(snowflake(user?.id)&&name)names.set(user.id,name);
  }
  function rememberResolved(resolved,id){
    const user=resolved?.users?.[id];
    if(user?.id===id)remember(resolved.members?.[id],user);
  }
  remember(interaction.member,interaction.member.user);
  const resolved=interaction.data.resolved;
  for(const id of Object.keys(resolved?.users??{}))rememberResolved(resolved,id);
  return {
    rememberResolved,
    async load(users){
      const missing=[...new Set(users)].filter(user=>snowflake(user)&&!names.has(user));
      if(!missing.length||!leaderboard)return;
      try{
        for(const [user,name] of await leaderboard.resolveNames(guild,missing))names.set(user,name);
      }catch{/* A name lookup must never hide wallet records. */}
    },
    name:user=>names.get(user),
    label:user=>playerLabel(user,names.get(user)),
  };
}
