# Codex 對話的結構化顯示（只讀）

- 日期：2026-12-30；程式基準：main@`55e0016ed`
- 前置研究：`docs/research/2026-12-21-orca-study/21-multi-agent-structured-chat.md`（路徑 B）

## 目標

在 Purdex 裡跑的 Codex session 可以切到 deck／chat 看對話：訊息、思考、工具步驟、改了哪些檔、用量。做法是 daemon 為 Codex 寫第二個正規化器，產出同一份 `convmodel`，SPA 與 iOS 只吃那份。

**不做**：送訊、回答提問、中斷（也不預留機制）；OpenCode、ACP；搬 orca 的程式；點進 Codex subagent 看它的對話；Codex 的搜尋索引與工作簿；git 審查支援 Codex。

## 根據與把握程度

| 說法 | 根據 |
|---|---|
| 列型態、欄位、筆數 | 本機 426 個 rollout 檔的結構量測（394 個是 0.153.4，32 個是 0.180.0） |
| 落盤規則、列舉值 | openai/codex 原始碼 `rust-v0.180.0`，對照 `rust-v0.153.4` |
| 互動 TUI 的檔與上面同格式 | **待驗證**：只由原始碼得知。本機的檔全部來自 app-server、exec 與 subagent，沒有 TUI 產生的 |

TUI 取樣要等使用者同意。P1、P2 不受影響；P3b 合併前必須用至少一份真的 TUI 檔核對過。

## 支援範圍

- 看檔案首列 `session_meta.history_mode`，不看版本號。`paginated` 支援；`legacy` 或沒有這個欄位時回 404 `not_found`。`legacy` 缺少大部分的 `item_completed`，硬讀會顯示半份對話。
- 互動 TUI 在兩個版本開新對話都用 `paginated`；會遇到 `legacy` 的是 resume 很舊的對話。
- 壓縮過的 `.jsonl.zst` 不支援，同樣回 404。這個功能預設關閉。

## 分期

一期一張 PR，P3 與 P4 各拆兩張。每張抓 600 行、15 檔，上限 800 行、20 檔。

| 期 | 內容 | 依賴 |
|---|---|---|
| P1 | provider 查表，行為不變 | 無 |
| P2 | 對話模型的新欄位 | 無 |
| P3a | Codex 正規化器、洗資料器、黃金檔 | P1、P2 |
| P3b | 找檔、燈號、能力表、註冊 | P3a、TUI 取樣 |
| P4a | SPA 接線 | P3b |
| P4b | SPA 呈現，附前後截圖 | P4a |

## P1：provider 查表

`conversation` 模組裡每條讀取路由需要的東西收成一個值：

```go
type provider struct {
	name         string
	cache        *convfeed.Cache
	resolve      func(ctx context.Context, sessionID string) (convfeed.Source, error)
	capabilities func(sessionID, backend string, live bool) *convmodel.Capabilities
}

func (m *Module) provider(name string) (provider, bool)
```

- 快照、WebSocket、prompts、search、`LastTurns`、`TurnsFrom` 改用查表；查不到照舊回 404 `provider_unsupported`（後兩者回 `ErrUnsupportedProvider`），檢查順序不變。
- **每個 provider 一個快取**，不改快取的鍵。兩家不會共用同一筆 `Entry`，看 Codex 也不會把 Claude 的對話擠出去。代價是上限變成每家各 16 筆。
- `submit`、`interrupt`、`subagents` 與 git 路由保留原本的 `claude` 判斷。這幾條只有 Claude 有對應的實作，對其他 provider 回 404 就是正確行為。
- `convfeed` 定義 `Normalizer` 介面，`CacheOptions.New` 給工廠，不給就是 `ccnorm`。`Change`、`Queued`、`ErrGap` 移到 `convmodel`，`ccnorm` 留別名。

```go
type Normalizer interface {
	Feed(offset int64, line []byte) ([]convmodel.Change, error)
	Skip(offset, length int64) error
	Next() int64
	Segment(more bool)
	SetLive(live bool) []convmodel.Change
	MarkInterrupted(atMs int64) []convmodel.Change
	Header() (title string, usage *convmodel.Usage, queued []convmodel.Queued)
	HiddenQueued() int
	Conversation() convmodel.Conversation
}
```

**驗收**：既有測試的斷言一條都不改；同一批黃金輸入在改動前後各跑一次 HTTP 與 WebSocket，輸出除了隨機的 epoch 之外位元組相同；以假的第二個 provider 證明兩家互不影響。

## P2：對話模型的新欄位

全部是新增欄位，沒有值就省略；Claude 的輸出不變。

| 欄位 | 形狀 | 規則 |
|---|---|---|
| `step.diffs` | `[]Diff` | 一次改兩個以上的檔才有，此時沒有 `step.diff`。只改一個檔照舊用 `diff`。所有檔合計受 `MaxDiffLines` 限制，最多 50 檔 |
| `step.omitted_diffs` | 整數 | 超過 50 檔時省略了幾個 |
| `step.todo` | `[]{text, status}` | `status` 是 `pending`、`in_progress`、`completed`；最多 50 項，每項文字最多 4 KiB |
| `subagent.state` | 字串 | `running`、`done`、`failed`、`interrupted` |
| `conversation.settings`、`header.settings` | `{mode, approval, sandbox}` | 三個都是該 agent 自己的原始字串，客戶端不認得就不顯示 |
| `header.usage` | 加 `context`、`rate_limits` | 沿用 `convmodel` 既有的 `Context`、`RateLimit` |
| `capabilities.source` | 新值 `rollout` | 對話來自 Codex 的 rollout 檔 |

- 舊客戶端看到多檔的步驟會沒有 diff，但 `summary` 已寫出改了幾個檔。
- `subagent` 的 `model`、`tokens`、`last_message` 不加：rollout 裡沒有可靠來源。`fork`、`rewind`、`goal` 等能力值不加：沒有人用。
- iOS 說明寫進 `testdata/conversation/v1/README.md` 的「Changes the Apps must re-pin for」，每個欄位附 JSON 範例與「沒有這個欄位時怎麼顯示」。
- 黃金檔由 P3a 的 Codex 案例提供；P2 以 `convmodel` 的 JSON 與驗證測試涵蓋。

**`step.todo` 要不要做，待裁定**，見文末。

## P3a：Codex 正規化器

新套件 `internal/convmodel/cxnorm`，只依賴標準庫與 `convmodel`，實作 P1 的介面。

### 讀哪些列

以 `event_msg/item_completed` 為主幹。`response_item` 是同一件事的另一份紀錄，不讀，以免重複；唯一例外是 `update_plan`。

| 列 | 變成 |
|---|---|
| `session_meta`（第一筆） | 判斷 `history_mode`；記下 `subagent_history_start_ordinal` |
| `turn_context` | `usage.model`、`usage.effort`、`settings` |
| `event_msg/task_started` | 開一個回合，id 是 `turn_id` |
| `event_msg/task_complete` | 回合結束；有 `error` 是 `failed`，否則 `done`；帶 `duration_ms` |
| `event_msg/turn_aborted` | `interrupted`；`reason` 是 `budget_limited` 時為 `failed` |
| `event_msg/token_count` | 回合的 `output_tokens`、`usage.context`、`usage.rate_limits` |
| `event_msg/item_completed` | 見下表 |
| `response_item/function_call`，名稱 `update_plan` | `step.todo` |

| `item.type` | 變成 |
|---|---|
| `UserMessage` | `user`，`source: user` |
| `AgentMessage` | `agent_text`；`phase: commentary` 設 `progress` |
| `Reasoning` | `thinking`，帶時長。`summary_text` 有字才放文字 |
| `CommandExecution` | `step`，`execute`；`command.text`、`exit_code`，輸出取 `aggregated_output` |
| `FileChange` | `step`，`edit`；一檔用 `diff`，多檔用 `diffs` |
| `McpToolCall`、`DynamicToolCall` | `step`，`other` |
| `WebSearch`、`Extension`（`web.search`） | `step`，`search` |
| `ImageView`、`ImageGeneration` | `step`，`read`／`other`；不帶圖片內容 |
| `SubAgentActivity`、`CollabAgentToolCall` | `step`，`task`；`subagent.state` |
| `Plan` | `agent_text`（plan 模式提出的計畫全文） |
| `ContextCompaction` | `system`，`compacted` |
| 其他 | 略過並計入 `Stats.Skipped` |

- **狀態**：`completed` → `done`，`failed` → `failed`，`declined` → `denied`，`in_progress`／`inProgress` → `running`。`McpToolCall` 用 camelCase，其他用 snake_case。
- **id** 用 `item.id`；426 個檔裡沒有一個檔內重複。真的重複時更新原本那一筆。
- **回合外的項目**：本機有 5 筆落在 `task_complete` 之後。項目自己帶 `turn_id`，依它歸回原本的回合；找不到那個回合才開新的。
- **subagent 檔**：`ordinal` 小於 `subagent_history_start_ordinal` 的列是父對話的複本，略過。
- **使用者輸入**只取 `UserMessage`。`response_item` 的 `role=user` 混有注入的環境說明，筆數是兩倍以上。
- **工具輸入**必須是 JSON 物件，各項目取自己的欄位組成；大小上限沿用 `convmodel` 的常數。

### 看不到的東西

這些是 Codex 不寫進檔案，不是漏做：

- **執行中的指令**：開始事件不落盤，指令完成才出現。回合本身仍顯示進行中。檔裡的 `exec` 呼叫會先出現，但它的 id 對不上任何完成項目，先顯示就會留下多餘的一步，所以不顯示。
- **等待核准與提問**：請求不落盤，只有燈號看得出在等。
- **思考內容**：4400 筆的文字全是空的，只有時長。

### 測試資料

- 洗資料器比照 `ccnorm/scrub`，由 `cxnorm.ReadFields` 決定保留哪些欄位。與 Claude 那支不同，**所有自由文字都換成合成文字**，因為本機的檔是真的工作內容。測試要證明原文的任何字串值都不會原樣出現在輸出；列舉值與型別名稱列白名單。
- 案例：一般對話、指令成功與失敗、多檔修改（add／delete／update／改名）、拒絕、中斷、回合錯誤、subagent、MCP 與網路搜尋、壓縮、`legacy`。本機沒有樣本的形狀依原始碼手寫，README 註明是合成的。
- 放在 `testdata/conversation/v1/codex-rollout/<case>/`，MANIFEST 的 `source` 是 `codex-rollout`。

## P3b：找檔、燈號、能力表、註冊

**找檔**，依序：

1. 活著的 pane 由 hook 回報的 `transcript_path`。
2. 在 `~/.codex/sessions` 與 `~/.codex/archived_sessions` 找檔名結尾是 `-<session id>.jsonl` 的檔；有多個時取最後修改的。沿用現有掃描的目錄數與時間上限。

兩者都用 `transcriptpath.Open` 開檔，拒絕 symlink 與根目錄以外的路徑，並核對首列的 `payload.id` 等於要找的 session id。只開 `rollout-*.jsonl`，不碰 `~/.codex` 的其他檔。

- **revert** 會另開新檔並以 `history_base` 指向舊檔的前段。第一版只顯示新檔的部分，另開 issue 追蹤接回前段。本機 426 個檔都沒有 `history_base`。
- **轉檔、封存**會換檔或搬檔，現有的 inode 比對會偵測到並從頭重讀。

**燈號**：`ConfirmedOwners` 與 `LightStatus` 目前只收 `cc`，改成由呼叫端指定 agent 種類，Claude 的查詢結果不變。

**能力表**另寫，不走 `capabilitiesFor`：那支會對活著又沒有 mod 的對話宣告 `send: "keys"`，並且一律宣告可以回答提問。

| 宣告 | 值 |
|---|---|
| `source` | `rollout` |
| `text_streaming` | `message` |
| `thinking` | `duration` |
| `subagent` | `partial` |
| `usage` | `rollout` |
| 其他（`send`、`interrupt`、`answer_*`、`steer`、`send_now`…） | 不宣告，`reasons` 為 `not_wired` |

`/api/sessions/{code}/submit` 已經擋掉不是 `cc` 的 pane，補一條測試守住。

**對外**：`/api/info` 新增能力 `conversations.codex.v1`，SPA 與 iOS 看到它才對 Codex 開放。已配對的裝置原本就能讀對話的快照與 WebSocket 路由（`cmd/pdx/device_scope.go`，不分 provider），P3b 上線後也能讀 Codex 的對話，權限範圍與 Claude 相同。

## P4：SPA

**P4a 接線**

- 能不能開 deck：`lib/nex/handoff-gate.ts` 的判斷與 `useConversationOfPane.ts` 各擋一次，兩處都要放行 Codex，條件是 host 有 `conversations.codex.v1`。交接給 Nexen 的按鈕仍只給 Claude。
- provider 由 pane 的 agent 種類決定，傳到 `api.ts` 與 `ws.ts`。`send.ts` 與 `git-review/api.ts` 不改；Codex 對話隱藏 git 審查按鈕。
- store、草稿、捲動的鍵不加 provider：兩家的 session id 都是 UUID，不會相撞，改鍵反而要遷移已存的草稿。
- **輸入框**：現在能力表還沒載入時視為可送，而且一讀到 session id 就綁上會打字進 tmux 的 adapter。Codex 不綁這個 adapter，從第一個畫面起就是停用。停用時不顯示既有的「沒有 Purdex mod」文案，那句話對 Codex 不成立。

**P4b 呈現**

- 標頭既有位置換成 Codex 的圖示與名稱。
- 多檔修改沿用步驟卡的 diff，逐檔列出。
- 狀態列的模型、context 與額度改讀 `header.usage`；Claude 照舊讀自己的來源。
- 有 `step.todo` 時，最新一份釘在輸入框上方，可摺疊。
- 不加說明文字。前後截圖用隱藏視窗與假資料。

## 隱私

rollout 是真的對話內容：錯誤訊息、log、測試輸出都不得帶內容或路徑。進 repo 的測試資料一律洗過或手寫，提交前再搜尋一次。

## 風險

- **格式會變**：Codex 沒有承諾 rollout 是穩定介面。未知的列與項目略過並計數，不讓整份對話失敗；升級 Codex 後重跑結構量測腳本。
- **TUI 未核對**：見上，P3b 合併前補。

## 待裁定

**`step.todo` 要不要留在 P2。** Codex 更新計畫的事件不落盤。模型直接呼叫 `update_plan` 時可以從呼叫參數讀到；本機樣本用的是把工具包在一段程式裡的模式，那種情況只剩程式文字，讀不到。426 個檔裡沒有任何計畫。

建議：先從 P2 拿掉，等 TUI 取樣確認讀得到再加。讀不到的話，deck 就不顯示 Codex 的計畫。
