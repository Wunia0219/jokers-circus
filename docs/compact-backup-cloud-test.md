# 新版備份雲端演練

2026-12-08 在同一個 Cloudflare 帳戶部署獨立的 `jokers-circus-compact-shadow-test`。真實測試帳本及第一組規模演練使用 `e0b705d3-abbd-4d4f-acd7-dc66b8fa625e`，補測計時使用 `b440a1a1-b612-445d-a0d0-b9c5f8948a35`，真實跨雲規模演練部署版本為 `a0c65566-cc14-4d8b-b14f-2d647d676126`。原有雙遊戲測試 Worker、正式 Worker 與舊版排程均未部署或改動。新服務沒有正式服憑證，也沒有遊戲寫入介面。

## 兩組資料各跑兩代

| 項目 | 真實雙遊戲測試帳本 | 正式服規模的合成帳本 |
|---|---:|---:|
| 舊備份 revision／錢包數 | 191／4 | 58,003／41 |
| 已驗帳並加密的新版起始快照 | 3 塊 | 103 塊 |
| 第一次雲端 alarm | 無新增，3 塊，138,295 bytes | 新增 1,000 筆，105 塊，6,649,546 bytes |
| 第二次雲端 alarm | 無新增，3 塊，138,295 bytes | 無新增，105 塊，6,649,546 bytes |
| 已完成還原 | 2 代，各 4 個錢包 | 2 代，各 41 個錢包 |

起始快照不列入兩代。兩次都由 Cloudflare Durable Object alarm 觸發，以約一分鐘間隔加速演練，沒有經過兩個完整的 24 小時週期。每組都保留最後兩份。

真實測試來源先從舊版正式的分頁下載介面取得加密快照，驗證目錄、分塊、完整帳本和來源，再用新服務專屬金鑰重新封裝。之後 Worker 透過 Firestore 唯讀 REST 介面讀取測試專案，在固定的 readTime 核對錢包，兩次各預留 21 個讀取單位。該期間測試帳本沒有新增遊戲操作。

規模組使用相同的加密與發布程式。其 800 次轉輪、200 筆野球拳操作、820 筆遊玩摘要與錢包名冊是預先存入測試 Durable Object 的合成資料。這組實際測試了雲端重播、加密、SQLite 發布、讀回驗證及輪替；沒有測量 1,000 筆增量經過真實 Firestore 時的延遲、配額或網路成本。

每份成功快照都分頁下載、驗證及解密，寫入獨立的新 SQLite 檔案。實際測試服以來源名冊及錢包餘額、簽到和舊快照投影核對。規模組以同一 revision 的完整舊帳本重新驗帳、獨立計算預期值，與解密後的**整份**新版資料比較，再驗證還原檔的錢包與 SQLite 完整性。私有快照與還原檔僅置於版本控制排除的備份目錄。

## 真實 Firestore 到 Cloudflare 的規模實測

為補驗跨雲讀取，在測試 Firebase 專案另建 `compact-firestore-scale-20261208-test`，只建立 2,443 個合成文件。完整的舊歷史已由驗帳後的起始快照承接，Firestore 存放固定 readTime 核對所需的錢包、最近增量、收據及舊式轉輪文件。Worker 只能透過該測試路徑的唯讀 REST 來源讀取。遊玩摘要仍由測試輸入提供。

| 真實跨雲情境 | Cloudflare alarm CPU | Cloudflare alarm 經過時間 | Worker 內備份時間 | 預留 Firestore 讀取單位 | 結果 |
|---|---:|---:|---:|---:|---|
| 新增 1,000 筆 | 0.423 秒 | 33.018 秒 | 32.247 秒 | 2,461 | 105 塊、6,649,546 bytes |
| 無新增操作 | 1.107 秒 | 21.953 秒 | 2.474 秒 | 61 | 105 塊、6,649,546 bytes |

CPU 及整次 alarm 的經過時間取自 Cloudflare 即時事件，兩次 outcome 均為 `ok`，事件時間對應該次快照。Worker 內的時間在寫入及讀回成功後讓出事件迴圈取時。各數字為單次實測，不能從無新增那次的 CPU 推論一般的負載趨勢。每份加密封裝約 9.76 MiB。

兩份真實跨雲快照均已獨立下載、完整解密，與全量舊帳本獨立重算結果比對後實際還原。41 個錢包及 SQLite 完整性皆通過。演練後已依建立時的文件版本清除全部 2,443 個合成 Firestore 文件，保留測試物件中的兩份加密快照。

Cloudflare 的 Durable Object 專用資料集回報，真實測試帳本 `live` 的 isolate 記憶體 P99 為 7.56 MiB，預載規模組 `scale` 為 77.62 MiB（81,392,730 bytes），跨雲規模組 `network` 為 10.98 MiB（11,516,206 bytes）。跨雲組可取得的樣本僅涵蓋少量讀取，無法確認加密與讀回當下的最高值。這些百分位只代表該次查詢已入庫的週期取樣，不能比較兩種來源的峰值，也不能把 10.98 MiB 當成正式服所需記憶體。外層 HTTP Worker 的記憶體未列入。可參照 [Cloudflare 對 Durable Object 記憶體取樣的定義](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/#memory-usage)。

## 失敗告警和回退

1. 在真實測試帳本的獨立備份物件內破壞一個新候選分塊，經原發布流程寫入並讀回。驗證失敗，整筆交易回滾。兩個已發布的 generation 和分塊總數都未改變。
2. 對既有 Joker’s Circus 維運 webhook 發送一則註明測試的告警，不提及玩家或群組成員。Discord 回傳訊息 ID，服務紀錄為 `sent`。
3. 暫停該測試物件、取消後續 alarm、選回上一代並重新下載還原。再次確認 4 個測試錢包。舊版遊戲仍為 `active`，32 塊舊快照及原排程均正常。規模測試物件在第二代成功後自行結束排程。
4. 另用舊版還原程式將 revision 191 還原至新的舊格式 SQLite，逐表核對 7 張表。舊版 SQLite 不存 Firestore 特有的野球拳摘要雜湊，這個欄位以還原後的流水帳和操作收據重播，對照原始雜湊驗證。

## 部署判斷

隔離演練通過，可保留這項測試服務。正式服目前仍依靠原本的健康檢查及還原流程。新版隔離還原資料庫不等於可直接接手正式遊戲的寫入端。雲端測試服務也沒有收到現行遊戲關閉造訪時的資料，規模組的遊玩摘要由測試輸入提供。正式切換前，須驗證實際遊戲能寫入並還原這些摘要、拒絕已淘汰的舊請求、執行新的合法操作，並能安全退出切換。

正式服此時仍有 `ALARM_FAILED`、`BACKUP_CAPACITY_HIGH` 及 `BACKUP_DELAYED`。最後成功的舊快照有 8,142／8,192 塊，時間為台北 12 月 7 日 19:02。若一直沒有新成功備份，現行 48 小時保護會在 12 月 9 日約 19:02 使受保護的錢包 API 進入維護。新測試服務不會解除這些告警。自動審核拒絕將正式加密玩家快照匯出到本機，未執行該下載，也沒有把正式資料帶到測試服。

### 驗證入口

- `scripts/cloud/deploy-compact-shadow.js` 固定使用測試 Worker 與測試 Firebase 專案，並核對既有維運通知頻道。測試 Worker 的專屬金鑰保存在排除版控的目錄。
- `scripts/cloud/compact-shadow-drill.js <live|scale> status` 讀取測試狀態。`verify` 會另建新檔核對兩代。`start` 僅接受尚未有基準的測試物件，避免覆蓋已驗證的資料。`fault` 是一次性測試，會實際發送 Discord 告警。
- `scripts/cloud/compact-shadow-metrics.js` 透過 Cloudflare Analytics 查詢該測試服務的用量。外層 HTTP Worker 與執行備份的 Durable Object 要分開判讀。
- `scripts/cloud/compact-shadow-tail.js network` 只保留執行結果及計時欄位。`scripts/cloud/compact-shadow-drill.js network verify` 以獨立舊帳本核對兩份跨雲快照，即使來源合成文件已清理仍可重驗。本機 `verify:ci` 為 18／18，遠端 CI 未執行。
