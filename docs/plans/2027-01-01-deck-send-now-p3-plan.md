# Deck 強制送出 P3 計畫

規格：`docs/specs/2026-12-31-deck-send-lingering-spec.md` 的「P3」。只有 SPA，一張 PR，daemon 的 `/send-now` 不改。每個 commit 先寫會紅的測試。

## T0　先搬一塊出去（純搬移）

`send-queue.ts` 現 769 行，上限 800。把 `claimRows`、`coveredOf`、`nearest` 的比對部分搬到新檔 `lib/conversations/send-queue-rows.ts`（純函式，只吃 entries、spent、rows）。`SendQueue` 留一個薄的呼叫端，`staleHanded`／`markUnseen` 那一圈也留在裡面。行為不變，既有測試不改。單獨一個 commit。

## T1　意圖（資料）

### 每一則訊息的狀況
新檔 `lib/conversations/send-now-intent.ts`，純函式 `whereIs(entry)`：

| 回傳 | 條件 |
|---|---|
| `way`（在路上） | `undo`、`sending`（含忙碌重試）；`sent` 但還沒到佇列 |
| `queue`（在佇列） | `sent`，階段是 `queued`；沒有任何階段而且主機不回報階段時，以 `matched` 為準 |
| `out`（不再等） | `maybe`、`failed`、`superseded`；階段 `read`；`sent` 但沒有 `handedAt`（沒有逾時可等） |

主機回報階段、但這一則還沒有階段時是 `way`。`sent` 最久等到既有的 `seenDeadline`（10／60 秒）就變 `maybe`，所以意圖不會無限期掛著，不另設計時器。

### `SendQueue.sendNow(run)`
- `QueueEntry` 加 `rush?: 'wait' | 'sent'`；佇列另記 `rushRows: HeaderRow[]`（終端機打的、按下當時在佇列裡的列）。
- `run` 是按下當時的 `adapter.sendNow`（目標在呼叫時才讀），存在佇列上，所以切分頁不掉。`retire`／`dispose` 時丟掉，不會送到別的對話。
- 按下時：
  1. 已經有請求在外面：只把新的、還沒標記的訊息標成 `wait`，不另發請求；那一次回來後照下面的規則再判斷。
  2. 標記所有 `way`／`queue` 的訊息為 `wait`，記下終端機的列；`undo` 的把 `undoUntil` 改成現在並 `pump()`。圖片、附件仍照原順序一則一則交。
  3. 沒有任何自己的訊息可標：直接執行一次（佇列裡可能有終端機打的，由 daemon 判斷）。
- 判斷（每次 `emit` 後排一個 microtask，同一輪只判斷一次，避免看到半套用的狀態）：有 `wait` 而沒有任何 `wait` 是 `way`，且至少一則是 `queue` → 執行一次。`out` 的先取消標記。全部離開、沒有一則在佇列 → 不執行，也不提示。
- 還沒在佇列裡等齊之前，後來才送的訊息不標記，也不影響判斷。

### 執行的結果

| 結果 | 做什麼 |
|---|---|
| `sent_now` | `wait` → `sent`，強調留到訊息離開佇列。提示用現有的「已立刻送出…」 |
| `refused / nothing_queued` | 有標記的訊息：視為已送出，不提示。沒有自己的訊息時見 T2 |
| `refused / busy` | 鎖被別的動作占著，確定沒有按鍵：1、2、4 秒後再試，用完才當成拒絕。後來送的訊息正在打字時會碰到 |
| 其他拒絕 | 取消標記與 `rushRows`，顯示原因 |
| `unknown` | 取消標記，顯示「不確定有沒有送出」，不自動再按 |

- 已經是 `sent` 的訊息再按一次不執行；超過 5 秒還在佇列裡，就當成沒生效，可以再按。
- `rushRows` 在 `setHeaderQueue` 沒再列出時移除。
- 結果提示存在佇列上（`sendNowNotice`），不放元件：執行可能晚於切分頁。輸入框掛載時讀出來顯示並清掉。

## T2　輸入框與強調（畫面）

- `SessionInput.sendNow` 改呼叫 `queue.sendNow(adapter.sendNow)`；原本的 `sendNowOut` 拿掉，「一次一個請求」由佇列負責。
- 沒有自己的訊息、daemon 回 `nothing_queued`：輸入框有字或附件 → 「輸入框的字還沒送出」；什麼都沒有 → 不提示。由 daemon 回答佇列是不是空的，不由 App 的舊 header 推測。
- `UserBlock.tsx` 加 `PENDING_RUSH = 'ring-1 ring-inset ring-accent'`：接在既有 1px 外框內側，看起來是 2px，版面不動。
- 閃電：`Lightning`（`weight="fill"`，12px，`role="img"`＋`aria-label`「強制送出」），放在說明列最前面。`QueuedMessages` 與 `HeaderQueuedLine`（只有 `user`，不含 peer）共用一個小元件。
- 語系檔加兩鍵：`deck.sendnow.mark`、`deck.sendnow.draft_only`（en、zh-TW）。

## 測試

- `send-now-intent.test.ts`：`whereIs` 逐列一例。
- `send-queue.sendnow.test.ts`（假時鐘、假 port）：規格的五種情況；兩則在路上只執行一次；收回時間內按下立刻交出；後送的不標記；一則失敗不拖住另一則；收回、略過、讀走；沒有階段的舊主機；忙碌重試三次與用完；拒絕與不明取消標記；執行中再按；`sent` 後 5 秒內外再按；`retire` 後不執行。
- `SessionInput.sendnow.test.tsx`：既有案例的期望值不動；加草稿提示、空的不提示。切走再切回（真的 `TabContent`）：標記還在、離開期間的結果回來才顯示。
- `PendingTail.sendnow.test.tsx`：deck 與 chat 的強調、圖示名稱、取消後復原、終端機的列、peer 不強調。
- 語系檔改了，PR 層跑 `spa-full`。
- 強調樣式用隱藏視窗截圖（排隊中、強制送出、已送出，deck 與 chat）先給 lead 看，每批開跑前先通知。

## 不做

- 不改 daemon，不加同步，App 重開後不記得意圖。
- 不替 worker 加強制送出（它沒有這個入口）。
