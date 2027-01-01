# Deck 強制送出 P3 計畫

規格：`docs/specs/2026-12-31-deck-send-lingering-spec.md` 的「P3」。只有 SPA，daemon 的 `/send-now` 不改。每個 commit 先寫會紅的測試。

2027-01-01 codex 審查一輪（8 條）後改寫：等待期間後送的訊息先扣在 App、只在畫面看著這個對話而且連線正常時才執行、每次請求固定成員、終端機的列算進同一次意圖、提示改成訂閱。

## T0　先搬一塊出去（純搬移）

`send-queue.ts` 現 769 行，上限 800。把 `claimRows`、`coveredOf`、`nearest` 的比對搬到新檔 `lib/conversations/send-queue-rows.ts`。它和現在一樣直接改傳進來的那份 list，所以 `previewHeaderQueue` 先逐項複製的做法要留著；加一條測試：預覽不改到真的訊息、不動標記、不觸發執行。`staleHanded`／`markUnseen` 那一圈留在 `SendQueue`。既有測試不改。單獨一個 commit。

## T1　意圖（資料）

意圖的狀態機放新檔 `lib/conversations/send-now-intent.ts`，`SendQueue` 只留接線。

### 每一則訊息的狀況：`whereIs(entry, stagesMode, now)`

| 回傳 | 條件 |
|---|---|
| `queue`（在佇列） | `sent` 而且階段是 `queued`；`stagesMode` 關著時，以 `matched` 為準 |
| `way`（在路上） | `undo`、`sending`（含忙碌重試）、其他 `sent` |
| `out`（不再等） | `maybe`、`failed`、`superseded`；階段 `read`；`sent` 但沒有 `handedAt`；`sent` 超過 `handedAt` 60 秒還不是 `queue` |

`stagesMode` 直接傳佇列自己的值（`stagesHost` 只在畫面用的複本上）。最後一項補的是：認領到列的訊息沒有 `seenDeadline`，不設期限會永遠卡住同一批。這一項需要一個計時器，到期重新判斷。

### 標記

- `QueueEntry.rush?: 'wait' | 'going' | 'sent'`；終端機的列另記 `rushRows`，每列也有同樣三種狀態。
- 按下時標記所有 `way`／`queue` 而且沒標記過的訊息為 `wait`，加上佇列目前列出、沒有被自己的訊息認領、也沒標記過的 `user` 列。`undo` 的把 `undoUntil` 改成現在。
- 沒有新的可標，但有已標記的：什麼都不做（重複按）。不設「過幾秒可以再按」。
- 自己的訊息和列都沒有：直接問 daemon 一次，見 T2。

### 什麼時候執行

判斷的條件全部成立才執行：
1. 沒有請求在外面；
2. `evidence.live` 是真的。它由 `useSendQueueDriver` 從窗格回報：窗格卸載、換成別的對話、`/clear` 後還在解析、斷線時都不是。重試前也要再檢查一次；
3. 沒有任何 `wait` 是 `way`；
4. 至少一則 `wait` 是 `queue`，或一列 `wait` 仍在佇列。

執行時把當時的 `wait` 全部改成 `going`，這就是這次請求的固定成員。**先改狀態，再呼叫** `run`（按下當時的 `adapter.sendNow`，目標在呼叫時才讀）。

- 判斷排在 `emit`、`setEvidence`、列更新之後的一個 microtask，同一輪只判斷一次。
- `out` 的取消標記也只在這個判斷裡做，所以沒有 live 時不會取消：切走超過 10 秒、計時器把訊息改成 `maybe`，切回來階段補上後恢復成 `sent`，標記還在。
- `retire`／`dispose` 丟掉標記、計時器與 `run`。

### 後送的訊息

強制送出的快捷鍵會送出 Claude Code 的整個佇列，所以後送的訊息要先留在 App，才不會一起被送出去：有 `wait` 或 `going`、而且 `evidence.live` 時，`pump()` 不送出沒標記的訊息；請求在外面時也不送出新標記的。這段期間它們照樣是「排隊中」，可以收回。意圖結束、或 live 變成假（切走、斷線）就照常送出，不讓它們卡在背景。最久扣到最近一次標記後 60 秒：每則各自的期限會累加，所以另設總上限，到了就照一般訊息送出，意圖本身照常繼續。

### 請求的結果（只作用在 `going`）

| 結果 | 做什麼 |
|---|---|
| `sent_now` | `going` → `sent`，強調留到離開佇列 |
| `refused / nothing_queued` | 同上，不提示。但 `evidence.queueCut` 是真的時 daemon 可能少讀了列：取消標記，提示「不確定有沒有送出，請看終端機」 |
| `refused / busy` | 確定沒有按鍵：1、2、4 秒後重試，期間維持 `going`；條件 2 不成立時退回 `wait`，恢復 live 後再執行；成員都離開就不再試；用完當成拒絕 |
| 其他拒絕 | 取消 `going` 的標記，顯示原因 |
| `unknown` | 取消 `going` 的標記，顯示「不確定…」，不自動再按 |

執行中新標記的 `wait` 不受這次結果影響，回來後重新判斷。列不再列出時，它的標記一起移除。

### 已知限制（寫成註解）

- `/send-now` 不帶對話 id，daemon 不改就無法在按鍵那一刻核對對話。條件 2 把時間縮到一次請求的長度，和現在的強制送出相同。追蹤：#4593。
- 切走或斷線期間後送的訊息照常送出，若意圖後來才執行，會一起送出去。
- 終端機或別的窗格在等待期間打進佇列的訊息，也會一起送出去。

## T2　輸入框與強調（畫面）

- `SessionInput.sendNow` 改呼叫 `queue.sendNow(adapter.sendNow)`；`sendNowOut` 拿掉，由佇列負責。
- 結果提示放在佇列（`sendNowNotice`）。輸入框訂閱它：掛著時立刻顯示，卸載期間的結果在掛載時顯示，各只顯示一次。
- 佇列裡什麼都沒有（daemon 回 `nothing_queued`，而且這次沒有任何成員）：輸入框有字或附件 →「輸入框的字還沒送出」；都沒有 → 不提示。
- 拒絕的文字改用 P2 的：`input_not_empty`、`waiting`、`dialog_open`、`pane_busy`、`generation`、`busy` 走 `deck.send.refused.*`，刪掉重複的 `deck.sendnow.refused.*` 六鍵。其餘維持。
- `UserBlock.tsx` 加 `PENDING_RUSH = 'ring-1 ring-inset ring-accent'`：接在既有 1px 外框內側，看起來是 2px，版面不動。
- 閃電：`Lightning`（`weight="fill"`，12px，`role="img"`＋`aria-label`「強制送出」），放在說明列最前面。`QueuedMessages` 與 `HeaderQueuedLine`（只有 `user`，不含 peer）共用一個小元件。
- 舊主機上，認領到列的訊息不畫，由那一列代表：標記照一對一的認領（`claimAt`＋`claimText`）交給那一列。
- 語系檔加 `deck.sendnow.mark`、`deck.sendnow.draft_only`（en、zh-TW）。
- 順手：`useNewerTurns` 的 `release` 前那個 `hasEnd` 加註解，用途是不打斷往最新的平滑捲動，jsdom 測不到（lead 指定）。

## 測試

- `send-now-intent.test.ts`：`whereIs` 逐列一例，含認領到列但 60 秒內沒有 `queued`。
- `send-queue.sendnow.test.ts`（假時鐘、假 port）：
  - 規格的五種情況；兩則在路上只執行一次；收回時間內按下立刻交出；一則失敗不拖住另一則；收回、略過、讀走。
  - 後送的訊息等到執行完才送出；live 變成假就放行；沒有按強制送出時 `pump` 與現在相同。
  - 執行中送出並再按：第一次回來不動到它，之後再執行一次；回答與 `read` 先後互換。
  - 忙碌重試、用完、重試前 live 變成假；`queueCut` 時的 `nothing_queued`；拒絕與不明；重複按。
  - 只剩終端機的列仍要執行；沒有階段的舊主機；`retire` 後不執行。
- `useSendQueueDriver.sendnow.test.tsx`（真的 driver）：階段、列、逐字稿分三個 frame 到，先後各種順序都只執行一次；重入不重複。
- `SessionInput.sendnow.test.tsx`：改兩處既有期望，原文→新文寫進 PR：`nothing_queued` 沒有草稿時由「Nothing is queued」改成不提示；`input_not_empty`、`waiting` 換成 P2 的文字。另加草稿提示、掛著時收到延後的結果。
- 切走再切回（真的 `TabContent`，會卸載）：超過 10 秒後回來，訊息還在佇列 → 執行；已經被讀走 → 不執行。
- `PendingTail.sendnow.test.tsx`：deck 與 chat 的強調、圖示名稱、取消後復原、終端機的列、同文同時間的兩列、peer 不強調、舊主機由列代表。
- 語系檔改了，PR 層跑 `spa-full`。
- 強調樣式用隱藏視窗截圖（排隊中、強制送出、已送出，deck 與 chat）先給 lead 看，每批開跑前先通知。

## 大小與不做

- 實際超過 800 行，拆成三張：T0（純搬移）、T1（資料層，畫面還用不到）、T2（畫面）。
- 不改 daemon，不加同步，App 重開後不記得意圖，不替 worker 加強制送出。
