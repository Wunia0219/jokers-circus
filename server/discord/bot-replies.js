export const BOT_COLORS = Object.freeze({ info: 0xd6b775, success: 0x68a880, warning: 0xc99456, error: 0xc85c76 });

export function privateReply(environment, description, title = '你的戲籌', tone = 'info', fields = []) {
  return { type: 4, data: {
    embeds: [{ author: { name: 'Joker’s Circus' }, title, description, color: BOT_COLORS[tone], fields,
      ...(environment === 'test' ? { footer: { text: '測試戲籌' } } : {}) }],
    flags: 64, allowed_mentions: { parse: [] },
  } };
}

// Translate known failures at the Discord boundary. Provider/database details stay internal.
export function commandError(error, { subcommand } = {}) {
  const messages = {
    PANEL_INVALID: ['請重新開啟面板', '請重新輸入 /戲籌管理，再試一次。'],
    PANEL_OWNER: ['請開啟自己的面板', '這是別人的面板。請輸入 /戲籌管理。'],
    PANEL_EXPIRED: ['操作已過期', '請輸入 /戲籌管理，重新開啟表單或確認卡。'],
    ARCADE_REVISION: ['營運狀態已更新', '請重新開啟「遊戲營運」確認狀態。'],
    ARCADE_OPERATOR: ['需要營運權限', '請聯絡遊戲營運管理員。'],
    ARCADE_READINESS: ['遊戲尚未就緒', '請先確認帳本和備份狀態。'],
    SUPPORT_INPUT: ['回報碼格式有誤', '請貼上完整的 S- 或 D- 回報碼。'],
    PANEL_NUMBER: ['編號有誤', '請輸入正整數。'],
    WALLET_CURSOR: ['無法翻頁', '請重新開啟「玩家餘額」。'],
    RESET_CONFIRM: ['請確認重設', '全群餘額將改為 **10,000 戲籌**，簽到與遊玩紀錄保留。請將「確認」設為 True。'],
    RESET_PAGE: ['找不到這一頁', '請用報表下方的按鈕翻頁。'],
    RESET_MISSING: ['還沒有重設報表', '完成第一次全群重設後，就能查看報表。'],
    RESET_REPLACED: ['已有更新的重設報表', '請重新開啟「重設報表」。餘額未變更。'],
    RESET_EMPTY: ['沒有可重設的錢包', '玩家首次開啟遊戲後就會建立錢包。'],
    RESET_LIMIT: ['無法一次重設全群', '資料量過大，餘額未變更。請聯絡維護人員。'],
    RESET_INVALID: ['錢包資料異常', '餘額未變更，請聯絡維護人員。'],
    FIRESTORE_BUDGET: ['服務忙碌中', '請稍後再試，或聯絡管理員。'],
    COMMAND_SCOPE: ['請在伺服器內操作', '請到已開放遊戲的群組頻道使用指令。'],
    GUILD_CLOSED: ['尚未開放遊戲', '請到有開放遊戲的群組使用指令。'],
    PLAYER_INVALID: ['無法確認帳號', '請重新開啟 Discord 再試。'],
    COMMAND_UNKNOWN: ['找不到指令', '查餘額請用 /戲籌，管理員請用 /戲籌管理。'],
    COMMAND_ADMIN: ['權限不足', '需要管理員或戲籌管理身分組權限。查自己的餘額請用 /戲籌。'],
    COMMAND_MEMBER: ['玩家選擇有誤', '請選擇本群的真人玩家。'],
    SUMMARY_CURSOR: ['無法翻閱摘要', '摘要不用填「早於編號」。逐局查詢請選「遊戲明細」。'],
    AUDIT_FILTER: ['查詢條件有誤', '請重新選擇分類和期間。'],
    AUDIT_LIMIT: ['紀錄太多', '請縮短查詢期間或改看逐局紀錄。'],
    REQUEST_CONFLICT: ['表單已使用', '剛剛那筆不會被改動。請先查詢紀錄。'],
    REQUEST_INVALID: ['送出失敗', '請重新輸入指令。餘額未變更。'],
    REASON_REQUIRED: ['請填寫原因', '請填 1～200 字。'],
    GRANT_MISSING: ['找不到發放紀錄', '請回到當初發放的群組，核對紀錄編號。'],
    GRANT_REVERSED: ['戲籌已收回', '這筆已經更正過，不會再扣款。'],
  };
  if(error?.code==='COMMAND_CHANNEL'&&/^\d{17,20}$/.test(error.channel||''))return {title:'請到遊戲頻道操作',message:`請到 <#${error.channel}> 使用指令或開啟遊戲。`};
  if (error?.code === 'GRANT_AMOUNT') return { title: '金額格式有誤', message: '請輸入正整數，例如 250,000。' };
  if (error?.code === 'BALANCE_LIMIT') return subcommand === '更正'
    ? { title: '餘額不足，無法收回', message: '尚未扣款，請先確認對方餘額。' }
    : { title: '發放後將超過餘額上限', message: '請先核對玩家餘額。' };
  const [title, message] = messages[error?.code] || ['暫時無法完成操作', '請稍後再試。若已送出交易，請先查詢紀錄。'];
  return { title, message };
}
