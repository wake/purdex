# git 變更檢視第 4 期 plan：行內評論與送回

spec：`docs/specs/2026-12-21-git-change-review-spec.md` §5。codex 帶 spec 審過一輪（job `task-mxwx3dmh-5qbysn`，7 條），全部採納，已寫進各 task。測試照專案三層：開發中只跑改到的檔，PR 前跑 `spa-related` 與 `tsc`。每個 task 先寫失敗的測試，一個 commit。

## PR 切分

| PR | 內容 | Task |
|---|---|---|
| 4a | 資料：評論存放、重新定位、組字、送出流程（含 daemon 的對話核對）、worker 交接的檢查 | 1～4 |
| 4b | 介面：行首 `+`、輸入卡、檔案列的數字、送出按鈕 | 5～9 |

4a 除了 worker 交接檢查以外還沒有呼叫端，是刻意的切分：送出流程的規則（最多送一次）要能單獨審。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 送出 | `lib/conversations/deck-adapter.ts:adapterOf` → `port().submit` | reuse | 終端機與 worker 同一個介面；沒綁定就是不能送 | `deck-adapter.ts` 的 `DeckAdapter.port` |
| 結果是否可能已執行 | `lib/conversations/send.ts:mayHaveRun` | reuse | 同一個判斷 | `send.ts:33` |
| 結果的說明文字 | `lib/conversations/send.ts:outcomeMessage` | reuse | 輸入框已在用 | `SessionInput.tsx:212` |
| 送出前的整理與長度 | `lib/conversations/send-plan.ts:normalizePrompt`、`utf8Bytes`、`MAX_PROMPT_BYTES` | reuse | 與 daemon 同一套規則 | `send-plan.ts:5-30` |
| 持久化 | `stores/useSessionViewStore.ts` 的 persist＋merge 驗證＋`syncManager.register` | 照樣寫一個新 store | 資料不同 | `useSessionViewStore.ts:59-86` |
| 交接時有沒有寫入在進行 | `WorkerDeckPane.tsx` 的 `queueWrite` | extend | 多算一個來源，不改 `useWorkerHandoff` | `WorkerDeckPane.tsx:83-88` |
| 送出時核對對話 | `internal/module/conversation/typed_submit.go` 的 owner 查詢與 `owner_changed` | extend（選填欄位） | daemon 本來就在鎖內查 pane 現在的對話，App 端看不到背景分頁的 `/clear` | `typed_submit.go` 的 `resolveClaudeOwner`、`again.SessionID` |
| 寫入前重讀儲存 | `persist.rehydrate()`（`lib/host-reresolve.ts:REREAD` 的做法） | reuse | 兩個視窗各有一份記憶，整份覆寫會蓋掉對方 | `lib/storage/sync.ts` 檔頭的實測說明 |
| diff 裡的時機 | `components/git-review/FileDiff.tsx:TextDiff` 的 `onMount`／`onDidUpdateDiff` | extend | 量高度與還原位置都在這裡，zone 要排在它們之前 | `FileDiff.tsx:30-74` |
| 在 Monaco 裡畫 React 元件 | 無（搜尋 `changeViewZones`、`IContentWidget` 沒有結果） | new | | `rg -n "changeViewZones\|IContentWidget" spa/src` |

## Task 1：評論 store（4a）

`stores/useReviewCommentsStore.ts`，`STORAGE_KEYS.REVIEW_COMMENTS = 'purdex-review-comments'`（keys.ts 註明 device-local、不進 SOT、走 syncManager）。

```ts
interface ReviewComment {
  id: string; path: string; line: number; lineText: string
  body: string        // 存好的文字；'' = 還沒存過
  draft?: string      // 有值 = 卡片開著
  sentAt?: number
}
{ byConversation: Record<sessionId, { touchedAt: number; comments: ReviewComment[] }> }
```

- **鍵只用對話 id，不含主機**（改 spec §5.1）：對話 id 是全域唯一的 UUID；主機 id 會因重新解析而改寫，帶著它就得加進 `rewriteHostRefs`、刪除主機與復原三處。刪除主機不清評論：使用者打的字不該因復原而少掉，30 天清理會收。
- **`draft` 取代 `editing`**：Esc 要能回到上次存的內容。
- 動作：`open(sid, path, line, lineText)`（同一行已有開著的新卡就沿用）、`setDraft`、`save`（`normalizePrompt`；空白等於取消；內容有變才清 `sentAt`）、`cancel`（`body === ''` 就刪除）、`edit`、`remove`、`markSent(sid, ids, at)`、`unmarkSent(sid, ids, at)`（只清 `sentAt === at` 的）。沒有評論的對話整筆刪掉。
- **每個動作先 `rehydrate()` 再改**：localStorage 是同步的，讀、改、寫在同一個 tick 內完成。記憶體裡的舊內容不會蓋掉另一個視窗剛寫的 `sentAt` 或文字。兩個視窗在同一毫秒各寫一次仍可能互蓋，接受：要同一個人同時在兩個視窗操作同一個對話。
- 載入（merge）：逐筆驗證，壞的丟掉；`touchedAt` 超過 30 天的對話丟掉。跨視窗重讀走同一個 merge。

測試：上述每個動作；重新載入後草稿還在；壞資料與 30 天；`unmarkSent` 不動別次的 `sentAt`；兩個視窗交錯：A 標了 `sentAt` 之後（B 還沒收到通知）B 改另一則，兩邊的結果都在；反向亦然。

## Task 2：重新定位（4a）

`lib/git-review/comment-place.ts`：`placeComments(comments, modified: string): { at: Map<number, ReviewComment[]>; lost: ReviewComment[] }`。依 spec §5.2 的順序；距離相同取前面那一行；換行是 `\r?\n`；空白行（`lineText.trim() === ''`）只認原行號，因為到處都有相同的空白行。純函數。

測試：沒動、往下移、往上移、兩個候選取近的、等距、找不到、空白行、CRLF、行號超出檔案。

## Task 3：組字（4a）

`lib/git-review/review-message.ts`

- `WORDING`：spec §5.3 的四句放在同一個常數。這裡是送給 agent 的文字，不走 locale。
- `buildBatches(items: { id, path, line, lineText, body }[]): { text: string; ids: string[] }[]`，先依路徑、行號、建立順序排序。
- 引用取前 120 個字元，用 `Array.from` 切，不切壞 emoji。
- 上限用 `MAX_PROMPT_BYTES - 1`：daemon 會在結尾的反斜線後補一個空白（`typed_submit.go:51`）。
- 放得進一則就用單則格式。放不下才拆：依序裝，每則先扣掉該格式的固定文字，次序的位數以總評論數的位數計，保守估計，不會算完次序後又超過。
- `fits(item)`：這一則評論用「最後一則」的格式（固定文字最長）單獨成一則時放得進上限。卡片用它擋存檔。

測試：單則的完整文字與 spec 範例一字不差；拆成 2 則與 3 則的完整文字；剛好等於上限與多 1 byte；每一則都通過 `planSend` 且內容不變；評論不被切開；任何 `fits` 的評論組合都不會產生超過上限的訊息；中文與 emoji 的 byte 計算。

## Task 4：送出流程與交接檢查（4a）

`lib/git-review/send-review.ts`（模組狀態，不在元件裡：分頁切走時送出要繼續）

```ts
sendReview({ paneKey, hostId, sessionId, lineOf }): Promise<void>
useReviewSend(sessionId): { sending: boolean; note?: { outcome: SendOutcome } }
reviewWritesInFlight(paneKey): boolean ; subscribeReviewSend(fn)
```

- 同一個對話同時只有一個送出；重複呼叫直接返回。
- **只送給這個對話**，兩層：
  - daemon：`POST /api/sessions/{code}/submit` 加選填的 `expected_session_id`。有帶而且與查到的 owner 不同 → `409 refused / owner_changed`，什麼都沒送；鎖前與鎖後的查詢都核對。沒帶就跟現在一樣。`SendPort.submit` 加選填第三個參數 `{ sameSession?: true }`，`typedSendPort` 收到時帶上它的 `sessionId`。輸入框不帶，行為不變。
  - App：每一則送出前確認 `adapterOf(draftKey(...))` 仍是開始時那一個（換對話時 `retireStaleSessions` 會解除綁定），不是就停止。worker 靠這一層；worker 的分頁切走後 lease 不在，port 會回 `pane_closed`，剩下的留著未送出。
- **與輸入框的佇列**：開始前若同一個 pane 的佇列有 `undo` 或 `sending` 的訊息，按鈕停用，等它送完。反過來，分批送到一半時使用者又從輸入框送出訊息，不擋：那是使用者自己的動作，每一則仍然最多送一次。
- 開始時分好批。每一則送出前重讀 store：批裡有評論已被改、被刪、或已有 `sentAt`（另一個視窗送了）就停止，剩下的留著未送出。單則或第一則時停止等於什麼都沒送。
- 順序固定：`markSent` → `port.submit(text, newClientMsgId())` → 依結果處理。`submit` 丟出例外視為 `network`（可能送到）。
- `mayHaveRun(o)` → 保留 `sentAt`、記下 note、停止。`accepted`／`handed` → 繼續下一則。其他 → `unmarkSent`、記下 note、停止。
- `lineOf(comment)`：展開中的檔案用重新定位後的行號，其他檔案用存下的行號（改 spec §5.3）。不為了送出去讀每個檔案；引用的那一行讓 agent 在行號漂移時仍找得到。
- note 在下一次送出時清掉，只放記憶體。
- `WorkerDeckPane`：`queueWrite` 多算 `reviewWritesInFlight(paneId)`。以 pane 為鍵，跟 `retiringInFlight` 一樣，所以 session 換掉之後正在送的仍算在內。
- 送出後把 `sentAt` 蓋上，之後整批剩下的評論再按送出會重新編號。

測試（以可控制的假 port）：呼叫 `submit` 時 `sentAt` 已寫進 localStorage；每一種 `SendOutcome` 落在哪一類（逐一列出，新增種類時型別檢查會提醒）；第二則失敗時第一則仍是已送、第三則沒送；送出途中評論被改／刪／另一視窗已送；重複按；例外；終端機的元件卸載後仍送完；兩則之間換了 adapter 就停；`sameSession` 有帶到。Go：`expected_session_id` 相符、不符（沒有送出任何按鍵）、沒帶、鎖後才換對話。`SessionInput` 的請求內容不變。`WorkerDeckPane`：送出進行中退出與帶回都停用，結束後恢復。

## Task 5：能不能送，與送出按鈕（4b）

- `SessionPanelSplit` → `SessionRightPanel` → `ChangesPanel` 多傳 `capabilities`（`entry.doc.header` 的，與輸入框同一個來源），型別必填，讓兩個掛載點都不會漏。
- 控制列右側「送出 N 則」；N 為 0 不顯示。停用：adapter 沒綁定、`canSend(capabilities)` 為否、送出中、輸入框佇列有正在送的訊息。
- 結果用 `outcomeMessage` 顯示一行；「可能已送到」用同一套既有說法。

測試：終端機與 worker 各一個；不能送時停用；N 不含編輯中與已送出的。

## Task 6：評論卡（4b）

`components/git-review/CommentCard.tsx`：`draft` 有值時是 textarea，否則是文字加編輯、刪除兩個圖示鈕（有 aria-label）。Enter 存、Shift+Enter 換行、Esc 取消並停止往外傳（不能關掉面板）；`isComposing` 或 `keyCode 229` 一律不處理。放不進上限時顯示原因、不存。已送出的淡化。

測試：按鍵各一；組字中的 Enter 與 Esc；Esc 不關面板（並排與覆蓋）；超長。

## Task 7：diff 裡的評論（4b）

`components/git-review/useDiffComments.ts`，由 `TextDiff.onMount` 接上。

- 每個有評論的行一個 view zone（同一行的多張卡放同一個），內容用 `createPortal`；zone 高度跟著內容的 `ResizeObserver`。`showInHiddenAreas: true`：摺起來的行上的評論也看得到。
- `+`：滑到修改側的某行，在行首顯示裝飾；點行首開卡。鍵盤：`addAction`「加評論」，右鍵選單與指令都找得到，對象是游標所在行。
- **順序由 `TextDiff` 的 `onDidUpdateDiff` 一處決定**，hook 不自己註冊這個事件：算出評論位置 → 放 zone 並以 `flushSync` 畫出卡片、量到真的高度 → 量整體高度 → 還原位置。之後卡片高度變動（打字換行、開卡）只調整那個 zone 與整體高度，不還原位置。
- 換內容時先記位置（既有的 `keepPlace`），diff 出來後走同一個順序。關閉時先記位置、移除 zone，再清 model。
- 刪除的檔案沒有修改側的行可留，不提供 `+`。

jsdom 測不到版面：以假 editor 測 zone 的增減與行號，以及事件順序（zone → 量測 → 還原，一次到位），版面用隱藏的 Electron 視窗驗（Task 9）。

## Task 8：列表（4b）

- 檔案列尾：未送出的評論數，有才顯示。
- 展開的檔案裡找不到位置的評論：列在 diff 上方，標原行號。非文字檔也走這裡。
- 清單裡沒有的檔案：清單尾端以檔名加評論卡列出，可編輯、刪除、送出。清單被截斷（`truncated`）時也一樣，不說檔案不見了。
- 還沒讀到狀態或讀取失敗時，評論仍然列得出來，不因 git 出錯而看不到。

測試：數字不含編輯中與已送出的；找不到位置、非文字檔、清單外、`truncated`、還沒載入、讀取失敗，各一個「評論仍看得到而且能刪除」；同一則不會同時出現在兩個地方。

Task 5～8 新增的文字都加進 `en.json` 與 `zh-TW.json`，並跑 locale 的完整性測試。

## Task 9：回歸與實測（4b）

- 真的 `TabContent`：打到一半的評論，切走再切回仍在、卡片仍開著。
- 隱藏的 Electron 視窗，假資料：點 `+` 開卡、輸入、存檔、摺疊行上的評論、上下對照模式。用數字斷言：開卡與換行後整體高度跟著變而且不超過面板；更新內容後可見的行不變；切走再切回後面板捲動與編輯器位置都回來；評論卡在它的那一行下方。讀取編輯器的未捕捉錯誤。寬、窄各一張截圖。
- spec 更新：§5.1 的鍵與 `draft`、§5.3 的行號規則。

## 不做

- 評論多行範圍、在原始側（左邊）留評論：spec 沒有要求。
- 跨裝置同步評論：spec 定為這台裝置。
- 打字的節流：每次按鍵寫一次 store，資料很小；若實測會卡再加。
