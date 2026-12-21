# 22 額度顯示：用量、重置倒數、點數餘額、花費估算

orca@193a79ad（v1.4.316，2026-12-20）｜Purdex main@fded08d32（alpha.789）

## 1. 結論

- **值得做，但只做「不碰憑證」的那一半。** orca 的額度顯示有兩類來源：一類只讀 agent 自己寫在本機的資料（Claude 的 statusLine、Codex 的 rollout 檔），一類要拿 OAuth 權杖、cookie 或鑰匙圈去打供應商的 API。前者 Purdex 可以直接採用，後者與「秘密不落進 SPA、不印出來」的原則衝突，建議整類不移植。
- **建議走 (B)：照 orca 的統一型別與介面語彙，在 Purdex 架構內重寫；不搬程式碼。** orca 的額度程式約有 10 萬行等級的周邊（帳號切換、WSL、Windows 憑證、keychain 提示），耦合深，搬不動；它的型別與顯示規則則很值得照抄。
- 第一期只做 Claude Code、Codex、OpenCode 三家，且全部走本機資料：Claude 沿用現有 statusLine 代理，Codex 讀 rollout 內的 `rate_limits`，OpenCode 只做花費估算（它沒有訂閱視窗）。
- 工作量：第一期 M（daemon 一個 usage 模組加一支 API，SPA 把三個環擴成「供應商 chip」）；之後每加一家 S。
- 最大的設計決定不是抓資料，而是「誰去問」：建議由每台主機的 daemon 讀本機資料並彙整，App 只負責顯示；同一帳號登在多台主機時，用「同帳號取最新讀數」合併。
- iOS 值得顯示一個精簡版（最緊的視窗＋重置倒數），daemon 提供一支唯讀 API 即可。

## 2. orca 的功能面

使用者文件在 `docs/site/content/docs/agents/usage-tracking.mdx`。行為如下。

**支援的供應商**：Claude Code、Codex、Muse Code、Gemini、Antigravity、OpenCode Go（含 Zen 餘額）、Kimi Code、MiniMax、Grok、Cursor、DeepSeek、GitHub Copilot CLI、ZCode、GLM Coding Plan。型別上是 13 個值（`ProviderRateLimits.provider`，GLM 併在 zcode 底下），見 `src/shared/agent-usage/rate-limits/rate-limit-types.ts`。

**顯示的內容**
- 目前帳號在方案內的用量百分比。
- 5 小時、每日、每週、Claude Fable 每週、30 天月視窗的重置倒數（有哪些視窗依供應商而定）。
- 超過 80% 出現警示色；90% 變紅（`status-bar/usage/usage-health-tone.ts`）。
- 點數餘額：Claude 的額外用量（extra usage）、OpenCode Zen 餘額、Codex credits、DeepSeek 預付餘額。供應商沒回餘額時顯示「不可得」，不是 0。
- 今日估算花費：只對「用 API key 計費」的登入顯示，且要在設定打開 Stats & Usage。價格是本機價目表，不是帳單；推測出來的型號會標「inferred pricing」，沒有價格的型號會標「excludes unpriced models」。
- 可兌換的「重置額度」（Codex 的 rate-limit reset credits、Claude 的 reset grants）：卡片上有 **Use reset** 按鈕。

**多帳號**：狀態列永遠顯示「目前使用中」的帳號；其他已存帳號在帳號切換選單裡各有自己的讀數（Claude、Codex、Antigravity 會去讀未使用帳號）。啟用「Switch accounts automatically」後，確認碰到上限時，符合條件的 Codex 對話、終端機或 worker 會被搬到同一台主機上的下一個已存帳號；終端機只有「它自己」碰到上限才搬。

**碰到上限**：原生聊天會出現「usage limit 卡片」，列出重置時間，提供自動續跑（到重置時間自動繼續，等待期間有 10 分鐘寬限，見 `src/shared/bots/bot-usage-limit-stop.ts` 的 `AUTO_CONTINUE_GRACE_MS`）與「Auto-switch」按鈕。bot 列表也會顯示「Continues at 9:50 PM」或「Hit limit · resets 9:50 PM」。

**隱私與關閉**：Claude 有專屬開關 `claudeOAuthUsageEnabled`（預設開），關掉後停止對 `api.anthropic.com/api/oauth/usage` 的所有請求、清掉快取，退回 Claude Code 的 statusLine 資料（只有 5 小時與每週兩個視窗，沒有 Fable 週視窗、點數、未使用帳號）。其他供應商的關法是在狀態列選單隱藏該項目或停用該 agent；Antigravity 文件明講「隱藏就停止背景檢查」。設定是每台主機各自存（host-owned）。

**手機**：配對的手機 App 有 Accounts 畫面，顯示同樣的切換與用量，並可兌換 Codex 重置額度。

## 3. orca 的介面面

元件在 `src/renderer/src/components/status-bar/`。

- **狀態列用量區** `StatusBarUsageArea.tsx`：一排供應商 chip＋一個重新整理鈕。每個 chip（`usage/StatusBarProviderSegment.tsx`）是圖示加迷你進度條加百分比，預設顯示「最緊的視窗」，滑過顯示完整說明與倒數（`usage/usage-chip-title.ts`）。
- **三段收合**（`composition/status-bar-usage-collapse.ts`）：Level 0 完整 chip（每個視窗一條）、Level 1 精簡 chip（每家只留最緊視窗）、Level 2 每家只剩一個百分比；仍放不下就把「不緊急」的 chip 從尾端收進「+N」chip，緊急（≥ 90%）的最後才收。寬度由一排隱藏的量測列實測，不是估算。
- **顯示模式**：Detailed／Compact 二選一；「% used」與「% remaining」二選一（`settings/appearance/StatusBarUsageFormatSetting.tsx`）。改了顯示方式會跳一次性的說明卡（`UsagePercentageDisplayChangeNotice.tsx`）。
- **點開是名冊**（`usage/UsageRosterPanel.tsx`）：每家一列：圖示、名稱、方案、最近重置、各視窗條；最緊的排最前；列上可單獨重新整理、可展開切帳號。沒數字時的列顯示短狀態：載入中、未登入、不可得、無資料，或供應商專屬錯誤。
- **可隱藏哪些**：`composition/StatusBarVisibilityMenu.tsx` 讓使用者逐家供應商開關；沒安裝的 agent 不出現（`status-bar-agent-gating.ts`）。第一次沒有任何資料時顯示引導卡（`StatusBarUsageEmptyCta.tsx`）。
- **切主機**：`usage/UsageMachineSwitcher.tsx` 讓名冊釘在某台機器，或「跟隨目前工作區」。`shared/agent-usage/display/usage-machine.ts` 定義了這個選擇（遠端 SSH 主機不算，因為沒有帳號服務）。
- **擁有者主機**：遠端 orca server 擁有帳號時，狀態列顯示的是「擁有者」的用量；擁有者不能背書時，bar 不准顯示數字（`usage/owner-usage-rate-limits.ts` 的 `remote-unverifiable`，並保留最後一次已知的快照佔位）。
- **碰到上限的卡片**：`components/native-chat/usage/NativeChatUsageLimitCard.tsx` 與 `NativeChatUsageLimitActions.tsx`，內容是失敗句、重置時刻（今天則只顯示時鐘）、自動續跑開關、自動換帳號按鈕、更多選單；`NativeChatUsageLimitDock.tsx` 把它釘在輸入框上方。
- **手機**：`mobile/src/accounts/`（`MobileAccountsScreen.tsx`、`ProviderUsageWindows.tsx`、`usage/usage-window-rows.ts`、`usage/ProviderBalanceRows.tsx`）。手機端用 zod schema 驗證主機送來的快照（`accounts-snapshot-usage-schema.ts`），對舊／新主機的欄位差異寬鬆（`passthrough`、未知時長當 0）。細節我只讀了 schema，畫面版型沒讀到。

## 4. orca 的程式面

### 4.1 分層

- 主行程 `src/main/rate-limits/`：`providers/<家>/` 每家一個 fetcher，`service/` 是排程、佇列、閘門、發佈，`readings/` 是讀數儲存。
- 共用型別與顯示規則 `src/shared/agent-usage/`：`rate-limits/`（型別、視窗標籤、重置格式）、`display/`（百分比、餘額、分組池、usage-machine）、`status-copy/`。
- 本機成本掃描 `src/main/{claude-usage,codex-usage,opencode-usage,muse-usage}/` 與 `src/main/usage/`：掃 transcript／rollout／SQLite，算 token 與估算花費，與「額度」是兩條獨立管線，`service/api-spend.ts` 才把「今日花費」接到額度讀數上（只接 claude、codex、opencode-go 三家）。
- 渲染端 `src/renderer/src/store/slices/usage/rate-limits.ts` 收 IPC，狀態列元件讀它。

### 4.2 逐家資料來源表

憑證一欄只寫「是什麼、從哪來」，不寫值。輪詢頻率除特別註明外都走共用排程（見 4.4）。

| 供應商 | 資料來源（端點／檔案／指令） | 憑證與取得處 | 拿得到的數字 | 失敗時退回 |
|---|---|---|---|---|
| Claude | `GET https://api.anthropic.com/api/oauth/usage`（標頭 `anthropic-beta: oauth-2025-04-20`）；備援：Claude Code 的 statusLine 回報 | OAuth access token，從 macOS 鑰匙圈（service `Claude Code-credentials`，各帳號 profile 有雜湊後綴）或 `~/.claude/.credentials.json` 讀（`providers/claude/claude-oauth-credentials.ts`）。只讀、不刷新 | 5 小時、7 天、Fable 週視窗的百分比與重置時間；extra usage 餘額與花費上限；plan 類型；reset grants | 設定關閉或打不通時，退回 statusLine：只剩 5h／7d；API key 計費的登入顯示「無方案視窗」並改顯示今日花費 |
| Claude（statusLine 餵入） | agent 以 statusLine 指令 POST 到 orca 本機 `/statusline/claude`（`claude/hooks/statusline-script.ts`、`shared/.../claude-statusline-rate-limits.ts`）；Claude Code ≥ 2.1.80 的 payload 內有 `rate_limits` | 無（payload 本來就是 agent 給的） | 5h、7d 的 `used_percentage` 與 `resets_at`（epoch 秒） | 使用者自己有 statusLine 時 orca 保留它，因此那些 session 沒有這份餵入 |
| Codex | 預設 `GET https://chatgpt.com/backend-api/wham/usage`；設定檔改過 base URL 或有 profile 時改走 `codex app-server` 的 JSON-RPC `account/rateLimits/read`（`providers/codex/codex-usage-routing.ts`） | `~/.codex/auth.json` 的 ChatGPT access token（`codex-backend-auth.ts`）；刷新規則刻意比照 Codex 本身，避免輪替權杖 | primary／secondary 視窗百分比與重置、`plan_type`、credits 餘額、reset credits（可兌換 `.../wham/rate-limit-reset-credits/consume`） | 兩路互為備援；API key 登入判為「無方案視窗」 |
| Gemini | `POST https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota`；先 `loadCodeAssist` 取專案 | `~/.gemini/oauth_creds.json` 的 OAuth；過期時用 Gemini CLI 內建的 OAuth client（從已安裝的 CLI 套件原始碼抽出，`gemini-cli-oauth-extractor.ts`）打 `oauth2.googleapis.com/token` 刷新並**寫回** CLI 的檔案；也會找 OpenCode 的 `auth.json` | 各模型 bucket 的用量與重置 | 有專屬開關 `geminiCliOAuthEnabled` |
| Antigravity | 跑 CLI：`agy usage --output-format json`（agy ≥ 1.5.22）；舊版 `agy -p /usage`（1.1.11–1.5.21） | agy 自己的作業系統鑰匙圈登入；orca 不碰 | 各模型群組 bucket（如 gemini-weekly、3p-5h） | 讀未使用帳號可能跳瀏覽器登入，所以有「sign-in hold」狀態不再重試；版本太舊顯示 old-agy |
| OpenCode Go／Zen | 首選 `GET https://opencode.ai/zen/go/v1/usage`；備援 `https://opencode.ai/_server` 的 console API | API key：環境變數 `OPENCODE_API_KEY`、`auth.json`（多個平台路徑）或 OpenCode 的 SQLite 憑證庫（用外部 sqlite 讀取行程讀）；備援需使用者貼上完整 Cookie header（含 `__Host-console_session`） | 滾動／週／月視窗、Zen 餘額 | 無 key 無 cookie 顯示「未設定」；console 查無 Go 方案 6 小時內不再問，未證實的失敗 1 小時 |
| Kimi Code | `GET` Kimi 的 `/usages` | `~/.kimi/config.toml` 指出 credential 檔，讀 `credentials/<name>.json` 的 access token | 視窗用量 | 過期時提示「run kimi login」 |
| MiniMax | `/v1/api/openplatform/coding_plan/remains` 或 `/backend/account/token_plan/remains_percent`，網域有海外 `platform.minimax.io` 與中國 `www.minimax.cn` 等 | 使用者在設定貼 API key 或網站 session cookie（`_token`）；cookie 路徑會模擬瀏覽器 UA | `model_remains` 各模型的剩餘百分比 | 所有網域都拒絕才算憑證壞 |
| Grok | `GET https://cli-chat-proxy.grok.com/v1`（可用環境變數覆寫）；Grok Build 2.0 改跑 `grok usage --json` | `~/.grok` 下 `auth.json` 的 access token（issuer `auth.x.ai`，有 5 分鐘時鐘偏差容忍） | 月視窗（統一計費） | CLI 路徑有 5 分鐘冷卻；`cursor::session` 登入標記為「用量端點未支援」 |
| Cursor | `https://cursor.com/api/usage-summary`、`/api/dashboard/get-current-period-usage`、舊的 `/api/usage` | **cookie**：`WorkosCursorSessionToken=<subject>::<jwt>`，權杖取自 cursor-agent 的鑰匙圈（2026.06+）、`auth.json` 或 Cursor 桌面版的 SQLite（`providers/cursor/cursor-auth.ts`）。在 Electron 隔離 partition 的 cookie jar 內發請求 | 方案各 pool 的月用量 | 三個來源依序試；被拒的權杖 1 小時內不再用；只讀不刷新 |
| DeepSeek | `GET https://api.deepseek.com/user/balance` | 使用者在設定存的 API key，或環境變數 `DEEPSEEK_API_KEY` | 預付餘額（多幣別、已儲值／贈送） | 無百分比視窗，只有餘額 |
| GitHub Copilot | `gh api /copilot_internal/user`（跑 `gh` CLI） | `gh` 自己的登入；與 Copilot CLI 的 `~/.copilot/config.json`（只讀「非秘密的登入使用者」）核對帳號，不吻合就拒絕，不亂猜 | AI credits 用量 | 快取檔 `copilot-user-cache.json` 超過 7 天視為過期 |
| ZCode／GLM Coding Plan | 打方案網站的 quota 端點（Z.AI 或智譜 BigModel，團隊方案要加 `bigmodel-organization`／`bigmodel-project` 標頭） | `~/.zcode/cli/config.json` 內的登入（若是 OS 鑰匙圈加密則讀不到，提示改存 API key），或使用者存的方案 API key（優先） | Coding Plan 配額視窗 | 團隊範圍探測快取 30 分鐘，負結果 15 分鐘 |
| Muse | 跑 CLI `muse usage --json`（Muse ≥ 1.4.13；先確認 help 列有 usage，因為舊版會把未知子命令當 prompt） | Muse 自己的登入 | 訂閱額度；另有本機 session log 的 token 統計（無價格） | CLI 找不到時顯示不可得 |

### 4.3 統一模型

核心型別在 `src/shared/agent-usage/rate-limits/rate-limit-types.ts`。節錄：

```ts
type RateLimitWindow = {
  usedPercent: number          // 0–100
  windowMinutes: number        // 300=5h、10080=7d；未知為 0
  resetsAt: number | null      // epoch ms
  resetDescription: string | null
}
type ProviderRateLimits = {
  provider: 'claude'|'codex'|'gemini'|'opencode-go'|'kimi'|'minimax'|'grok'
          |'antigravity'|'cursor'|'copilot'|'zcode'|'muse'|'deepseek'
  session: RateLimitWindow | null      // 5 小時
  weekly: RateLimitWindow | null       // 7 天
  fableWeekly?: RateLimitWindow | null
  monthly?: RateLimitWindow | null     // 30 天
  extraUsage?: ExtraUsageBalance | null    // 'currency' 或 'credits' 的判別聯集
  prepaidBalance?: PrepaidAccountBalance | null
  buckets?: RateLimitBucket[]          // 命名池（Gemini 模型、Cursor 方案池）
  rateLimitResetCredits?: {...}        // 可兌換的重置額度
  planType?: string | null
  updatedAt: number
  error: string | null
  status: 'idle'|'fetching'|'ok'|'error'|'unavailable'
  usageMetadata?: UsageRateLimitMetadata   // source、failureKind、readingAccount…
  apiSpend?: ProviderApiSpend | null       // 今日估算花費，僅 API key 計費
}
```

設計重點，值得照抄：

1. **視窗用「時長」而不是名字分類**：`windowMinutes` 決定它是 5h 還是 7d，Codex 的 primary／secondary 也靠 `classifyCodexRateLimitWindows`（`providers/codex/codex-rate-limit-window-classification.ts`）依時長歸位，不假設 primary 一定是 5 小時。
2. **失敗是資料不是例外**：`status` 加 `usageMetadata.failureKind`（缺憑證、權杖過期、鑰匙圈不可用、無訂閱、網路、解析、被限流、CLI 不可用…共 14 種）。介面依 failureKind 決定文案與是否值得重試。
3. **來源有標記**：`source` 為 `oauth | cli | web | live-session`，介面可以知道這數字是輪詢來的還是 session 回報的。
4. **帳號有標記**：`readingAccount`（accountId／runtime／wslDistro）標示這個讀數用的是哪個登入，避免切換後把 A 帳號的方案名掛到 B 身上（`providers/usage-reading-account.ts`）。
5. **「無方案視窗」是合法狀態**：`apiKeyBilling: true` 代表用 API key，視窗為空，介面改顯示今日花費。
6. 手機收到的是同一份型別的 zod 版本，容忍欄位漂移。

### 4.4 輪詢與排程

- 預設間隔 15 分鐘（`service/service-types.ts` 的 `DEFAULT_POLL_MS`），下限 30 秒；同一供應商最短重抓間隔 5 分鐘（`MIN_REFETCH_MS`）。
- 觸發：視窗啟動後、視窗聚焦且距上次超過 5 分鐘、切帳號、手動重新整理、改憑證設定、手機／網頁連上。**視窗不可見時不輪詢**，除非有配對的手機正在訂閱串流（`rate-limit-service.ts` 的「counts a paired client's usage stream」）。
- 讀數超過 30 分鐘視為過期（`STALE_THRESHOLD_MS`），遇到 429 的 Retry-After 或閒置帳號權杖過期，最長保留 24 小時。主動失敗的重試從 30 秒起、封頂 15 分鐘。
- 未使用帳號的探測：Codex 間隔 2 秒、Antigravity 1.5 秒逐一錯開，避免同時啟一堆子行程；有 60 秒去抖。
- 閘門：`service/provider-usage-gate.ts` 逐供應商記錄政策、AbortController，只在「已設定」才探測的供應商（OpenCode Go、ZCode）沒存 key 就不探測。
- 網路：全部走 Electron 的預設 session，繼承 app 代理設定；Claude 還會讀該帳號 `settings.json` 的代理。

### 4.5 花費估算管線

掃本機紀錄、套本機價目表：Claude 掃 `~/.claude/projects`（與各 profile 的同名目錄、`transcripts`）；Codex 掃 `~/.codex/sessions` 與 `archived_sessions` 的 rollout（含 `.jsonl.zst` 壓縮檔）；OpenCode 讀它的 SQLite；Muse 讀 session log。價目表在 `claude-usage/claude-model-pricing.ts`（含 200K 長上下文分級、5 分鐘與 1 小時快取寫入價）與 `codex-usage/codex-model-pricing.ts`。掃描有增量快取與壓縮持久化，改價目表要升 projection 版本。

### 4.6 帳號與換帳號續跑

- 帳號資料夾：`src/main/{claude,codex,cursor,grok}-accounts`；每個帳號有獨立的 `CLAUDE_CONFIG_DIR` 或 `CODEX_HOME`，用量讀數按「帳號＋runtime」鍵存。
- 冷卻：`src/shared/settings/account-fallback-cooldowns.ts` 記錄「某帳號某 bucket 碰到上限，到何時前不要再用」，預設 5 小時（`DEFAULT_ACCOUNT_COOLDOWN_MS`），並用之後的讀數判斷「已恢復有空間」才解除。
- 續跑參數：`usage-limit-continue-params.ts` 只有 `sessionId、turnItemId、resetsAt`（取消排程用）。

### 4.7 測試

幾乎每個 fetcher 都有 `.test.ts` 與 `.test-fixture.ts`；介面有 `.fixture.tsx`（如 `UsageHealth.fixture.tsx`、`StatusBarUsageLevels.fixture.tsx`）供視覺核對；收合邏輯與倒數在地化有單測。

## 5. Purdex 現況

**有的**
- `spa/src/lib/usage-display.ts`（160 行）：解析 Claude Code statusLine payload 的 `context_window.used_percentage`、`rate_limits.five_hour／seven_day`（`resets_at` 為 epoch 秒），並有 `usageFor()` 的來源規則：context 取該 session 自己的快照；5h／7d 取「同一主機上最新、帶該欄位的快照」。色調門檻 70／90。
- `spa/src/components/status/UsageSegments.tsx`（225 行）：三個環（context、5h、7d），模式 used／remaining，倒數用 `formatResetsIn`；另有 `HostQuotaSegments` 讀 Nexen 主機的額度（`hooks/useNexHostQuota.ts`，每 5 分鐘輪詢 `GET /v1/host`，一台主機一個共用輪詢器）。
- statusLine 代理 `cmd/pdx/statusline_proxy.go`：可「獨佔」或用 `--inner` 包住使用者原本的 statusLine（`internal/agent/cc/statusline.go` 偵測 none／pdx／wrapped／unmanaged）。這點比 orca 好：orca 遇到使用者自己的 statusLine 就拿不到餵入，Purdex 的包裝模式兩者兼得。
- 資料流：daemon 收到快照後經 agent WebSocket 送 SPA，`lib/agent-ws/status-dispatch.ts` 呼叫 `useAgentStore.setCcStatus(hostId, sessionCode, raw)`，鍵是 `hostId:sessionCode`，所以**多主機分開存、同主機取最新**已經成立。
- Nexen worker 成本：`spa/src/lib/nex/cost-summary.ts`（380 行，從串流訊息算每輪、每型號成本與 token）與 `format-cost.ts`（`formatUsd`、`formatTokens`）。
- `internal/convmodel/model.go` 已定義 `Usage.RateLimits []RateLimit{Kind, PercentUsed, ResetsAt}` 與 `CostUSD`，但**我查不到任何程式在填它**（`rg RateLimits` 只在 model 定義與測試），是現成的、未使用的統一型別雛形。

**缺的**
- 只有 Claude 一家有 5h／7d；Codex 與 OpenCode 的視窗與花費都沒有。
- 沒有 daemon 端的用量模組與 API：額度只活在 SPA 的 `ccStatus`（ephemeral），重開 App 後要等 Claude 再回應一次才有；沒有 session 的主機（或閒置主機）看不到額度。
- 沒有「碰到上限」的處理：沒有卡片、沒有自動續跑、沒有換帳號。
- 沒有點數餘額、extra usage、月視窗、命名池。
- 沒有帳號概念：`usageFor` 以主機為單位取最新，如果同一台主機上用兩個 `CLAUDE_CONFIG_DIR`（兩個帳號），讀數會混在一起（見第 9 節）。

**我實測的事實（本機唯讀）**：這台機器最新的 Codex rollout 檔（`~/.codex/sessions/2026/12/20/rollout-*.jsonl`）裡的 token_count 事件帶有 `rate_limits`，形如 `{limit_id, primary:{used_percent, window_minutes, resets_at}, secondary, credits:{has_credits, unlimited, balance}}`，resets_at 是 epoch 秒。這代表 Codex 的視窗百分比、重置時間與 credits 可以**完全不碰權杖**就取得。OpenCode 在 `~/.local/share/opencode/` 有 `opencode.db` 與另一個含憑證的檔，未打開。

## 6. 落差對照表

| 項目 | orca | Purdex | 落差 |
|---|---|---|---|
| 供應商數 | 13 | 1（Claude）＋Nexen 主機額度 | 大 |
| 統一型別 | `ProviderRateLimits`（含狀態、失敗種類、來源、帳號標記） | `CcUsage` 三欄；`convmodel.RateLimit` 未使用 | 大，但雛形已在 |
| 資料來源 | API／cookie／CLI／本機檔混用 | 只有 statusLine | 刻意不追平 |
| 誰輪詢 | 主行程，視窗可見時才輪詢 | 無輪詢；被動接收 | 缺 daemon 端 |
| 持久與冷啟動 | 讀數有儲存，啟動後立刻抓 | 重開後空白直到有 session 回報 | 中 |
| 多帳號 | 帳號＋runtime 鍵、切換選單、未使用帳號預覽 | 無帳號鍵，只有主機鍵 | 中 |
| 狀態列 | 供應商 chip、三段收合、+N、Detailed／Compact、% used／remaining | 三個環，固定 context／5h／7d | 中（要擴成多供應商） |
| 警示門檻 | 80 黃、90 紅 | 70 警、90 危 | 小（Purdex 自訂，保留） |
| 重置倒數 | 有，含在地化的緊湊格式 | 有，`formatResetsIn` | 小 |
| 點數餘額 | Claude extra、Zen、Codex credits、DeepSeek | 無 | 中 |
| 今日花費 | 掃本機紀錄＋價目表 | 只有 Nexen worker 單次對話成本 | 中 |
| 碰到上限卡片／自動續跑／換帳號 | 有 | 無 | 大（但屬另一個功能） |
| 手機 | Accounts 畫面＋串流 | 無（iOS 原始碼不在本機，未確認） | 中 |
| 關閉／隱私 | 每家可隱藏；Claude 輪詢專屬開關 | 無輪詢故無需 | 無 |

## 7. 移植路徑

### (A) 直接搬 orca 程式碼

- 可搬的最小單位：`src/shared/agent-usage/` 的純函式與型別（`rate-limit-types.ts`、`rate-limit-reset-format.ts`、`rate-limit-window-label.ts`、`display/*`），約 1 千多行，無 Electron 相依；以及 `status-bar-usage-collapse.ts`（收合演算法，純函式）。
- 搬不動的：`src/main/rate-limits/` 整個。它依賴 orca 的帳號管理（`claude-accounts`、`codex-accounts` 的 runtime-auth、profile router）、macOS keychain 封裝、`foreign-sqlite-readers` 行程、WSL／Windows 路徑處理、Electron 網路層與代理、登入 shell 環境解析，彼此交纏，且大半是 Purdex 不需要的（WSL、Windows）。
- Purdex 要動：daemon 是 Go，orca 主行程是 TypeScript，**整層得重寫**；SPA 可帶型別與收合演算法；Electron 不需動；iOS 不受影響。
- 新增相依：zod（SPA 若已有則無）。
- 工作量：型別與純函式搬運 S，但搬完只剩 SPA 一側，價值有限。
- 風險：授權 MIT 可帶出處；真正風險是把 orca 的憑證讀取行為（鑰匙圈、cookie）一併帶進來，違反使用者原則。

### (B) 照做法在 Purdex 架構內重寫（建議）

- **daemon**：新增 `internal/usage`（或掛在 `internal/module/agent`）。介面 `Provider{ID; Read(ctx) (Reading, error)}`，型別沿用並擴充 `convmodel.RateLimit`，加上 `Window{Kind, Minutes, UsedPct, ResetsAt}`、`Balance`、`Spend`、`Status`、`FailureKind`、`Source`、`Account`。三個 provider：
  - `cc`：已有 statusLine 代理收到的 payload，把 `rate_limits` 抽出存進 daemon 記憶體並落盤（SQLite 現有 `status_snapshot`），key 為「帳號＋視窗」。
  - `codex`：tail 最新的 rollout（`~/.codex/sessions/**`），找最後一個帶 `rate_limits` 的 token_count，取 primary／secondary 與 credits。以 mtime 觸發，不用輪詢網路。
  - `opencode`：只做今日花費與 token（讀 SQLite，唯讀、只選非憑證表），沒有視窗。
- **API**：`GET /api/usage`（回目前這台主機所有 reading）與事件 `usage.changed` 走既有 agent WebSocket；SPA 與 iOS 共用。`GET` 不接受任何憑證參數。
- **SPA**：`lib/usage-display.ts` 的解析函式保留給 statusLine 即時路徑；新增 `useUsageStore`（鍵 `hostId:providerId:accountId`）；`UsageSegments` 的三個環保留給「這個 session 的 context」，額度部分改成供應商 chip（見第 8 節）。
- **Electron**：不動。
- **iOS**：消費 `GET /api/usage`，顯示精簡版（需 iOS 端另開工，原始碼不在本機，此工作量未估）。
- 新增相依：Go 端無（用標準庫讀 JSONL 與 SQLite，專案已有 sqlite）；SPA 無。
- 工作量：M（第一期）；之後每家 S。
- 風險：Codex rollout 格式是 Codex 內部格式，會漂移（orca 的 Claude statusLine 解析器就為「schema 漂移」寫了容錯，`parseWindow` 接受 `utilization` 與 ISO 字串）；解析要同樣寬鬆並有 fixture 測試。rollout 可能很大，只能從檔尾往回讀。

### (C) 不做或只做一小部分

- 只做「把 Codex 的 rollout 視窗接進現有的兩個環」，不建 daemon 模組、不改介面。工作量 S，但資料仍只活在 SPA、冷啟動空白，且多供應商仍塞不進三個環。適合當第一期的前半，不適合當終點。

### 分期建議（每期一個 PR，≤ 800 行 diff／20 檔）

1. **P1 daemon 型別與 cc provider**：`Reading` 型別、cc statusLine 抽取與落盤、`GET /api/usage`、測試。約 500 行。
2. **P2 Codex provider**：rollout 尾端解析、fixture（含 `rate_limits` 為 null、`secondary` 為 null、credits 的 balance 為字串）、漂移容錯。約 450 行。
3. **P3 SPA store 與 chip**：`useUsageStore`、供應商 chip 取代額度環、Detailed／精簡兩段收合、隱藏開關存在既有 profile 設定。約 700 行（若超出，把收合演算法拆成獨立 PR，照 orca 的 `chooseUsageRowLayout`）。
4. **P4 OpenCode 花費與今日花費 chip**：只讀 SQLite 的訊息成本欄位。約 400 行。
5. **P5（另案）碰到上限卡片與換帳號續跑**：依賴 Purdex 先有「帳號」概念，見第 9 節問題 3。
6. **P6 iOS 顯示**：另外評估。

## 8. 介面建議

- **位置**：保留現有狀態列的位置。context 環仍屬於「這個 session」，不動；額度（5h／7d）從「環」改成「供應商 chip」，因為多供應商時環會讓寬度失控。
- **chip 形態**：圖示（Phosphor，沿用 spa 規範）加最緊視窗的百分比與重置倒數。平常只顯示「最緊的那一個視窗」，不並排 5h 與 7d 兩個數字；滑過／點開才展開所有視窗。這對應 orca 的 Compact 模式，Purdex 已有「少即是多」原則，建議直接以 Compact 為唯一預設，不做 Detailed／Compact 切換。
- **顏色與警示**：沿用 Purdex 現有 70／90 的 `usageTone`，不改成 orca 的 80／90。chip 超過門檻只靠顏色表達，不加警示文字。
- **三個環怎麼辦**：context 環留在左邊；5h／7d 兩個環在「只有 Claude 一家」時可以繼續顯示（使用者已習慣），當同時有 ≥ 2 家供應商時，自動改為每家一個 chip。這樣第一期不會讓現有使用者的畫面倒退。
- **收合**：寬度不夠時，照 orca 的順序：先把每家縮成只剩百分比，再把「不緊急」的供應商收進「+N」，緊急的最後才收。演算法是純函式，可直接重寫成 TS 小函式。
- **展開面板**：點 chip 開一個清單，一列一家：圖示、方案、最緊視窗的條與倒數；展開才看到全部視窗與餘額。同一個帳號在多台主機的讀數合併成一列，列尾以主機色點標出「數字來自哪台」。沒資料的一列不寫「不可得」之類的說明字，只用淡色圖示；原因放在 tooltip。
- **隱藏控制**：沿用既有側欄／狀態列的顯示設定，每家供應商一個開關，放在設定的 Status bar 區，不新增獨立頁面。
- **碰到上限（P5）**：用 deck 或 worker 面板上既有的 notice 位置顯示「Hit limit · resets 21:50」，旁邊一顆「換帳號續跑」按鈕；沒有第二個帳號時不顯示按鈕，而不是顯示停用的按鈕。
- **手機**：只放最緊視窗加倒數，一家一列，下拉重新整理；不放餘額與花費。

## 9. 風險與未決問題

### 9.1 誰去問、怎麼合併（主要設計問題）

建議：**每台主機的 daemon 讀「自己主機上」的資料，App 不直接讀任何憑證或本機檔。** 理由：登入狀態與 rollout 檔都在各主機上；App 同時連多台，讓 daemon 彙整後經既有 WebSocket 送出，與現有 `ccStatus` 的架構一致；iOS 也能用同一支 API。

合併規則建議：讀數帶「帳號識別」（見下），顯示層以「帳號＋視窗」分組，同組取 `updatedAt` 最新的一筆，並標出來源主機。這就是現有 `usageFor` 的規則往帳號維度擴一層。

### 9.2 憑證風險評估

| 來源 | 建議 | 理由 |
|---|---|---|
| Claude statusLine payload | 接受 | agent 自己給的，無憑證 |
| Codex rollout 的 `rate_limits` | 接受 | 本機檔、無憑證；但檔案含對話內容，只能抽出 `rate_limits` 欄位，不讀、不存其他內容 |
| OpenCode／Codex／Claude 的本機花費紀錄 | 接受（P4） | 只算 token 與成本，不外送；SQLite 只選非憑證表 |
| Claude OAuth 端點（鑰匙圈／`.credentials.json` 的權杖） | **不做** | 要在 daemon 讀 OAuth 權杖並對外打 API；orca 自己也因為 429 與隱私爭議替它做了專屬關閉開關。用 statusLine 已涵蓋 5h／7d，損失只是 Fable 週視窗、extra usage 與未使用帳號 |
| Codex `wham/usage`（`auth.json` 的權杖） | **不做**（可列為日後選配） | 同上；rollout 已能給出視窗與 credits，但要等 Codex 有過一次 token_count 才有資料 |
| Cursor cookie、MiniMax／OpenCode console cookie | **不做** | 瀏覽器 cookie 級憑證，風險最高 |
| Gemini（含「從已安裝 CLI 原始碼抽 OAuth client、寫回 CLI 的憑證檔」） | **不做** | 寫入別人程式的憑證檔，風險大 |
| 用 CLI 取用量（`agy usage`、`muse usage --json`、`grok usage --json`、`gh api`） | 可列為二期候選 | CLI 自己認證，我們不碰權杖；但每次是子行程，且部分會觸發登入流程，需謹慎 |
| 使用者自行貼的 API key（DeepSeek、GLM 等） | 暫不做 | 需要在 Purdex 建立「秘密只存在 daemon」的儲存與 UI；超出本主題 |

### 9.3 需要使用者決定的問題

1. **第一期只做 Claude、Codex、OpenCode 的本機來源，同意嗎？** 建議同意；代價是 Codex 要等一次 token_count 才有資料，OpenCode 只有花費沒有視窗。
2. **要不要容許「選配的憑證式來源」？** 建議第一期不做；若日後要，必須是 daemon 端、預設關閉、每家獨立開關，且 SPA 與 iOS 永遠拿不到權杖。
3. **帳號怎麼辨識？** Claude statusLine payload 有哪些帳號欄位我沒逐欄確認；Codex rollout 沒看到帳號欄位。建議先以「主機＋`CLAUDE_CONFIG_DIR`／`CODEX_HOME`」當帳號鍵，並在 P1 先查清楚 payload 欄位。這決定同帳號多主機合併是否可行；查不到穩定帳號識別時，只能先以主機為單位顯示、不跨主機合併。
4. **三個環是否保留？** 建議單供應商時保留，多供應商時改 chip（第 8 節）。
5. **碰到上限的續跑／換帳號（P5）是否納入這個主題？** 建議另開 spec，它牽涉帳號切換與 session 重啟，範圍遠大於顯示。
6. **iOS 要不要顯示？** 建議要，精簡版；等 daemon API 穩定後再做。

### 9.4 風險

- Codex rollout 格式漂移：寫寬鬆解析與 fixture。
- rollout 檔大：只讀檔尾，並限制讀取位元組數。
- 讀數過期：orca 的「30 分鐘過期、429 最長保留 24 小時」可借用；Purdex 現行規則是「永不因年齡變暗」（2026-10-12 定案，見 `usage-display.ts` 註解），兩者要取捨，建議沿用 Purdex 的定案，只在 tooltip 顯示讀數年齡。
- 隱私：rollout 與 transcript 含對話內容，daemon 的 usage 模組不得把其他欄位寫入日誌或快取。

## 10. 證據索引

**orca**
- `docs/site/content/docs/agents/usage-tracking.mdx`：官方行為說明（輪詢觸發、關閉方式、多帳號、花費估算）。
- `src/shared/agent-usage/rate-limits/rate-limit-types.ts`：統一型別（視窗、餘額、失敗種類、帳號標記）。
- `src/shared/agent-usage/rate-limits/claude-statusline-rate-limits.ts`：statusLine 餵入格式與 15 秒發送下限、容錯解析。
- `src/shared/agent-usage/display/*`：百分比、餘額、分組池、usage-machine 規則。
- `src/main/rate-limits/providers/claude/claude-oauth-credentials.ts`、`claude-oauth-usage-request.ts`、`claude-active-usage-fetch.ts`：Claude 憑證來源與請求。
- `src/main/rate-limits/providers/codex/codex-usage-routing.ts`、`codex-backend-usage-client.ts`、`codex-backend-auth.ts`、`codex-rpc-rate-limit-probe.ts`：Codex 兩條路徑。
- `src/main/rate-limits/providers/{gemini,antigravity,opencode-go,kimi,minimax,grok,cursor,copilot,deepseek,zcode,muse}/`：各家 fetcher。
- `src/main/rate-limits/service/service-types.ts`、`provider-usage-gate.ts`、`rate-limit-service.ts`、`api-spend.ts`：排程常數、閘門、花費接線。
- `src/main/{claude-usage,codex-usage,opencode-usage,muse-usage}/`：本機成本掃描與價目表。
- `src/shared/settings/account-fallback-cooldowns.ts`、`src/shared/bots/bot-usage-limit-stop.ts`、`src/shared/rpc-contract/structured-agent-session/usage-limit-continue-params.ts`：冷卻與續跑。
- `src/renderer/src/components/status-bar/{StatusBarUsageArea.tsx,composition/status-bar-usage-collapse.ts,usage/*}`：狀態列、收合、名冊、警示色。
- `src/renderer/src/components/native-chat/usage/*`：碰到上限卡片與續跑。
- `mobile/src/accounts/*`：手機 Accounts 畫面與快照 schema。

**Purdex**
- `spa/src/lib/usage-display.ts`、`spa/src/components/status/UsageSegments.tsx`：現有三個環與來源規則。
- `cmd/pdx/statusline_proxy.go`、`internal/agent/cc/statusline.go`、`internal/module/agent/module.go`（`/api/agent/cc/statusline/test`）：statusLine 代理與偵測。
- `spa/src/lib/agent-ws/status-dispatch.ts`、`spa/src/stores/useAgentStore.ts`（`ccStatus`、`setCcStatus`）：資料進 SPA 的路徑。
- `spa/src/hooks/useNexHostQuota.ts`、`spa/src/lib/nex/cost-summary.ts`、`format-cost.ts`：Nexen 額度與成本。
- `internal/convmodel/model.go`：未使用的 `RateLimit` 型別雛形。

**沒讀到或不確定**
- orca 各家回應欄位對應到型別的細節（各 `*-usage-mapping.ts`）、Kimi／MiniMax 權杖的確切取得路徑、Codex 預設路徑失敗後是否自動退到 RPC（只確認 `rpcFirst` 的分支）。
- orca 手機畫面版型、自動換帳號的實作細節（只讀了冷卻與型別）。
- Purdex iOS 端；Claude statusLine payload 是否有穩定的帳號欄位；daemon 現有 `status_snapshot` 是否適合直接存額度。
- 本機的 `opencode.db` 結構未打開。
