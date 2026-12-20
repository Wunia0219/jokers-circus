# 測試服與正式服發布

測試服與正式服共用 Worker 程式、老虎機和 `/operator`，各自使用 Discord App、Durable Object、Firestore v2 帳本、備份、監控及管理金鑰。

| | 雙遊戲測試服 | 正式服 |
|---|---|---|
| Worker | `jokers-circus-arcade-test` | `jokers-circus-production` |
| 後台網址（部署後） | [測試後台](https://jokers-circus-arcade-test.nini900219.workers.dev/operator) | [正式後台](https://jokers-circus-production.nini900219.workers.dev/operator) |
| Discord App | Joker’s Circus · Test | Joker’s Circus |
| 遊戲入口 | 雙遊戲大廳，由後台控制揭曉／維護 | 雙遊戲大廳，由後台控制揭曉／維護 |
| Discord | 共用指令與公開推播，另有私人 `/推播預覽` | `/戲籌`、`/戲籌管理`、啟動活動及公開推播 |
| 排行榜推播 | 純文字 `@試運者`，不提及身分組 | 提及正式群的試運者身分組 |
| CG | 保留全 CG 預覽和測試版圖片 | 依遊戲進度解鎖 |
| 帳本 | `slot-game-203db` / `jokers-circus-arcade-test` | `jokers-circus-production` / `jokers-circus-v2-20261030-production` |
| Wrangler 設定 | `wrangler.arcade-test.jsonc` | `wrangler.arcade-production.jsonc` |
| 監控 Worker | `jokers-circus-arcade-test-monitor` | `jokers-circus-monitor` |

## 四項發布前檢查

1. **保留前版產物。** 兩服分別保存目前線上的雜湊素材，讓已開啟的頁面完成當局。新功能要重新開啟 Discord 活動才會載入。
2. **共用自動測試，在測試服做完整真人演練。** 每個提交跑一份 `npm run verify:ci`，另跑 `node scripts/qa/arcade-release.js` 與 `node scripts/qa/operator-console.js`。用測試帳號與手機、桌面 Discord 驗證登入、入場、暫停、繼續未結算回合和收據查詢。原請求重試應只結算一次。正式部署後只做健康、大廳、舊頁面與隱藏閘道的驗收，揭曉及暫停演練留在測試服。
3. **分別建置並稽核。** `npm run arcade:preflight -- test` 產出 `dist-arcade-test`，`npm run arcade:preflight -- production-arcade` 產出正式雙遊戲的 `dist-arcade-production`。更新時以 `--legacy <該環境上次實際部署的產物路徑>` 保留前版素材。兩個指令都檢查環境綁定、建置對應的 Discord App 並做 Wrangler `--dry-run`，報告存到 `test-results/arcade-preflight/`。
4. **各自備份與核對回退。** 測試服可用自己的帳本演練更新備份、核對備份、離線還原及 `S-`／`D-` 原請求。正式切換前核對正式服的最新快照與回退版本。備份解密與完整還原在隔離環境執行，入口與備份的日常操作走後台。參見[備份與恢復](recovery.md)。

## 測試服首次接入

1. 將[測試維運範本](../deploy/arcade-test.env.example)複製成 `.env.arcade-test.local`，填入測試專案服務帳戶的絕對路徑。首次在新的 SQLite 路徑用 `node --env-file=.env.arcade-test.local scripts/database/init-db.js` 準備空白測試帳本。接入測試時用 `node --env-file=.env.arcade-test.local scripts/firestore/import-firestore.js --from <空白 SQLite>` 初始化新 namespace，接著用同一份設定執行 `scripts/firestore/backup-firestore.js`。這兩個遠端步驟需要在該私有設定中暫時啟用 `FIRESTORE_LIVE_ENABLED=true`。
2. 把測試快照連同三份用量資料庫交給 `cloud:handoff -- prepare --env .env.arcade-test.local --from <測試快照> --to <交接檔> --writers-stopped true`。全新且未啟用 Discord 公告時，缺少的 `.highlights.sqlite` 可用 `FirestoreQuota` 以同一測試 project 初始化為空。使用新 Worker 專屬的 `CLOUD_ADMIN_TOKEN`、`CLOUD_ENCRYPTION_KEY` 和 `ARCADE_CONSOLE_TOKEN`，以及測試 App 的 `DISCORD_CLIENT_SECRET`、測試專案的 `GOOGLE_SERVICE_ACCOUNT_JSON`。部署測試 Worker 後，以 `.env.arcade-test.local` 為目標，用既有 `cloud:control` 的 `seed`、`verify`、`activate` 完成測試帳本接入。測試後台管理金鑰與正式服分開設定。
3. 測試 Worker 就緒後，在 **測試 App** 把根映射及 Interactions Endpoint 分別指向新測試 Worker 及其 `/api/interactions`。Discord 不須重新註冊指令；兩款遊戲和指令使用同一個現行測試帳本。切換後請重新輸入指令以開啟新的管理表單。舊測試 Worker 和帳本可保留供回退，餘額與紀錄不自動搬移。
4. 用 `wrangler.arcade-test-monitor.jsonc` 部署測試監控。為測試遊戲 Worker 的 `CLOUD_MONITOR_TOKEN` 和測試監控的 `MONITORED_TOKEN` 設定同一把測試專用唯讀金鑰。測試監控每十分鐘查看測試服狀態，結果可在監控的 `/__ops/status` 查詢。測試服預設用 `/推播預覽` 查看私人示例，也支援在指定測試頻道選擇啟用正式同款公告。參見[測試服公告設定](casino-announcements.md#discord-測試服)。

## 正式雙遊戲發布準備

正式雙遊戲使用 `wrangler.arcade-production.jsonc` 與 `dist-arcade-production`。排行榜沿用正式錢包、最近的有效備份及既有 SQLite Durable Object；首次開榜會在背景建立排名。離場晉升卡沿用正式遊玩頻道，通知「試運者｜Aleator」。[排行榜規則與推播](casino-announcements.md#總投入排行榜)

1. 核對線上版本、`/readyz` 與 `/__ops/status` 的備份、帳本來源。確認正式 Bot 可在公告頻道發送訊息、嵌入連結、附加檔案及提及指定身分組。
2. 使用目前已上線的素材做最後一次建置。完整 CI 也會建置同一個輸出目錄，所以下列指令依序執行。

```sh
npm run verify:ci
npm run arcade:preflight -- production-arcade --legacy <現行正式版產物目錄>
npx wrangler versions upload --config wrangler.arcade-production.jsonc --tag "$(node -p "require('./package.json').version")"
```

3. 記錄候選版本 ID 與線上版本 ID。授權發布時執行 `npx wrangler versions deploy <候選版本ID>@100 --config wrangler.arcade-production.jsonc`。要回退時用同一指令指定前版 ID。
4. 發布後核對健康、備份及大廳實際版本，以正式帳號開啟排行榜並切換榜單。用下一次符合晉升條件的離場，確認公告頻道收到一張小卡且只提及指定身分組。

## 單一老虎機正式服接入

以下只適用於舊版單遊戲設定。現行雙遊戲的 `/api/arcade` 應正常回應。

正式設定使用 `./dist`，不啟用 `ARCADE_RELEASE_ENABLED`。把 `/operator`、`/__operator/*`、`/game-entry.json` 加到現有 `assets.run_worker_first` 路由。正式 Worker 保留既有 Discord App、聊天室機器人、@ 通知、DO、Firestore 及既有 Secrets。首次接入後台時新增正式服專用 Worker Secret `ARCADE_CONSOLE_TOKEN`（64 字元十六進位）。

只發布後台時，部署 Worker 使用正式服現行版的完整靜態檔案與 `_headers`，並核對檔案雜湊。發布後先等 `/__ops/status` 回報新版本，再驗收後台登入。使用中的 DO 預設可延後最多五分鐘更新，以便完成進行中的請求。[Cloudflare Durable Objects 更新方式](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/)

發布後核對 `/readyz`、`/operator`、`/game-entry.json?controls=1` 和 Discord 直接進入老虎機。老虎機預設開放；`/api/arcade` 以及野球拳頁面、素材與 API 應收到 404。

測試服素材經 Worker 路由，方便攔截未揭曉的遊戲素材。測試大廳在可見時更新狀態，回到大廳時立即刷新。遊戲開啟期間，Worker 在營運狀態變更時通知玩家。營運狀態查詢只讀 DO。揭曉後已載入的雜湊素材可由瀏覽器快取。 [Cloudflare 靜態素材路由與用量](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)

## 營運面板

在一般瀏覽器開啟 Worker 網址的 `/operator`，貼上專用管理金鑰。頁首會顯示正式或測試環境。每次變更前可先閱讀玩家會受到的影響，確認後由伺服器核對入口狀態。

登入後台時可勾選「記住管理金鑰」。同一個瀏覽器在 30 天內可直接按「登入」。登出後可從登入頁取消勾選，以清除記住的登入憑證。測試服與正式服各自保存登入憑證。

營運後台首頁顯示服務狀態、最近有效備份與遊戲入口。展開「進階工具」即可查詢玩家回報、手動更新備份或核對備份。自動備份依原排程執行。

| 遊戲 | 選項 | 玩家行為 |
|---|---|---|
| 老虎機（雙遊戲正式／測試服） | 開啟維護／重新開放 | 維護時中斷遊戲，顯示「維護中」和「返回大廳」。重新開放後可確認原請求。 |
| 野球拳（雙遊戲正式／測試服） | 揭曉野球拳／顯示模糊預告 | 決定大廳顯示遊戲名稱與完整卡圖或「即將揭曉」的模糊預告。切回預告會引導遊戲中的玩家返回大廳。 |
| 野球拳（雙遊戲正式／測試服） | 開啟維護／結束維護 | 維護時中斷遊戲，顯示「維護中」和「返回大廳」。重新開放後可續玩已付費的場次。 |
| 老虎機（舊單遊戲配置） | 開啟維護／重新開放 | 維護時中斷遊戲，顯示「維護中」和「返回 Discord」。重新開放後可確認原請求。 |

野球拳要同時揭曉且結束維護才可入場。已開啟且可見的大廳約 15 秒內刷新，遊戲中的畫面收到維護通知後立即中斷。DO 重啟會保留狀態，舊版的「暫停新場次」會讀成已揭曉且維護中。重建全新的 DO 時會從模糊預告開始。

已開啟的正式活動要重新開啟一次才會載入即時維護功能。舊版活動仍受伺服器的入口開關約束。

兩款遊戲沿用各自環境中同一位玩家的 Firestore v2 錢包及週簽到。野球拳的入場、出拳、離場、派彩與收藏進度可用原請求重播。平手不扣戲籌，會保存出拳進度。備份用收據重建場次和收藏，並核對權威錢包的校驗值。

現有公開 CG 下載站仍可由既有外部連結開啟。測試大廳直到揭曉才會載入遊戲的下載功能。

## 玩家遇到扣款或派彩回應中斷

1. 請玩家保留原畫面。老虎機會先自動恢復，若仍未確認再按 SPIN 取回原局，野球拳按畫面上的重試，或重新載入同一活動視窗讓遊戲恢復原請求。
2. 記下玩家、台灣時間和畫面上的 `S-`（老虎機）或 `D-`（野球拳）回報碼。請透過私訊或私下支援管道收集。
3. 在後台的 **查詢玩家回報** 貼上使用者 ID 和回報碼，再按 **取回原結果**。查到結果時可核對原紀錄、時間和前後餘額，並複製回覆給玩家。查無紀錄時，先確認身分、時間和回報碼，讓玩家以同一操作再次確認。 [Discord 使用者 ID 說明](https://support.discord.com/hc/en-us/articles/206346498-Where-can-I-find-my-User-Server-Message-ID)
4. 若同時有多名玩家回報，先關閉受影響遊戲的入口。到 **備份與服務恢復** 查看上次成功時間，可手動更新備份並核對完整性。看到服務就緒後可重新開放入口。

玩家重試會沿用原請求 ID。後台查詢、核對備份皆為唯讀。需要更換資料來源或還原整份帳本時，依正式的 [備份與恢復流程](recovery.md) 進行。
