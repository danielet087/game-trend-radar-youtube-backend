# Game Trend Radar — YouTube 後端

收集 YouTube 正在直播的遊戲。跟網站、共用資料庫都分開。

## 執行狀態

**現在沒有在收集。** 新的收法正在做；舊的收集器還在 `collectors/`，只能在自己的電腦上手動試，沒有任何 workflow 會執行它。

## 規則

- YouTube 的資料最多留 30 天，所以**不可以寫進共用資料庫**：那邊每天的備份會一直留著。
- 這個程式庫是公開的：執行紀錄和附檔不放收來的資料，也不寫網站的判斷門檻。
- 金鑰不寫進程式、紀錄或文件。

## 測試

需 Python 3.12。

```bash
python -m pip install -r requirements-dev.txt
python -m pytest -q
```

測試不會呼叫 YouTube。

## 來源

原始程式從 `danielet087/game-trend-radar-backend`（提交 `86ff4fa9d15aa8c8b9756a102b5ea810241a1de6`）拆出。
