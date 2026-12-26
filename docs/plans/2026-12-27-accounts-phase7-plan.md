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
  // ConversationNoter hears every hook's transcript path; it must be cheap when nothing is new.
  type ConversationNoter interface{ NoteTranscript(agentType, sessionID, transcriptPath string) }
  ```
- `Store.AccountOfTranscript(provider, path) (id string, ok bool)`：
  - 取路徑中最後一個 `/projects/`（claude）或 `/sessions/`（codex）之前的前段，`filepath.Clean` 之後，和各帳號目錄比對；跟系統預設目錄相同時回 `default`。比對**不解析 symlink**：解析之後一律會變成預設目錄。
  - 都對不上就不記，例如使用者在外面自己設了 `CLAUDE_CONFIG_DIR`。
- agent 類型對應：`cc` → claude、`codex` → codex，其他類型不記。
- 帳號模組實作 `NoteTranscript`：
  - 先查記憶體快取（session id → 帳號）。一樣就直接返回，不做 I/O，因為 hook 一秒可能好幾個。
  - 是新的或換了帳號，就寫進 `<data_dir>/accounts/conversations.db`（modernc sqlite，0600）的 `conversations(session_id PRIMARY KEY, provider, account_id, at)`。同一個對話換了帳號時，以最後一次為準：先碰到上限，再用乙重新開始，之後再復原就是乙。
  - 超過 5000 列時，刪掉最舊的。
  - 寫入失敗只記 log，log 裡只有 provider／id，不放路徑，以免把家目錄名稱寫進去。
- agent 模組 `frame_ops.go` 在 `SetTranscriptPath` 那段之後呼叫：用 `m.core.Registry.Get(accounts.ConversationKey)` 取服務，沒有就略過。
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
  - `conversation`：對話的 session id。任何可以建 session 的權杖都能帶，因為它只會還原成原本的帳號，不給人挑。
  - 兩個都帶時，以 `account` 為準。兩個都沒帶，照原本的做法（用選取的帳號）。
  - handler 算好 env 之後，呼叫既有的 `m.createSession(ctx, name, cwd, nil, env, true)`。
- 新路由 `GET /api/accounts/conversation/{session_id}`，只收管理權杖：
  - 回 `{"provider":"claude","id":"a1b2c3d4"}`；沒有記錄、或帳號已刪除時回 404 `not_found`。
  - 用途：卡片從清單裡拿掉目前這個帳號。回應不含 email。
- 能力：帳號模組多宣告 `accounts.session.v1`。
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
- **agent 接線**：用真的 agent 模組送一個帶 `transcript_path` 的 hook，假的 noter 會收到。registry 沒有 noter 時照常運作。
- **建 session**：
  - `account` 指定乙：新 session 的 env 有乙的 `CLAUDE_CONFIG_DIR`，Codex 照選取。
  - `account` 指定 `default`、但目前選的是乙：沒有 `CLAUDE_CONFIG_DIR`。
  - 未登入、不存在：409，而且 tmux 裡沒有多一個 session。
  - device 權杖帶 `account`：403。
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

- **何時出現**：`useAgentStore` 的 `lastEvents[host:code]` 是 `StopFailure`、它的 `error` 是 `rate_limit`，而且狀態還是 `error`。下一個事件來了就消失，不另做關閉鈕。
- **內容**：
  - 「已達用量上限」，後面接重置時間。重置時間取 `useShownQuota(hostId, sessionCode)`（5c2）讀數裡最緊那個視窗的 `resets_at`；沒有就不寫時間。
  - 「用其他帳號重新開始」按鈕。下列條件都成立才出現：
    - 主機有 `accounts.session.v1`；
    - agent 是 cc 或 codex；
    - 同一家還有其他已登入的帳號，目前這個帳號不算。目前的帳號用 `GET /api/accounts/conversation/{session_id}` 查；查不到就不排除任何一個。
- **按下去**：展開其他帳號的清單，每列 email 或「系統預設」。就算只有一個也照樣展開，讓使用者看清楚會換到哪一個。選一個之後：
  1. `DELETE /api/sessions/{code}` 結束原 session。先結束，是因為原行程還開著同一個對話，兩個行程同時寫同一個對話檔會出問題。
  2. `rebuildPane(hostId, tabId, paneId, { createSession: true, applyCwd: true, runResume: true }, { createSession: (h, n, c, m) => createSession(h, n, c, m, { account }) })`。
  3. 後面任何一步失敗都照原本的重建流程：分頁變成 `TerminatedPane`，報告寫進 rebuild store。
- **不做**：不改主機的選取（不呼叫 PUT selection），不自動執行，不排程。
- 帳號清單用 `useAccountsStore`（第 6 期）。主機沒有 `accounts.v1` 時，沒有按鈕。
- 卡片沒有元件內需要保留的 state：清單展開與否，切分頁回來重設也沒關係。所以不必放到元件外。

### 3. 測試

- **engine**：要跑 resume 時帶 `conversation`；不跑 resume 時不帶；記錄沒有 sessionId 時不帶。
- **卡片何時出現**：只在 `rate_limit` 的 StopFailure 出現；其他 error 不出現；下一個事件來了就消失。
- **按鈕條件**：沒有能力、沒有其他已登入帳號、只剩目前這個帳號時都沒有按鈕；目前的帳號查不到時，清單列出全部已登入的。
- **按下去**：先 DELETE 再 rebuild，順序要對；rebuild 收到的 createSession 帶 `account`；沒有呼叫 `selectAccount`。
- **重置時間**：有讀數時顯示，沒有就不顯示。
- 截圖（假帳號）放進 PR 說明，跟第 6 期一樣。

## 我替 lead 挑的作法（不同意就改）

1. 「復原用原本的帳號」套用到所有「重建並 resume」的情況，不只是從已結束的對話清單打開的分頁。理由：兩者都是接著同一個對話，用同一條規則比較不會讓人意外。
2. 同一個對話換過帳號時，以最後一次為準。
3. 卡片的帳號清單就算只有一個帳號也照樣展開，不直接執行。
4. 結束原 session 之前不另外跳確認：按鈕和清單本身就是確認，而且這時對話已經停在上限，沒有在跑。

## 風險

- Codex 的 hook 是不是給「沒解析連結」的 `CODEX_HOME` 路徑，還沒在真的 CLI 上驗過（Claude 已驗）。如果它給的是解析之後的路徑，每個 Codex 對話都會記成 `default`，復原時就用系統預設。這會寫在 PR 說明，等使用者驗證時一起看。
- 結束原 session 之後，如果建新 session 失敗，分頁會停在 `TerminatedPane`。這時按重建，會用原本那個已經碰到上限的帳號（照第 1 點的規則），使用者要再按一次卡片才能換帳號。不過那時卡片已經不見了，只能先去設定頁切換選取。這是已知的限制。
