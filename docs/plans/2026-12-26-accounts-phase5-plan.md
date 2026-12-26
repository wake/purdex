# 第 5 期 plan：帳號目錄、選取、注入、登入 session、各帳號的額度

2026-12-26。spec：`docs/specs/2026-12-21-quota-and-accounts-spec.md`（§2 憑證規則、§6 帳號、§7 介面、§8 第 5 期）。
第 5 期拆三張 PR（每張 ≤800 行）：5a 帳號核心與注入、5b 帳號 API 與登入 session、5c 各帳號的額度。依序疊在最新 main 上，前一張合併才開下一張。

## 0. 還在等真 CLI 驗證的假設

使用者要在 mlab 用第二個 Claude 帳號登入一次（`~/.local/share/purdex-lead/quota-accounts/verify-accounts.sh`）。下表是驗證不過時要改的地方；不依賴驗證的部分先做。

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
- `Create(provider) (Account, error)`：建目錄；預設目錄裡**存在的**共用項目各建一條 symlink（清單照 spec §6.1，寫成常數）。
  Claude 另寫 `.claude.json`（0600），只取 `~/.claude.json` 的 `theme`、`mcpServers`、`projects.*.hasTrustDialogAccepted`，加上 `hasCompletedOnboarding: true`；不含 `oauthAccount`。來源檔沒有或壞掉就只寫 `{"hasCompletedOnboarding":true}`。
  任一步失敗就移除剛建的目錄（`os.RemoveAll` 不跟隨連結；有測試釘住連結目標的內容還在）。
- `List() ([]Account, error)`：每家先列 `default`，再依建立時間列目錄。每一筆讀身分：Claude 用 `quota.ClaudeIdentity`、Codex 用 `quota.NewCodex(dir, hostID).Account()`。
  `LoggedIn` ＝ 讀得到供應商自己的帳號識別（不是 host-scoped 的後備 id）；為此在 `internal/quota` 加 `IsHostScoped(Identity) bool`（identity 多一個不輸出的欄位），不在 accounts 重算公式。
  `Email` 取 identity 的 Label；`Plan` 在 5a 留空，5c 由額度讀數補上。`AccountID` 留著給 5b 判重複與 5c 對應讀數，不對外。
- `Select(provider, id) error`：`default` 或已登入的帳號；未登入 `ErrNotLoggedIn`，不存在 `ErrNotFound`。選取存 `<root>/selection.json`（0600，暫存檔＋rename）。選到的帳號後來不見或登出，`Env()` 與 List 都當成選了 `default`，不改檔。
- `Remove(provider, id) error`：`default` 拒絕；`os.RemoveAll`；被選取的話選取改回 `default`。鑰匙圈裡該目錄的登入項目不動（daemon 不碰憑證，spec §2）；在 5b 的回應說明裡不提，第 6 期介面另議。
- `Env() []string`：對每家「選取的非預設、目錄在、已登入」的帳號：
  - Claude：`CLAUDE_CONFIG_DIR=<dir>`、`ANTHROPIC_API_KEY=`、`ANTHROPIC_AUTH_TOKEN=`、`CLAUDE_CODE_OAUTH_TOKEN=`
  - Codex：`CODEX_HOME=<dir>`
  選系統預設就不帶任何變數。`EnvFor(provider, id)` 同樣的變數但不看登入（給登入 session 用）。
- 以 `accounts.EnvKey` 註冊進 core 的 service registry（由 5b 的模組註冊）；介面 `EnvSource{ SessionEnv() []string }` 定義在 `internal/accounts`。
- 所有路徑只由 `root`、provider 白名單與 `id` 的格式（`^[0-9a-f]{8}$`）組成，API 傳進來的字串不直接拼路徑。

### 注入（spec §6.2：只有一個注入點）

- `internal/tmux`：`NewSessionContext(ctx, name, cwd string, env ...string)`、`NewSessionTaggedContext(ctx, name, cwd, option, value string, env ...string)`；
  `new-session` 之後插入每個 `-e K=V`（仍經 `newSessionCommand`，`claudeenv` 的全域 unset 在前）。每個值要符合 `^[A-Z_][A-Z0-9_]*=[^\n]*$`，不符就回錯、不建 session。
  variadic，既有呼叫點與測試不必改。`FakeExecutor` 記下每個 session 收到的 env 給測試讀。
- `internal/module/session`：`createSession(ctx, name, cwd, tag, env, override)`。沒有 override 時，從 registry 取 `accounts.EnvKey` 的 `SessionEnv()`；取不到就是空。
  新增 `CreateSessionEnv(name, cwd string, env []string)`（override，給登入 session）。不改 `SessionProvider` 介面（8 個假實作），呼叫端以型別斷言取這個方法。
- 新分頁、team member、復原、守門員都走 `createSession`，所以一起生效；Nexen worker 不經 tmux，不受影響。

### 測試（TDD）

- accounts：`t.TempDir()` 當 home 與 data_dir；建立後連結齊全、`.claude.json` 白名單（放一個假的 `oauthAccount` 確認沒被帶過去）、移除後連結目標內容還在、選取存取與回退、未登入不可選、`Env()` 各組合、id 與 provider 格式拒絕。
- tmux：`newSessionTaggedArgs` 與一般 new-session 的參數順序；不合格的 env 被拒；真 tmux（`-L <label>`、`unset TMUX`）建一個帶 `-e FOO=bar` 的 session，`show-environment` 看得到。
- session：fake registry 給 env，`createSession` 把它交給 executor；override 時不看 registry。

## 5b：帳號 API 與登入 session

### 模組 `internal/module/accounts`

- `New(tx tmux.Executor)`（送登入指令用）。Init：`Store` 開在 `<data_dir>/accounts`，註冊 `accounts.EnvKey`；建 root 失敗就關模組（沒有路由、沒有能力），daemon 照常。
- 所有路由在 handler 開頭檢查 `isDevice || !devices.IsAdmin(ctx)` → 403；`cmd/pdx/device_scope.go` 不加；`device_scope_test.go` 釘住四條都 403。
- `GET /api/accounts` → `{"accounts":[{"id","provider","email"?,"plan"?,"logged_in","selected"}]}`。只有這六個欄位，沒有的值不輸出。
- `POST /api/accounts {"provider"}` → 建目錄，`CreateSessionEnv("login-<provider>-<id>", home, EnvFor(...))`，送鍵 `claude auth login && exit`／`codex login --device-auth && exit` 加 Enter。
  成功登入後分頁自己結束；失敗就留著讓使用者看。回 201 `{"account":{…},"session":{"code":"…"}}`（code 給第 6 期開分頁）。建 session 失敗就移除目錄、回 500（訊息只有分類）。
- `PUT /api/accounts/selection {"provider","id"}` → 204；404 `not_found`；409 `not_logged_in`；400 `unknown_provider`。
- `DELETE /api/accounts/{provider}/{id}` → 204；`default` 回 400。
- 登入觀察：POST 之後每 2 秒看一次那個目錄的身分，最多 20 分鐘，`Stop` 時結束。出現身分時：與預設或其他帳號的 `AccountID` 相同就移除新目錄，廣播 `accounts.changed` `{"duplicate_of":"<provider>/<id>"}`；不同就廣播 `{}`。
  逾時不刪（使用者可能晚點才登），List 照實顯示未登入。建立、選取、移除也廣播 `{}`。事件只帶 id，不帶 email。
- 能力 `accounts.v1`，隨模組 ready（`internal/core/info_handler.go` 的 `capabilityList`）。
- 不在 log 寫 email；log 只寫 provider、id 與分類。

### 測試

handler 每條路由（admin／device token、錯誤碼、回應只有六個欄位）；POST 用 fake executor 確認送出的鍵與 env；登入觀察用假的 `.claude.json`／`auth.json` 寫入觸發，含重複帳號被移除；模組 Init 失敗時沒有路由與能力。

## 5c：各帳號的額度

- `internal/quota`：`ClaudeKeychainService(home, dir)`：預設目錄回 `hostcred.DefaultKeychainService`，其他回 `Claude Code-credentials-<sha256(dir)[:8] hex>`（等驗證）；`NewClaude` 改用它。
- quota 模組：除了固定的預設來源，每一輪向 registry 的 accounts 要新增帳號的目錄，各建一個 Claude／Codex 來源（以目錄為鍵重用）；`cur` 改成以來源（provider＋目錄）為鍵。
  排程本來就以（provider, account）為鍵，不用改。statusLine 的 `observe` 接受預設目錄或任一帳號目錄（`filepath.Clean` 完全相等）。
- `GET /api/quota`：讀數包含所有目前登入的帳號；`Reading` 加 `selected`（只增，`omitempty`）標出主機選取的帳號；回應加 `"sessions":{"<Claude session id>":"<account_id>"}`，只列 24 小時內有 statusLine 的 session，最多 512 筆。
- accounts 的 `plan` 由 quota 讀數補上（同 `account_id`），透過 registry 介面，不互相 import 模組。
- SPA（`spa/src/lib/quota/`）：Claude 標籤取「這個 session 的帳號」，沒有就取 `selected`，再沒有就第一筆；其他家取 `selected`。清單本來就一列一帳號，不改。
- 測試：第二個帳號目錄的 statusLine 被收下並記在它名下；兩個帳號各自輪詢、各自退讓；`sessions` 對應；SPA 標籤挑選。§2 的洩漏測試加一個新增帳號的情境。

## 不在第 5 期

從已結束的對話復原時用原本的帳號、「用其他帳號重新開始」都需要逐次指定帳號，放第 7 期一起做（5a 的 `CreateSessionEnv` 已經留好入口）。設定頁是第 6 期。

## 測試與檢查

開發中只跑改到的套件（`pdx test go-pkg ./internal/accounts ./internal/tmux ./internal/module/session …`）；動到鎖或 goroutine 的套件加 `go-race`。
PR 層：`pdx test go-changed <套件>`＋`pdx test lint`；5c 另跑 SPA 的 `spa-related`＋十個守門檔＋`tsc-force`。新增測試做突變測試。
