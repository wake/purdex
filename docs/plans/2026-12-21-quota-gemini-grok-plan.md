# 額度線第 4 期 plan：Gemini 與 Grok 來源

spec：`docs/specs/2026-12-21-quota-and-accounts-spec.md` §2（憑證規則）、§3（形狀）、§4（來源）、§5（節奏）。框架（`quota.Source`、輪詢、合併、App 的標籤與清單）都在 main，這一期只加兩個來源、接線與兩家圖示。

**兩家都尚未以真帳號驗證**：mlab 與 air26 都沒有登入，也沒裝 CLI。測試用假伺服器；使用者在任一台登入後補驗，spec §4 的標註到那時才拿掉。

## 依據

| 事實 | 來源 |
|---|---|
| Gemini 登入是明文 `~/.gemini/oauth_creds.json`（`access_token`、`refresh_token`、`expiry_date` 毫秒）；只有設了 `GEMINI_FORCE_ENCRYPTED_FILE_STORAGE=true` 才改存加密檔 | 公開套件 `@google/gemini-cli` 0.74.1（2026-12-21 只讀不執行） |
| 目前帳號的 email 在 `~/.gemini/google_accounts.json` 的 `active`；憑證檔要求的 scope 沒有 `openid`，不能指望有 `id_token` | 同上 |
| OAuth client 是 `OAUTH_CLIENT_ID = "…"`、`OAUTH_CLIENT_SECRET = "…"` 兩個常數，在 `bundle/chunk-*.js`（四個檔都有，各約 17 MB） | 同上 |
| `retrieveUserQuota` 收 `{"project":…}`，回 `{"buckets":[{modelId, remainingFraction, resetTime, remainingAmount}]}`；沒有 `modelId` 或 `remainingFraction` 為 null 的 bucket，CLI 自己也跳過 | 同上 |
| `loadCodeAssist` 回 `cloudaicompanionProject`（字串）、`paidTier.name`、`currentTier.name`；方案名稱取前者優先 | 同上 |
| 舊版（npm、Homebrew）的 client 在 `gemini-cli-core/dist/src/code_assist/oauth2.js` | orca `gemini-cli-oauth-extractor.ts` |
| Grok 的登入檔、端點、標頭、欄位、備援端點 | orca `grok-auth.ts`、`grok-fetcher.ts`、`grok-usage-result.ts`；沒有第二個來源可對 |

## 與 orca 不同的地方（刻意）

- Gemini 換到的權杖**不寫回** `oauth_creds.json`（spec §2 第 2 條）。
- Grok 不替它跑 CLI 來刷新或取用量；`cursor::session` 當作沒登入（spec §4）。`auth.x.ai` 以外的 issuer 也不拿去問。
- 不讀 OpenCode 的 `auth.json` 當 Gemini 登入。
- 沒有百分比時不推算成 0%：orca 會在「週期吻合、不是免費方案、沒有花費」等條件都成立時補 0；我們沒有帳號可驗證，寧可畫「—」。
- Gemini 的 401 不在同一輪換權杖重試，照現有規則標 `login_expired`，憑證檔變了才再問。
- Gemini 的視窗用真的模型名，不照 orca 把數字相同的模型合成一個（數字分開後會忽然多出一列）。

## Reuse

| Need | Existing path:symbol | Decision | Reason |
|---|---|---|---|
| 來源介面、錯誤分類、權杖遮蔽 | `internal/quota/fetch.go:Source/HTTPError/Cred/newCred` | reuse | 不改介面 |
| 不轉址、不走 proxy、10 秒、1 MiB | `internal/quota/fetch.go:NewClient/getJSON` | reuse | POST 也適用 |
| 帳號識別與每台獨立的退路 | `internal/quota/types.go:AccountKey`、`codex.go:identity` 的 `host:` 寫法 | reuse | |
| 各區塊獨立解碼 | `internal/quota/codex.go:Fetch` | reuse 做法 | |
| 找已安裝的執行檔 | 標準庫 `exec.LookPath`＋`filepath.EvalSymlinks` | reuse | 只找路徑，不執行 |
| 洩漏測試 | `internal/module/quota/poller_test.go:TestNothingSecretLeaksOutOfThePoller` | extend | 改成對每個來源各跑一次 |
| 供應商圖示 | `spa/src/lib/agent-icons.tsx:getAgentIcon`、`lib/quota/text.ts:PROVIDER_AGENT` | extend | 圖檔 `gemini.svg`、`grok.svg` 已在相依套件裡 |

兩張 PR，各 ≤800 行。Grok 先做（沒有換權杖）。

# PR-4a：Grok 與兩家圖示

## Task 1 — `internal/quota/grok.go`（先寫 `grok_test.go`）

`Grok{GrokHome, HostID, BaseURL, Client}`，`NewGrok(grokHome, hostID)`；`GrokBaseURL = "https://cli-chat-proxy.grok.com"`。

- 讀 `<GrokHome>/auth.json`：物件，鍵是 issuer。只看 `https://auth.x.ai` 與 `https://auth.x.ai::…`，鍵先排序（Go 的 map 順序不固定）；取第一個有 `key` 且未過期的，沒有就取第一個有 `key` 的。逐項解碼，某一項壞掉不影響別項。沒有檔案或沒有符合的項目：`ErrNoLogin`；檔案壞掉：一般錯誤，文字不含內容與路徑。
- 識別：`user_id` 有值 → `AccountKey("grok", user_id+"/"+team_id)`，否則 `host:` 退路。`Label` 是 `email`。
- `Credential`：`expires_at` 可解析且已過 → `ErrExpired`；解析不了或沒有就照送。`extra` 放 `user_id`。
- `Fetch`：`GET /v1/billing?format=credits`，標頭 `Authorization`、`X-XAI-Token-Auth: xai-grok-cli`、`x-userid`（有才送）、`Accept`。內容可能包在 `config` 裡，也可能攤平。
  - `creditUsagePercent` 是非負有限數 → 一個視窗：`currentPeriod.type` 為 `USAGE_PERIOD_TYPE_MONTHLY` 是 `30d`／43200，其他是 `7d`／10080。
  - 否則 `monthlyLimit.val`、`used.val`（數字或數字字串）且上限大於 0 → `30d` 視窗。
  - 兩者都沒有 → 再問一次 `GET /v1/billing`，只看同一套規則；備援失敗就回那個錯誤，不當成「沒有額度」。
  - 還是沒有 → `ok`、沒有視窗。
  - 重置時間取 `currentPeriod.end`，沒有才用 `billingPeriodEnd`（ISO）。已用百分比夾在 0–100。
  - 方案取 `subscriptionTier`，去掉 `SUBSCRIPTION_TIER_` 前綴並轉小寫；兩次回應取先有的。

測試：登入檔各狀態（含 `cursor::session`、其他 issuer、過期與未過期並存、壞項目並存）；兩種包法；週／月；字串數字；上限 0；備援成功、備援失敗、兩次都沒有；送出的路徑與標頭；401 與 429。

## Task 2 — 接線與洩漏測試

- `cmd/pdx/main.go`：`quota.NewGrok(filepath.Join(home, ".grok"), hostID)` 接在 Codex 後；上方註解補上。
- `TestNothingSecretLeaksOutOfThePoller` 改成表格，每個來源各跑一次。
- `internal/core/info_handler.go` 的 `quota.v1` 註解改成「這台主機登入的各家帳號」。

## Task 3 — 圖示

`getAgentIcon` 認得 `gemini`、`grok`；`PROVIDER_AGENT` 補兩筆。測試：兩家都不再退回 `Gauge`。

`getAgentIcon` 的其他使用處（`useSessionAgentIndicator`、`worker-icon`）只傳現有的 agent 類型，不受影響。

# PR-4b：Gemini

## Task 4 — `internal/quota/geminicli.go`：找 OAuth client（先寫測試）

`findGeminiClient(home string) (id, secret string, ok bool)`，只讀檔、不執行任何東西：

1. 找 `gemini`：`exec.LookPath`，再試 `/opt/homebrew/bin`、`/usr/local/bin`、`<home>/.local/bin`、`<home>/.nvm/versions/node/*/bin`（daemon 的 PATH 不含 nvm）。每個候選都 `EvalSymlinks`。
2. 從實際檔案往上最多 8 層，找 `package.json` 的 `name` 是 `@google/gemini-cli` 的目錄。
3. 依序看：`node_modules/@google/gemini-cli-core/dist/src/code_assist/oauth2.js`、同層的 `../gemini-cli-core/dist/src/code_assist/oauth2.js`、`bundle/*.js`。兩個常數要在同一個檔案；單檔超過 32 MiB 跳過。
4. 候選清單以參數注入，測試不碰真的 PATH 與家目錄。

client 不是使用者的秘密（每份安裝都一樣），但同樣不寫 log、不寫進 repo 與測試；測試用假值。

## Task 5 — `internal/quota/gemini.go`（先寫測試）

`Gemini{Home, HostID, BaseURL, TokenURL, Client, FindClient}`，`NewGemini(home, hostID)`；`BaseURL = "https://cloudcode-pa.googleapis.com"`、`TokenURL = "https://oauth2.googleapis.com/token"`，兩個主機名都寫死。

- 識別：`google_accounts.json` 的 `active` 轉小寫 → `AccountKey("gemini", email)`，`Label` 用原文；沒有這個檔或沒有 `active` 用 `host:` 退路。帳號檔壞掉回一般錯誤，不能悄悄換成另一個帳號識別。
- `Account()`：憑證檔不存在，或兩個權杖都沒有：`ErrNoLogin`。
- `Credential`：不連網。
  - 指紋取 `access_token` 與 `refresh_token` 兩者合起來的雜湊：CLI 刷新或重新登入都會變，被拒的登入才有機會再試。
  - 檔案裡的權杖還有 60 秒以上，或記憶體裡有同一份指紋換來、尚未過期的，直接用。
  - 都沒有而需要換：沒有 `refresh_token`，或找不到 OAuth client → `ErrExpired`（daemon 換不了，等使用者跑一次 CLI）。找到的 client 留在記憶體；沒找到就下次再找（有人在看時最快 5 分鐘一次）。
- `Fetch`：
  1. 需要時換權杖：表單 POST。`400` 是 `invalid_grant`（登入被撤銷）→ 回 `HTTPError{401}`，走現有的 `login_expired` 與不重送；`401` 是 client 不被接受，不是使用者的登入有問題 → 一般錯誤。其他狀態照原樣（429、5xx 走既有退讓）。只看狀態碼，不讀錯誤本文。成功時照 `expires_in` 留在記憶體，沒有 `expires_in` 就只用這一次。
  2. `POST /v1internal:loadCodeAssist`，本文 `{"metadata":{"ideType":"GEMINI_CLI","pluginType":"GEMINI"}}`；取 `cloudaicompanionProject` 與方案名稱。沒有項目編號 → 一般錯誤（`no project`）。
  3. `POST /v1internal:retrieveUserQuota`，本文 `{"project":…}`；`{buckets:[…]}` 或陣列都收。
- 視窗：`kind=model`、`label` 是模型名去掉 `gemini-` 前綴、不填 `minutes`；已用＝`(1 − remainingFraction) × 100`，夾在 0–100；`resetTime` 解析不了就不填。同名的留已用最高的。沒有 `remainingFraction` 的跳過。

測試：登入檔各狀態；未過期直接用、過期換一次、第二輪用記憶體裡的不再換、憑證檔變了就丟掉；憑證檔前後位元組相同；換權杖回 400／401／429／500；沒有項目；兩種回應形狀；缺欄位；同名；三個請求的順序、本文與標頭。

## Task 6 — 接線、洩漏測試、spec

- `cmd/pdx/main.go` 加 `quota.NewGemini(home, hostID)`。
- 洩漏測試加 Gemini：假的 access、refresh、換來的權杖與 client secret 四個都查。
- spec §4 補上 email 與方案的來源、兩家「不推算 0%」；§5 補 Grok 每次最多兩個請求（每小時上限 24）。

## 檢查

每張 PR：`pdx test go-pkg -- ./internal/quota ./internal/module/quota`、`pdx test go-changed`、`pdx test lint`；動到 SPA 的加 `spa-related`（相關檔與 10 個守門測試檔合成一個工作）與 `tsc`。新的可變狀態（記憶體權杖）只有輪詢的 goroutine 碰，不加鎖；測試以 `go-race` 跑 `internal/module/quota` 一次。

測試不碰真的家目錄、鑰匙圈與網路。
