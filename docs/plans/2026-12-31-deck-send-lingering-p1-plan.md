# Deck 送出滯留 P1 計畫

規格：`docs/specs/2026-12-31-deck-send-lingering-spec.md`。三張 PR：P1a（daemon）→ P1b → P1c（SPA），前一張合併後才做下一張。每個 commit 先寫會紅的測試。

2026-12-31 codex 審查一輪（14 條）後改寫：餘裕縮小、`queued` 改用長期限、重連送整份階段、SPA 拆兩張、同文字的配對重寫。

## P1a　daemon（`internal/module/conversation`）

### A1　已讀的下限用按 Enter 的時間
- `stageRow` 加 `enterAt time.Time`；加 `noteEnter(sid, id, attempt, at)`，只有持有 attempt 的請求能寫，同時設 `textFrom`；傳零值是清掉 `enterAt`。
- `advanceLocked`：進 `entered` 時 `enterAt` 有值就不覆寫 `textFrom`；沒有才照舊。
- 呼叫點：`typed_fill.go` 在 `MarkEntering` 成功後、送 Enter 前；`typed_keys.go` 在送 Enter 前。兩處 `guardReason` 判定 Enter 沒送出時都清掉（keys 的回答仍是 `text_left_in_terminal`）。
- 加 `floor(r)`：有 `enterAt` 是 `textFrom − 500 ms`，沒有是 `textFrom − stageItemBefore`。`observe` 第 2、3 步、`windowFromOf`、`readIdleLocked` 都用它。拿掉 `stageItemQueueSkew`；`stageNoStampSlack` 改名表達新用途。
- `TestStages_QueuedIdIsReadOnlyByItemsWithinTheSkewOfTheRow` 依新規則改寫；其他既有測試應不必改，要改先說明原因。
- 新測試：項目比佇列列早 9 秒、在 Enter 之後 → `read`；項目早於 Enter 超過 500 ms → 不認；回答比 Enter 晚 5 秒、項目在 Enter 後 1 秒 → `read`；失去 attempt 的請求寫不進；A 的項目在 0 秒沒人認領、B 在 1 秒按 Enter → B 不拿 A 的；兩則同文字各拿各的；兩則同文字只有一個項目 → 只有一則 `read`；從 HTTP 路由走一次，fill 與 keys 都有記，keys 的 Enter 被擋下時沒有留下。

### A2　還在佇列的訊息不過期
- 加 `stageQueuedTTL = 24 * time.Hour`，`sweepLocked` 對 `queued` 的文字與整列都用它。漏列狀態（`lossySince`）的 30 分鐘不變。
- `evictTextsLocked` 先丟不在 `queued` 的，都沒有才丟 `queued` 的。
- 新測試：排隊 45 分鐘與 3 小時後項目出現 → `read`；超過 24 小時 → 忘記；`entered` 照舊 30 分鐘與 1 小時；總量超過上限時 `queued` 的文字最後才丟。

### A3　三個欄位
- `stageJSON` 加 `entered_at`、`queue_at`、`item_id`（皆 omitempty）。`stageRow` 另存 `queueAt`、`itemID`，終態保留（`claim` 進終態會清掉，不能從它取）。
- `item_id` 由 `observe` 第 2 步與 `readIdleLocked` 在 `advanceLocked` 之前設定。
- 新測試：各階段的 JSON；`read` 仍帶 `queue_at`；快照與 frame 一致；`item_id` 等於對話 frame 裡的 id（經真的 feed）。

### A4　重連送整份階段、佇列漏列
- `ws.go` 的 `sendFirst`：增量那條路在 `conversation.changes` 之後送 `conversation.stages`，內容 `{ full: true, stages: [...] }`，空的也送。順序同 `sendSnapshot`：先取 `seqOf`，再 `snapshot`，送出後設 `stagesSeq`。唯讀 provider 不送。
- `headerJSON` 加 `queue_cut`（omitempty）；值取自 `convfeed.Header.QueueCut`（到上限，或曾經擠掉列、曾有讀不到的超大行，直到佇列確定清空）；`observeStages` 的 `lossy` 仍只看列數，帳本自己記憶漏列並有 30 分鐘期限。
- 新測試：重連時帳本已刪掉的 id 不在整份裡；空帳本送空的整份；整份之後的變化仍會送、不重複；快照那條路不另送；佇列 50 列（含隱藏的）→ `queue_cut`，49 列沒有。

`stages.go` 現在 665 行，上限 800。

## P1b　SPA：計時、認領、結清（`spa/src/lib/conversations`）

分兩張 PR（合在一起超過 800 行）：B1～B3 一張，合併後 B4 一張。

### B1　型別
- `types.ts` 的 `Stage`、`send-queue.ts` 的 `StageMark` 加三個選填欄位；`setStages` 的「相同」判斷納入它們。

### B2　計時器與一次只送一則
- `seenDeadline(e)`：不是 `sent`、沒有 `handedAt`、已認領到列、或階段是 `queued`／`read` → 無；`received`／`filled`／`entered` → `handedAt + 60 s`；其他 → `handedAt + 10 s`。`staleHanded` 用同一個函式。
- `emit` 依它排、重排、取消計時器（記住排定的時間，不同才重排），`settle` 不再自己排。
- 恢復：`maybe` 的 entry 若階段是 `queued`／`read`，或 `entered` 且未到期 → `sent`，清 `outcome`，補 `mode`（階段的，沒有就 `fill`），`handedAt` 沒有才設為現在。在 `setStages` 的「相同就跳過」之前做，`settle` 進 `maybe` 時也做。
- `pump`：有任何 `sending` 就不送。
- 測試：`queued` 過 10 分鐘仍是 `sent`；`entered` 59 秒是 `sent`、60 秒是 `maybe`，之後同一個階段再來不會跳回去；`maybe` 後收到 `queued` 回到 `sent` 且沒有「再送一次」；階段先到、HTTP 後來回 `unknown` → `sent`；只有階段、沒有 `handed`，恢復後 60 秒仍會到期；`superseded` 不復活；有一則在送時按「再送一次」，同時只有一個請求。

### B3　用 `queue_at` 認領
- `claimRows` 的順序：`spent` 先占用列 → 既有認領 → 有 `queue_at` 的 entry（`sending`、`sent`）認領 `at` 相同的列 → 其他。現在 `spent` 不占用列，要補。
- 同一則自己的 `queue_at` 與 `claimAt` 不同 → 保留既有認領之前先放掉，連 `claimAt`、`claimText` 一起清。
- 收回快照（`take-back-machine.ts` 的 `snapshotOf`）：按下時算兩份，答案回來先比寬的（`read` 以外都算），再比窄的（只算沒有階段或 `queued` 的），用對得上的那份移除與隱藏。
- 同一時間有多列時取文字相同的（列會截到 2,000 字，比對前先截）；只有一列時也要文字相符，不符就不認領。
- entry 記住認領到的列的文字；`coveredOf` 與 `leave` 用它。`leave` 時沒有認領但有 `queue_at`，也記進 `spent`。
- 測試：兩端時鐘差 10 秒仍只有一個氣泡；`sending` 時也只有一個；截斷的長訊息也只有一個；同時間別人的列不被蓋掉；既有認領不被同時間的另一則搶走；只看到 `read`、header 仍列著那一列 → 列不露出，header 移除後 `spent` 清空。

### B4　已讀就結清
- `reconcile`：`client_msg_id` 配對之後，`read` 且 `item_id` 在這次的項目裡、沒被認領 → 移除並認領。driver 的訂閱會在 `setStages` 之後再跑一次 `reconcile`，不另存項目集合。
- `read` 帶 `item_id` 的離開時一律記下（與已確認的 `claimed` 分開存），項目沒載入也記：擋 `item_id` 與文字的配對，不擋 `client_msg_id` 的配對。
- `leave`：階段有 `queue_at` 就用它記進 `spent`，沒有才用既有的認領（driver 的訂閱順序會變，結清可能早於 header 校正）。
- driver 驅動佇列的四個 effect 改成 `useLayoutEffect`，順序是：模式 → 階段 → 佇列列 → 對話項目。同一批到達時，先知道 `queue_at` 與 `item_id`，再校正認領，最後才結清。
- 沒有 `item_id`、項目未載入、已屬於別則：維持 5 秒。
- 測試（經 `useSendQueueDriver`）：階段先到、項目先到都不等 5 秒；未載入時 5 秒後移除，之後載入的項目不會給另一則同文字的；項目已被別則認領 → 走 5 秒；`sending` 中被結清不會卡住下一則。

## P1c　SPA：帳本消失後收斂

### C1　整份階段與欄位
先單獨出一張小 PR（841），C2、C3 另一張（842）。
- `applyStages` 收到 `full: true` 而且 `stages` 是陣列時整批取代，空陣列也是；其餘照增量合併。header 型別的 `queue_cut` 在 C2 加。
- 階段消失時，已經是 `failed` 的一則而且手上的階段也是 `failed` 的，保留原因，不改成「不確定」。其他狀態照舊。
- 測試：整份取代後消失的 id 不在；增量照舊合併。

### C2　判斷（新檔 `send-queue-lost.ts`，純函式）
- `coveredFrom(turns, hasMoreBefore, detached)`：從最新的回合往回走，回傳「這個時間之後都完整載入」的時間。停在舊段 → 無限大。遇到有 `omitted_items` 的回合就停，值是該回合第一個不是 `user` 的項目的時間（`user` 項目的時間可能早於它的位置），沒有就無限大。走完而 `hasMoreBefore` → 第一個回合的 `started_at`；否則負無限大。
- `judgeLost(lost, tracked, evidence, now)`：對每一則 lost 回 `read`（帶項目 id）、`queued`（帶列）、`absent`、`unsure`，規則照規格 P1c。`tracked` 是同文字、daemon 仍在追蹤且還沒 `read` 的；同文字的不只一則時，全部依序配得到才結清，否則全部 `unsure`；有一則沒有 `entered_at` 而又找得到項目，也是全部 `unsure`。
- `evidence`：`{ items, shownRows, rawRows, queueCut, stages, live, coveredFrom }`。
- 測試以表格寫：規格列的每個條件各一列；兩則 lost 只有第二則的項目 → 第一則不結清；兩則兩個項目都在後面 → 一對一；兩則一個項目 → 都不確定；閒置但原始 header 有列；`queue_cut`；回合內省略；`hasMoreBefore` 但已涵蓋；截斷的長訊息兩則共用前綴；已有主人的項目。

### C3　接進佇列與畫面

- `ConversationDoc` 加 `stagesKnown`（仿 `approvalsKnown`）：斷線、重新連線時設為 false，目前這條 WebSocket 的快照或有效的 `full` 才設為 true，HTTP 的快照不設。`live` 要加上它。
- `lost` 記下發現遺失的時間，以及看過它在佇列裡沒有。
- entry 加 `lost?: { from: number }`，階段消失而當時帶 `entered_at` 時設；daemon 又報階段時清掉。沒有 `entered_at` 照現在的行為。
- 交出去的時間用 `handedAt`，沒有就用 `startedAt`（HTTP 回應遺失時）；`sending` 的不判斷。
- `tracked` 包含 `superseded` 的。先跑 `reconcile` 再判斷。已被別則認領的列不傳進去。
- 有 `lost` 的一則，`setStages` 不再把它改回 `ledger_lost`，否則每次更新都會蓋掉結論。
- `SendQueue.setEvidence(ev | null)`：存下並判斷。判斷的時機只有這裡、`settle` 之後、以及 lost 滿 60 秒的計時器（自己一個，不併進 B2：B2 只排每則訊息自己的期限）。`live` 為假或沒有證據就不判斷。從不能判斷（沒有證據或 `live` 為假）變成能判斷時，還沒下結論的重新起算 60 秒。
- `queued` → `sent` 加本機的 `queued` 標記；`absent` → `failed` 加 `{ stage: 'failed', reason: 'not_delivered' }`；`read` → 移除並認領項目。`lost` 都保留，讓後來的證據再判斷。
- `useSendQueueDriver` 加一個選填參數（原始 header、`coveredFrom`、連線是否即時），放在三個既有 effect **之後**的一個 effect 裡送 `setEvidence`，卸載時送 `null`。`SessionPaneContent` 傳；`WorkerDeckPane` 沒有階段，不傳。
- `stage-mark.ts` 對應 `not_delivered`；語系檔加 `deck.stage.not_delivered`（所有語系）。
- 測試：重啟後對話有它 → 結清；佇列有它 → 在佇列，離開後結清；都沒有滿 60 秒 → 沒有送到，按「再試一次」只送一次；斷線跨過 60 秒 → 不下結論，重連後才判斷；重連的整份階段少了它 → 結清；標記後晚到的項目 → 結清；沒有 `entered_at` → 現行為；用真的 `TabContent` 切走再切回，狀態不掉。

### C4　離開的訊息與睡眠（#4540 之後的小 PR，含 #4543）

- 新檔 `send-queue-departed.ts`：以對話（`draftKey('', host, session)`，即佇列 key 去掉窗格）為單位的登記處，存在模組層，活得比單一佇列久。內容：離開而沒有結果的 entry、有主的項目 id、離開時還列著的佇列列。
- 記入的時機：`dismiss`、`releaseSendQueues`、`retireSendQueues`。後兩個連佇列的 `claimed`、`reserved`、`spent` 一起記。不記：還在 `undo` 的、被拒絕的（`failed` 而沒有 `lost`）、等著重試的 busy、已經 `read` 的（它的項目記為有主）。
- 結清：`judge` 時用同一份證據看，階段是 `read`（有 `item_id` 就記為有主）或有項目的 `client_msg_id` 是它的任一個 id，就移除。
- `judge` 把登記處的 entry 併進 `others`，有主的項目併進 `owned`，列併進 `spent`。離開的 entry 若自己認領了一列，配其他列時不算（和 `onRow` 同一條）。
- 窗格全關也不刪，記到頁面關掉為止；重開窗格後由階段或項目 id 結清。
- 離開的 entry 在 live 的證據下用 `ev.stages` 更新（最新一個有階段的 id）：階段、起點、列認領一起換，daemon 又提到它就清掉 `lost`，和 `setStages` 對還在清單上的一樣。
- 確定沒有送出就移除：離開後才回來的送出結果，照 `settle` 的分類（`accepted`、`handed` 不是拒絕；busy 而還會重試的不會再送，也算沒送出）；目前那個 id 的 `failed`。階段 `recalled` 不移除：daemon 的 `recallAll` 標得比實際收回的多。舊 id 的 `failed/busy` 不能移除已換新 id、還在途的那則。
- `resend` 時舊則若是被拒絕的（`failed` 而沒有 `lost`），記下它沒有送出；配對與登記都不算它。
- 到期而沒有標成「沒有送到」、也沒看過它在佇列裡的，`lost.at` 設成現在，再排一次。不觸發重畫。
- 睡眠：`judge` 記下預定到期的時間；再進 `judge` 時若現在比它晚超過 5 秒，還沒下結論的 `lost.at` 設成現在，這次不下結論。放在 `judge` 開頭而不只在計時器裡，因為醒來後先到的可能是一般更新。視窗在背景時計時器會被延後，也走這條，只是晚一點標。
- 測試（真的 SendQueue，情境經 store 與 driver）：兩則同文字、一個項目，移除一則 → 另一則仍是「不確定」；兩個窗格，認領過項目的那個關掉、換到別的對話 → 另一個不結清；daemon 後來說離開的那則已讀 → 另一則照自己的證據判斷；窗格全關後重開，舊訊息的項目晚到 → 不結清新的一則；離開後才被拒絕 → 不再擋別則；被收回 → 照擋；409 的本文讀不到 → 當成可能送出；離開後才有起點與佇列列 → 用新的；到期時 `queue_cut` 擋住、睡眠、醒來先解除 `queue_cut` → 不標；到期晚 10 分鐘 → 不標，滿 60 秒才標；`keepAliveCount: 1` 的隱藏分頁時間照算、斷線重算；其他窗格的 `spent` 與 `reserved` 各一例。

`send-queue.ts` 現在 592 行，上限 800；B2～B4 後若超過 750，把認領那一塊整塊搬出去。

## 檢查
- 開發中只跑改到的測試，一律經 `pdx test`。
- P1a 的 PR 層：conversation 套件（含 `-race`，改到鎖內狀態）、`make lint`、`pdx test arch-guard`。
- P1b 的 PR 層：`npx vitest related --run <改到的檔>`、`tsc`、lint、arch-guard。
- P1c 的 PR 層：動到語系檔，跑 spa-full、`tsc -b --force`、lint、arch-guard。
- 改壞驗證：每條新規則各一條，一次一條，看斷言失敗。
- 三張都走 codex R1 與 R2。不往真的 session 送字。
