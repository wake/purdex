# Codex 對話的結構化顯示（只讀）

- 日期：2026-12-30；程式基準：main@`55e0016ed`
- 前置研究：`docs/research/2026-12-21-orca-study/21-multi-agent-structured-chat.md`（路徑 B）

## 目標

在 Purdex 裡跑的 Codex session 可以切到 deck／chat 看對話：訊息、思考、工具步驟、改了哪些檔、用量。做法是 daemon 為 Codex 寫第二個正規化器，產出同一份 `convmodel`，SPA 與 iOS 只吃那份。

**不做**：送訊、回答提問、中斷（也不預留機制）；OpenCode、ACP；搬 orca 的程式；點進 Codex subagent 看它的對話；工作簿；git 審查支援 Codex。

## 根據與把握程度

| 說法 | 根據 |
|---|---|
| 列型態、欄位、筆數 | 本機 426 個 rollout 檔的結構量測（394 個是 0.153.4，32 個是 0.180.0） |
| 落盤規則、列舉值 | openai/codex 原始碼 `rust-v0.180.0`，對照 `rust-v0.153.4` |
| 互動 TUI 的檔與上面同格式 | **待驗證**：只由原始碼得知。本機的檔全部來自 app-server、exec 與 subagent，沒有 TUI 產生的 |

TUI 取樣要等使用者同意，要確認的事見文末「要等 TUI 檔才能確認」。P1、P2 不受影響；P3b 的 b2 合併前必須用至少一份真的 TUI 檔核對過。

## 支援範圍

- 看檔案首列 `session_meta.history_mode`，不看版本號。`paginated` 支援；`legacy` 或沒有這個欄位時回 404 `provider_unsupported`。`legacy` 缺少大部分的 `item_completed`，硬讀會顯示半份對話。
- 互動 TUI 在兩個版本開新對話都用 `paginated`；會遇到 `legacy` 的是 resume 很舊的對話。
- 只找得到壓縮過的 `.jsonl.zst` 時，同樣回 `provider_unsupported`。這個功能預設關閉。
- 完全找不到檔才回 `not_found`。兩者要分開：SPA 對 `not_found` 顯示「對話紀錄還沒出現」並持續重試，用在永遠讀不了的檔會誤導人。

## 分期

一期一張 PR，P1、P3 與 P4 各拆兩張。每張抓 600 行、15 檔，上限 800 行、20 檔。

| 期 | 內容 | 依賴 |
|---|---|---|
| P1a | 共用型別、`Normalizer` 介面與工廠，行為不變 | 無 |
| P1b | provider 查表與唯讀隔離，行為不變 | P1a |
| P2 | 對話模型的新欄位 | 無 |
| P3a | Codex 正規化器、黃金檔（拆四張 PR，見 P3a 計畫） | P1、P2 |
| P3b | 找檔、燈號、能力表、註冊（拆 b1a、b1b、b2，見 P3b 計畫） | P3a；b2 另等 TUI 取樣 |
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
	light        LightSource // 便宜的燈號查詢；nil 表示只靠定期重新找檔
	readOnly     bool        // 不接任何 Claude 專用的狀態，見下
}

func (m *Module) provider(name string) (provider, bool)
```

- 快照、WebSocket、prompts、search、`LastTurns`、`TurnsFrom` 改用查表；查不到照舊回 404 `provider_unsupported`（後兩者回 `ErrUnsupportedProvider`），檢查順序不變。
- **每個 provider 一個快取**，不改快取的鍵。兩家不會共用同一筆 `Entry`，看 Codex 也不會把 Claude 的對話擠出去。代價是上限變成每家各 16 筆。
- **`readOnly` 的 provider 不碰 Claude 專用的狀態**。這些狀態只以 session id 或全域計數為準，不分 provider：
  - 送件階段（stages）與 `client_msg_id` 配對：不觀察、不輸出。
  - 前一段對話（predecessor）、mod 回報的中斷、背景工作、Nexen 執行體的燈號：不套用。
  - 核准：WebSocket 不呼叫 `HoldResponder` 也不訂閱，核准清單固定是空的。`HoldResponder` 是全域計數，否則光是打開一個 Codex 對話，daemon 就會以為有人能遠端回應，替 Claude 建立原本只在終端機處理的核准。
- 搜尋的同時執行上限（2 個）刻意由各家共用：它保護的是主機 CPU。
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
	Settings() *convmodel.Settings // P2 加入
	Conversation() convmodel.Conversation
}
```

**驗收**：既有測試的斷言一條都不改；同一批黃金輸入在改動前後各跑一次 HTTP 與 WebSocket，輸出除了隨機的 epoch 之外位元組相同；以假的第二個 provider，用同一個 session id 證明兩家的內容與上述狀態互不影響。

## P2：對話模型的新欄位

全部是新增欄位，沒有值就省略；Claude 的輸出不變。

| 欄位 | 形狀 | 規則 |
|---|---|---|
| `step.diffs` | `[]Diff` | 一次改兩個以上的檔才有，此時沒有 `step.diff`。只改一個檔照舊用 `diff`。所有檔合計受 `MaxDiffLines` 限制，最多 50 檔 |
| `step.omitted_diffs` | 整數 | 超過 50 檔時省略了幾個 |
| `subagent.state` | 字串 | `running`、`done`、`failed`、`interrupted` |
| `conversation.settings`、`header.settings` | `{mode, approval, sandbox}` | 三個都是該 agent 自己的原始字串，客戶端不認得就不顯示 |
| `header.usage` | 加 `context`、`rate_limits` | 沿用 `convmodel` 既有的 `Context`、`RateLimit` |
| `capabilities.source` | 新值 `rollout` | 對話來自 Codex 的 rollout 檔 |

- 舊客戶端看到多檔的步驟會沒有 diff，但 `summary` 已寫出改了幾個檔。
- `subagent` 的 `model`、`tokens`、`last_message` 不加：rollout 裡沒有可靠來源。`fork`、`rewind`、`goal` 等能力值不加：沒有人用。
- iOS 說明寫進 `testdata/conversation/v1/README.md` 的「Changes the Apps must re-pin for」，每個欄位附 JSON 範例與「沒有這個欄位時怎麼顯示」。
- `header` 的欄位要從正規化器一路接到線上：`Normalizer` 的 `Header` 與 `Settings`、`Entry` 的比較與 revision、`headerOf`。現在 `Entry` 與 `headerOf` 都只看 `model`、`effort`，單獨更新用量不會送出。測試要證明只有用量或 `settings` 改變時，HTTP 增量與 WebSocket 都收得到。
- 黃金檔由 P3a 的 Codex 案例提供；P2 以 `convmodel` 的 JSON 與驗證測試，加上面那條接線測試涵蓋。

## P3a：Codex 正規化器

新套件 `internal/convmodel/cxnorm`，只依賴標準庫與 `convmodel`，實作 P1 的介面。

### 讀哪些列

以 `event_msg/item_completed` 為主幹。`response_item` 是同一件事的另一份紀錄，不讀，以免重複。

| 列 | 變成 |
|---|---|
| `session_meta`（第一筆） | 判斷 `history_mode`；記下 `subagent_history_start_ordinal` |
| `turn_context` | `usage.model`、`usage.effort`、`settings` |
| `event_msg/task_started` | 開一個回合，id 是 `turn_id` |
| `event_msg/task_complete` | 回合結束；有 `error` 是 `failed`，否則 `done`；帶 `duration_ms` |
| `event_msg/turn_aborted` | `interrupted`；`reason` 是 `budget_limited` 時為 `failed` |
| `event_msg/token_count` | 回合的 `output_tokens`、`usage.context`、`usage.rate_limits` |
| `event_msg/item_completed` | 見下表 |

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

依目前的樣本，這些是 Codex 不寫進檔案，不是漏做：

- **執行中的指令**：開始事件不落盤，指令完成才出現。回合本身仍顯示進行中。檔裡的 `exec` 呼叫會先出現，但它的 id 對不上任何完成項目，先顯示就會留下多餘的一步，所以不顯示。直接呼叫工具時可能對得上，列入取樣。
- **等待核准與提問**：請求不落盤，只有燈號看得出在等。
- **思考內容**：4400 筆的文字全是空的，只有時長。

### 測試資料

- 黃金檔一律依量測到的形狀手寫合成，不從真的對話檔產生。另有一支只在本機、給了目錄才跑的測試，拿真的 rollout 檔驗證正規化器，只輸出筆數。
- 案例：一般對話、指令成功與失敗、多檔修改（add／delete／update／改名）、拒絕、中斷、回合錯誤、subagent、MCP 與網路搜尋、壓縮、`legacy`。本機沒有樣本的形狀依原始碼寫，README 註明案例都是合成的。
- 放在 `testdata/conversation/v1/codex-rollout/<case>/`，MANIFEST 的 `source` 是 `codex-rollout`。

## P3b：找檔、燈號、能力表、註冊

拆三張 PR：**b1a** 找檔、**b1b** 燈號查詢（都沒有人呼叫，上線後行為不變），**b2** 註冊、錯誤對應、能力宣告。

**找檔**：`convfeed` 另寫一個 `RolloutResolver`，不改 Claude 用的 `Resolver`。依序：

1. 活著的 pane 由 hook 回報的 `transcript_path`。
2. `~/.codex/archived_sessions`（單層）與 `~/.codex/sessions/YYYY/MM/DD`，找檔名是 `rollout-*-<session id>.jsonl` 的檔，兩個根目錄合在一起，由最後修改時間新到舊逐一核對，第一個對得上的就是它。沿用現有的 2000 個目錄、50,000 個項目與 1 秒上限；上限只管列舉，已收集的候選都會核對。

每個候選都要過三關，任一關不過就換下一個：

- 路徑在上面兩個根目錄之內，用 `transcriptpath.Open` 開檔（拒絕 symlink 與根目錄以外的路徑）。
- 首列完整（1 MiB 以內有換行）、型態是 `session_meta`。
- 首列的 `payload.id` 等於要找的 session id。subagent 的檔另有不同的 `session_id`，不能拿來比；本機 450 個檔的 `payload.id` 都等於檔名裡的 id。

對得上之後才看格式：`history_mode` 不是 `paginated` 就回 `ErrUnsupportedFormat`，不再往下找較舊的檔。一個 `.jsonl` 都對不上、但有同 id 的 `.jsonl.zst`，也回 `ErrUnsupportedFormat`。其餘回 `ErrNotFound`。不碰 `~/.codex` 的其他檔。

- **revert** 會另開新檔並以 `history_base` 指向舊檔的前段。第一版只顯示新檔的部分，另開 issue 追蹤接回前段。本機的檔都沒有 `history_base`。
- **轉檔**會換成另一個檔，現有的 inode 比對會偵測到並從頭重讀。**封存**只是改名，inode 不變，重新找檔後接著原進度讀。
- **格式不支援的回應**：HTTP（快照、prompts、search）與 WebSocket 握手回 404 `provider_unsupported`。已連線的 WebSocket 重新找檔時遇到它就關閉連線，客戶端重連時由握手得到答案。找不到檔則照舊保持連線重試。

**燈號**：agent 模組新增 `ConfirmedOwnersOf(ctx, agentType, sessionID)` 與 `LightStatusOf(agentType, sessionID, frameID)`；原本兩支改成以 `cc` 呼叫它們，簽名不變。結果只有一種情況不同：Claude 與 Codex 剛好回報同一個 session id 時，以前可能回傳 Codex 的 pane，現在只回傳 Claude 的。

- owner pass 本來就不分 agent 種類，只改開頭的篩選；結果再比對一次種類。
- 這兩支查詢只對 `cc` 套 Claude mod 的燈號覆蓋。其他依 session id 對應 mod 燈號的地方不改，要兩種 agent 產生同一個 uuid 才會碰到。
- `conversation` 模組以 Codex 專用的 adapter 接上，填進 `provider` 的 `resolve` 與 `light`。`LightGeneration` 對所有 agent 的 hook 都會前進，沿用。
- 被 Claude 呼叫起來的 Codex（同一個 pane 裡有上層 agent）不是 pane 的主人，和 app-server、exec 開的對話一樣顯示 `ended`。**已知限制**：這類對話正在跑的時候，最後一個回合會先顯示成中斷，寫下結束列之後才變成完成。

**能力表**另寫，不走 `capabilitiesFor`：那支會對活著又沒有 mod 的對話宣告 `send: "keys"`，並且一律宣告可以回答提問。

| 宣告 | 值 |
|---|---|
| `source` | `rollout` |
| `text_streaming` | `message` |
| `thinking` | `duration` |
| `subagent` | `partial` |
| `usage` | `full` |
| 其他（`send`、`interrupt`、`answer_*`、`steer`、`send_now`…） | 不宣告，`reasons` 為 `not_wired` |

`/api/sessions/{code}/submit` 已經擋掉不是 `cc` 的 pane，補一條測試守住。

**對外**：agent 服務沒有上面兩支查詢與 `LightGeneration` 時 `Init` 直接失敗，所以 `conversation` 模組 ready 就代表 Codex 已註冊。`/api/info` 在模組 ready 時新增能力 `conversations.codex.v1`，客戶端看到它才對 Codex 開放。測試要用真的 `conversation` 模組走完註冊與 `Init`，再從 `/api/info` 讀到它；`Init` 失敗時不得出現。只在假模組上測不算。已配對的裝置原本就能讀對話的快照與 WebSocket 路由（`cmd/pdx/device_scope.go`，不分 provider），P3b 上線後也能讀 Codex 的對話，權限範圍與 Claude 相同。手機 App 還不會顯示：iOS 的對話路徑寫死 `claude`，也不看這個能力，要另外改。b2 的 PR 說明與該版 CHANGELOG 各寫一句：已配對裝置的憑證也讀得到 Codex 對話的路由，手機 App 還不會顯示。

## P4：SPA

**P4a 接線**

- 能不能開 deck：`lib/nex/handoff-gate.ts` 的判斷與 `useConversationOfPane.ts` 各擋一次，兩處都要放行 Codex，條件是 host 有 `conversations.codex.v1`。交接給 Nexen 的按鈕仍只給 Claude。
- provider 由 pane 的 agent 種類決定，與 session id 一起由 `useConversationOfPane` 回傳，再傳到 store 的 `acquire`、首次載入、增量、分頁、跳轉與 WebSocket，以及自己發請求的 `PromptsTab` 與 `SearchTab`。測試要證明這幾條路都打到 `codex` 的網址。`send.ts` 與 `git-review/api.ts` 不改；Codex 對話隱藏 git 審查按鈕。
- store、草稿、捲動的鍵不加 provider：兩家的 session id 都是 UUID，不會相撞，改鍵反而要遷移已存的草稿。
- **輸入框**：現在能力表還沒載入時視為可送，而且一讀到 session id 就綁上會打字進 tmux 的 adapter。Codex 不綁這個 adapter，從第一個畫面起就是停用。停用時不顯示既有的「沒有 Purdex mod」文案，那句話對 Codex 不成立。

- **右側欄**：「我的發言」與搜尋兩個分頁都開放。兩者讀的都是正規化後的對話，搜尋沒有另外的索引，所以 P1 改成查表後 Codex 就能用。P3b 以 Codex 案例各測一次這兩條路由。
- **讀不到的對話**用既有的讀不到畫面：

| 情況 | 既有狀態 | 重試 |
|---|---|---|
| 找不到檔 | `not_found` | 會，沿用現有間隔 |
| `legacy`、只有 `.zst` | `provider_unsupported` | 不會 |
| 還拿不到 session id | `no_session` | 沿用現有行為 |

  `no_session` 的文案現在寫死「Claude Code 對話」，改成不指名 agent。前後截圖要有 `legacy` 這一張。

**P4b 呈現**

- 標頭既有位置換成 Codex 的圖示與名稱。
- 多檔修改沿用步驟卡的 diff，逐檔列出。
- subagent 的步驟只顯示狀態，不能展開：展開會去讀只有 Claude 支援的路由。
- 狀態列的模型、context 與額度改讀 `header.usage`；Claude 照舊讀自己的來源。
- 不加說明文字。前後截圖用隱藏視窗與假資料。

## 隱私

rollout 是真的對話內容：錯誤訊息、log、測試輸出都不得帶內容或路徑。進 repo 的測試資料一律手寫合成，提交前再搜尋一次。

## 風險

- **格式會變**：Codex 沒有承諾 rollout 是穩定介面。未知的列與項目略過並計數，不讓整份對話失敗；升級 Codex 後重跑結構量測腳本。
- **TUI 未核對**：見上，b2 合併前補。

## 要等 TUI 檔才能確認

使用者同意後才實際跑 Codex TUI。下面各條在那之前都是推論；b2 合併前要逐條有答案。

| # | 結論 | 目前的根據 | 不成立時要改的地方 |
|---|---|---|---|
| 1 | 落盤格式與 app-server、exec 的檔相同 | 原始碼 | 先改規格，再改 `cxnorm` |
| 2 | `turn_context` 有 `sandbox_policy` | 本機 0.180.0 寫的 50 列都有；但 `rust-v0.180.0` 的原始碼只寫 `permission_profile`，原因沒查到 | `usage.go` 改從 `permission_profile` 推 |
| 3 | hook 的 `transcript_path` 指向 rollout 檔，且首列 `payload.id` 等於 hook 的 `session_id` | 0.153.4 的 hook 樣本有這個欄位；兩個 id 沒有在同一次執行裡對過 | 退回掃描；id 不同就要改 session 的對應方式 |
| 4 | 新對話送出第一句之前沒有檔，回 `not_found` 屬正常 | 推論 | SPA 的等待畫面（P4） |
| 5 | `update_plan` 讀不讀得到 | 見下 | 見下 |
| 6 | 開始列與完成項目的 id 對不對得上 | 見下 | 見下 |

第 1、2 條用 `TestRollouts_Local` 核對，只印筆數。第 5、6 條的處理：

- **第 5 條，`update_plan`。** 更新計畫的事件不落盤；模型直接呼叫工具時，可以從 `response_item/function_call` 的參數讀到，把工具包在程式裡呼叫時讀不到。本機 426 個檔裡沒有任何計畫。
   - 讀得到：另開一張小 PR，加 `step.todo`（`[]{text, status}`）、黃金檔，以及把最新一份計畫釘在輸入框上方。
   - 讀不到：deck 不顯示 Codex 的計畫。
- **第 6 條，開始的那一列與完成項目的 id**（直接呼叫工具時）。既定要求是終端機看得到的 deck 都要顯示得出來，所以這不能只當成限制。
   - 對得上：P3 補上執行中的步驟，完成時更新同一步。
   - 對不上：維持完成才出現，由 lead 告訴使用者這是 Codex 不落盤造成的。
