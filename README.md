# Game Trend Radar — YouTube 後端

收集「現在誰在 YouTube 開雷達上的遊戲」，跟網站、共用資料庫都分開。

- 看得到的頁面：https://game-trend-radar-youtube-backend.gametrend.workers.dev
- 同一份資料：`/live`（現在誰在開）、`/status`（收集狀況，只有我們自己的運作數字）

## 怎麼收

YouTube 的網站上有遊戲分類，但官方給程式讀的資料只寫到「遊戲」這個大類，沒寫是哪一款；用程式讀網站的分類頁是爬網頁，不可以。所以用搜尋找人，再把找到的頻道記住。

1. **搜尋**：台灣時間 15:00、20:00、21:30、23:00 各一輪，一天 100 次。先拿「遊戲、直播、實況」這些字，把正在開的中文遊戲台一頁 50 台收下來，從最多人看的開始，一輪最多 12 頁。剩下的次數搜單一款遊戲：剛上市、還沒看過有人開的，和最近有人開的輪流。
2. **記住頻道**：找到的中文遊戲台，加上公開的臺灣 VTuber 名單（TaiwanVtuberData，公眾領域），都向 YouTube 訂閱通知。之後一開台，YouTube 會自己告訴我們，不花額度。
3. **看人數**：開著的台每 10 分鐘讀一次人數，播完再記一次。
4. **補漏**：通知不一定會到，所以一直輪流問每個頻道有幾支影片，1 點額度問 50 個頻道，多了一支就馬上去看那個頻道。每天剩下的額度，再去看最可能正在開台的頻道。

標題有寫遊戲名字的，才會歸到那一款。標題沒寫，就看台主自己填的標籤，標籤只指到一款才算，頁面上會註明。名字來自雷達的公開清單；實況主愛用、清單上沒有的叫法寫在 `src/nicknames.json`。

## 規則

- YouTube 的資料最多留 30 天，所以**不可以寫進共用資料庫**：那邊每天的備份會一直留著。這裡用的是 Worker 自己的小資料庫，每天自動刪掉超過 30 天的。
- YouTube 核准之前，只能收和顯示原始數字：不加總、不算倍數、不排名。
- 只用 YouTube 的官方介面，不爬網頁，也不讀頻道的 `feeds/videos.xml`（YouTube 的 robots.txt 不准程式讀）。只用一個 Google 專案，不開第二個來加額度。
- 這個程式庫是公開的：執行紀錄不放收來的資料，也不寫網站的判斷門檻。
- 鑰匙只放在 Cloudflare 的 Secret `YOUTUBE_API_KEY`，不寫進程式、紀錄或文件。

## 在哪裡跑

一個 Cloudflare Worker，`main` 一有新的合併就自動更新。每分鐘醒來一次，免費額度夠用。

| 檔案 | 做什麼 |
|---|---|
| `src/worker.mjs` | 收通知的網址、頁面的資料、每分鐘的鬧鐘 |
| `src/collector.mjs` | 每分鐘做的事 |
| `src/youtube.mjs` | 跟 YouTube 說話 |
| `src/names.mjs` | 從標題認出遊戲 |
| `public/` | 「現在誰在開」那一頁 |
| `scripts/watch.mjs` | 每小時看一次有沒有停（由 `game-trend-radar-twitch-backend` 執行） |

**停掉的時候**：網站的健康檢查（`game-trend-radar-twitch-backend` 的 `radar-watchdog.yml`）每小時順便看一次 `/status`。停超過 1 小時、鑰匙被拒絕，或很久沒收到通知，就在那個程式庫開一張 issue 給擁有者，GitHub 會寄信；恢復後自己關掉。不放在這裡，是因為 GitHub 自己的定時實際隔 4 到 8 小時才跑一次。要馬上看，到 Actions 手動跑 `Look at the collector`，它只印出來，不開單。

## 測試

需要 Node 22.13 以上。測試用的是假的 YouTube，不花額度。

```bash
npm test                          # 收集、認遊戲、停掉通知
npm ci --prefix test/runtime      # 只要一次，裝 Cloudflare 的執行環境
npm test --prefix test/runtime    # 整個 Worker 從頭跑一遍，約 1 分鐘
```
