# 額度顯示與帳號切換 spec

2026-12-21。對應研究：`docs/research/2026-12-21-orca-study/22-usage-and-quota-display.md`、`27-agent-status-and-multi-account.md`（主題二）。
使用者定案：額度比照 orca 整套（含需要登入權杖的來源）；帳號「可以手動切，重點是要能切換」；不自動換、不自動續跑。

## 1. 盤點結果（2026-12-21 實查，只查有無與欄位名）

| | mlab | air26 |
|---|---|---|
| Claude Code | 已登入，憑證在鑰匙圈（沒有憑證檔） | 已登入；鑰匙圈有項目，憑證檔也在但權杖欄位是空的 |
| Codex | 已登入（`~/.codex/auth.json`，ChatGPT 方案） | 同左 |
| Gemini、Grok | 沒安裝 | 沒安裝 |
| OpenCode | 有裝，只接 OpenAI 登入，沒有 OpenCode Go／Zen | 同左 |
| 其他（agy、cursor-agent、copilot、kimi、muse、zcode…） | 沒安裝 | 沒安裝 |

- 兩台登的是**同一組** Claude 帳號與同一組 Codex 帳號。
- 穩定識別欄位：Claude 是 `<設定目錄>/.claude.json` 的 `oauthAccount.accountUuid`＋`organizationUuid`；Codex 是 `auth.json` 的 `tokens.account_id`。
- 真實 statusLine 內容有 `rate_limits.five_hour／seven_day {used_percentage, resets_at(epoch 秒)}` 與 `transcript_path`，沒有帳號欄位；由 `transcript_path` 的根目錄可以知道是哪個設定目錄。
- 真實呼叫 `GET https://chatgpt.com/backend-api/wham/usage` 回 200：這個帳號的 `primary_window` 是 **604800 秒（7 天）**，`secondary_window` 是 null。**視窗只能照時長歸類。**
- daemon 內嵌的 Nexen 已經有唯讀的 Claude 憑證讀取（`nexen/hostcred.Reader`，檔案與鑰匙圈兩處、讀取函式可注入）。它的實測註解：launchd 底下讀鑰匙圈不跳視窗；SSH 底下一律 rc=36。
- `convmodel.RateLimit` 沒有任何程式在填；它是「一則對話紀錄的用量」，缺時長、讀數時間與帳號，**不沿用**，只沿用欄位名（`kind`、`percent_used`、`resets_at`）。

## 2. 憑證規則（所有來源共同遵守）

1. 權杖只在該主機的 daemon 行程內使用。API 回應、事件、log、DB、錯誤訊息、測試 fixture 都不含權杖、cookie、refresh token 或供應商回應原文，所以 App 與 iOS 拿不到（email 另論：見第 3 節，只有 admin token 讀得到）。
   有測試釘住：以可辨識的假權杖走完成功、401、429、解析失敗，檢查 `GET /api/quota`、`quota.changed`、`quota.db` 與擷取到的 log 都沒有它。
2. **只讀不寫**：不刷新 Claude 與 Codex 的權杖，不改寫任何 CLI 的憑證檔。權杖過期就停下來，等 CLI 自己刷新。
   唯一的例外是 Gemini：它的權杖一小時就過期，daemon 用同一份 refresh token 向 Google 換短期權杖，**只放在記憶體，不寫回** `~/.gemini`。
   換權杖用的 OAuth client 從已安裝的 CLI 讀出（只讀檔，不執行），不寫進 repo 與 log；沒裝 CLI 就不換，權杖過期後標 `login_stale`。
3. 每個來源寫死唯一的官方 https 主機名；**不跟隨重新導向、不走環境變數指定的 proxy**；回應本文上限 1 MiB；逾時 10 秒。測試以注入的 base URL 指向 `httptest`。
4. 憑證讀取一律經注入的函式。單元測試沒有注入時等於「沒有憑證」，不會退回真的鑰匙圈。
5. 錯誤只記分類（`http 429`、`timeout`、`decode`），不記本文。

## 3. 資料形狀

`internal/quota` 的型別就是對外 JSON（只增不改；沒有的值不輸出）：

```go
type Reading struct {
    Provider  string    `json:"provider"`             // claude | codex | gemini | grok | opencode
    AccountID string    `json:"account_id"`           // sha256("<provider>:<穩定識別>") 前 16 hex；同帳號跨主機相同
    Label     string    `json:"label,omitempty"`      // email
    Plan      string    `json:"plan,omitempty"`
    State     string    `json:"state"`                // ok | login_stale | login_expired | login_unreadable | rate_limited | error | api_key
    Windows   []Window  `json:"windows,omitempty"`
    Balances  []Balance `json:"balances,omitempty"`
    At        int64     `json:"at,omitempty"`         // 最近一次成功讀數，unix 毫秒
}
type Window struct {
    Kind        string  `json:"kind"`                 // 5h | 7d | 30d | model | other
    Label       string  `json:"label,omitempty"`      // 模型名，例如 Fable、Pro
    Minutes     int     `json:"minutes,omitempty"`
    PercentUsed float64 `json:"percent_used"`         // 0–100
    ResetsAt    int64   `json:"resets_at,omitempty"`  // unix 毫秒
    At          int64   `json:"at"`                   // 這個視窗的讀數時間
}
type Balance struct {
    Kind      string   `json:"kind"`                  // extra_usage | credits | spend_today
    Used      *float64 `json:"used,omitempty"`
    Limit     *float64 `json:"limit,omitempty"`
    Remaining *float64 `json:"remaining,omitempty"`
    Currency  string   `json:"currency,omitempty"`    // 沒有就是點數
    Unlimited bool     `json:"unlimited,omitempty"`
}
```

- 沒登入的供應商**不出現**，不用一種「不可得」狀態佔位。
- 失敗不清掉舊讀數：`state` 變了，`windows` 與 `at` 留著上次成功的值。
- 查不到穩定識別時，`AccountID` 用 `sha256("<provider>:host:<host id>:<設定目錄>")`，因此只在該主機成立、不會跨主機合併。
- 合併規則：鍵是（provider, account_id）。輪詢的完整讀數整組取代，但保留 `at` 比這次請求開始時間更新的視窗；statusLine 只更新它帶來的視窗，並先過濾舊值：
  - Claude Code 每次重繪都會重送上一次的數字，所以同一個 session 送來與上次相同的值不算新讀數（不更新 `at`，也不寫到別的帳號名下）。
  - 重置時間已過的視窗丟掉（閒置 session 會一直重繪已結束的視窗）。
  - 與已存的同種視窗比：重置時間早 60 秒以上的丟掉；重置時間相差 60 秒以內視為同一個視窗，百分比變小的丟掉；重置時間較晚的接受。輪詢來的讀數不受此限。
  - daemon 記下每個 session 第一次出現時的帳號（`quota.db`，重啟後仍在）。設定目錄現在的帳號與它不同時，無法確定那個 session 用的是哪個登入，
    它的 statusLine 數字一律不收，該帳號的額度改由輪詢取得：寧可少一個來源，不可記錯帳號。

`GET /api/quota` 回 `{"readings":[…]}`。只有 admin token 可讀；不在手機的允許清單上，因為目前沒有任何手機畫面讀它，而且回應裡的 `label` 是帳號的 email。等 iOS 要做用量畫面時，再開這條路由，並在那時決定 email 是否送到手機。百分比、重置時間、狀態或餘額有變時廣播 `quota.changed`；它只是通知，內容是 `{}`，不帶讀數，App 收到後再讀 `GET /api/quota`。原因：手機也聽得到 `/ws/host-events`，但不得讀用量（內含 email）。
能力名 `quota.v1`，隨模組 ready。資料存在 `<data_dir>/quota.db`（0600），daemon 重啟後先回存檔的讀數。

## 4. 來源

| 供應商 | 憑證 | 端點 | 對應 | 驗證方式 |
|---|---|---|---|---|
| Claude（statusLine） | 不需要 | 現有 `POST /api/agent/status` | 5h、7d | 真機 |
| Claude（OAuth） | `hostcred.Reader`：設定目錄的 `.credentials.json` 與鑰匙圈 | `api.anthropic.com` `GET /api/oauth/usage` | 5h、7d、Fable 週視窗、額外用量（已用、上限、餘額） | 真機 |
| Codex | `<CODEX_HOME>/auth.json` 的 `tokens` | `chatgpt.com` `GET /backend-api/wham/usage` | 依 `limit_window_seconds` 歸類；`spend_control` 月視窗；credits | 真機（格式已實測） |
| Gemini | `~/.gemini/oauth_creds.json`；換權杖用已安裝 CLI 內的 OAuth client | `cloudcode-pa.googleapis.com` `loadCodeAssist`、`retrieveUserQuota`；`oauth2.googleapis.com/token` | 每個模型一個 `model` 視窗（`remainingFraction` 0–1 轉已用百分比） | **尚未以真帳號驗證**：假伺服器＋orca fixture 格式；等使用者在任一台登入後補驗 |
| Grok | `~/.grok/auth.json` 中 issuer 為 `https://auth.x.ai` 的項目 | `cli-chat-proxy.grok.com` `GET /v1/billing?format=credits` | 週視窗；`used/monthlyLimit` 月視窗 | **尚未以真帳號驗證**，同上 |
| OpenCode | 不需要 | 本機 `opencode.db`（唯讀） | 今日花費 | 真機 |

- Codex 不解析 rollout 檔（研究文件的原建議）：既然可以用權杖問，端點給的欄位更完整，少維護一個會漂移的內部格式。
- API key 計費（沒有訂閱視窗）：`state=api_key`，沒有視窗。
- 讀不到登入（鑰匙圈鎖住、檔案壞掉、兩份權杖分不出是誰的、權杖不見了）：`state=login_unreadable`，舊數字與 `at` 照留；從沒有過讀數又確定沒登入的不出現。帳號檔可能正好寫到一半，持續 30 秒讀不到才標；讀得到之後不等下一個 15 分鐘就重查，仍守 5 分鐘下限與退讓。
- 每家的結果有變時 log 寫一行分類（`[quota] claude: login_unreadable (cannot read the keychain, exit status 36)`），恢復時也寫一行；只有分類、HTTP 狀態與結束碼，不含權杖與回應內容。
- 結束碼 36 表示 daemon 不在桌面登入的環境裡，例如最初是從 ssh 啟動的。daemon 重啟是原地替換行程，環境會沿用；要先停掉，再從該主機的桌面啟動（2026-12-21 在 air26 實際遇到）。
- Gemini 的帳號（email）來自 `~/.gemini/google_accounts.json` 的 `active`，方案來自 `loadCodeAssist`。CLI 登入時先寫憑證、後寫帳號檔，所以剛寫 10 秒內的憑證檔先不讀。
- Gemini 與 Grok 沒給百分比時不推算成 0%，標籤畫「—」。
- Grok 讀到 `cursor::session` 之類的其他 issuer 當作沒登入；過期不替它跑 CLI。
- 其餘供應商兩台都沒有，不做；型別的 `provider` 是字串，日後加一個來源檔即可。

## 5. 輪詢節奏

- 每個（供應商, 帳號）一條排程，**同一條同時最多一個請求**。
- 只有「有人在看」才問：最近 15 分鐘內有人呼叫 `GET /api/quota`。連著 host-events 不算（手機與閒置的 App 整天都連著）；App 在額度看得見的時候每 10 分鐘重讀一次來維持（第 3 期）。
- 一般間隔 15 分鐘。`GET /api/quota?refresh=1`（點開清單時送）可提前，但距上次請求不得少於 5 分鐘；請求不等供應商，先回現有讀數，有新讀數時以 `quota.changed` 通知，App 再讀 `GET /api/quota`。
- 所以每個帳號**每小時最多 12 次、平常 4 次**；Gemini 每次是兩個請求（換權杖時三個），上限 24（36）個；Grok 平常一個，沒有百分比時多問一次備援端點，上限 24 個。同一次裡前一個請求失敗，後面的就不送。
  Nexen 對 Claude 同一端點另有自己的讀取（2 分鐘快取，只在它的 App 輪詢與回合結束時發生），不在這個上限內；App 改用 `quota.v1` 之後，第 3 期把 App 對 Nexen 額度的輪詢停掉。
- 429：照 `Retry-After`（上限 24 小時）；沒有就從 15 分鐘起加倍，封頂 4 小時。逾時與 5xx 同樣加倍，封頂 1 小時。`refresh=1` 不能越過退讓。
- 任何情況兩次請求至少隔 5 分鐘：`Retry-After` 更短或已過期時以 5 分鐘為準。
- 排程狀態（上次請求時間、下次可問時間、退讓、被拒指紋）以（供應商, 帳號）為鍵存進 `quota.db`，daemon 重啟與來回切換帳號都不會重置。寫入失敗的下一輪補寫，關閉前再補一次。
  重啟時不信任存下的時刻（停機期間時鐘可能被調過）：問過的帳號一律當成剛問過，再等滿 5 分鐘；下次可問時間最遠是 15 分鐘後，退讓中則是 24 小時後。
- 存下來的到期時間已過、還沒問過伺服器：`login_stale`，不送請求。這通常只是那台主機閒著，該家 CLI 下次執行時會自己更新，提示寫「等 Claude Code 下次執行時更新」（各家換名字）。daemon 不替它換權杖。伺服器拒絕過的同一個權杖（比對指紋），到期時間之後才過也仍是 `login_expired`。statusLine 帶來新的數字就代表 CLI 執行過了，`login_stale` 隨即結束。
  已知限制：登入真的失效而那台又一直閒著時，會先顯示 `login_stale`，到 CLI 真的執行時才知道；憑證讀取程式遇到過期只回錯誤，不說能不能更新。
- 401／403：`login_expired`，**同一個權杖不再送第二次**（存權杖的 SHA-256 前 16 hex 當指紋判斷），等憑證變了才恢復。Gemini 換來的短期權杖被拒時，擋到它過期為止，之後換一次新的再試；`refresh_token` 被 Google 判為撤銷（`invalid_grant`）才等憑證變。
  已知限制：換來的權杖與它的到期時間只在記憶體，daemon 重啟後這個「擋到過期」就沒了，會在重啟後的第一輪（至少 5 分鐘後）再換一次、再問一次；每次重啟至多多這一輪，之後被拒的新權杖照樣擋到它過期。`invalid_grant` 記的是 `refresh_token` 的指紋，重啟後仍然有效。
- 閒置帳號的權杖會自然過期：介面保留舊讀數與讀數時間，不當成要求重新登入。

## 6. 帳號

### 6.1 模型

- 帳號屬於主機。每家（claude、codex）有一個「系統預設」（`~/.claude`、`~/.codex`，Purdex 不改它）與零到多個新增帳號。
- 新增帳號＝`<data_dir>/accounts/<provider>/<id>/`（0700）一個設定目錄。憑證由 CLI 自己存；路徑一旦建立不再變（Claude 的鑰匙圈項目名含路徑雜湊）。
- 目錄內容：**共用的用 symlink 連回預設目錄，只有登入是自己的。**
  - Claude 連回：`settings.json`、`CLAUDE.md`、`skills`、`plugins`、`agents`、`commands`、`projects`、`sessions`、`history.jsonl`、`file-history`、`plans`、`notes` 等存在的項目；
    例外是 `projects`：預設目錄還沒有時由 Purdex 建一個空的（0700）再連，因為 agent 模組只讀 `~/.claude/projects` 底下的對話檔（2026-12-26 實作時查到）。這是 Purdex 唯一會在預設目錄裡建的東西，不碰登入與既有檔案。
    不連：`.claude.json`、`.credentials.json`、快取與備份。`.claude.json` 由白名單欄位建立（介面偏好、`mcpServers`、各專案信任旗標），不含 `oauthAccount`。
  - Codex 連回：`config.toml`、`AGENTS.md`、`hooks.json`、`rules`、`skills`、`prompts`、`plugins`、`sessions`、`archived_sessions`、`history.jsonl`；不連 `auth.json` 與 sqlite 狀態檔。
  - 好處：hook、statusLine、對話檔、peer 註冊表都還在原位，Purdex 讀 `~/.claude/...` 的程式不必改（對話檔的位置檢查本來就先解析 symlink）；換帳號也能 resume 同一個對話。
- API（只限 admin token）：`GET /api/accounts`、`POST /api/accounts`、`PUT /api/accounts/selection`、`DELETE /api/accounts/{provider}/{id}`；回應只有 id、provider、email、方案、是否登入、是否選取。能力名 `accounts.v1`。

### 6.2 切換的生效範圍

- 切換只改「之後新建的終端機 session 用哪個」。daemon 建 tmux session 時以 `new-session -e CLAUDE_CONFIG_DIR=… -e CODEX_HOME=…` 帶入；選系統預設就不帶。
  經 session 模組建的 session（新分頁、team member、復原、nex 的接到終端機）都走同一個 `createSession`，所以只有一個注入點。
  守門員（`internal/watch/pane.go` 自己執行 new-session）不經這條路，照舊用系統預設登入，與 Nexen worker 一樣算系統角色（2026-12-26 實作時查到）。
- 已經開著的終端機 session 完全不變，之後在裡面重跑 `claude` 仍是原帳號。
- 接力是同一個行程 `/clear`，帳號自然沿用。重建並接著同一個對話時（包括從已結束的對話復原），用該對話**最後一次所用的帳號**，不看設定頁目前選誰（daemon 由 hook 帶來、沒解析連結的 `transcript_path` 得知設定目錄，記下「對話 → 帳號」；2026-12-27 定）；帳號已移除或未登入才用目前選的。
- **Nexen worker 不受影響**，仍用系統預設登入（Nexen 自己管登入）。
- 會蓋過帳號的環境變數（`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`CLAUDE_CODE_OAUTH_TOKEN`）在用新增帳號的 session 裡設為空值。

### 6.3 登入

新增帳號時，daemon 建好目錄後開一個一般的終端機 session，執行 `claude auth login` 或 `codex login --device-auth`，使用者在那個分頁完成登入（網址可點、代碼可貼）。
不另做登入面板：終端機本來就能從任何裝置操作；而且登入與日後的 session 在同一個 tmux server 裡，Claude 才會把憑證寫到這些 session 讀得到的地方（鑰匙圈在 SSH 起的環境讀不到）。
daemon 以憑證是否出現判斷登入完成。與既有帳號重複時，移除新目錄並指出是哪一個。

### 6.4 碰到上限

- `StopFailure` 為 `rate_limit` 時，該 session 顯示一張卡：重置時間，以及「用其他帳號重新開始」（同主機沒有其他已登入帳號就沒有這顆按鈕）。
- 按下去：以選定帳號重建同一個分頁並 resume 同一個對話（用既有的分頁重建流程，先結束原行程）。不改主機的選取，不自動執行。

## 7. 介面

- 狀態列：context 環不動。這台主機的讀數只有 Claude 一家時，5 小時與 7 天兩個環照舊。兩家以上時，兩個環換成每家一個標籤：供應商圖示、最緊視窗的百分比、重置倒數。
  「最緊」＝已用百分比最高；重置時間已過的視窗當作已用 0%。Claude 標籤顯示目前這個 session 所用帳號的讀數，其他家用主機選取的帳號。
- 顏色沿用 70／90（`usageTone`），不因讀數舊而變暗；讀數時間只在提示裡。
- 這台主機的帳號都沒有視窗時（API key 計費、登入從沒讀到過）：有 statusLine 的數字就照舊畫環，沒有就畫圖示加「—」；兩者都點得開清單。有任何一家有視窗時，沒有視窗的那家只出現在清單。
- 點標籤開清單：一列一個帳號，最緊的在上；展開看全部視窗與餘額。同一個帳號（`account_id` 相同）在多台主機有讀數時合併成一列，每個視窗取最新的，並以主機色點標出數字來自哪一台（只有一台時不畫）。狀態不合併，提示逐台列出。
- `login_stale`、`login_expired` 等狀態不寫在列上，放在該列提示，不加標籤或警示。App 不認得的狀態照舊顯示讀數，不寫狀態文字，不當成錯誤。
- 設定頁：每台主機一個「帳號」區塊，依供應商分組，選取樣式表示目前用的，最後一列新增。
- iOS 暫不讀用量（`GET /api/quota` 只開給 admin token）；iOS 要做用量畫面時另案，同時決定開放路由與 email 是否送到手機。

## 8. 分期（每張 PR ≤800 行或 ≤20 檔；第 2、3 期各拆兩張）

| 期 | 內容 |
|---|---|
| 1 | daemon：`internal/quota` 型別與合併、`quota.db`、statusLine 來源、`GET /api/quota`、`quota.changed`、`quota.v1` |
| 2 | daemon：排程與退讓、Claude OAuth 來源、Codex 來源、`refresh=1` |
| 3 | App：儲存、供應商標籤、清單；停用 App 對 Nexen 額度的輪詢 |
| 4 | daemon：Gemini、Grok 來源 |
| 5 | daemon：帳號目錄、清單、選取、注入、登入 session、各帳號的額度；`GET /api/quota` 給出每個 session 用的帳號，Claude 標籤改用它 |
| 6 | App：設定頁帳號區塊 |
| 7 | 碰到上限的卡片與「用其他帳號重新開始」 |
| 8 | OpenCode 今日花費 |

第 5 期第一張能建帳號的 PR（5b）合併前要先用真的 CLI 驗證（驗證不過就回來改 §6.1；2026-12-26 改：不依賴驗證的 5a 先做先合併）：

- [x] Claude Code 寫設定時會沿著 symlink 寫回原檔，連結保留（2026-12-21，2.1.353，在暫存目錄安裝與停用外掛）。
- [x] hook 收到的 `transcript_path` 是沒解析連結的 `<設定目錄>/projects/…`，對話檔沿連結寫進目標目錄（2026-12-26，2.1.358，未登入的暫存目錄）。
- [ ] 新目錄沿用 `projects` 時能否 `--resume` 同一個對話。
- [ ] 兩個帳號同時各開一個 session，互不覆蓋對方的登入（含權杖刷新之後）。
- [ ] 空字串的認證變數是否等同沒設（未登入的目錄測過一樣；已登入的目錄還沒測）。

後三項要有第二個真的登入，需要使用者操作一次。
第 8 期開工前先量 mlab 的 `opencode.db`（3.6 GB）能不能便宜地查出今日花費。

## 9. 不做

自動換帳號、自動續跑、可兌換的重置額度、逐家隱藏開關、Detailed／Compact 切換、Codex rollout 解析、手動重新整理按鈕（點開清單就會要求更新）、逐 member 指定帳號。
