# 對話載入量測（PR A）

不改行為，只記數字。目的：知道慢的是第一次開、被清掉後重讀、daemon 重啟後，還是分頁卸載後重開。

## 1. daemon：每次讀取一筆

三個入口：`newest`（REST 最新一頁）、`older`（REST `before`）、`stream`（WebSocket 第一份）。另記 `around`（跳到某一項）與 `resume`（REST `after`），同一條路，分開才不會混進 `newest`。
WebSocket 後續的輪詢、搜尋、prompts、dialogue 的讀取不記；它們會先把對話讀進快取，所以之後的讀取是命中，這是事實不是誤差。

表 `conversation_reads`（`meta.db`）：

| 欄位 | 說明 |
|---|---|
| `at` | 請求開始，unix ms |
| `provider`、`session_id` | 對話的鍵 |
| `kind` | 上面五種 |
| `cache` | 見 §2 |
| `outcome` | `ok`、`cancelled`（讀取方已離開）、`error` |
| `gate_ms` | 等同一段對話的前一個讀取，到輪到自己為止 |
| `resolve_ms` | 找檔與狀態；檔案變動而重試時兩次合計 |
| `lock_ms` | 等 entry 的鎖：refresh 與取視窗兩處。配對與增量另外拿的鎖不算，落在剩下的部分 |
| `search_ms` | 找較早的檔 |
| `parse_ms` | refresh 拿到鎖之後的全部時間減掉 `search_ms`：讀檔、檢查檔案有沒有被改寫、解析 |
| `copy_ms` | `conv()` 的深複製，算自己 refresh 完之後做的那一次。視窗、配對 `client_msg_id`、增量都可能觸發它。同時有別的讀取替同一版做了複製時，這次也是在等它，所以一樣算進來 |
| `total_ms` | 到回應內容準備好為止；不含網路傳送 |
| `bytes` | 這段對話已解析到的位置，含較早的檔 |
| `new_bytes` | 這一次往前推進的位元組；從頭讀就等於 `bytes`。探測與沒換行的尾端不算 |
| `turns` | 對話的輪數；沒有取視窗的讀取（`resume`、帶 cursor 的 `stream`）是 0 |
| `uptime_ms` | daemon 啟動後經過多久 |

時間存 REAL（毫秒，小數）。`total_ms` 減掉各段，剩下的是編碼、配對與它們等的鎖。`stream` 的 `total_ms` 到第一份放進送出佇列為止，含握手。
`kind` 看解析後的參數：`before=` 空值是最新一頁。`after`、帶 cursor 的 `stream` 退回快照時 `kind` 不變。

## 2. 快取結果

| 值 | 意思 |
|---|---|
| `hit` | entry 已有內容，這次只補新的 |
| `first` | 這次 daemon 啟動後第一次讀這段對話 |
| `evicted` | 上次因 16 段上限被清掉 |
| `idle` | 上次因閒置被清掉 |
| `reset` | entry 在，但檔案換了或被改寫，從頭讀 |
| `other` | 其餘：清除紀錄滿了被清空之後，分不出是不是第一次 |

- 「沒命中」由真的從頭讀、而且讀完的那一次認領；讀到一半失敗的，下一次仍照 entry 建立時的原因記。排在它後面等的請求是 `hit` 加上很長的 `gate_ms`。
- `Cache` 記住每個被清掉的 session 與原因，上限 4096 筆；滿了就清空，之後查不到而無法判定是第一次時記 `other`。
- 從來沒有讀完過就被清掉的 entry 不算「讀過」，沿用它原本的原因。
- 讀完過、之後因檔案改寫重讀卻失敗而清空的，下一次是 `reset`。
- 淘汰規則不動，只在刪除的兩個地方各記一筆原因。

## 3. App：每次開始顯示對話一筆

新的 hook `useOpenTiming`，接在真正顯示對話的地方：`SessionPaneContent`（session 分頁）與 `WorkerDeckPane`（worker 分頁）。不接在持有對話的 hook：終端機畫面也持有對話（它用同一條連線收核准），那會把看不見的載入算進來。

表 `conversation_opens`（`meta.db`）：`at`（daemon 收到的時間）、`provider`、`session_id`、`view`（`deck`／`chat`）、`ms`、`resolve_ms`、`outcome`、`held`、`first`。

- `ms`：分頁開始以 deck 或 chat 顯示（掛上，或從終端機畫面切過來），到第一批內容已提交到畫面。含「還不知道該畫哪一種畫面」與「還沒問出是哪段對話」的等待。
- 有內容的判定：手上有輪，或已有 cursor（讀到了，只是空的）。`error` 與 `reconnecting` 不算結束。
- `resolve_ms`：其中到 session id 問出來為止的部分。還沒問出來就離開的不記，因為沒有鍵。
- `outcome`：`shown`、`failed`（讀不到）、`left`（內容出現前就離開）。沒有 `left` 的話，最慢的幾次正好會消失。
- `held`：開始的那一刻 store 已經有內容。
- `first`：這次 App 啟動後第一次掛上這段對話。
- deck 與 chat 互切也是一次新的顯示，會是 `held`。
- 同一次顯示只記一筆；顯示中換成另一段對話（worker 換 session、`/clear`）時，前一段還沒記就記 `left`，新的一段重新計時。重試同一段不重新計時。

**路由**：`POST /api/conversations/{provider}/{session_id}/opened`，body `{"view":"…","ms":n,"resolve_ms":n,"outcome":"…","held":b,"first":b}`，回 204。
- 驗證：provider、session id、`outcome` 列舉、`ms` 與 `resolve_ms` 在 0～3,600,000，body 上限 1 KiB，未知欄位拒絕。
- **不開放給 device**：device 是 iOS，這次不做；它沒有這筆資料要送，維持預設拒絕。
- App 送不出去就丟掉，不重試、不排隊，也不印錯誤。對舊 daemon 會得到 404，同樣丟掉。

## 4. 存放

- 放 `meta.db`：既有檔，不多一個要備份的檔。兩張表由 `migrateMetaDB` 以 `CREATE TABLE IF NOT EXISTS` 建立，舊的 daemon 不受影響。
- 寫入走一條緩衝 256 筆的 channel 與一個 goroutine；滿了就丟。丟掉與寫失敗各有計數，關閉時寫一行 log（只有數字）。
- 寫入器從模組建立活到 daemon 關閉，不跟著模組的啟停。收尾在 HTTP 已經關完之後：先停收，再把剩下的寫完，最多等 1 秒。
- 每張表約 20,000 筆：每寫 100 筆修剪一次，在同一個 transaction 內刪到剩 20,000，所以最多 20,099。兩張表各自計數。
- 讀取只把數字放進 channel，不等資料庫。

不記標題、提示、訊息文字、檔案路徑、工作目錄。

## 5. 不變的部分

快取淘汰、回應內容、協定、既有測試的期望。`Source` 多一個選用的量測指標，nil 時 `Refresh` 不計時。`conv()` 只在真的複製時記一次起訖時間。

## 6. 查詢

檔在 daemon 資料目錄的 `meta.db`，一律 `sqlite3 -readonly`。

各種原因的筆數、中位數、第 90 百分位：

```sql
WITH r AS (SELECT cache, total_ms, parse_ms,
    ROW_NUMBER() OVER (PARTITION BY cache ORDER BY total_ms) AS n,
    COUNT(*) OVER (PARTITION BY cache) AS c
  FROM conversation_reads WHERE kind = 'newest' AND outcome = 'ok')
SELECT cache, c AS reads,
  MAX(CASE WHEN n = (c+1)/2 THEN round(total_ms) END) AS p50,
  MAX(CASE WHEN n = (c*9+9)/10 THEN round(total_ms) END) AS p90
FROM r GROUP BY cache;
```

依大小分組，看時間花在哪一段：

```sql
SELECT CASE WHEN bytes < 5e6 THEN '<5MB' WHEN bytes < 2e7 THEN '5-20MB' WHEN bytes < 6e7 THEN '20-60MB' ELSE '60MB+' END AS size,
  cache <> 'hit' AS cold, COUNT(*) AS reads,
  round(avg(gate_ms)) AS gate, round(avg(resolve_ms)) AS resolve, round(avg(lock_ms)) AS lock,
  round(avg(search_ms)) AS search, round(avg(parse_ms)) AS parse, round(avg(copy_ms)) AS copy, round(avg(total_ms)) AS total, round(max(total_ms)) AS worst
FROM conversation_reads WHERE kind = 'newest' AND outcome = 'ok' GROUP BY size, cold;
```

App 端的分布：

```sql
WITH o AS (SELECT outcome, held, first, ms,
    ROW_NUMBER() OVER (PARTITION BY outcome, held, first ORDER BY ms) AS n,
    COUNT(*) OVER (PARTITION BY outcome, held, first) AS c FROM conversation_opens)
SELECT outcome, held, first, c AS opens,
  MAX(CASE WHEN n = (c+1)/2 THEN round(ms) END) AS p50,
  MAX(CASE WHEN n = (c*9+9)/10 THEN round(ms) END) AS p90
FROM o GROUP BY outcome, held, first;
```

最慢的 20 次讀取：`SELECT datetime(at/1000,'unixepoch','localtime'), * FROM conversation_reads ORDER BY total_ms DESC LIMIT 20;`

## 7. 已知限制

- 留在 alive pool 裡的分頁切走再切回不會重新顯示，所以不記；那種切換本來就有內容。
- 釘選的分頁可能在背景掛上，也會記一筆。
- iOS 不記。
