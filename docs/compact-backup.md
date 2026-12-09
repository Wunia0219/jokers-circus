# 精簡備份格式 3 與隔離還原

格式 3 保存玩家可繼續遊玩的狀態，並對歷史設定筆數上限。正式服可直接從當前帳本啟用，維持原有每日排程、26 小時延遲告警與 48 小時保護。

## 每份快照的範圍

| 資料 | 保留方式 |
|---|---|
| 錢包 | 依伺服器及玩家區分，保留餘額、里程碑和最後轉輪時間。已確認退群並關帳的玩家從新快照排除。重新入群只保留新錢包的資料。 |
| 老虎機 | 每人最近 100 局。每局的完整盤面和派彩只存於對應收據。 |
| 野球拳 | 每人最近 30 場已結束挑戰，另保留一場進行中挑戰的進度。收藏只存目前各角色解鎖值。 |
| 管理操作 | 每人最近 10 筆發幣（包含已撤銷標記）、3 筆撤銷（包含原發幣金額與編號）。每群最近 3 次全服重設，報表排除已關帳錢包。 |
| 簽到 | 每人只留最後簽到日期與本輪天數。 |
| 排行榜 | 每人保留老虎機、野球拳各自的歷來投入，以及最近一次全服重設以來的投入，共 4 個數字。 |
| 造訪 | 每人最近 20 次有遊玩或簽到的完整造訪。記錄期初、期末餘額及轉輪、野球拳、簽到與其他變動。離場時寫入，不回補舊造訪。進行中造訪的已入帳餘額照常進入快照。 |
| 公告 | 不保留得獎公告、看板或重送佇列，也不要求在 Discord 補發舊公告。 |

## 產生及輪替

正式服由管理端執行 `compact-start`。使用同一個 Firestore 讀取時間和帳本序號核對有效錢包與排行榜，在原 Worker 加密寫入並讀回第一份後才切換排程。首次保存餘額、最後轉輪時間、里程碑、收藏、進行中的野球拳、簽到與目前四個投入數字。切換前的明細、撤銷資格與既有遊玩摘要不回補。帳本序號、錢包世代與發幣編號計數器保留供核對和續編。全程不刪除 Firestore 正式資料。

之後讀取切換點以後的交易和收據，在固定讀取時間核對現況。成功快照保留最近兩份。未成功的寫入不會覆蓋舊檔，也不會刷新健康時間。測試服的並行驗證見[雲端演練紀錄](compact-backup-cloud-test.md)。

### 維運步驟

用 `node scripts/cloud/cloud-control.js <操作> --env <該環境的設定檔>` 執行。指令的輸出只含彙整值，下載備份另需指定保管位置。

1. `compact-start` 從現況建立第一份，再次執行會回報已啟用。用 `compact-check` 把已儲存的備份解密到隔離 SQLite 表，對照帳本、排行榜與收據。若有新交易，先做下一份 `backup` 再核對。
2. `backup` 建立下一份。兩代均通過驗證後才使用 `compact-purge`，重複至 `remaining` 為零。只移除同一個正式 Durable Object 內舊格式的分塊、清單及索引。
3. `status` 與 `health` 反映實際成功的版本、容量及排程。新版的 `archive --to <新檔>` 可在 Firestore 中斷時讀取。此命令包含玩家資料，僅能下載到已指定的保管位置。
4. 刪除舊備份後，需使用支援格式 3 的程式維護或還原。舊有會釋出正式寫入權的 `export` 不適用。災難還原先建立獨立 SQLite，在確認有效錢包名冊後才重建到全新的 Firestore 命名空間。寫入權與遊戲路由須另外切換。禁止把還原檔直接覆蓋仍在運作的帳本。

## 隔離驗證

下列命令使用專案鎖定的 Node 版本。第一個測試先還原至新 SQLite、核對資料，再對同一批資料比較容量。第二個命令使用本機 Firestore emulator 並建立全新隨機命名空間，驗證固定讀取時間、跨日輪替、備份失敗、退群、原請求重播、實際續玩和撤銷。當日簽到不得再次領取，次日可接續。兩者均不需正式憑證。

```powershell
node --test tests/compact-backup.test.js
node scripts/qa/test-firestore.js tests/compact-backup.integration.js
```

合成比較資料的 revision 為 1,351，共 3 個來源錢包、1,204 局轉輪，含 1 個已關帳錢包、多次全服重設、發幣、撤銷、簽到、完整與未完成的野球拳挑戰。新版保留 2 個有效錢包及其共 200 局轉輪。兩版同樣保留各自格式的加密與驗證，不做額外壓縮。

| 量測項目 | 舊版每批 20 筆追加 | 舊版同資料一次打包 | 新版 |
|---|---:|---:|---:|
| 分塊數 | 201 | 41 | 4 |
| 分塊內資料位元組 | 2,314,577 | 2,314,417 | 222,086 |
| 含目錄及加密內容的 JSON 位元組 | 3,908,154 | 3,882,372 | 345,681 |

最新測試會寫出 `test-results/compact/comparison.json`。數字以每次實測為準，不能直接推算正式服容量或帳單。

實際部署的測試服務、兩代 Cloudflare alarm、Discord 告警與回退結果見[雲端隔離演練](compact-backup-cloud-test.md)。

## 本機轉換與還原

`scripts/cloud/compact-local.js` 只處理本機檔案。convert 讀取原下載工具產生的帶來源識別的加密封裝，核對金鑰及來源，再輸出新檔。restore 驗證加密目錄、分塊和來源後，只發布至不存在的 SQLite 檔名。以下路徑是例子。

```powershell
node scripts/cloud/compact-local.js convert --archive original/archive.json --key-file private/backup-key.txt --environment test --project demo-jokers-circus --namespace example-test --out new-archive.json
node scripts/cloud/compact-local.js restore --archive new-archive.json --key-file private/backup-key.txt --environment test --project demo-jokers-circus --namespace example-test --roster current-wallets.json --out new-recovery.sqlite
```

名冊 JSON 含 source（projectId、namespace、environment）與 wallets 陣列。每筆必須有 guild、user、sinceDeparture。從未退群的錢包使用 0。名冊需獨立核對。從舊快照演練時，無法確認同一錢包生命週期的玩家不匯入，避免退群再入群後復活舊餘額。

還原資料庫包含現況、保留的操作收據及其索引。`server/recovery/compact-firestore.js` 可將這份資料寫入同一專案下專用的空白命名空間。每次還原會換新錢包世代。已保留的舊請求只能取回原收據，查不到的舊請求會拒絕。新下注及野球拳使用該世代的請求編號，Discord 管理操作按互動建立時間區分。模擬器會實測還原後遊玩、簽到及撤銷，正式資料庫不會受到演練寫入。
