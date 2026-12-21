# Plan — 額度 daemon（spec 第 1、2 期）

codex 已審過一輪（job `task-mxwl3iio-oc0103`，9 條，3 critical），本版全部納入；#1 的做法改為「帳號不一致就不收」，理由見 spec §3。

Spec：`docs/specs/2026-12-21-quota-and-accounts-spec.md`（§2 憑證規則、§3 形狀、§4 來源、§5 節奏是驗收依據）。
兩張 PR：**PR-1** ＝ Task 0–4（不碰權杖），**PR-2** ＝ Task 5–8。每個 task 一個 commit，TDD。

## 測試分層

- 開發中：`pdx test go-pkg <套件>`；動到鎖或 goroutine 的套件加 `pdx test go-race <套件>`。
- PR merge 前（併入最新 `origin/main` 之後）：`pdx test go-changed <改到的套件…>`＋`pdx test lint`。
- 不跑 `go test ./...`；不在測試裡碰真的 `~/.claude`、`~/.codex`、鑰匙圈或外部網路。

## 套件配置

| 路徑 | 內容 | 相依 |
|---|---|---|
| `internal/quota/` | 型別、合併、statusLine 解析、帳號識別、各來源的取得與解析 | 標準庫、`nexen/hostcred`（只有 claude 來源） |
| `internal/module/quota/` | 模組、`quota.db`、HTTP、廣播、排程 | `internal/core`、`internal/quota` |

agent 模組不 import 模組套件：在 `internal/quota` 放 `const StatuslineKey = "quota.statusline"` 與
`type StatuslineSink interface{ ObserveStatusline(raw json.RawMessage) }`，由 quota 模組註冊，`handleAgentStatus` 用到時才 `Registry.Get`。

---

# PR-1

## Task 0 — 文件

commit spec 與本 plan：`docs(spec): quota display and account switching`。

## Task 1 — 型別與合併（`internal/quota/{types.go,merge.go,merge_test.go}`）

型別照 spec §3。函式：

```go
func AccountKey(provider, stable string) string               // sha256("<provider>:<stable>") 前 16 hex
func KindOf(minutes int) string                               // 300→5h、10080→7d、43200→30d（各 ±1 分鐘），其餘 other
func MergePoll(old, poll Reading, startedAt int64) Reading    // 完整讀數
func MergeStatusline(old Reading, w []Window) (Reading, bool) // 只更新帶來的視窗；bool＝可見值有變
func Same(a, b Reading) bool                                  // 忽略 At 與 Window.At，比其他欄位
```

視窗的鍵是 (Kind, Label, Minutes)。測試（每條一個 case）：

- `MergePoll`：整組取代；舊視窗 `At > startedAt` → 留舊的，**不論新讀數有沒有同鍵**（輪詢途中 statusLine 更新了 7d、而回應暫缺 7d 的序列要有測試）；`At <= startedAt` 且新讀數沒有 → 刪除；`Balances`、`Plan` 取新值。
- `MergePoll` 遇到 `State != ok`：保留舊 `Windows`、`Balances`、`Plan`、`At`，只換 `State`；`State` 為 `api_key` 時清空 `Windows`。
- `MergeStatusline`：重置時間早 >60 秒 → 丟；相差 ≤60 秒且百分比較小 → 丟；相差 ≤60 秒且相等 → 更新 `At`、bool 為 false；較大 → 接受、true；較晚 → 接受、true；沒有的視窗 → 新增；別的視窗不動；`State` 一律不改（`login_expired` 不會被重繪洗掉），舊讀數不存在時為 `ok`。
- 百分比夾在 0–100；NaN 丟掉該視窗。
- JSON：沒有的欄位不輸出（用一筆最小 Reading 比對完整字串）。

## Task 2 — statusLine 解析與帳號識別（`internal/quota/{statusline.go,identity.go}` 與測試）

```go
type Statusline struct { SessionID, ConfigDir string; Windows []Window }
func ParseStatusline(raw json.RawMessage, now int64) (Statusline, bool)
type Identity struct { AccountID, Label string }     // AccountID 已是 AccountKey 的結果；原始識別值不離開這個函式
func ClaudeIdentity(home, configDir, hostID string) (Identity, error) // stable＝accountUuid + "/" + organizationUuid
```

- `ConfigDir`＝`transcript_path` 中**最後一個** `/projects/` 之前的部分；沒有就回 false。
- `rate_limits.five_hour／seven_day`：`used_percentage`（數字）＋`resets_at`（epoch 秒，轉毫秒）；兩個都沒有 → false；其中一個格式不對只丟那一個。
- `ClaudeIdentity`：configDir 等於 `<home>/.claude` 時讀 `<home>/.claude.json`，否則 `<configDir>/.claude.json`；只解 `oauthAccount` 的三個欄位。
  檔案讀不到或解不開 → 錯誤（這次略過，不建立讀數）；檔案正常但沒有 `oauthAccount`／`accountUuid` → 用 spec §3 的主機範圍識別。
  statusLine 與 OAuth 兩個來源**都只經這個函式**取得帳號。
- 測試：檔案不存在、壞 JSON、缺 `oauthAccount`、缺 `accountUuid`；同一組 uuid 在兩個不同 home／hostID 得到相同 AccountID；結果不含原始 uuid；fixture 為手寫的合成值（`00000000-…`、`user@example.com`）；確認回傳值與錯誤路徑都不含檔案其他內容。

`transcript_path` 來自 hook，不可信：模組只接受已知的設定目錄（第 1 期只有 `<home>/.claude`，第 5 期加入受管目錄），其餘忽略，**不拿它組路徑去讀檔**。

## Task 3 — 模組、儲存、API、事件（`internal/module/quota/{module.go,store.go,handler.go}` 與測試）

照 `internal/module/notify` 的樣子（Init 軟失敗、`Status()["ready"]`、Stop／Close）。

- `quota.db`：`readings(provider TEXT, account_id TEXT, value TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(provider, account_id))`，`value` 是 Reading JSON；
  `sessions(session_id TEXT PRIMARY KEY, provider TEXT NOT NULL, account_id TEXT NOT NULL, at INTEGER NOT NULL)`，`at` 是最近一次看到（每天最多更新一次），**不清理**：忘掉的 session 回來時會被記到當時登入的帳號；檔與 `-wal`、`-shm` 為 0600。壞掉的單列略過，不讓整個模組停用。
- 記憶體為準，一把鎖。可見值有變時立刻寫 DB 並 `Events.Broadcast("", "quota.changed", "{}")`（只是通知、不帶讀數：手機聽得到 host-events 但不得讀用量）；只有 `At` 變時最多每 5 分鐘寫一次、不廣播。寫入與廣播都在鎖外做，但要保證後寫的值不會被先前的舊值蓋掉（收件與寫入同一個 goroutine，HTTP 只放進有上限的佇列、滿了就丟；寫入失敗每分鐘重試；`Stop` 時沖完）。
- `ObserveStatusline(raw)`：解析 → 設定目錄須為已知 → **同一 session 的視窗值與上次相同就返回** → 識別（每次重讀，不快取：剛重新登入時快取會把第一筆記到舊帳號）→
  **查 `sessions`：第一次看到就記下帳號；記錄的帳號與現在的不同就返回** → `MergeStatusline`。
  「每個 session 上次的值」存在記憶體，上限 512 筆，滿了刪最舊；自檢用的 nonce 流量在 agent 模組那邊就不會走到這裡。
- `GET /api/quota`：`{"readings":[…]}`，依 provider、account_id 排序；沒有讀數時是 `[]` 不是 `null`；`Cache-Control: no-store`。
- 測試：重開 store 後 `GET` 仍回讀數；兩個 session 交錯；帳號換掉後，舊 session 重送相同值**或送出新值**都不會寫到新舊任一帳號，新 session 則記到新帳號，重開 store 後仍然如此；未知設定目錄被忽略；只有 `At` 變時不廣播；`-race` 併發 observe＋GET。

## Task 4 — 接線

- `internal/module/agent/handler.go` `handleAgentStatus`：在 `recordContextUsage` 之後呼叫 sink（取不到就略過）。測試：真的 POST 一筆 → sink 收到原始內容；nonce 流量收不到；沒有註冊 sink 時照常。
- `cmd/pdx/main.go` `registerServeModules` 掛上模組；`GET /api/quota` **不**加進 `cmd/pdx/device_scope.go`（只給 admin token；`label` 是 email）；在 `device_scope_test.go` 的「裝置 token 不得到達」清單加 `GET /api/quota`。
- `internal/core/info_handler.go`：`moduleReady("quota")` → `quota.v1`；測試照 `info_notify_test.go`，**另加一條真模組註冊 → `/api/info` 出現 `quota.v1`** 的測試（放在 `cmd/pdx`，用 `realDaemonMux`）。
- 新檔要能過 `execstat` 守門（這張 PR 沒有任何 exec）。

---

# PR-2

## Task 5 — 共用的取得器（`internal/quota/fetch.go` 與測試）

```go
type Source interface {
    Provider() string
    Account() (Identity, error)                       // 目前登入的帳號，只讀識別欄位、不碰權杖；ErrNoLogin
    Credential(ctx context.Context) (Cred, error)      // ErrNoLogin | ErrExpired | ErrAPIKey | 其他
    Fetch(ctx context.Context, c Cred) (Reading, error) // *HTTPError{Status, RetryAfter} 或其他錯誤
}
type Cred struct { Token, Fingerprint string; Identity; Plan string; extra map[string]string } // Fingerprint＝sha256(Token) 前 16 hex
func getJSON(ctx context.Context, client *http.Client, req *http.Request, out any) error
```

- `Cred` 實作 `String()`、`GoString()`、`MarshalJSON()`，一律只回 `"[redacted]"`；測試用 `%v`、`%+v`、`%#v`、`json.Marshal` 各驗一次。
- `NewClient()`：逾時 10 秒，自建 `http.Transport` 且 `Proxy: nil`，`CheckRedirect` 回 `http.ErrUseLastResponse`，3xx 當錯誤。
- `getJSON`：本文上限 1 MiB（超過就錯誤）；錯誤訊息只含狀態碼或分類，**不含本文、不含標頭**；`Retry-After` 接受秒數與 HTTP 日期，上限 24 小時。
- 測試：302 到另一台 `httptest` 時第二台收不到任何請求；設了 `HTTPS_PROXY`／`HTTP_PROXY` 指向假 proxy 時它收不到請求；每個來源的預設 base URL 是 spec §4 的 https 主機名；429 兩種格式；本文過大；401 的錯誤字串不含伺服器回的本文。

## Task 6 — Claude 來源（`internal/quota/claude.go` 與測試）

- 帳號：`ClaudeIdentity`（與 statusLine 同一個函式）。`Credential` 在讀權杖之前與之後各取一次帳號，不同就回錯誤（這輪跳過）：登入時兩個檔不是同時換的。測試：同一份 `.claude.json` 經 statusLine 與 OAuth 得到同一個 `account_id`。
- 憑證：`hostcred.Reader{Path: <configDir>/.credentials.json, Service: hostcred.DefaultKeychainService, KeychainRun: 注入}`。
  兩份可用憑證的權杖不同時，分不出是誰的 → 回錯誤、這輪跳過（不記到別人名下）。全部不可用時：鑰匙圈鎖住或沒回應 → 一般錯誤；任一份過期 → `ErrExpired`；兩邊都確定沒有 → `ErrNoLogin`；其他（半寫的檔案等）→ 一般錯誤。
  方案由 `Raw` 的 `claudeAiOauth.subscriptionType`；`rateLimitTier` 符合 `max_(\d+x)$` 時寫成 `max_20x` 這種。
  只有模組在正式組裝時傳入 `hostcred.RunSecurity`；測試沒傳就是沒有鑰匙圈。
- 請求：`GET /api/oauth/usage`，標頭 `Authorization`、`anthropic-beta: oauth-2025-04-20`、`User-Agent` 用 `usageapi.DefaultUserAgent`。
- 解析（寬鬆；欄位不對只丟那一項）：
  - `five_hour`、`seven_day`：`utilization` 或 `used_percentage`，0–100；`resets_at` 接受 ISO、epoch 秒、epoch 毫秒（>1e10 視為毫秒）；整個為 null 或缺百分比 → 沒有這個視窗，**不補 0**。
  - `limits[]` 中 `kind=="weekly_scoped"` 且有 `scope.model.display_name` → `Kind:"model"`、`Label:<display_name>`、10080 分鐘。沒有時才依序看 `fable_weekly`、`fable_seven_day`、`seven_day_fable`（Label `Fable`）。
  - 額外用量：先看 `spend{enabled, used, limit, balance}`，金額為 `{amount_minor, currency, exponent}`（exponent 預設 2，0–6 以外丟掉）；沒有才看舊的 `extra_usage{is_enabled, monthly_limit, used_credits, currency, decimal_places}`。沒啟用且沒有餘額 → 不輸出。
- API key 計費：沒有任何 OAuth 憑證時一律 `ErrNoLogin`（這台沒有這種登入可驗；型別保留 `api_key` 給 Codex 用）。

## Task 7 — Codex 來源（`internal/quota/codex.go` 與測試）

- 憑證：`<codexHome>/auth.json`。`auth_mode` 為 `chatgpt`、`chatgptAuthTokens` 或缺席且有 `tokens.access_token` 才算登入；`auth_mode=="apikey"` 或只有 `OPENAI_API_KEY` → `ErrAPIKey`。
  帳號＝`AccountKey("codex", tokens.account_id)`（缺席時用主機範圍），原始值只放在 `extra` 供標頭使用；Label＝`id_token` 內容的 `email`（只解碼、不驗章，失敗就沒有 Label）；access token 的 `exp` 已過 → `ErrExpired`。
- 請求：`GET /backend-api/wham/usage`，標頭 `Authorization`、`ChatGPT-Account-Id`、`User-Agent: purdex`、`Accept: application/json`（實測 200）。
- 解析：`rate_limit.primary_window`、`secondary_window` 依 `limit_window_seconds/60` 用 `KindOf` 歸類，`reset_at` 秒轉毫秒，null 就沒有；兩個都沒有時才用 `spend_control.individual_limit.remaining_percent` 產生 30d；
  `credits.has_credits || unlimited` 時輸出 `credits`，`balance` 可能是字串或數字；`plan_type` → Plan。
- 測試一定要有「primary 是 604800、secondary 為 null」這個實測形狀，結果只有一個 7d 視窗。

## Task 8 — 排程（`internal/module/quota/poller.go` 與測試，`-race`）

```go
// slots map[slotKey]*slot，slotKey＝{provider, accountID}；從 quota.db 的 schedule 表載入
type slot struct { nextAt, lastStart time.Time; backoff time.Duration; rejected string }
```

與第 1 期的接法：

- 多一個 poller goroutine，**逐來源依序**做「讀憑證 → 判斷 → 發請求 → 套用」，所以同一時間最多一個請求，不需要 inflight 狀態。slots 只有它碰。
- 套用讀數：在 `m.mu` 內對最新的 `m.readings` 做 `MergePoll` 並標 `dirty`，再以容量 1 的 `kick` 叫醒既有的 worker；**寫 `readings` 與廣播仍只由 worker 做**。`schedule` 表由 poller 自己寫。
- `GET` 的「目前登入」改成對每個來源呼叫 `Account()`：不必等第一次輪詢就有答案。`ErrNoLogin` 不輸出該供應商。
- 模組建構子改成 `New(home string, sources ...quota.Source)`；第 1 期的 `provider` 常數只留給 statusLine 用。`cmd/pdx` 的真模組測試不得讓來源讀到真的家目錄或鑰匙圈：沒有訂閱者、沒有 `GET` 時 poller 本來就不讀憑證，另外確認沒有測試在 `realDaemonMux` 上 `Start` 模組並打 `/api/quota`。

- `schedule(provider, account_id, last_start, next_at, backoff_ms, rejected, PRIMARY KEY(provider, account_id))`：**發請求之前**先寫 `last_start`，結果出來再寫其餘；寫不進去就不發。
- 「可以發」只有一個判斷函式：`now >= max(nextAt, lastStart+5m)` 且指紋不等於 `rejected`；ticker、`refresh=1`、換帳號都經過它。
- 每 30 秒看一次（時鐘與 ticker 可注入）；`watched()` ＝ `Events.HasSubscribers()` 或 15 分鐘內有 `GET /api/quota`。沒人看就不讀憑證也不發請求。
- 每輪逐來源：讀憑證 →
  - `ErrNoLogin`：`GET` 不再輸出該供應商（spec §3「沒登入的不出現」），DB 的列保留，憑證回來再顯示。讀憑證時的 I/O 錯誤不算沒登入，維持原狀。
    `GET` 只輸出「目前登入」的帳號；換帳號後舊帳號的列留在 DB、不輸出。PR-1 沒有排程，目前登入由 `ClaudeIdentity` 判定。
  - `ErrExpired`：目前帳號設 `login_expired`，保留讀數。
  - `ErrAPIKey`：`api_key`，帳號鍵用 host 範圍。
  - 有憑證：指紋等於 `rejected` 就跳過，並隔 5 分鐘才再讀憑證（不要每 30 秒讀一次鑰匙圈；`refresh=1` 可立即再讀）；到 `nextAt` 才發。
- 結果：成功 → `MergePoll`、`backoff=0`、`nextAt=+15m`、狀態 `ok`；401／403 → 記 `rejected`、`login_expired`；429 → `rate_limited`，`nextAt=+Retry-After`，沒有就 15m 起加倍封頂 4h；其他 → `error`，15m 起加倍封頂 1h。
- 帳號換了（`AccountID` 不同）→ 立刻可問，但仍守 5 分鐘下限；退讓與指紋跟著帳號走，不跟著來源走。請求回來時如果登入的帳號已經不是請求時那個，結果仍記在請求時的帳號名下。
- `GET /api/quota?refresh=1`：把沒在退讓中、且距 `lastStart` ≥5 分鐘的 slot 的 `nextAt` 設成現在並喚醒，立即回現有讀數。
- `Stop` 的順序：不再接受新的 observe／refresh → 取消並等 poller 與進行中的請求 → 沖完寫入 goroutine → `Close` 才關 DB。
- 測試（假時鐘、計數的假 Source）：一小時內平常 4 次、瘋狂 `refresh=1` 最多 12 次；沒人看 0 次；同一 slot 不並行；429 期間 `refresh=1` 不發；被拒的權杖不重送，換了指紋才送；`login_expired` 時舊視窗還在；切換帳號時的結果歸屬；A 被 429／401 → 切到 B 正常 → 切回 A 仍受原限制；重建模組（同一個 DB）後上限、退讓、被拒指紋都還在；`Retry-After: 0` 與過期日期仍隔 5 分鐘；請求完成與 `Stop` 同時發生不 panic、不卡住、不遺失已合併的讀數；用可辨識的假權杖走完成功、401、429、解析失敗，`GET /api/quota`、`quota.changed`、`quota.db` 檔案內容與擷取的 log 都不含它。
- 「目前登入的帳號」變了（含登出與登入；暫時讀不到不算）就廣播 `quota.changed`（`GET` 的內容因此不同，即使沒有新讀數；事件本身仍是 `{}`）。
- 正式組裝：Claude 與 Codex 兩個來源，只掛系統預設目錄；`KeychainRun: hostcred.RunSecurity`。

## 驗收（PR-2 之後，由 lead 部署）

`GET /api/quota` 在 mlab 與 air26 都有 Claude 與 Codex 讀數，兩台的 `account_id` 相同；daemon log 沒有任何權杖片段。
