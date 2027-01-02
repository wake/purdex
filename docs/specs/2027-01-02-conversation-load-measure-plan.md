# 對話載入量測（PR A）實作計畫

規格：`docs/specs/2027-01-02-conversation-load-measure-spec.md`。一張 PR；超過 800 行或 20 檔就把 T4、T5 拆成第二張。
每個 task 先寫會紅的測試，再實作，各自一個 commit。

## T1 `internal/convfeed`：量測值

新檔 `stats.go`（型別與小函式），`cache.go`、`entry.go`、`window.go` 只加最少的接點。

- `type CacheResult string`：`hit`、`first`、`evicted`、`idle`、`reset`、`other`。
- `type ReadStats struct { Cache CacheResult; Lock, Search, Parse time.Duration; Bytes, NewBytes int64; Done time.Time }`，`Source.Stats *ReadStats`（nil：不計）。`Done` 是 `Refresh` 結束的時刻。
- `Entry`：`born CacheResult`（在 `Cache.mu` 之下建立時寫、之後只在 `Entry.mu` 之下改寫；`Cache` 讀它時用原子值，見下）、`everRead atomic.Bool`（有一次 `Refresh` 讀完過）、`filled bool`（現在的內容是一次讀完的結果）。`born` 也做成 `atomic.Value` 或小的列舉整數，讓 `Cache` 刪除 entry 時不必拿 `Entry.mu`。
- `Cache`：`gone map[string]CacheResult`、`goneFull bool`。`sweepIdle` 與 `evictOldestUnpinned` 刪除時：`everRead` 為真就記刪除原因；否則 `born` 不是 `first` 才記 `born`。滿 4096 筆先清空並設 `goneFull`。`Acquire` 建 entry 時 `born` ＝ `gone` 裡的原因（取出後刪掉），沒有就是 `first`（`goneFull` 時是 `other`）。
- `Refresh`：
  - `Lock` 累加拿鎖的時間，`Search` 累加 `src.Earlier`，`Parse` ＝ 拿到鎖之後的全部時間減掉 `Search`（用 defer，失敗也記）。
  - `Bytes` ＝ 結束時 `norm.Next()`；`NewBytes` 累加推進量（開了新 epoch 就從 0 算）。
  - 結果：`filled` 為 false → `born`；開了新 epoch → `reset`；否則 `hit`。`Cache` 已經有非 `hit` 的值時不覆蓋（同一請求的重試）。
  - 成功：`filled`、`everRead` 設 true。讀取失敗而清空 entry 的那條路：原本 `filled` 就把 `born` 改成 `reset`，再設 `filled` 為 false。
- `conv()`：真的複製時記 `copyAt`（複製結束的時刻）與 `copyTook`。`CopySince(t) time.Duration`：`copyAt` 晚於 t 才回 `copyTook`。呼叫端用 `ReadStats.Done`。
- `View` 多一欄 `Waited time.Duration`（拿鎖的時間）；`ViewAround` 找不到時也帶著。

測試（`stats_test.go`，假時鐘用 `CacheOptions.Now`）：
第一次／命中／閒置後／因上限／檔案換掉；讀到一半失敗後再讀仍是原本的原因；讀完過之後重讀失敗，再讀是 `reset`；只 `Acquire` 沒讀過就被清掉，再讀仍是 `first`；清除紀錄滿了之後是 `other`；`NewBytes` 在只補一行時等於那一行、從頭讀時等於 `Bytes`；有較早的檔時 `Bytes` 含它；沒有新內容的第二次讀取 `CopySince` 是 0；配對先觸發複製時 `CopySince` 仍算得到；兩個 goroutine 同時淘汰與讀取（`-race`）；`Stats` 為 nil 時結果與現在相同。

## T2 `internal/store`：兩張表

新檔 `conversation_load.go`：`MetaStore.ConversationLoads() *ConversationLoadStore`、`migrateConversationLoads`（掛進 `migrateMetaDB`）、`AddRead(ctx, ConversationRead)`、`AddOpen(ctx, ConversationOpen)`。
`id INTEGER PRIMARY KEY AUTOINCREMENT`。每張表各自計數，開啟後的第一筆與之後每第 100 筆在同一個 transaction 內刪 `id <= max(id) - 20000`（上限是欄位，測試調低）。
測試：寫入讀回每一欄；剛好到上限不刪、超過一輪後剩上限那麼多、留下的是最新的；兩張表交錯寫互不影響；重開後第一筆會修剪；沒有這兩張表的舊 `meta.db` 開得起來，原有的列還在。

## T3 `internal/module/conversation`：daemon 記錄

新檔 `load_stats.go`：

- `type loadStore interface { AddRead…; AddOpen… }`；`Module.WithLoadStore(s, bootedAt time.Time)`，沒接時整個功能不作用。`cmd/pdx/main.go` 在 `WithIndex` 旁接上，`bootedAt` 用 `runServe` 的 `bootStart`。
- 寫入器 `loadWriter`：緩衝 256 的 channel、一個 goroutine，`WithLoadStore` 時起，模組的 `Close`（在 HTTP 關完之後，見 `cmd/pdx/shutdown.go`）收尾。送入與關閉照 `hookTraceSink`：讀鎖跨過「查 closed＋非阻塞送入」，關閉拿寫鎖設 closed 再關 channel；等排空最多 1 秒。每筆寫入用自己的 context（500 ms），不用模組的。滿了、已關閉都算丟；寫失敗另計；關閉時兩個計數不是 0 才印一行。
- `refresh`／`refreshPath`／`refreshOnce` 多一個可為 nil 的量測參數，記 `resolve`（累加）並放進 `src.Stats`；其他呼叫者傳 nil。`gate` ＝ 呼叫 `Exclusive` 到它的函式開始執行。
- `snapshotBody` 回傳值加上輪數與 `Waited`。
- `handleSnapshot`：`kind` 看解析後的值。參數驗證失敗與 `ErrBusy` 不記。body 準備好、寫出之前停。
- `handleWS`：第一份放進佇列後停（在 `sendApprovals` 之前）；所有在那之前返回的路徑也記。
- `outcome`：預設 `error`，成功才改 `ok`；沒成功而且請求或連線的 context 已結束是 `cancelled`。

測試（`load_stats_test.go`，假 store）：
五種 `kind` 各一筆，含 `before=` 空值算 `newest`、`after` 過期退回快照仍是 `resume`；第二次是 `hit`；找不到檔、`around` 找不到是 `error`；等 gate 時取消是 `cancelled` 而且 `gate_ms` 大於 0；第二個請求排在卡住的第一個後面：時間落在 `gate_ms` 而不是 `parse_ms`（假 owner 的 `onCall` 可以卡住）；`ErrBusy` 沒有紀錄；store 卡住時讀取照常回應，超過緩衝的被丟掉並計數；關閉時剩下的寫完、store 卡死時 1 秒內回來；關閉與送入重疊（`-race`）；有沒有接 store，同一份紀錄的回應相同（隨機的 epoch 換掉再比）；紀錄裡沒有檔案路徑與訊息文字（紀錄檔裡放獨特字串，逐欄找）。

## T4 `POST …/opened`

新檔 `load_opened.go`，在 `RegisterRoutes` 註冊。嚴格解碼：未知欄位、第二個 JSON 值都是 400，超過 1 KiB 是 413；既有 `decodeBodyMax` 的行為不動。`at` 在收到請求時取。provider 與 session id 的檢查同 `handleSnapshot`。沒接 store 時回 204 不記。
測試：成功寫入；每一種壞輸入；`cmd/pdx/device_scope_test.go` 的 `TestDeviceScope_RealDaemonRoutes` 加這條：admin 204、device 403。

## T5 SPA

- `lib/conversations/open-report.ts`：`reportConversationOpened(hostId, sessionId, body)`，用 `pinnedHostFetch`、`keepalive: true`，吞掉所有失敗。模組層的 `Set` 記這次啟動顯示過的對話鍵（`first`），送出時才取用。
- `hooks/useOpenTiming.ts`：`useOpenTiming(view: 'deck' | 'chat' | null, conversation: PaneConversation)`。規則照規格 §3。`hasContent(entry)` ＝ `doc.turns.length > 0 || !!doc.cursor`。`unreadable` 送 `failed`，鍵用前一刻已知的 session id，沒有就不送。
- `SessionPaneContent`：`view` ＝ 使用者選的畫面是 deck 或 chat 時的值，還不知道該畫什麼時也算；畫面決定不顯示對話時是 null，這時結束計時且不送。`WorkerDeckPane`：`view` 照它的 prop。
- 不改 `useConversationStore.ts`（行數已到上限）、不改 `useConversationOfPane` 的 `enabled`。

測試：hook（假時鐘）：出現、開始時手上已有、空的對話、讀不到、離開、`error` 之後重試成功只送一筆、換成另一段對話、view 為 null 不送、deck 換 chat；StrictMode 下只送一筆 `shown`（重播造成的 `left` 不送：時間為 0 且沒有內容）。接線：`SessionPaneContent` 從終端機切到 deck 才開始計時；`WorkerDeckPane` 一條。用真的 `TabContent`：留在 pool 的切走再切回不多送；確定卸載再掛上會多送一筆，而且 30 秒內是 `held`。

## T6 成本

基準用合成的紀錄檔，和 `origin/main` 的同一支基準比（不是同一版的開與關，那樣量不到 `conv()` 的計時）。門檻：最新一頁命中時多花不到 0.1 ms。另量寫入與修剪進行時，同一個 `meta.db` 的索引查詢有沒有變慢。數字寫進 PR。

## Reuse

| Need | Existing path:symbol | Decision | Reason |
|---|---|---|---|
| 背景寫入 | `internal/module/agent/trace.go:hookTraceSink` | new | 型別綁死 `TraceRecord`／`TraceStore`，關閉沒有期限；照它的鎖法寫，約 40 行。`internal/module/nex/worker_notify.go:workerNotifyHub.close` 的有界等待是另一個參考 |
| meta.db 的表 | `internal/store/conversation_index.go` | 照寫法 | 同一個檔、同一種 migration |
| 有內容的判定 | `useConversationStore.ts:firstPagePending` | new | 它把還沒讀到就 `error`／`unreadable` 也算「不是等待中」，會把失敗記成有內容 |
| 送回 daemon | `lib/host-api.ts:pinnedHostFetch` | reuse | |
| 假時鐘 | `convfeed.CacheOptions.Now` | reuse | |

## 合併前

改到的 Go 套件（`internal/convfeed`、`internal/store`、`internal/module/conversation`、`cmd/pdx`）與 import 它們的套件；`-race` 跑 `internal/convfeed` 與 `internal/module/conversation`；lint、arch-guard；SPA 的 related、tsc-force、spa-lint、守門測試。
