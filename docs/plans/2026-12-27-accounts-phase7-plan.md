# 第 7 期 plan：碰到上限的卡片、用其他帳號重新開始、復原時用原本的帳號

依據 spec `docs/specs/2026-12-21-quota-and-accounts-spec.md` §6.2（接力與復原那條）、§6.4、§9。
拆兩張：7a（daemon，疊在 #4123 上，等同一個閘門）、7b（SPA，舊 daemon 時退回原本的行為）。每張 ≤ 800 行。

## 為什麼要 daemon 記「對話 → 帳號」

- 5c1 的 `quota.db` `sessions` 表記的是「對話 → 供應商那邊的帳號 id」，不是 Purdex 的帳號（設定目錄），而帳號 API 照 §6.1 不回那個 id，SPA 對不起來。
- `conversation_index` 是掃描對話檔建的。`projects`、`sessions` 是 symlink 回預設目錄，掃到的路徑一律在預設目錄底下，看不出帳號。
- frame 表雖然存著 hook 原樣帶來的 `transcript_path`，但分頁結束時 frame 就被刪掉，已經結束的對話查不到。
- 能看出帳號的，只有 hook 帶來的、沒解析連結的 `transcript_path`：Claude 是 `<設定目錄>/projects/…`（spec §8 驗證項 2 已實測），Codex 是 `<CODEX_HOME>/sessions/…`（`internal/agent/codex/testdata/codex-0.153.4-payloads/*.json`）。所以由 agent 模組在收到它時通知帳號模組，帳號模組自己記下來。

## 7a：daemon

### 1. 記錄（`internal/accounts`、`internal/module/accounts`、`internal/module/agent`）

- `internal/accounts` 加介面，跟 `EnvSource` 同一種接法：
  ```go
  const ConversationKey = "accounts.conversations"
  // ConversationNoter hears the transcript path of every SessionStart, UserPromptSubmit, StopFailure and SessionEnd (the tool hooks are not parsed for it); it must be cheap when nothing is new.
  type ConversationNoter interface{ NoteTranscript(agentType, sessionID, transcriptPath string) }
  ```
- `Store.AccountOfTranscript(provider, path) (id string, ok bool)`：
  - 取路徑中最後一個 `/projects/`（claude）或 `/sessions/`（codex）之前的前段，`filepath.Clean` 之後，和各帳號目錄比對；跟系統預設目錄相同時回 `default`。比對**不解析 symlink**：解析之後一律會變成預設目錄。
  - 都對不上就不記，例如使用者在外面自己設了 `CLAUDE_CONFIG_DIR`。
- agent 類型對應：`cc` → claude、`codex` → codex，其他類型不記。
- 帳號模組實作 `NoteTranscript`。**hook 路徑上不做 I/O**（plan review #4）：
  - 辨認出帳號之後，跟「已寫入」的快取（session id → 帳號）比；一樣就返回。
  - 不一樣就放進「待寫」map（同一個對話只留最新的一筆），再踢一下唯一的背景寫入者。踢法是容量 1 的 channel，滿了就不再塞。
  - 寫入者把待寫的整批寫進 `<data_dir>/accounts/conversations.db`（modernc sqlite，0600）的 `conversations(session_id PRIMARY KEY, provider, account_id, at)`，**寫成功之後才更新「已寫入」的快取**。寫失敗的留在待寫 map，下次踢或 30 秒的計時器到了再寫。
  - 同一個對話換了帳號時，以最後一次為準：先碰到上限，再用乙重新開始，之後再復原就是乙（見文末決定 2）。
  - 超過 5000 列時，刪掉最舊的。
  - 模組關閉時，等寫入者把待寫的寫完，最多等 2 秒。
  - 寫入失敗只記 log，log 裡只有 provider／id，不放路徑，以免把家目錄名稱寫進去。
- agent 模組 `frame_ops.go` 在 `SetTranscriptPath` 那段之後呼叫：用 `m.core.Registry.Get(accounts.ConversationKey)` 取服務，沒有就略過。
  - 這段在 `recordSessionIdentity` 裡面。payload 沒有 session_id、也沒有 cwd 時，它會更早返回（`frame_ops.go:154`）；那種情況本來就沒有 session id 可以記，所以不另外處理。
- 帳號被刪除時，不刪它的對話記錄。查詢時才判斷帳號還在不在（見下節）。

### 2. 查詢與建 session

- `internal/accounts` 再加一個介面：
  ```go
  const ChooserKey = "accounts.chooser"
  type EnvChooser interface {
      // EnvForAccount: the selected accounts' env with this provider's replaced by this account (none for default).
      // ErrUnavailable when it is not a logged-in account.
      EnvForAccount(provider, id string) ([]string, error)
      // EnvForConversation: the account the conversation last ran under, if it still exists; otherwise the selected accounts' env.
      EnvForConversation(sessionID string) []string
  }
  ```
  `Store` 加 `EnvWith(provider, id)`；有沒有登入用既有的 `List` 判斷。
- `POST /api/sessions` 的 body 加兩個選填欄位（只增不改）：
  - `account`：`"<provider>/<id>"`，`default` 也可以。
    - 只收管理權杖，手機的 device 權杖帶了就回 403 `admin only`。檢查方式照 5b1 的 `admin()`：`devices.PrincipalFrom`、`devices.IsAdmin`。
    - 不是已登入的帳號時回 409 `account not available`，不建任何東西。
    - 沒有帳號服務（帳號模組沒起來）時，也是 409。
  - `conversation`：對話的 session id。只有管理權杖帶的才算數；手機的 device 權杖帶了不回錯，直接忽略，照選取的帳號建，跟舊 client 一樣（攻擊方 review：對話 id 也等於指定了一個帳號）。
  - 兩個都帶時，以 `account` 為準。兩個都沒帶，照原本的做法（用選取的帳號）。
  - handler 算好 env 之後，呼叫既有的 `m.createSession(ctx, name, cwd, nil, env, true)`。
- 新路由 `GET /api/accounts/conversation/{session_id}`，只收管理權杖：
  - 回 `{"provider":"claude","id":"a1b2c3d4"}`；沒有記錄、或帳號已刪除時回 404 `not_found`。
  - 用途：卡片從清單裡拿掉目前這個帳號。回應不含 email。
- 能力 `accounts.session.v1`：能力不是模組自己宣告的，是在 `internal/core/info_handler.go` 的 `capabilityList()` 裡，跟 `accounts.v1` 一樣，等帳號模組 ready 了才集中加入（plan review #6）。
  - 測試照 feedback：用真的帳號模組註冊，打 `/api/info`，看得到這個能力；模組沒起來時看不到。
- 守門員與 Nexen worker 不受影響：它們不經 `POST /api/sessions`。

### 3. 測試（全部用 `t.TempDir()` 與假的 CLI，不連網、不碰真的 `~/.claude`）

- **辨認帳號**：
  - Claude、Codex 的帳號目錄、系統預設目錄各一條。
  - 對不上的路徑不記。
  - 路徑已經解析成預設目錄底下的，記成 `default`。這是已知的限制，寫在測試名稱裡。
  - 路徑裡有兩個 `/projects/` 時，取最後一個。
- **寫入**：
  - 同一個對話、同一個帳號，第二次不寫。用 store 的寫入計數 seam 驗。
  - 換帳號就改寫。
  - 超過上限時刪最舊的。
  - 重開模組後還讀得到。
- **agent 接線**：用真的 agent 模組，Claude 和 Codex 各送 SessionStart、StopFailure、SessionEnd 三種 hook，payload 用 `internal/agent/codex/testdata` 與 cc 的 fixture；假的 noter 每次都收到正確的類型、session id 與路徑。registry 沒有 noter 時照常運作。
- **不卡 hook**：noter 的寫入者被一個卡住的假 DB 擋著時，`NoteTranscript` 仍然馬上返回（加時限斷言）。寫入失敗之後，下一次踢會重寫成功。關閉時會把待寫的寫完。
- **建 session**：
  - `account` 指定乙：新 session 的 env 有乙的 `CLAUDE_CONFIG_DIR`，Codex 照選取。
  - `account` 指定 `default`、但目前選的是乙：沒有 `CLAUDE_CONFIG_DIR`。
  - 未登入、不存在：409，而且 tmux 裡沒有多一個 session。
  - device 權杖：帶 `account` 是 403，`account` 與 `conversation` 都帶也是 403；只帶 `conversation` 可以建（plan review #7）。
  - `conversation` 的帳號還在：用它；已刪除或沒有記錄：用選取的。
  - 兩個都帶：以 `account` 為準。
- **查詢路由**：管理權杖限定；404；回應只有兩個欄位。
- **不外流**：延續 5b 的 `TestNothingLeaks` 做法，回應、log、事件裡都沒有 email、假權杖與家目錄路徑。

## 7b：SPA

### 1. 建 session 帶上帳號或對話

- `host-api.ts` 的 `createSession` 與 `lib/rebuild/transport.ts` 的 `createSession` 加 `opts?: { account?: string; conversation?: string }`，有值才放進 body。
- `lib/rebuild/engine.ts` 預設的 createSession：計畫要跑 resume（`plan.runResume`），而且記錄有 `agent.sessionId` 時，帶上 `conversation`。
  - 舊 daemon 不認得這個欄位會直接忽略，等於照選取的帳號，跟現在一樣，所以不必檢查能力。
  - 不跑 resume（只開 shell）時不帶。
  - 這條規則套用到所有「重建並 resume」的情況，包括從已結束的對話清單打開的分頁；spec 寫的「復原」就是這個流程。

### 2. 碰到上限的卡片（`components/RateLimitCard.tsx`，掛在 `SessionPaneContent` 的終端機分頁）

- **何時出現**：`useAgentStore` 的 `lastEvents[host:code]` 是 `PdxStopFailure`（舊名 `StopFailure` 也認，照 `useAgentStore.ts:83` 的寫法），`event.detail.error` 是 `rate_limit`，而且狀態還是 `error`。下一個事件來了就消失，不另做關閉鈕（plan review #2）。
- **內容**：
  - 「已達用量上限」，後面接重置時間。
    - 把 `UsageSegments.tsx` 私有的 `useShownQuota(hostId, sessionCode)` 搬到 `hooks/useShownQuota.ts` 並匯出，狀態列也改用它（plan review #3）。
    - 取這一家的那一筆讀數，用 `lib/quota/quota.ts` 的 `tightest(r, now)` 找出最緊的視窗，顯示它的 `resets_at`。
    - 沒有讀數、或重置時間已經過了，就不寫時間。
  - 「用其他帳號重新開始」按鈕。下列條件都成立才出現：
    - 主機有 `accounts.session.v1`；
    - agent 是 cc 或 codex；
    - 同一家還有其他已登入的帳號，目前這個帳號不算。目前的帳號用 `GET /api/accounts/conversation/{session_id}` 查；查不到就不排除任何一個。
- **載入帳號**：卡片出現、而且主機有 `accounts.v1` 時，呼叫 `useAccountsStore.getState().load(hostId)`。不然沒開過設定頁的話，清單永遠是空的（plan review #1）。同時查目前這個帳號。載入中或失敗時沒有按鈕。
- **按下去**：展開其他帳號的清單，每列 email 或「系統預設」。就算只有一個也照樣展開，讓使用者看清楚會換到哪一個。選一個之後，呼叫 `lib/rebuild/restart-on-account.ts` 的 `restartOnAccount(hostId, tabId, paneId, oldCode, account)`。它是模組層的函式，不依賴卡片：卡片在中途卸載，流程照樣走完，報告照樣寫進 rebuild store。流程是：
  `rebuildPane(hostId, tabId, paneId, { createSession: true, applyCwd: true, runResume: true }, { createSession })`，其中 `createSession` 是一個包裝：
  1. 用 `{ account }` 建新 session。這時新 session 還只是一個 shell，還沒有 resume。
  2. 建成功之後，才 `DELETE /api/sessions/{oldCode}` 結束原 session。原行程還開著同一個對話，兩個行程同時寫同一個對話檔會出問題，所以要在 resume 之前結束它（spec §6.4「先結束原行程」）。
  3. DELETE 失敗時，把剛建的新 session 也刪掉，然後丟錯，engine 會記成 create 失敗。這樣不會有兩個行程開著同一個對話。
  4. 回傳新 session，engine 接著 resume、重新綁定分頁。
- **為什麼先建新的**（plan review #10）：建新 session 失敗時，原 session 和卡片都還在，可以直接再選一次。如果先刪舊的再建，建失敗之後分頁會停在 `TerminatedPane`；這時去重建，會帶 `conversation`，又回到那個已經碰到上限的帳號，卡片也已經不見了。
- 卡片讀 rebuild store 的 `operations[paneId]`：執行中時按鈕停用；失敗時在卡片上顯示一行「沒有成功，請再試一次」，詳細內容在 rebuild 報告裡。
- **不做**：不改主機的選取（不呼叫 PUT selection），不自動執行，不排程。
- 帳號清單用 `useAccountsStore`（第 6 期）。主機沒有 `accounts.v1` 時，沒有按鈕。
- 卡片沒有元件內需要保留的 state：清單展開與否，切分頁回來重設也沒關係。所以不必放到元件外。

### 3. 測試

- **engine**：要跑 resume 時帶 `conversation`；不跑 resume 時不帶；記錄沒有 sessionId 時不帶。
- **卡片何時出現**：只在 `rate_limit` 的 StopFailure 出現；其他 error 不出現；下一個事件來了就消失。
- **按鈕條件**：沒有能力、沒有其他已登入帳號、只剩目前這個帳號時都沒有按鈕；目前的帳號查不到時，清單列出全部已登入的。
- **按下去**（用真的 `rebuildPane`，只換掉 transport）：
  - 順序是 create（帶 `account`）→ DELETE 舊的 → resume → 重新綁定；沒有呼叫 `selectAccount`。
  - create 失敗時，沒有 DELETE，舊 session 還在。
  - DELETE 失敗時，新 session 被刪掉，報告是 create 失敗。
  - 流程中途卡片被卸載、或分頁被標成 terminated：報告仍然寫進 rebuild store，分頁仍然綁到新 session（plan review #8）。
- **載入**：store 是空的時候，卡片出現就會 load；載入中沒有按鈕。
- **事件形狀**：`PdxStopFailure` 加 `detail.error=rate_limit` 會出現；舊名 `StopFailure` 也會出現。
- **重置時間**：有讀數時顯示，沒有就不顯示。
- 截圖（假帳號）放進 PR 說明，跟第 6 期一樣。

## lead 已定的兩點（2026-12-27，都照下面的建議；spec §6.2 已改，見 7a2）

1. 「復原用原本的帳號」的範圍。spec §6.2 寫的是「從已結束的對話復原時」。我建議套用到所有「重建並 resume」的情況：分頁的 session 被關掉、tmux 重啟之後重建，也算接著同一個對話。另一個選項是只套用到從已結束的對話清單打開的分頁（`terminated.reason === 'conversation-ended'`），其他的重建照目前選的帳號。
   - 建議的理由：兩者都是接著同一個對話；而 §6.2 也說，已經開著的 session 不跟著選取改帳號。
   - 同意的話，spec §6.2 那句改成「重建並接著同一個對話時（包括從已結束的對話復原）」。
2. 同一個對話換過帳號時，以最後一次為準。spec 寫「原本的帳號」，字面上是第一次。我建議用最後一次：碰到上限、改用乙重新開始之後，再復原時應該是乙，不是那個已經碰到上限的甲。
   - 同意的話，spec 改成「該對話最後一次所用的帳號」，並補一條「甲 → 乙之後再復原用乙」的測試。

## 我替 lead 挑的作法（不同意就改）

1. 卡片的帳號清單就算只有一個帳號也照樣展開，不直接執行。
2. 結束原 session 之前不另外跳確認：按鈕和清單本身就是確認，而且這時對話已經停在上限，沒有在跑。

## 風險

- Codex 的 hook 是不是給「沒解析連結」的 `CODEX_HOME` 路徑，還沒在真的 CLI 上驗過（Claude 已驗）。如果它給的是解析之後的路徑，每個 Codex 對話都會記成 `default`，復原時就用系統預設。這會寫在 PR 說明，等使用者驗證時一起看。
- 新 session 建好、舊 session 也結束了，但 resume 失敗時：
  - engine 照它對所有重建的做法，不重新綁定（`engine.ts` 的 `runRepointStep`）。舊 session 已經不在，分頁會變成 TerminatedPane，上面是這次的 rebuild 報告和「重試 resume」（`RebuildActionSet`）。
  - 重試會把 resume 送到新 session，成功後重新綁定。這時用的仍然是新帳號，因為 env 是建 session 時就帶進去的。
  - 測試：`restart-on-account.test.ts` 的「a resume that fails…」（7b critic 指出這裡原本寫成「分頁綁在新 session 上」，與實作不符）。
