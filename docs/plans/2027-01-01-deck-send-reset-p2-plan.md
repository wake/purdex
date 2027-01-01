# Deck 送不進去時的原因與重置 P2 計畫

規格：`docs/specs/2026-12-31-deck-send-lingering-spec.md` 的「P2」。三張 PR：P2a-1（daemon）→ P2a-2（daemon＋mod）→ P2b（SPA），前一張合併後才做下一張。每個 commit 先寫會紅的測試。強制送出是 P3，不在這裡。

2027-01-01 codex 審查一輪（7 條）後改寫：重置只走 mod、畫面顯示完整原文、清不掉時首次回答與重播一致、附件原因在 promptq 就分好、mod 的錯誤只記固定代碼。

## 共同規則

- **輸入框的字**只出現在給 App 的那一則 HTTP 回答。不進 log、錯誤訊息、階段帳本與它的 WS frame、agent 事件、任何資料庫；App 只放記憶體。daemon、mod、App 各有一條測試，用一段獨特的合成字查 log 與落地內容。
- **動窗格的指令**：目標窗格一律是伺服端從 session 解出來的 `owner.TmuxPaneID`，請求沒有窗格欄位。tmux 那一端再用一個 `if-shell` 同時核對世代與窗格所屬 session，獨立於輸入框的比對。
- 「清不清、清哪一個」的改壞法只在假的 executor／假的輸入框下跑，一次一條。真 tmux 測試只用 `-L` 專用標籤。
- 不往真的 Claude Code 打字；需要時先問 lead。

## P2a-1　daemon：送前查捲動、重播原因（約 350 行）

### A1　填字之前查捲動
- `internal/tmux/send_keys_mode.go`：把條件（世代、session、`pane_in_mode`）與拒絕回報抽成共用，加 `CheckPaneReady(ctx, sessionID, expectedInstance, paneID) error`。它只讀，所以有期限：請求的 context 加 2 秒上限，逾時回 `tmux_unavailable` 並放開兩把鎖。送鍵的那個不加期限（逾時會變成結果不明）。條件與 `SendKeysIfInstanceAndMode` 相同，但不送任何鍵；錯誤也相同（`ErrGenerationMismatch`／`ErrPaneMismatch`／`ErrPaneBusy`）。
- 不加進 `tmux.Executor` 介面（`fake_executor.go` 已在行數上限），只加進 `typed_deps.go` 的 `PaneKeySender`。
- `handleSessionSubmit`：鎖內，燈號 `waiting` 檢查之後、分 fill／keys 之前呼叫。被條件擋下回原本的 reason；tmux 呼叫失敗回 409 `tmux_unavailable`（什麼都還沒打，不放行）。
- 按 Enter 時的條件式檢查不動。
- 測試：捲動時回 `pane_busy`，mod 沒收到 fill、沒有送出任何鍵；`waiting` 與捲動同時成立時回 `waiting`；世代不同、窗格換 session；tmux 失敗；檢查之後才進捲動 → Enter 仍被擋並清掉；keys 模式同樣先查；真 tmux（`-L`）下 copy-mode 前後各一次，而且沒有字進窗格。

### A2　同一 id 重送時回原本的原因
- `cleanup(td, id, reason)` → `ClearFilled(ctx, id, reason)` → `MarkCleared(id, reason)`，把 `pane_busy`／`waiting`／`stale`／`light_unavailable`／`generation`／`pane_mismatch`／`conflict` 記到那一列。沒有原因的呼叫（結果不明後的清理、`spawnFinaliser`）傳空字串，重播照舊回 `cleared`。
- **清不掉時**：`cleanup` 回傳有沒有清乾淨。兩次都失敗，代表我們的字可能還在輸入框，首次 HTTP 回答改成 `text_left_in_terminal`（現在回的是 `pane_busy` 之類），重播遇到 `cleanup_gave_up` 的列也回 `text_left_in_terminal`，階段跟著首次回答。App 已經把這個原因當「可能已送出」，不會給直接重送。
  - 只有 mod 回報清掉，或那一列已經是 `cleared`（原因不是 `cleanup_gave_up`）才算清乾淨。列被清掃掉（tmux 卡住超過 10 分鐘）時首次回 `text_left_in_terminal`、重播回 `unknown`，兩者 App 都當「可能已送出」。
  - 這種訊息的階段是 `unknown`，之後從終端機送出時可以認領項目；從沒記過 Enter 時間的，只認填字之後的項目，不留餘裕。已經記過 Enter 的下限不動。
- 測試：每個原因重播一次，帳本列與 tombstone 都要對；清不掉時首次回答、階段、帳本列重播、tombstone 重播四處一致。既有測試 `typed_submit_test.go` 固定「首次 `pane_busy`、列 `cleanup_gave_up`」的那條依新規則改寫。

### A3　規格補句（文件）
- P1c「代價」補上：其實已送到、但 App 沒看到 `read` 的離開訊息也會一直留著（#4556 第 1 點）。

## P2a-2　daemon＋mod：帶回輸入框的字、重置（約 600 行；外掛有改）

### B1　mod：被擋時帶回現有的字、相同才換
- `workbook.js`：加純函式 `composerText(text)`，回 `{ text }` 或 `{ text, truncated: true }`（上限 `MAX_TYPED_TEXT_BYTES`）；`parsePromptJob` 的 `fill` 多讀選填的 `expect`（字串、不超過上限；不合格就整個 job 不收）。
- `events.js`：`pqRead` 改用 `composerText`；`pqFill` 的條件改成「不是空的，而且不等於 `job.expect`」才回 `input_not_empty`，並帶 `composerText(cur.text)`。`$` 不能跨模組傳（M-U1-2），所以這兩個函式留在原檔；改完淨增 0 行，不需要搬移。
- 測試（`events.test.ts`、`workbook` 的既有測試檔）：沒有 `expect` 時不清並帶回原字；相同才換；差一個空白就不換並帶回新的字；讀到之後 fill 被對話框拒絕 → `dialog_open`，原字不動；超過上限有 `truncated`；log 沒有那段字。
- **清掉要真的清掉**：`pqClearIf` 與 `clearIfOurs` 現在不看 `prompt.fill` 的回答，對話框擋住時也回報清掉了。改成 `isFilled` 是 true 而且回傳文字是空的才算：`pqClearIf` 否則回 dropped 與拒絕原因，`clearIfOurs` 否則回 `failed`。測試：清除被對話框拒絕 → 首次回答是 `text_left_in_terminal`，不是 `waiting`。已經在跑的 session 要重啟才會換成新 mod。
- 輸入框工作（`pq*`）與 `pqLoop` 外層的錯誤紀錄改成只記固定代碼與 `err.name`，不記 `String(err)`：bridge 的例外可能帶著請求內容。測試注入訊息裡含那段字的例外（讀、填、回報三處），log 不得出現。

### B2　promptq
- `Job` 加 `Expect *string`（`json:"expect,omitempty"`）；`SubmitFill` 多收 `expect`。`Result()` 的 dropped 分支對 `KindFill` 保留 `Text`／`Truncated`；上限與 read 相同。
- 附件判斷（見 B3）在 `Result()` 存進列之前做完，首次回答、`Lookup`、tombstone 才會是同一個原因。
- 列進終態時清掉 `Job.Expect`；`Lookup` 與 tombstone 不含 `Text`，只有當次等待的請求拿得到。重播不帶輸入框的字（那是當時的內容，可能已經變了）。
- 既有的 `expect` 為空時行為完全照舊。

### B3　submit 路由
- 請求加 `expected_input string`。重置時 `expected_session_id` 必填，否則 400 `bad_expected_session_id`；`expected_input` 用在一般送出，或超過 16 KB 回 400 `bad_reset`。確認 `decodeBodyErr` 的上限容得下兩段各 16 KB、全部被 JSON 跳脫的字。
- 回答加 `input`、`input_truncated`，只在 `input_not_empty`／`input_has_attachment` 時有。
- **含圖片或貼上內容**：`promptq` 的一個函式判斷，字裡有 `[Image #N`、`[Pasted text #N`、`[...Truncated text #N` 就回獨立的原因 `input_has_attachment`。`reset` 帶來的 `expected_input` 含這些字也回同一原因，不送 job、不退出捲動。判斷只在 daemon 這一處，使用者若決定開放，只改這裡，不必動 mod。使用者自己打了同樣的字會被當成附件，偏保守。
- **階段帳本**：`stageWriter` 只留回答的前 4 KB，長的 `input` 會讓 JSON 解不開而漏記階段，也會把字留在裡面。`writeTyped` 遇到 `stageWriter` 時，給它的那一份先拿掉 `input`。
- 流程（都在既有的鎖內，`waiting` 檢查之後）：
  1. `reset` 而這個對話沒有 mod 在線 → 409 `no_owner_yet`，不取消捲動、不打字。之後一律走 fill，不退回 keys。
  2. `CheckPaneReady`；回 `ErrPaneBusy` 而且 `reset` → `CancelPaneMode`，再查一次；還在 mode 就回 `pane_busy`。
  3. fill 帶 `expect`（`reset` 而且 `expected_input` 不是空的才帶）。沒顯示過的字因此不會被清。
  4. `enter` 照舊，仍重查燈號。
- 重置不走 keys 模式：它看不到輸入框，會把這則接在使用者沒看過的草稿後面一起送出。
- `CancelPaneMode(sessionID, expectedInstance, paneID)`：同一個 `if-shell` 核對世代、session，而且 `#{pane_mode}` 是 `copy-mode` 或 `view-mode` 才 `send-keys -X cancel`；其他 mode（選單類）不動。
- 能力：`sessions.submit_reset.v1`，宣告在 conversation 模組可用的那一段。
- 接受的代價：清掉之後、按 Enter 之前出現對話框或使用者又捲動，會停下並清掉這則；使用者原本的字已經沒了（按下前畫面完整顯示過）。鎖內查完 owner 到取消捲動之間使用者剛好 `/clear`，新對話的捲動會被退出一次，但 mod 會核對對話編號，不會清它的輸入框。tmux 與 mod 之間做不到原子。讀與換之間不是原子的，沿用 `2026-10-11-keystroke-submit-spec.md` 已接受的風險。
- 舊 mod 忽略 `expect`，回 `input_not_empty` 而沒有字：不會誤清，App 沒有字就不給重置。
- **重置是獨立路徑** `POST /api/sessions/{code}/submit-reset`，由路徑決定是不是重置，不看 body；一般的 `/submit` 收到 `expected_input` 回 400 `bad_reset`。原因：App 的能力快取最多 60 秒，期間 daemon 若退回舊版，舊版會忽略 `reset` 欄位，外掛又剛好離線超過 10 秒時，會把這則盲打在沒看過的草稿後面一起送出。舊 daemon 對不認得的路徑回 404（裝置憑證是 403），App 兩者都當成沒有執行，不可改送 `/submit`。
- **按下重置就做完**：重置的填字不隨 HTTP 中斷取消（佇列自己的等待與交付期限仍在）。否則草稿被換掉之後，收尾只會清掉我們的字，草稿沒了、訊息也沒送。結果由階段與同一 id 的重送得知。一般送出照舊。
- **對話再核對一次**：mod 讀完輸入框、填字之前，同步核對沒有正在切換、目前的對話仍是這個工作的；不是就回 `session_changed`，不帶字。
- **帳本不留字**：輸入框的字不寫進帳本列，只暫放到原本等待的請求取走為止，取一次就清；那個請求已經離開就不放。
- 接受：取消捲動前會再確認一次 mod 在線，但之後才離線、或 2 秒用完時，捲動位置已經回不來，同一 id 再送也可能再退出一次。這不清字、不送出。
- 測試：上面每一條；`reset` 沒帶對話編號；顯示草稿後 mod 離線並超過 keys 的門檻 → 沒有取消捲動、打字或 Enter；檢查後又進捲動、fill 後換對話；附件原因的首次回答、列與 tombstone 一致；`/clear` 換了對話 → `owner_changed`，不取消捲動、不送 job；捲動＋有字 → 退出、帶回字、不清，第二次帶同一段字才清並送出；16 KB 的 `input` 仍記到階段 `failed` 而且帳本與 frame 沒有那段字；log 沒有；`/send-now` 與 `/recall` 的既有測試不改就過。

## P2b　SPA：白話原因與按鈕（約 600 行）

### C1　資料
- `send.ts`：refused 的 outcome 加 `input`、`inputTruncated`；重置送到 `/submit-reset`，帶 `expected_input`、`expected_session_id`；404／403 當成沒有執行，不改送 `/submit`。能力從 `useNexHostStore` 讀。
- 新檔 `send-refusal.ts`：reason → 文案鍵與按鈕清單，一張表。`send-queue.ts` 只剩 47 行餘裕，重置的參數放在 entry 的一個欄位，組法放這個新檔。
- `resend(id, { reset, expectedInput })`：沿用新 id、舊則 superseded 的做法；`busy` 自動重試時參數要還在。重置再次被擋時，新則帶新的原因與字。
- `text_left_in_terminal` 仍是「可能已送出」，不給重置。

### C2　畫面
- 有 HTTP 回答時以它的原因為準，不再被階段的英文代碼蓋掉；只有階段時用同一張表翻成白話。任何情況都不顯示代碼。
- 按鈕照規格的表。下列情況沒有「重置後送出」，改給「切到終端機、再試一次、略過」：主機沒有能力、原因是輸入框有字但沒拿到字、字被截斷、`input_has_attachment`。附件的文字：「沒有送出：終端機的輸入框裡有圖片或貼上的內容，請到終端機處理」。
- 顯示**完整原文**，保留換行與空白；長的放在限高、可捲動的框裡，開頭看得到還有更多。沒有顯示過的字不清，所以不能只顯示前幾十個字。
- 「切到終端機」的 callback 從 `SessionPaneContent` 多傳到 `PendingTail`，deck 與 chat 都要；worker 沒有終端機，不顯示這顆。
- 測試：表的每一列 × deck／chat；階段先到與回答先到兩種順序；字變了會顯示新的再問；切走再切回後原因與按鈕還在；`localStorage`／`sessionStorage` 與 console 沒有那段字；舊 daemon 不出現重置。

## 檢查

P2a-1：`go-changed`、`conversation`／`promptq` 的 race、`make lint`、arch-guard。P2a-2 另跑 `./cmd/pdx/...` 與受影響的 mod 測試；[ready] 第一行寫「外掛有改」。P2b 改到語系檔，跑 spa-full。每張都有 R1、攻擊、critic 與彙整表。
