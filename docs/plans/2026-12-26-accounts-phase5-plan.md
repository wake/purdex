# 第 5 期 plan：帳號目錄、選取、注入、登入 session、各帳號的額度

2026-12-26。spec：`docs/specs/2026-12-21-quota-and-accounts-spec.md`（§2 憑證規則、§6 帳號、§7 介面、§8 第 5 期）。
第 5 期拆三張 PR（每張 ≤800 行）：5a 帳號核心與注入、5b 帳號 API 與登入 session、5c 各帳號的額度。依序疊在最新 main 上，前一張合併才開下一張。

## 0. 還在等真 CLI 驗證的假設

使用者要在 mlab 用第二個 Claude 帳號登入一次（`~/.local/share/purdex-lead/quota-accounts/verify-accounts.sh`）。下表是驗證不過時要改的地方；不依賴驗證的部分先做。

**閘門（取代 spec §8「第 5 期開工前」的字面要求，lead 2026-12-26 指示等驗證時不停工）**：5a 只寫程式，沒有任何路徑能建帳號（沒有 API），選取檔不存在時注入是空的，所以先做、可以合併。
**5b（第一個能建帳號的 PR）要等「兩個帳號互不覆蓋」與「登入前後預設帳號相同」都 PASS 才合併**；不過就停在 5b、回 spec §6.1 重想。開發與測試全程只用假 CLI 與暫存目錄，不執行任何登入。

已自己實測（2026-12-26，claude 2.1.358，空的暫存設定目錄、未登入、`projects` 連到另一個目錄）：hook 收到的 `transcript_path` 是**沒解析連結**的 `<設定目錄>/projects/…`，對話檔沿連結寫進目標目錄。所以 statusLine 用設定目錄比對可以分出帳號；statusLine 本身用同一個值，5c 在真機上再看一次。

| 假設 | 驗證項 | 依賴它的地方 | 不過時怎麼改 |
|---|---|---|---|
| 新目錄的 `projects` 連回預設目錄後，換帳號能 `--resume` 同一個對話 | spec §8 第 2 項 | 5a 連結清單；第 7 期「用其他帳號重新開始」 | `projects` 改成不連；第 7 期改成「用其他帳號開新對話」，spec §6.4 改寫 |
| 兩個目錄同時登入不互相覆蓋（含刷新後） | 第 3 項＋登入前後比對預設帳號 | 整個做法 | 停下回 spec §6.1 重想，5b 以後不開工 |
| 已登入目錄把認證變數設成空字串等同沒設 | 第 4 項 | 5a `Env()` | 改用 `env -u` 包在送進分頁的指令裡，或不帶這三個變數、只在文件註明 |
| 非預設目錄的鑰匙圈項目名是 `Claude Code-credentials-<sha256(目錄)[:8]>` | 腳本第 4 項 | 5c 讀新增帳號的 Claude 額度 | 照實測結果改 `quota.ClaudeKeychainService`；查不到就該帳號只靠 statusLine |
| Codex 寫 `config.toml` 時沿著連結寫回原檔 | 沒有驗（要第二個 Codex 登入） | 5a Codex 連結清單 | 先照連結做；日後驗證若發現被換成實體檔，List 時標出、不自動修 |

## 5a：帳號核心與 session 注入（不含 HTTP）

### 新套件 `internal/accounts`

- `Store{root, home, hostID}`，`root = <data_dir>/accounts`（0700）。帳號＝`<root>/<provider>/<id>/`（0700），`id` 是 8 位小寫 hex（crypto/rand），`default` 保留給系統預設。
  provider 只收 `claude`、`codex`；其他一律 `ErrUnknownProvider`。
- `Create(provider) (Account, error)`：建目錄；預設目錄裡**存在的**共用項目各建一條 symlink（清單照 spec §6.1，寫成常數）；Claude 的 `projects` 不存在時先建（5c1 補，見 spec §6.1 的例外）。
  Claude 另寫 `.claude.json`（0600），只取 `~/.claude.json` 的 `theme`、`mcpServers`、`projects.*.hasTrustDialogAccepted`，加上 `hasCompletedOnboarding: true`；不含 `oauthAccount`。來源檔沒有或壞掉就只寫 `{"hasCompletedOnboarding":true}`。
  任一步失敗就移除剛建的目錄（`os.RemoveAll` 不跟隨連結；有測試釘住連結目標的內容還在）。
- `List() ([]Account, error)`：每家先列 `default`，再依建立時間列目錄。每一筆讀身分：Claude 用 `quota.ClaudeIdentity`、Codex 用 `quota.NewCodex(dir, hostID).Account()`。
  `LoggedIn` ＝ 讀得到供應商自己的帳號識別（不是 host-scoped 的後備 id）；為此在 `internal/quota` 加 `IsHostScoped(Identity) bool`（identity 多一個不輸出的欄位），不在 accounts 重算公式。
  `Email` 取 identity 的 Label；`Plan` 在 5a 留空，5c 由額度讀數補上。`AccountID` 留著給 5b 判重複與 5c 對應讀數，不對外。
- `Select(provider, id) error`：`default` 或已登入的帳號；未登入 `ErrNotLoggedIn`，不存在 `ErrNotFound`。選取存 `<root>/selection.json`（0600，暫存檔＋rename）。選到的帳號後來不見或登出，`Env()` 與 List 都當成選了 `default`，不改檔。
- `Remove(provider, id) error`：`default` 拒絕；`os.RemoveAll`；被選取的話選取改回 `default`。還有 tmux session 用著它就拒絕（`ErrInUse`，見 5b），不刪開著的 session 正在用的目錄。鑰匙圈裡該目錄的登入項目不動（daemon 不碰憑證，spec §2）；在 5b 的回應說明裡不提，第 6 期介面另議。
- `Env() []string`：對每家「選取的非預設、目錄在、已登入」的帳號：
  - Claude：`CLAUDE_CONFIG_DIR=<dir>`、`ANTHROPIC_API_KEY=`、`ANTHROPIC_AUTH_TOKEN=`、`CLAUDE_CODE_OAUTH_TOKEN=`
  - Codex：`CODEX_HOME=<dir>`
  選系統預設就不帶任何變數。`EnvFor(provider, id)` 同樣的變數但不看登入（給登入 session 用）。
- 以 `accounts.EnvKey` 註冊進 core 的 service registry（由 5b 的模組註冊）；介面 `EnvSource{ SessionEnv() []string }` 定義在 `internal/accounts`。
- `Dirs(provider) []string`：新增帳號的目錄快照（只看檔案系統、在 Store 自己的鎖內，不呼叫任何別的模組），給 5c 的 quota 用。
- 所有路徑只由 `root`、provider 白名單與 `id` 的格式（`^[0-9a-f]{8}$`）組成，API 傳進來的字串不直接拼路徑。

### 注入（spec §6.2：只有一個注入點）

- `internal/tmux`：`NewSessionContext(ctx, name, cwd string, env ...string)`、`NewSessionTaggedContext(ctx, name, cwd, option, value string, env ...string)`；
  `new-session` 之後插入每個 `-e K=V`（仍經 `newSessionCommand`，`claudeenv` 的全域 unset 在前）。每個值要符合 `^[A-Z_][A-Z0-9_]*=[^\n]*$`，不符就回錯、不建 session。
  variadic，既有呼叫點與測試不必改。`FakeExecutor` 記下每個 session 收到的 env 給測試讀。
- `SessionEnvValue(name, key string) (string, bool, error)`（`show-environment -t =name key`）：給 5b 判斷帳號目錄有沒有 session 在用。
- `internal/module/session`：`createSession(ctx, name, cwd, tag, env, override)`。沒有 override 時，從 registry 取 `accounts.EnvKey` 的 `SessionEnv()`；取不到就是空。
  新增 `CreateSessionEnv(name, cwd string, env []string)`（override，給登入 session）。不改 `SessionProvider` 介面（8 個假實作），呼叫端以型別斷言取這個方法。
- 新分頁、team member、復原、守門員都走 `createSession`，所以一起生效；Nexen worker 不經 tmux，不受影響。

### 測試（TDD）

- accounts：`t.TempDir()` 當 home 與 data_dir；建立後連結齊全、`.claude.json` 白名單（放一個假的 `oauthAccount` 確認沒被帶過去）、移除後連結目標內容還在、選取存取與回退、未登入不可選、`Env()` 各組合、id 與 provider 格式拒絕。
- tmux：`newSessionTaggedArgs` 與一般 new-session 的參數順序；不合格的 env 被拒；真 tmux（`-L <label>`、`unset TMUX`）：一般與 tagged 兩種各建一個帶 `-e FOO=bar` 的 session，`show-environment` 看得到，tagged 的 `-P` 輸出照樣解析得到 id 與 generation、user option 照樣設上；`SessionEnvValue` 有值、沒值兩種。
- session：fake registry 給 env，一般與 tagged 兩條 `createSession` 都把它交給 executor；tagged 的 set-option 失敗時 `dropHalfCreate` 照樣清掉；override 時不看 registry。
- team spawn 經 `CreateSessionTagged`，由 session 模組的 tagged 測試涵蓋；team 套件裡用真 session 模組的測試過不了 generation 探測（`tmuxInstanceFn` 未匯出），所以不另寫。nex 的 take-to-terminal 經 `CreateSession`；守門員自己執行 new-session，不注入（spec §6.2 已註明）。

## 5b：帳號 API 與登入 session

### 模組 `internal/module/accounts`

- `New(tx tmux.Executor)`（送登入指令用）。Init：`Store` 開在 `<data_dir>/accounts`，註冊 `accounts.EnvKey`；建 root 失敗就關模組（沒有路由、沒有能力），daemon 照常。
- 所有路由在 handler 開頭檢查 `isDevice || !devices.IsAdmin(ctx)` → 403；`cmd/pdx/device_scope.go` 不加；`device_scope_test.go` 釘住四條都 403。
- `GET /api/accounts` → `{"accounts":[{"id","provider","email"?,"plan"?,"logged_in","selected"}]}`。只有這六個欄位，沒有的值不輸出。
- `POST /api/accounts {"provider"}` → 建目錄，`CreateSessionEnv("login-<provider>-<id>", home, EnvFor(...))`，送鍵 `claude auth login && exit`／`codex login --device-auth && exit` 加 Enter。
  成功登入後分頁自己結束；失敗就留著讓使用者看。回 201 `{"account":{…},"session":{"code":"…"}}`（code 給第 6 期開分頁）。建 session 失敗就移除目錄、回 500（訊息只有分類）。
- `PUT /api/accounts/selection {"provider","id"}` → 204；404 `not_found`；409 `not_logged_in`；400 `unknown_provider`。
- `DELETE /api/accounts/{provider}/{id}` → 204；`default` 回 400；還有 tmux session 的 `CLAUDE_CONFIG_DIR`／`CODEX_HOME` 等於它的目錄就回 409 `in_use` `{"sessions":N}`（逐個 session 問 `SessionEnvValue`），不刪。
- 登入觀察：POST 之後每 2 秒看一次，最多 20 分鐘，`Stop` 時結束。**完成條件是身分與憑證都讀得到**（spec §6.3「以憑證是否出現判斷」）：Claude 用 `quota.NewClaude(…).Credential(ctx)` 成功或 `ErrExpired`（與 quota 同一個注入的鑰匙圈讀取函式，測試注入假的）；Codex 是 `auth.json` 的 `tokens` 讀得到。
  只寫了身分、憑證還讀不到時不算完成。完成時：與預設或其他帳號的 `AccountID` 相同 → 先結束登入用的 tmux session（只結束自己建的那一個，以 POST 時記下的 tmux id 與 generation 比對），再移除新目錄，廣播 `accounts.changed` `{"duplicate_of":"<provider>/<id>"}`；不同就廣播 `{}`。
  逾時不刪（使用者可能晚點才登），List 照實顯示未登入。建立、選取、移除也廣播 `{}`。事件只帶 id，不帶 email。
- 能力 `accounts.v1`，隨模組 ready（`internal/core/info_handler.go` 的 `capabilityList`）。
- 不在 log 寫 email；log 只寫 provider、id 與分類。

### 5a 合併後補上的（2026-12-26，攻擊方與 lead）

- **刪除與建立的競態**：session 模組匯出 `LockCreates(ctx) (unlock func(), error)`（就是 `createMu`）。DELETE 拿著這把鎖做「列 tmux session → 逐個 `SessionEnvValue` → 判斷 in_use → 移除目錄」，所以不會有「已經讀到帳號 env、還沒建出 session」的 create 夾在中間（5a 已把讀 env 移進 `createMu`）。登入觀察移除重複帳號時也拿這把鎖。
- **`ClaudeKeychainService(home, dir)`** 從 5c 提前到 5b：登入觀察要用它判斷新目錄的憑證出現了沒（等驗證第 4 項）。
- **`.claude.json` 的內容**（含複製來的 `mcpServers`，可能有標頭的值）不得出現在任何 API 回應、事件、log 與錯誤訊息：測試在預設的 `~/.claude.json` 放可辨識的假值（`FAKE-HEADER-do-not-leak`），走完建立、列出、選取、刪除、登入完成、重複、各種失敗，檢查所有回應本文、廣播內容與擷取到的 log 都沒有它；憑證同樣用 `FAKE-TOKEN-do-not-leak` 檢查。
- **≤800 行**（程式加測試）。實作後是 875 行，所以拆成兩張：**5b1** 是四條路由、登入 session、`accounts.v1`、洩漏測試；**5b2** 是登入觀察（完成判斷、重複帳號移除、完成事件）。5b1 只先單獨合併時，新增帳號照樣能登入、能選；`logged_in` 由 List 讀身分判斷，只是重複帳號要到 5b2 才會被自動移除。兩張都等驗證 PASS 才合併。

### 測試

handler 每條路由（admin／device token、錯誤碼、回應只有六個欄位）；POST 用 fake executor 確認送出的鍵與 env；DELETE 遇到用著該目錄的 session 回 409 且目錄還在；
登入觀察：只寫身分、憑證讀不到 → 不完成；兩者都有 → 完成；重複帳號 → 登入 session 先被結束、目錄才被移除（fake 記錄順序）；模組 Init 失敗時沒有路由與能力。

## 5c：各帳號的額度

- `internal/quota`：`ClaudeKeychainService(home, dir)`：預設目錄回 `hostcred.DefaultKeychainService`，其他回 `Claude Code-credentials-<sha256(dir)[:8] hex>`（等驗證）；`NewClaude` 改用它。
- 來源的鍵：`quota.Source` 加一個方法 `Key() string`（provider＋設定目錄；Grok、Gemini 回 provider），所有以 provider 為鍵的狀態改成以 `Key()` 為鍵：`cur`、`noted`、`misread`，以及 poller 裡 `accountUnreadable` 等取「目前帳號」的地方（`poller.go` 現在以 provider 查 `cur`）。
- 動態來源：`quotamod.New` 多收一個 `extra func() []quota.Source`，由 `cmd/pdx/main.go` 組裝：向 registry 的 accounts 取 `Dirs("claude")`、`Dirs("codex")`，以目錄為鍵快取已建的 `quota.Claude`／`quota.Codex`（閉包自己的鎖），回傳新的切片。
  poller 每一輪開頭、handler 的 `body()` 各呼叫一次 `allSources()`（固定＋extra），拿到的切片之後不再改；來源物件建好後唯讀，所以不跟 poller 共用可變狀態。帳號移除後它的來源不再出現，`cur` 裡那個鍵隨之清掉，讀數不再回給 App（存檔與排程留著，鍵是帳號）。
- statusLine 的 `observe` 接受預設目錄或 `Dirs("claude")` 裡任一目錄（`filepath.Clean` 完全相等；連結不解析，見 §0 的實測）。
- `GET /api/quota`：讀數包含所有目前登入的帳號；`Reading` 加 `selected`（只增，`omitempty`）標出主機選取的帳號；回應加 `"sessions":{"<Claude session id>":"<account_id>"}`：store 以 `WHERE at >= now-48h ORDER BY at DESC LIMIT 512` 取（`Seen` 約一天才更新一次 `at`，所以邊界用 48 小時）；過舊的列不刪，查詢不會回。
- accounts 的 `plan` 由 quota 讀數補上：quota 以 `quota.PlansKey` 註冊 `Plans() map[string]string`（account_id → plan，只在 `m.mu` 內讀 `readings`，不呼叫別的模組）；accounts 的 GET 在 Store 鎖外呼叫它。
  quota 只呼叫 accounts 的 `Dirs`，accounts 只呼叫 quota 的 `Plans`，兩者都不回呼，所以沒有遞迴或鎖順序問題；各加一條測試以假的對方確認不回呼。
- SPA（`spa/src/lib/quota/`）：Claude 標籤取「這個 session 的帳號」，沒有就取 `selected`，再沒有就第一筆；其他家取 `selected`。清單本來就一列一帳號，不改。
- 測試：第二個帳號目錄的 statusLine 被收下並記在它名下；兩個 Claude 帳號各自輪詢、各自退讓、一個讀不到時不清掉另一個的 30 秒計時與 log 狀態；帳號移除後讀數不再回；`sessions` 的 48 小時邊界與 512 上限；SPA 標籤挑選。§2 的洩漏測試加一個新增帳號的情境。
- 實作時 grep 讀 `transcript_path` 的其他程式（agent 模組的位置檢查等），確認 `<data_dir>/accounts/…/projects/…` 這種沒解析連結的路徑不會被拒，在 PR 說明列出。

## 不在第 5 期

從已結束的對話復原時用原本的帳號、「用其他帳號重新開始」都需要逐次指定帳號，放第 7 期一起做（5a 的 `CreateSessionEnv` 已經留好入口）。設定頁是第 6 期。

## 測試與檢查

開發中只跑改到的套件（`pdx test go-pkg ./internal/accounts ./internal/tmux ./internal/module/session …`）；動到鎖或 goroutine 的套件加 `go-race`。
PR 層：`pdx test go-changed <套件>`＋`pdx test lint`；5c 另跑 SPA 的 `spa-related`＋十個守門檔＋`tsc-force`。新增測試做突變測試。
