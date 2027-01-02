# 對話載入量測（PR A）實作計畫

規格：`docs/specs/2027-01-02-conversation-load-measure-spec.md`。一張 PR；超過 800 行或 20 檔就把 T4、T5 拆成第二張。
每個 task 先寫會紅的測試，再實作，各自一個 commit。

## T1 `internal/convfeed`：量測值

新檔 `stats.go`（型別與小函式），`cache.go`、`entry.go`、`window.go` 只加最少的接點。

- `type CacheResult string`：`hit`、`first`、`evicted`、`idle`、`reset`、`other`。
- `type ReadStats struct { Cache CacheResult; Lock, Search, Parse time.Duration; Bytes, ReadBytes int64 }`，`Source.Stats *ReadStats`（nil：不計）。
- `Cache`：欄位 `gone map[string]CacheResult`、`goneFull bool`。`sweepIdle` 與 `evictOldestUnpinned` 刪除時記原因；滿 4096 筆先清空並設 `goneFull`。`Acquire` 建 entry 時 `entry.born` ＝ `gone` 裡的原因，沒有就是 `first`（`goneFull` 時是 `other`），並刪掉那一筆。
- `Entry`：`born CacheResult`、`read bool`（有一次 `Refresh` 讀完過）。`NewEntry` 直接建的 `born` 是 `first`。
- `Refresh`：
  - `Lock` 累加拿鎖的時間；`Search` 累加 `src.Earlier`；`Parse` 累加讀檔迴圈（含 gap 重試）。
  - `Bytes` ＝ 結束時 `norm.Next()`；`ReadBytes` 累加這次讀的（新 epoch 從 0 算）。
  - 結果：這次之前 `read` 為 false → `born`；開了新 epoch → `reset`；否則 `hit`。同一個 `ReadStats` 用第二次時（檔案變動的重試）不把已經記下的非 `hit` 蓋成 `hit`。
  - `read` 在成功後設 true；讀取失敗而清空 entry 的那條路設回 false。
- `conv()`：真的複製時記 `copyAt`、`copyTook`。`func (e *Entry) CopySince(t time.Time) time.Duration`：`copyAt` 不早於 t 才回 `copyTook`。
- `View`、`ViewAround`：`View` 多一欄 `Waited time.Duration`（拿鎖的時間）。

測試（`stats_test.go`，假時鐘用現有的 `CacheOptions.Now`）：第一次／命中／閒置後／因上限／檔案換掉／讀到一半失敗後再讀仍是 `first`／清除紀錄滿了之後是 `other`；`ReadBytes` 在只補一行時等於那一行；有較早檔案時 `Bytes` 含較早的檔；`CopySince` 對沒有新內容的第二次讀取回 0；`Stats` 為 nil 時結果與現在相同。

## T2 `internal/store`：兩張表

新檔 `conversation_load.go`：`MetaStore.ConversationLoads() *ConversationLoadStore`、`migrateConversationLoads`（掛進 `migrateMetaDB`）、`AddRead(ctx, ConversationRead)`、`AddOpen(ctx, ConversationOpen)`。
每 100 筆在同一個 transaction 內刪掉 `id` 小於「最大 id 減 20,000」的列（`id INTEGER PRIMARY KEY AUTOINCREMENT`）；計數從開啟後第一筆起算，所以第一筆就會修一次。
測試：寫入讀回每一欄；超過上限後只留最新的；舊的 `meta.db`（沒有這兩張表）開得起來，原有的列還在。

## T3 `internal/module/conversation`：daemon 記錄

新檔 `load_stats.go`：

- `type loadStore interface { AddRead…; AddOpen… }`；`Module.WithLoadStore(s)`，nil 時整個功能不作用。`cmd/pdx/main.go` 在 `WithIndex` 旁接上。
- 寫入器：緩衝 256 的 channel，`Start` 起一個 goroutine，跟著 generation；`Stop` 取消後把 channel 裡剩的寫完再結束，`Stop` 等它，受 `ctx` 限制。放不進 channel 就丟並計數；寫失敗計數。停止時兩個計數不是 0 才印一行。
- `type loadTimer`：`begin(kind)` 記開始時間；`refresh` 的簽名多一個 `*convfeed.ReadStats`（其他呼叫者傳 nil）；gate 與 resolve 的時間在 handler 這一層量。`finish(outcome, view)` 組成一列送出。
- `handleSnapshot`：`kind` 依 `after`／`around`／`before`／其餘。參數驗證失敗、`ErrBusy` 不記（沒有讀取）。`total_ms` 在 body 準備好、寫出之前停。
- `handleWS`：到 `sendFirst` 回來為止；`upgrade` 失敗記 `cancelled`。
- `outcome`：請求的 context 已結束是 `cancelled`；其他錯誤是 `error`。

測試（`load_stats_test.go`，假 store）：三個入口各一筆且 `kind` 正確；第二次是 `hit`；找不到檔是 `error`；`ErrBusy` 沒有紀錄；store 卡住時讀取照常回應，而且超過緩衝的被丟掉並計數；停止時 channel 裡的都寫完；有沒有接 store，同一份紀錄的回應 body 逐 byte 相同（cursor 的 epoch 是隨機的，比對前換掉）；一列裡沒有任何欄位含檔案路徑或訊息文字。

## T4 `POST …/opened`

放在 `load_stats.go`（或 `load_opened.go`）。驗證照規格 §3；provider 與 session id 的檢查沿用 `handleSnapshot` 的做法。沒有接 store 時回 204 不記。
測試：成功寫入；壞的列舉、負數、超過上限、未知欄位、body 過大、壞的 session id 各回 400／413；`cmd/pdx/device_scope_test.go` 的 `ExactSet` 不改（device 拿到 403），另加一條這條路由不在 `deviceAllowed` 的斷言。

## T5 SPA

- `lib/conversations/open-report.ts`：`reportConversationOpened(hostId, sessionId, body)`，用 `pinnedHostFetch`，`keepalive: true`，吞掉所有失敗。模組層的 `Set` 記這次啟動看過的對話鍵（`first`）。
- `hooks/useOpenTiming.ts`：`useOpenTiming(hostId, asking: string | null, sessionId, entry)`。`asking` 由 null 變成值，或換成另一個值時開始計時；`sessionId` 出現時記 `resolve_ms` 與 `held`（第一次看到的 entry 已不是 `firstPagePending`）；有內容時送 `shown`，`unreadable` 送 `failed`，還沒送就結束時送 `left`。一次計時只送一筆。`error` 與 `reconnecting` 不算結束，會繼續重試。
- `useConversationOfPane` 傳 `active ? askKey : null`；`useExecutionConversation` 傳執行體的鍵。
- 不改 `useConversationStore.ts`（行數已到上限）。

測試：hook 本身（假時鐘）五種情況：出現、手上已有、讀不到、離開、換成另一段對話；同一次只送一筆；`asking` 為 null 不送。另在 `useConversationOfPane.test.tsx` 加一條真的接上的測試。用真的 `TabContent` 走一次切走再切回，確認第二次會再記一筆（掛載型元件檢查清單）。

## T6 成本

用合成的紀錄檔做基準：同一個讀取，接 store 與沒接各跑，寫進 PR。門檻：最新一頁命中時多花不到 0.1 ms。

## Reuse

| Need | Existing path:symbol | Decision | Reason |
|---|---|---|---|
| 背景寫入 | `internal/module/agent/trace.go:hookTraceSink` | new | 型別綁死 `TraceRecord`／`TraceStore`，且它自己有 Close；這裡跟著模組的 generation 走，約 30 行 |
| meta.db 的表 | `internal/store/conversation_index.go` | 照寫法 | 同一個檔、同一種 migration |
| 內容出現的判定 | `useConversationStore.ts:firstPagePending` | reuse | |
| 送回 daemon | `lib/host-api.ts:pinnedHostFetch` | reuse | |
| 假時鐘 | `convfeed.CacheOptions.Now` | reuse | |

## 合併前

改到的 Go 套件（`internal/convfeed`、`internal/store`、`internal/module/conversation`、`cmd/pdx`）與 import 它們的套件；`-race` 跑 `internal/convfeed` 與 `internal/module/conversation`；lint、arch-guard；SPA 的 related、tsc-force、spa-lint、守門測試。
