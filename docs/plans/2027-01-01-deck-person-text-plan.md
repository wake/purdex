# Deck 不清掉、不弄錯使用者的字：計畫

規格：`docs/specs/2027-01-01-deck-person-text-spec.md`。兩張 PR，互不依賴。每個 commit 先寫會紅的測試；重現不出來就停下回報。

共同：原文不進 log、錯誤訊息、測試回報或 issue。改壞只在假的輸入框／假的送鍵下跑，一次一條。不對真的 session 或 tmux 下指令。

## PR 1　外掛（#4561，約 60 行）

- `events.js` `pqFill`：`f.text !== job.text` 時，`f.text` 是非空字串 → `pqOut('dropped', 'input_not_empty', composerText(f.text))`；否則 `pqOut('dropped', 'fill_mismatch')`。都不呼叫 `clearIfOurs`。
- `internal/promptq/queue.go` 的註解、`docs/specs/2026-10-11-keystroke-submit-spec.md` 的步驟 5 補一句。
- 先紅：讀回「我們的字＋別人打的」→ 輸入框原樣、只有一次 fill、回 `input_not_empty` 附原文。另測：很長的被截斷並標記；空的回 `fill_mismatch`；原文不在 log。
- 一條 Go 測試從 `/submit` 走到回答：mod 在 fill 之後回 `input_not_empty` 附字 → 409、`input` 有原文、沒有送出任何鍵、階段 `failed`。已有同樣的就指出，不重寫。
- 既有測試要改（原文 → 新文）：
  - 「a fill whose returned text differs is cleaned up … dropped fill_mismatch」：清空、兩次 fill → 原樣、一次 fill、`input_not_empty`。
  - 「a fill clean-up whose clearing the engine refuses／leaves text is reported unknown」：改用 `fill_error` 那一支測同一件事（清除沒成功要回 `unknown`）。
  - 「a fill_mismatch whose clean-up fails reports unknown」：刪，不再有清除；`fill_error` 已有對應的一條。
- PR 層：`go test ./cmd/pdx/...`、`./internal/promptq`、`./internal/module/conversation`、mod 測試檔、`make lint`、arch-guard。PR 註明「部署時要帶 --mod 並跑 pdx setup」。

## PR 2　daemon＋App（#4523、#4553，約 450 行）

### C1　daemon
- 新檔 `stages_recall.go`（`stages.go` 751／800）：`nameRows(sid, queue) []recalledRow`（唯讀）與 `recallIDs(sid, ids, now)`；`recallAll` 搬過來並刪掉。
- `typed_recall.go`：`queuedOf` 之後先 `observe` 再 `nameRows`，用**同一份**列；`done` 成功時標指名的 id。`typed_sendnow.go` 共用 `queuedOf`，行為不變。
- `typed_answers.go`：`Recalled []recalledRow json:"recalled,omitzero"`：nil 不出現、空的與非空的都出現。
- 先紅：
  - #4553 的步驟：A 的列已離開、帳本仍 `queued`，收回只拿回 C → A 不是 `recalled`，之後由它的項目結成 `read`；同文字的 B 不被 A 的項目結掉。
  - 終端機的列沒有 id；同文字兩列各一個 id、不重複；剛進佇列、還沒比對過的 id 也指得出來。
  - 帳本是空的（重啟後）→ 有列、沒有 id。重播得到同一份；拒絕與不確定不標任何 id、沒有欄位。
- 既有測試要改：`TestStages_RecallTakesBackEveryQueuedIdOnly` 改成只標指名的。
- 動到帳本的鎖：`internal/module/conversation` 加跑 `-race`。

### C2　App
- `send.ts`：`back` 加 `recalled?: {at, client_msg_id?}[]`；格式不對（不是陣列、`at` 不是數字）當作沒有，走舊路。
- `take-back-machine.ts`：純函式 `namedToDismiss(recalled, entries)`；`take-back.ts` 分兩路，舊路標 COMPAT。不動 `SessionInput.tsx` 與 `useConversationStore.ts`；`send-queue.ts` 不加行。
- 先紅：
  - `a`、`b` 兩則對終端機的 `a⏎b` → 兩則都留著、字回到草稿。
  - 同文字、daemon 沒指名 → 留著；指名重試後的新 id → 移除那一則。
  - 帳本重啟後沒有 id → 靠認領的列移除；帳本說 `entered` 的不因認領被移除。
  - 空的 `recalled` → 什麼都不移除；列仍隱藏。
  - 沒有欄位 → 既有測試全部照舊，期望不改。
  - 切走分頁再回來才收到回答，結果相同（既有的切換測試補一條帶 `recalled` 的）。
- PR 層：改到的 Go 套件、`spa-related`、tsc、arch-guard、lint。

## 驗收
自動測試。要不要在測試 session 上真的收回一次（App 一則、終端機一則），實作完再問 lead。
