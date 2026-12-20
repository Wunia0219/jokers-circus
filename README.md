# Joker’s Circus

Discord Activity：老虎機（5×3 轉輪、243 路）與野球拳共用權威戲籌、週簽到及請求去重，各群錢包獨立。產品版本以 `package.json` 為唯一來源，線上版本另查各環境 health；老虎機玩法識別碼 `circus-243-v2` 另行維護。

備份路徑以[儲存庫](https://github.com/Wunia0219/jokers-circus)根目錄為基準。

## 開發與驗證

需要 Node.js **24.22.1+（24 LTS）**、npm **12.2.1+（12.x）**；圖片工具另需 Python／Pillow，Firestore 模擬器需 Java 21。

先進入儲存庫根目錄（可看到 `package.json`）。Windows PowerShell 執行 `. .\scripts\setup\setup-toolchain.ps1`，下載經 SHA-256 核對的專案專用 Node x64／npm，並設定目前 shell 的 PATH。其他系統依 `.node-version` 安裝 Node，再執行 `npm install --global npm@12.2.1`。

Windows 若已安裝專案工具鏈，但 PowerShell 阻擋 `.ps1`，可直接啟用，不必調整執行原則：

```powershell
$projectNodeVersion = (Get-Content .node-version -Raw).Trim()
$projectNodePath = (Resolve-Path ".tools/node-x64/node-v$projectNodeVersion-win-x64").Path
$env:Path = "$projectNodePath;$env:Path"
node --version
npm.cmd --version
```

此 PATH 只對目前視窗生效；Windows 後續指令使用 `npm.cmd`，避免命中受阻擋的 `npm.ps1`。尚未安裝工具鏈時，先依上方版本需求安裝 Node／npm。

```sh
npm ci
npm run dev
```

瀏覽器試玩：`http://127.0.0.1:4187/`。完整本機錢包驗收：`npm run validation:start`，開啟 `http://127.0.0.1:4192/wallet-test`。

日常檢查用 `npm run verify`。首次安裝 Chromium、Java 21 及 Firestore 模擬器後，用 `npm run verify:full` 完整驗證。合併前執行 `npm run verify:ci`，包含慢幀、輸入延遲與 CSP 回歸。詳見[測試文件](docs/testing.md)。

## 文件

| 分類 | 文件 |
|---|---|
| 程式與專案結構 | [架構／資料流程／檔案分類](docs/architecture.md)、[測試](docs/testing.md) |
| 雲端與資料庫 | [部署](docs/deployment.md)、[Firestore 結算儲存](docs/settlement-storage.md)、[Cloudflare 費用](docs/cloudflare-costs.md)、[監控](docs/monitoring.md) |
| 維運與交付 | [正式服交付](docs/customer-handoff.md)、[發布檢查](docs/arcade-release.md)、[備份恢復](docs/recovery.md)、[資料保護](docs/security.md) |
| Discord | [指令與管理](docs/discord-commands.md)、[賭場公告](docs/casino-announcements.md) |
| 遊戲與素材 | [玩家體驗](docs/player-experience.md)、[停輪基準](docs/reel-timing-baseline.md)、[數學](docs/game-math.md)、[素材](docs/assets.md) |
| 野球拳 | [流程、資料與開發入口](docs/yakyuken-preview.md)、[角色機率](docs/yakyuken-probability.md)、[發布與環境](docs/arcade-release.md)、[舊測試活動紀錄](docs/history/discord-test-activity.md) |

正式服由 Cloudflare Worker 寫入台灣 Firestore v2 帳本。本機保持 `FIRESTORE_LIVE_ENABLED=false`。Git 合併與部署分開執行。
