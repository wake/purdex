# Deck 送出滯留 P1 計畫

規格：`docs/specs/2026-12-31-deck-send-lingering-spec.md`。兩張 PR，P1a 先合併。每個 commit 先寫會紅的測試。

## P1a　daemon（`internal/module/conversation`）

### A1　已讀的下限用按 Enter 的時間
- `stages.go`：`stageRow` 加 `enterAt time.Time`；加 `noteEnter(sid, id, attempt, at)`，只有持有 attempt 的請求能寫，同時設 `textFrom`。
- `advanceLocked`：進 `entered` 時，`enterAt` 已有值就不用回答時間覆寫 `textFrom`；沒有才照舊。
- 呼叫點：`typed_fill.go` 在 `MarkEntering` 成功後、送 Enter 前；`typed_keys.go` 在送 Enter 前。按鍵被 tmux 條件擋下時是 `failed`，不受影響。
- `observe` 第 2 步的下限改成 `textFrom − stageItemBefore`，拿掉 `stageItemQueueSkew` 與 `stageNoStampSlack`。`windowFromOf` 一律用 `textFrom`。
- `TestStages_QueuedIdIsReadOnlyByItemsWithinTheSkewOfTheRow`、`TestStages_WindowFromIsTheEarliestOpenWindow` 依新規則改寫。
- 新測試：項目比佇列列早 9 秒、在 Enter 之後 → `read`；項目早於 Enter 超過 2 秒 → 不認；回答比 Enter 晚 5 秒、項目在 Enter 後 1 秒 → `read`；失去 attempt 的請求寫不進 `enterAt`；兩則同文字依序各拿各的；從 HTTP 路由走一次，確認 fill 與 keys 都有記。

### A2　還在佇列的訊息不過期
- `stageRow` 加 `seenAt`：`observe` 第 1、3 步對到佇列列時設為 now。不改 seq，不推 frame。
- `sweepLocked`：文字與整列的期限改從 `max(textFrom, seenAt)`、`max(changed, seenAt)` 起算。`maxStageTotal` 的淘汰不變。
- `observe` 目前先清再比對，要改成比對後才清，否則隔 30 分鐘才來的第一次觀察會先丟掉文字。`begin`、`snapshot` 裡的清理照舊。
- `seenAlready` 會略過版本沒變的觀察，長回合中紀錄檔也可能久沒變動：略過時也要更新 `seenAt`（已在佇列的 id），否則仍會過期。
- 新測試：排隊 45 分鐘、期間持續觀察 → 仍能 `read`；同樣情況但版本沒變 → 仍能 `read`；沒有人觀察 → 照舊過期。

### A3　三個欄位
- `stageJSON` 加 `entered_at`、`queue_at`、`item_id`（皆 omitempty）。`queue_at` 只在 `queued` 且列有時間時帶；`item_id` 只在 `read` 時帶。
- `item_id` 由 `observe` 第 2 步與 `readIdleLocked` 設定；`entered_at` 由 `enterAt` 而來，終態仍保留。
- 新測試：各階段的 JSON；快照與 frame 一致；項目 id 等於對話 frame 裡的 id（經真的 feed）。

`stages.go` 現在 665 行，上限 800。

## P1b　SPA（`spa/src`）

### B1　型別與階段帶欄位
- `types.ts` 的 `Stage`、`send-queue.ts` 的 `StageMark` 加三個選填欄位；`setStages` 的「相同」判斷納入它們。

### B2　計時器看階段
- `staleHanded`：`queued`、`read` → 否；`received`、`filled`、`entered` → `ENTERED_SEEN_MS = 60_000`；其他 → `HANDED_SEEN_MS`。
- `handedTimeout` 到點未過期時，依剩餘時間重排，不能只排一次。
- `setStages`：entry 是 `maybe`，新階段是 `entered`／`queued` → 回到 `sent`，清掉 `outcome`，補 `mode` 與 `handedAt`。
- 測試：`queued` 過 10 分鐘仍是 `sent`；`entered` 59 秒是 `sent`、60 秒是 `maybe`；`maybe` 後收到 `queued` 回到 `sent`，且畫面沒有「再送一次」。

### B3　用 `queue_at` 認領
- `claimRows` 最前面：有 `queue_at` 的 entry（`sending`、`sent`）直接認領 `at` 相同的列。同一時間有多列時取文字相同的；只有一列時不要求文字逐字相同，因為佇列列會截斷。
- `coveredOf` 與 `PendingTail` 以文字加時間比對，改成帶列本身的文字。
- `leave` 的 `spent` 同樣記列本身的文字。
- 測試：兩端時鐘差 10 秒仍只有一個氣泡；`sending` 時也只有一個；截斷的長訊息也只有一個；別人的同時間列不被蓋掉。

### B4　已讀就結清
- `SendQueue` 記住最近一次 `reconcile` 的項目 id。`setStages` 收到帶 `item_id` 的 `read`，或 `reconcile` 看到該項目時，立刻移除並把項目記為已認領。兩種到達順序都要。
- 沒有 `item_id` 或項目未載入：維持 5 秒。
- 測試：兩種順序都不等 5 秒；未載入時 5 秒後移除；`sending` 中被結清不會卡住下一則。

### B5　帳本消失後收斂
- 新檔 `send-queue-lost.ts`，純函式 `judgeLost(entry, others, items, rows, view)` → `read`（帶項目）、`queued`（帶列）、`absent`、`unsure`。`view`：`{ complete, oldestAt, rowsCut }`。
- entry 加 `lost: { from: number | undefined }`，第一次消失時設定；設定後 `setStages` 不再重複標記，daemon 又報階段時清掉。
- `from`：`entered_at`，否則 `received`／`filled`／`entered` 的 `at`，否則 undefined（一律 `unsure`）。
- 判斷時機：`reconcile`、`setHeaderQueue`、`setStages`，以及交出去滿 60 秒的計時器。
- `queued` → `sent` 加本機的 `queued` 標記；列離開後再判斷。
- `absent` → `failed` 加 `{ stage: 'failed', reason: 'not_delivered' }`；`stage-mark.ts` 對應新文字。仍留在判斷名單，晚到的項目會結清它。
- 同文字而仍由 daemon 追蹤、或較晚起點的 entry：項目時間要早於它的起點 2 秒以上。較晚的那則還沒有起點時，不拿時間在它送出之後的項目；判斷不了就 `unsure`。
- `useSendQueueDriver` 多收 `view`；`SessionPaneContent`、`WorkerDeckPane` 由 `hasMoreBefore`、`detached`、最早項目時間與佇列列數算出。沒給時一律不判 `absent`。
- 語系檔加 `deck.stage.not_delivered`（所有語系）。
- 測試：重啟後對話有它 → 結清；佇列有它 → 在佇列，離開後結清；都沒有滿 60 秒 → 沒有送到，按「再試一次」只送一次；涵蓋不到、停在舊段、佇列截斷 → 不下結論；同文字兩則，只有第二則送到 → 第一則不消失；沒有 `entered_at` 的舊 daemon → 現行為；標記後晚到的項目 → 結清；用真的 `TabContent` 切走再切回，狀態不掉。

`send-queue.ts` 現在 592 行，上限 800。

## 檢查
- 開發中只跑改到的測試，一律經 `pdx test`。
- P1a 的 PR 層：conversation 套件（含 `-race`，改到鎖內狀態）、`make lint`、`pdx test arch-guard`。
- P1b 的 PR 層：動到語系檔，跑 spa-full、`tsc -b --force`、lint、arch-guard。
- 改壞驗證：每條新規則各一條，一次一條，看斷言失敗。
- 兩張都走 codex R1 與 R2。不往真的 session 送字。
