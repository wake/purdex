# 21 多家 agent 的結構化對話（Chat UI）與 Purdex deck 的擴充

orca@193a79ad（v1.4.316，2026-12-20）｜Purdex main@fded08d32（alpha.789）

本文件回答：orca 怎麼替二十家左右的 coding agent 做同一個對話畫面，以及 Purdex 的對話檢視（deck，目前只認 Claude Code）要怎麼擴到 Codex、OpenCode 等其他家。路徑一律是 repo 相對路徑；orca 的路徑以 `src/` 開頭，Purdex 的以 `internal/`、`spa/`、`testdata/` 開頭。

## 1. 結論

- **值得做，但不要搬 orca 的程式，也不要採 ACP 當主線。** 建議走 (B)：沿用 Purdex 現有的「daemon 把 transcript 正規化成與 agent 無關的對話模型，SPA 與 iOS 只吃那份」架構，替 Codex 寫第二個正規化器，其後才是 OpenCode。工作量：Codex 為 L（約 4 個 PR），OpenCode 為 XL，其餘家先不做。
- orca 的結構化對話量體是 Purdex 的一個數量級以上：`src/main/native-chat` 約 17 萬行、`src/renderer/src/components/native-chat` 約 14 萬行、`src/main/codex` 7.3 萬行、`src/main/acp` 4.3 萬行（皆不含測試）。它綁了自己的 SQLite journal、提交佇列、rewind、fork、帳號與 relay。能搬的最小單位只有「各家 transcript 的行解碼器」（約 3 千行）與幾個純函式（apply_patch 解析、工具分類），其餘與 orca 其他模組綁死。
- orca 其實有**兩種**對話：「終端機為底」（agent 跑在 PTY，對話只是 transcript 的另一種看法，靠讀檔＋hook，送字靠打鍵）與「原生」（orca 自己用 SDK／app-server／ACP／RPC 起 agent 子行程，自己保存 journal）。**Purdex 的 deck 對應的是前者**，所以 orca 的第一種才是 Purdex 的參考物件，且它的解碼器只有五家（Claude、Codex、Copilot、Grok、OMP）加 OpenCode 的 SQLite 讀取器。
- Purdex 的 `internal/convmodel` 裝得下 Codex 的大部分（user、agent_text、thinking、step、system、usage、rate limit 都有對應），需要新增的是：非物件的工具輸入、多檔 diff、計畫／待辦、subagent 狀態、對話層級的模式與權限、cursor 不綁位元組偏移。這些都是 additive，不破壞 iOS 契約。
- 推薦先做 Codex：hook 的 payload 已帶 `transcript_path`（`internal/agent/codex/testdata/codex-0.153.4-payloads/PdxStop.json`），rollout 是 append-only JSONL，與 `convfeed` 的位元組偏移追檔法吻合，`ccnorm/kinds.go` 的工具表已認得 `apply_patch`／`exec_command`／`spawn_agent`，U1 spec 也早把 Codex 排為 U5。
- 這份研究的最大風險是「送訊與回答提問」：Claude 有 mod 可用，Codex 與 OpenCode 沒有，只能退回 tmux 打鍵（`internal/module/conversation/typed_keys.go` 的 keys 模式），所以第一期應該**只讀不寫**（capabilities 的 send、answer_* 維持未宣告），送訊放第二期。

## 2. orca 的功能面

資料來源：`docs/site/content/docs/agents/native-chat.mdx`、`supported.mdx`，以及程式（見第 4 節）。以下區分「文件宣稱」與「程式有證據」，只有後者才寫成事實。

### 2.1 兩種對話

| | 終端機為底（terminal-backed） | 原生（structured chat） |
|---|---|---|
| agent 在哪 | 跑在 orca 的終端機（PTY）裡 | orca 自己起的子行程，沒有終端機畫面 |
| 對話資料 | 讀 agent 自己留在磁碟的 transcript（`src/main/native-chat/transcript-*`） | orca 把 agent 的事件翻成自己的 journal，存在 orca 自己的 SQLite（`src/main/native-chat/agent-session-journal`，用 `node:sqlite`） |
| 狀態與提問 | agent 的 hook 回報狀態；權限提示靠 hook 的 `interactivePrompt` 信封 | 協定本身的請求（SDK `canUseTool`、codex app-server 請求、ACP `session/request_permission`） |
| 送訊 | 把字寫進 PTY（`src/renderer/src/components/native-chat/session/terminal/send/`） | 直接呼叫協定（SDK 使用者訊息佇列、`turn/start`、ACP `session/prompt`、Pi RPC） |
| 中斷 | 送 Esc；OpenCode 要連按兩次（`nativeChatStopSendsSecondEscape`） | Claude 結束行程（含背景指令與 subagent）；Codex 送 stop 請求，無回應時 orca 自己結束（文件 native-chat.mdx） |
| 回答提問 | 送選項數字或方向鍵加 Enter（`shouldStepNativeChatAskAnswer`，Claude／Codex／OpenCode 要逐步按鍵）；OMP 無法用 PTY 回答，必須回終端機（`nativeChatAskRequiresTerminal`） | 直接回覆請求，並在 journal 裡以 compare-and-set 記錄是誰答的（`AgentJournalResolution`） |
| 範圍 | `src/shared/native-chat/native-chat-agent-support.ts`：Claude、OpenClaude、Codex、Grok、OMP、OpenCode、OpenCode2、ZCode；Copilot 的解碼器有但沒列入支援清單 | 文件列二十家；WSL 與 SSH 工作區不走原生，退回終端機為底 |
| 延遲／部分訊息 | 以訊息為粒度（transcript 寫完一列才看得到），沒有文字串流 | 串流（Claude 帶 `include-partial-messages`），文字 delta 先合成列再被完整快照取代（`provider-timeline-text-stream*.ts`） |

### 2.2 兩者怎麼互轉

文件（native-chat.mdx「Continue a conversation in chat or the terminal」）宣稱的行為，與程式的對應：

- **終端機 → 原生（Continue in chat／Resume in New Chat）**：不是同一行程「換個畫面」，而是**新開一個原生對話並收養（adopt）舊對話的 provider session**。收養表在 `src/shared/agent-session/view/structured-agent-cli-conversation-adoption.ts`（`CLI_CONVERSATION_ADOPTING_AGENTS`），實作在 `src/main/native-chat/conversation-adoption/`；每家要提供 transcript importer（Claude 的在 `src/main/claude/claude-cli-conversations.ts`，找 `~/.claude/projects/<bucket>/<id>.jsonl`）。若終端機裡的 agent 還活著，orca 拒絕送訊，要使用者先結束它（文件「If the same conversation is open in a terminal…」），避免兩個寫入者。
- **原生 → 終端機（Continue in terminal）**：文件說「開新的終端機 agent 並帶一份對話副本」。程式上是各家的 `copyConversation`（Codex 在 `src/main/codex/codex-conversation-copy.ts`，ACP 家在 `src/main/acp/conversation-copy/`）：呼叫 agent 自己的 fork 能力，或由 orca 把保存的歷史交給一個全新的 agent session（capabilities 的 `fork: 'portable'`）。原對話不變。
- **終端機為底的對話**不能改成原生，只能「Show terminal」回到同一個終端機（文件「Switch an existing terminal-backed chat」）。
- context 的保留靠兩條路：agent 自己的 session 檔（收養）與 orca journal 的歷史（portable fork／rewind）。`/compact`、`/clear`、`/fork`、`/plan` 由 orca 處理，agent 自有指令（`/init`、`/review`、`/goal`）穿透。

### 2.3 使用者看得到的對話功能

文件宣稱、且程式有對應模組的部分：

- 訊息、思考、工具步驟：工具一連串收成一列（「Read 3 files、Edited 1 file」），見 `src/shared/native-chat/tools/native-chat-tool-run-sentence.ts`；完成的回合收成只剩答案。
- 佇列訊息：agent 工作中送出的訊息變成輸入框上方的卡片，可編輯、重排、改成 Steer（插進執行中的回合）、Send all（`src/renderer/src/components/native-chat/queue/`；能力旗標 `steering: 'inject' | 'queue'`）。
- 附件：圖片、檔案、`@` 檔案、拖放、貼上、圖片標註（annotate）。
- `/` 指令與技能選單，指令目錄跟著 agent（Claude 的從已安裝 CLI 探測，`src/main/claude/command-catalog/`）。
- 模型與選項膠囊（model、effort、Fast、permission 模式 Manual／Auto／Yolo），模型清單來自該機器實際安裝的 CLI（`src/main/native-chat/agent-model-catalog/`）。
- 權限卡與提問卡：回答後留下收據；提問支援數字鍵選項。
- subagent 與背景工作：名冊、背景工作條、獨立的 subagent 檢視（含「Back to main agent」）。
- 計畫：Claude `TodoWrite` 與 Codex `update_plan` 畫成清單，最新的釘在輸入框上方。
- rewind（回到某則訊息之前，可選擇連工作區檔案一起還原）、fork（從某回應分支）、`/btw` 旁支對話、usage limit 重置後自動續跑。
- MCP Apps：工具呼叫下方可內嵌互動的 MCP App（`src/renderer/src/components/native-chat/mcp-apps/`）。
- 其他：訊息軌（每則使用者提問一個標記）、`Cmd+F` 搜尋歷史、context 用量環、changed-files 摘要與內嵌 diff 卡。

### 2.4 限制與退回終端機的情境

- **WSL 與 SSH 工作區不走原生**（native-chat.mdx；`src/shared/agent-session/capabilities/structured-chat-platform-support.ts` 目前對所有平台回 false，即平台層不再擋，擋的是遠端執行邊界）。終端機為底的版本在 SSH 下也受限：`nativeChatRequiresLocalTranscript` 對 Copilot、Grok、OMP、OpenCode 回 true，意思是 transcript 必須在渲染端讀得到的本機，否則該 agent 不提供對話檢視。
- 終端機仍握著同一對話時，原生不能送訊。
- OMP 的提問必須回終端機。
- 沒讀到的：文件說 SSH 工作區對 Claude／Codex 的終端機為底有 Model-A 讀取器（`src/main/native-chat/transcript-filesystem/ssh-transcript-path`），我只確認檔案存在，沒追完整條路徑。

## 3. orca 的介面面

畫面元件在 `src/renderer/src/components/native-chat/`，按資料夾分：

| 區塊 | 路徑 | 做什麼 |
|---|---|---|
| 容器與捲動 | `NativeChatStructuredSession.tsx`、`NativeChatTranscriptColumn.tsx`、`NativeChatTranscriptViewport.tsx`、`viewport/` | 對話欄、向上載入更早歷史、訊息軌 |
| 訊息列 | `messages/rows/`、`messages/reasoning/`（思考列、回合活動列「Thinking」）、`messages/disclosure/`（摺疊狀態存在 disclosure store） | 使用者與 agent 訊息、思考 |
| 工具 | `tools/runs/NativeChatToolRun.tsx`（把連續工具收成一列，標題用 `native-chat-tool-run-sentence.ts`，活著時用進行式）、`tools/lines/`、`tools/diffs/`、`tools/tasks/`、`tools/pull-requests/` | 工具步驟、diff 卡、待辦、PR 的 CI 結果 |
| 提問與權限 | `prompts/NativeChatApprovalCard.tsx`、`NativeChatQuestionCard.tsx`、`NativeChatInteractiveCard.tsx` | 卡片固定在輸入框附近（Dock 版本），回答後轉成收據列 |
| 佇列 | `queue/NativeChatQueuedMessageList.tsx`、`NativeChatQueueHeader.tsx` | 輸入框上方的排隊卡片 |
| subagent | `subagents/NativeChatSubagentSheet.tsx`、`NativeChatStructuredDock.tsx`、`NativeChatSubagentChip.tsx` | 名冊、狀態圖示、獨立檢視 |
| 輸入框 | `composer/` | 草稿、`@`、`/`、模型與選項膠囊、附件縮圖、Stop |
| MCP Apps | `mcp-apps/NativeChatMcpAppFrame.tsx` | 沙箱 iframe |

摺疊規則是「資料層先算好、畫面照畫」：`src/shared/native-chat/tools/native-chat-tool-fold.ts` 與 `src/shared/native-chat/transcript/folding/` 決定哪些訊息併成一個工作區段（work run）、哪些是雜訊（`native-chat-noise`），桌面與手機共用同一份純函式。已完成的回合預設收成只有答案，工具與思考收成一列，展開才看得到。

## 4. orca 的程式面

### 4.1 資料來源對照表（agent × 來源 × 能力）

「原生」欄是 orca 自己起子行程時用的協定；「終端機為底」欄是讀 agent 留在磁碟的資料。能力欄只寫程式或文件有證據的。

| agent | 原生對話的來源 | 終端機為底的來源 | 備註與能力 |
|---|---|---|---|
| Claude Code | 用 `@anthropic-ai/claude-agent-sdk@0.3.346` 起使用者機器上的 `claude` CLI，走 stream-json（`src/main/claude/claude-stream-json-connection.ts`、`structured/launch/claude-structured-launch-args.ts` 的 `include-partial-messages` 等旗標） | 讀 `~/.claude/projects/<bucket>/<id>.jsonl`，解碼器 `native-chat/transcript-decoding/transcript-line-decoders-claude.ts`（318 行） | 串流、權限（`canUseTool`）、提問、subagent、背景工作、rewind、fork、compact、context 用量、MCP Apps、plan 模式 |
| Codex | `codex app-server` 的 JSON-RPC（`src/main/codex/app-server/`，整個 `src/main/codex` 7.3 萬行） | 讀 rollout JSONL，解碼器 `transcript-line-decoders-codex.ts`（318 行）；歷史另有分頁讀法（`codex/history/rollouts/`） | 串流工具進度、thread goal、compact、rewind（整個回合）、fork、subagent 與背景指令可個別停止、圖片貼上 |
| OpenCode（含 2.x） | ACP（`src/main/opencode/acp/opencode-acp-connection.ts` 包 `src/main/acp/process/acp-agent-connection.ts`）；另直接讀 OpenCode 的 SQLite 取得 prompt 失敗原因 | 讀 OpenCode 自己的 SQLite（`native-chat/transcript-history/opencode/`，經獨立行程的 `foreign-sqlite-readers` 讀，避免主行程被鎖住） | compact；fork 為 `tip`（`acp-structured-agent-definitions.ts`）；OpenCode 2 另有 `opencode2-session-parts.ts` |
| Pi | 子行程 `pi --mode rpc` 的 JSONL-RPC（`src/main/pi/rpc/`，約 1.1 萬行） | 無解碼器；轉錄匯入在 `src/main/pi/transcripts/` | 背景 helper 顯示成 subagent 列 |
| Gemini CLI | ACP（`gemini --acp`，`src/main/gemini/gemini-acp-launch-spec.ts`；方言 `acp-dialects/gemini-dialect.ts`） | 無（只有 hook 狀態） | 文件要求 0.68.0 以上 |
| Cursor | ACP（`cursor-agent` 的 `acp` 子命令，`src/main/cursor/cursor-acp-launch-spec.ts`；方言 `cursor-dialect.ts`） | 無 | 模型清單另探測 |
| Grok、Copilot、OMP | ACP（方言各一份） | 有解碼器（`...-grok.ts`、`...-copilot.ts`、`...-omp.ts`）；Copilot 讀 `events.jsonl`，Grok 讀其聊天歷史檔 | Grok 另有背景工作、subagent、goal 方言檔 |
| 其餘（Antigravity、Kimi、Kiro、Goose、Auggie、Droid、Kilo、MiMo、Qwen、Hermes、DeepSeek Harness、Devin、Cline、CodeBuddy 等） | ACP，各一份 `*-dialect.ts`（共 24 份方言檔，約 5.9 千行）；Droid 是 `exec --output-format acp` | 多半只有 hook 狀態與歷史匯入（Antigravity、Droid、Kimi 有解碼器檔但不在線上讀取表） | 其餘 supported.mdx 列為「Auto-setup」的二十餘家只有終端機，沒有對話 |

要點：**Claude 與 Codex 這兩家最重要的 agent，orca 都不用 ACP**，各寫專用傳輸（SDK、app-server），ACP 只用在其餘的長尾。ACP 的型別是從官方 schema v1.21.0 以腳本生成（`src/main/acp/generated/acp-protocol.generated.ts`，Apache-2.0，標頭註明輸入檔 sha256），`SessionUpdate` 的種類有 `user_message_chunk`、`agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、`plan`、`available_commands_update`、`current_mode_update`、`usage_update`、`compaction_update` 等。即便有統一協定，orca 仍為每家寫方言（`acp-dialects/acp-dialect.ts` 443 行介面，涵蓋模型變體、steering 指令、背景工作終止、context 回報、配額錯誤），因為各家對 subagent、背景工作、用量、模型清單的做法不同。

### 4.2 統一的對話模型

orca **有**一份跨 agent 共用的型別，分兩層：

**(a) 解碼層：`NativeChatMessage`**（`src/shared/native-chat/native-chat-types.ts`），終端機為底的路徑，每個行解碼器的輸出：

```ts
export const NATIVE_CHAT_SOURCES = ['transcript', 'hook', 'scrape'] as const   // 同一回合重複時 transcript 勝出
export const NATIVE_CHAT_ROLES = ['user', 'assistant', 'tool', 'reasoning', 'system'] as const

export type NativeChatBlock =
  | NativeChatTextBlock | NativeChatToolCallBlock | NativeChatToolResultBlock
  | NativeChatImageRefBlock | NativeChatSubagentGroupBlock | NativeChatSubagentBlock
  | NativeChatBackgroundTaskBlock

export type NativeChatToolCallBlock = ... & { type: 'tool-call'; name: string; input: unknown; callId?: string;
  state?: 'running' | 'completed' | 'failed'; endedAs?: 'interrupted' | 'unverifiable' }
export type NativeChatToolResultBlock = { type: 'tool-result'; output: string; isError?: boolean; callId?: string;
  editPatch?: { filePath?: string; hunks: NativeChatEditPatchHunk[] }; fullOutputItemId?: string }

export const NATIVE_CHAT_SUBAGENT_STATES = ['working','idle','completed','failed','stopped','unverifiable'] as const
export type NativeChatSubagentEntry = { id; label; state; tokens?; startedAt?; settledAt?; agentType?; model?; effort?; operation?; lastMessage? }

export type NativeChatMessage = { id; role; blocks: NativeChatBlock[]; timestamp: number | null; source: NativeChatSource;
  transcriptOffset?; transcriptOrder?; model?; provider?; usage?; turnId?; parentId?; ... }
```

各家解碼器簽章一致：`(line: string, fallbackId: string) => NativeChatMessage | null`（`transcript-decoding/transcript-line-decoder-for-agent.ts`）。它把一個 JSONL 列逐列變成一則訊息；Codex 的解碼器處理 `response_item`（`message`、`reasoning`、`function_call`、`local_shell_call`、`custom_tool_call`）與 `event_msg`，並認得分頁版 rollout 的 `ordinal`。回合邊界另有一組 `NativeChatTurnLifecycle` 解碼器（`transcript-turn-lifecycle.ts`、`transcript-turn-evidence.ts`）。

**(b) journal 層：`AgentJournalRenderItem`**（`src/shared/agent-session/journal/agent-session-journal-types.ts`），原生路徑，存進 SQLite 並以 cursor 增量推給畫面：

```ts
export type AgentJournalItemBody =
  | AgentJournalOrcaCardItem | AgentJournalMessageItem | AgentJournalToolCallItem | AgentJournalDiffItem
  | AgentJournalApprovalItem | AgentJournalQuestionItem | AgentJournalStatusItem | AgentJournalTurnItem

export type AgentJournalRenderItem = AgentJournalProducerLinkage & {   // agentId、parentAgentId、producerKind: 'agent'|'background'
  itemId: string; revision: number; body: AgentJournalItemBody
  sequence: number; sequenceIndex?: number; observedAt: number; turnScope?: AgentJournalTurnScope; ... }

export type AgentJournalBoundedPayload = { head: string; byteLength: number; digest: string; truncated: boolean }
```

這一層的設計重點（節錄自型別註解）：只存純 JSON；append-only，舊列「讀取時升級」不改寫；每個項目有 `revision`，同一項目可被修訂（turn 收尾、工具由 running 到 completed）；工具輸出與 diff 是有界的 payload，畫面拿到的是頭部、完整內容用 `agentSession.item` 另取；approval／question 的 `resolution` 用 compare-and-set 避免兩個裝置同時回答。

各家 adapter 不直接寫 journal，而是送「provider 時間線事件」（`src/main/native-chat/agent-session-timeline/provider-timeline-event.ts`：`turn.open`、`turn.end`、`item.open`、文字串流、`input.accepted` 等），由 `provider-timeline-assembler.ts` 組成 journal 列。這就是 orca 避免「每家各寫一份狀態機」的地方：**傳輸層與方言不同，但都收斂成這一組事件**。

### 4.3 能力旗標與註冊

`src/shared/agent-session/capabilities/agent-session-capabilities.ts` 的 `AgentSessionCapabilities` 是明文宣告：`rewind`、`portableRewind`、`fork: 'checkpoint'|'tip'|'portable'`、`compact`、`threadGoal`、`contextUsage`、`imagePrompts`、`steering: 'inject'|'queue'`、`approvalEnforcement: 'provider'|'orca'`、`mcpServers`。註解寫明「依能力分支，不依 agent 名稱」，`StructuredAgentRegistry`（`agent-session-wire/providers/structured-agent-registry.ts`）在註冊時檢查「宣告了能力就必須有對應的 adapter 方法」，不符直接丟錯。ACP 家的預設能力在 `src/main/acp/session/acp-structured-agent-definitions.ts`（rewind 一律走「開新 session 並交出歷史」，因為 ACP 沒有穩定的 rewind／goal 方法）。

### 4.4 即時性

- **終端機為底**：`src/main/native-chat/transcript-watching/`。`fs.watch` 事件經排程器收斂：debounce 40 ms、事件持續進來時最多等 250 ms 就 drain 一次，另有每 1 秒一次的 reconciliation 補漏（`transcript-watch-scheduler.ts` 的 `DEFAULT_DEBOUNCE_MS`、`EVENT_DRAIN_MAX_WAIT_MS`、`DEFAULT_RECONCILIATION_MS`）。增量讀取由 `transcript-incremental-reader.ts` 記錄 offset，換檔或縮檔時改走重讀（`transcriptFileReplacement`），檔案被輪替時以最長 2 秒的指數退避重試；支援 zstd 壓縮檔（`transcript-streaming/transcript-zstd-tail-reader.ts`）。初始快照讀尾端 `DESKTOP_READ_WINDOW = 300` 則。尚未寫入磁碟的最後一段以 `UNFLUSHED_SETTLE_MS = 1500` 等待。
- **原生**：事件直接來自協定，沒有檔案延遲；文字 delta 先成為串流列，之後被完整項目取代。畫面訂閱走 `snapshot` → `batch`（帶 cursor）→ `reset`（cursor 失效時整頁重載）三種事件（`src/shared/agent-session/agent-session-wire.ts` 的 `AgentSessionSubscribeEvent`）；與 Purdex 的 `convfeed`（snapshot＋`after` cursor）結構相近。

### 4.5 測試方式

每個行解碼器與傳輸層各有測試檔；`src/main/codex/__fixtures__/codex-app-server-scripted-cli.mjs` 是腳本化的假 Codex CLI（這個 repo 不可執行，我只讀不跑）；`src/main/acp/__fixtures__`、`fixtures` 放錄製的 ACP 對話；journal 有 performance 測試。沒有看到像 Purdex 那樣「與 iOS 共用的黃金檔」，因為 orca 的手機端是同 repo 的 `mobile/`，共用 TypeScript 型別即可。

## 5. Purdex 現況

### 5.1 對話模型與 Claude 正規化

- `internal/convmodel`：`Item` 五型 `user`、`agent_text`、`thinking`、`step`、`system`（`item.go`）；`Step` 帶 `kind`（edit／execute／read／search／fetch／task／other）、`status`、`summary`、`input`、`output`、`diff`、`command`、`subagent`、`children`、`question`、`read`、`search`；`Turn` 帶 `outcome`、`duration_ms`、`output_tokens`、`omitted_items`；`Conversation` 帶 `key{host_id, provider, session_id}`、`capabilities`、`usage{model, effort, context, rate_limits, cost_usd}`（`model.go`）。演進規則是 additive、解碼不因未知型別或列舉值失敗（`model.go` 檔頭）。
- `capabilities.go`：分級且 fail-closed 的能力表（`source`、`text_streaming`、`thinking`、`answer_question`、`answer_permission`、`answer_plan`、`usage`、`todo`、`subagent`、`background_tasks`、`peer_inbound`、`send`、`interrupt`、`steer`、`send_now`），沒宣告就是不支援，`reasons` 說明原因；純 transcript 來源只能宣告 `text_streaming: message`、`thinking: duration`、`subagent: partial`（`TranscriptCapabilities()`）。
- `internal/convmodel/ccnorm`（非測試約 3.5 千行）：一列一列餵入（`Normalizer.Feed`，要求位元組偏移連續，否則 `ErrGap`），`readfields.go` 是它讀哪些欄位的總表，並被黃金檔洗資料器（`ccnorm/scrub`）使用，使錄製檔可提交而不含私人資料。

### 5.2 即時更新與 API

- `internal/convfeed`：開檔追蹤（`File` 介面是 `io.ReaderAt` 加 `Size()`，`reader.go`），每回合與每項目有 revision，支援窗口、`after` 增量與 `before` 分頁；`resolve.go` 以 hook 回報的 owner（含 `TranscriptPath`）、對話索引、最後手段掃描 `~/.claude/projects` 找檔。`internal/module/conversation/ws.go` 以輪詢（`pollEvery`）把變動推給 WebSocket。
- **provider 寫死 `claude`**：`internal/module/conversation/http.go:133`（快照）、`subagent.go:29`、`turns.go:14`、`turns.go:35`、`submit.go:242`、`ws.go:228`，另 `http.go:253` 組 Key 時寫死 `Provider: "claude"`。其他 provider 一律 404 `provider_unsupported`。
- 送訊：有 mod 時走 `promptq`（`submit.go` 檔頭：「Nothing is ever typed into the pane」，無 mod 回 409 `no_mod`）；無 mod 的後備是 `typed_keys.go` 的 keys 模式，只在燈號為 idle 且 10 秒沒看到 owner 時，用 tmux send-keys 分三步打字（文字、等 150 ms、Enter），並有一長串已知殘餘風險（沒有對話框偵測、輸入框草稿看不到、vim 模式）。

### 5.3 畫面與契約

- 畫面：`spa/src/components/deck/`（`DeckView.tsx`、`ChatView.tsx`、`StepViews.tsx`、`ThinkingSystem.tsx`、`QueuedMessages.tsx`、`PendingTail.tsx`、`SessionInput.*`）與 `spa/src/lib/conversations/`（`model.ts` 管文件狀態並把 capabilities 存進文件，`asks.ts`、`send.ts`、`send-queue.ts`）。SPA 的 `types.ts` 把 provider 當字串，`api.ts` 已有 `provider_unsupported` 的「不可讀」處理，所以 SPA 對多 provider 的耦合比 daemon 輕。
- 契約：`testdata/conversation/v1/`，每案一個 Claude transcript 輸入（daemon 自測用）、預期模型 `expected.json` 與手寫 `facts.json`，iOS 只取 `MANIFEST.json`、`expected`、`facts`，並以 sha256 釘住；目前全部是 `cc-transcript`。iOS 原始碼不在這台機器，手機端只能從這份契約推斷。
- Nexen 無頭 worker 的對話走另一條（`spa/src/lib/nex/`、`internal/module/nex/`），且 `ccnorm/worker_transcript_test.go` 顯示 worker 的 transcript 也經 ccnorm；`ccnorm/kinds.go:kindOf` 已含 `apply_patch`、`exec_command`、`spawn_agent` 的分類，註解寫「Nexen / Codex names」。

### 5.4 其他 agent 目前有什麼

- Codex（`internal/agent/codex/`）：hook 目錄 12 個上游事件（`events.go`，對齊 codex-cli 0.153.4），其中 `PdxPermissionRequest`、`PdxInterrupt`、`PdxPreToolUse`、`PdxPostToolUse` 等可安裝；hook payload 帶 `transcript_path`（fixture `PdxStop.json` 等）。只有狀態，沒有對話。
- OpenCode（`internal/agent/opencode/`）：由外掛（`plugin_template.go`）回報 `session.created`、`permission.asked`、`question.asked`、`session.error`、`session.status`、`chat.message` 等；事件目錄 `events.go` 另列 `message.part.updated`、`message.part.delta`、`todo.updated` 等**未安裝**的事件。payload 的 session id 在頂層，**沒看到 transcript 路徑**，因為 OpenCode 的資料在 SQLite。只有狀態，沒有對話。
- 已知缺口：`kickoff` 與 U1 spec 都把 Codex 排在 U5，從未動工。

## 6. 落差對照表

| 項目 | orca | Purdex | 落差 |
|---|---|---|---|
| 支援的 agent | 對話：20 家（原生）；終端機為底 8 家 | 只有 Claude Code | 大；但 Purdex 只有「終端機為底」型，要追的是 8 家那一側 |
| 資料來源 | 每家一種：SDK／app-server／ACP／RPC／transcript／SQLite | Claude transcript 檔＋mod 事件 | Codex 同為 JSONL 可直接套；OpenCode 是 SQLite，需新 follower |
| 統一模型 | `NativeChatMessage`（解碼層）＋`AgentJournalRenderItem`（journal 層） | `convmodel`（daemon 側，SPA 與 iOS 共用） | Purdex 的模型單層、也跨裝置，設計較乾淨；缺口是欄位（見 7.0） |
| 即時性 | fs.watch＋40 ms debounce＋1 s 補漏；原生走事件 | 輪詢（`pollEvery`）＋檔案 stat | 相近；Purdex 無 fs.watch 但可接受 |
| 部分訊息 | 原生有 delta 串流；transcript 為底沒有 | `agent_text.streaming` 欄位已預留，transcript 來源僅宣告 `message` 粒度 | 無落差（transcript 本來就沒有 delta） |
| 送訊 | PTY 寫入（含佇列與分段）或協定呼叫 | Claude：mod；其他：無 | Codex／OpenCode 只能 tmux 打鍵 |
| 中斷 | Esc（OpenCode 兩次）；原生有協定 cancel | Claude：mod；Codex 有 `PdxInterrupt` hook 但無對話層路由 | 需決定走 Esc 打鍵 |
| 回答提問／權限 | 打鍵步進（Claude／Codex／OpenCode）；OMP 不可 | Claude：mod；`answer_*` 在 transcript 能力中為 not_wired | Codex／OpenCode 先不做 |
| 對話互轉 | 收養＋copy（終端機⇄原生） | 無原生模式；Nexen 無頭有自己的流程 | 不需要複製（Purdex 沒有「原生對話」） |
| 能力旗標 | 註冊時檢查宣告與實作一致 | 分級字串＋reasons，fail-closed | Purdex 更細但沒有「註冊即驗證」 |
| 契約測試 | 同 repo 型別共用 | 黃金檔＋sha256 清單，只有 cc-transcript | 需新增 `codex-rollout` 類案例 |
| 摺疊／分組 | 純函式共用於桌面與手機（`shared/native-chat/tools/*fold*`） | SPA 自己算（`OutputFold.tsx`、`ChatWorkRow.tsx`） | 可參考「工具連續段收成一句」 |
| 計畫／待辦 | `TodoWrite`、`update_plan` 畫成清單，釘在輸入框上 | `Capabilities.Todo` 有名無實；`Item` 無此型別 | 需新增 |
| 多檔 diff | `AgentJournalDiffItem.paths[]`、回合 changed-files 摘要 | `Diff` 單一 `path` | 需新增 |
| subagent 狀態 | 六態＋model／tokens／最後訊息 | `Subagent{agent_id, description, type, async}` | 需補狀態欄位 |
| 對話層級設定（模式、權限、沙箱） | plan／build、Manual／Auto／Yolo 都是一級概念 | 無（`usage` 只有 model／effort） | 需新增 |

## 7. 移植路徑

### 7.0 先評估：Purdex 的對話模型夠不夠裝 Codex 與 OpenCode

下面的「有」指 `convmodel` 已能無損表達；「缺」指要新增欄位。證據分兩類：Codex 與 OpenCode 的實際資料（本機）與 orca 的解碼器。

**本機實測**（只看欄位名稱，沒有抄內容）

- Codex：`~/.codex/sessions/<年>/<月>/<日>/rollout-<時間>-<uuid>.jsonl`，共 262 個檔。每列頂層鍵是 `timestamp`、`type`、`payload`、`ordinal`。列型態（出現次數）：`event_msg/item_completed` 6506、`response_item/reasoning` 2803、`event_msg/token_count` 2469、`token_usage_record` 2446、`response_item/message` 2127、`response_item/custom_tool_call` 與 `custom_tool_call_output` 各 2099、`world_state` 311、`event_msg/task_started` 283、`turn_context` 283、`session_meta` 282、`event_msg/task_complete` 261、`response_item/function_call` 與 `function_call_output` 各 89、`inter_agent_communication_metadata` 64、`response_item/agent_message` 64、`event_msg/thread_settings_applied` 20、`event_msg/turn_aborted` 2。`item_completed.item.type` 有 `Reasoning`、`CommandExecution`（欄位 `command`、`cwd`、`duration`、`exit_code`、`aggregated_output`、`parsed_cmd`、`status`）、`AgentMessage`（`phase`）、`UserMessage`、`SubAgentActivity`（`agent_thread_id`、`agent_path`）、`CollabAgentToolCall`（`agents_states`、`receiver_thread_ids`）、`Extension`、`FileChange`（`changes`）。`turn_context` 帶 `model`、`effort`、`approval_policy`、`sandbox_policy`、`permission_profile`、`collaboration_mode`；`task_complete` 帶 `duration_ms`、`time_to_first_token_ms`；`token_count` 帶 `info` 與 `rate_limits`；`reasoning` 的內容是 `encrypted_content` 加 `summary`。`~/.codex/goals_1.sqlite` 存在（goal 功能）。
- OpenCode：資料在 `~/.local/share/opencode/opencode.db`（SQLite，WAL 模式）。表 `session`（431 筆；欄位含 `parent_id`、`directory`、`title`、`agent`、`model`、`cost`、`tokens_input`／`tokens_output`／`tokens_reasoning`／`tokens_cache_read`／`tokens_cache_write`、`time_compacting`、`revert`、`permission`）、`message`（14771 筆；`data` JSON 有 `role`、`time`、`agent`、`model`、`mode`、`variant`、`cost`、`tokens`、`finish`、`error`）、`part`（76151 筆；`data.type` 分 `tool` 27397、`reasoning` 14975、`step-start` 13323、`step-finish` 13177、`text` 6498、`patch` 693、`file` 55、`compaction` 33）、`todo`（280 筆）、`event`（173890 筆，`aggregate_id`＋`seq`＋`type`，如 `message.part.updated.1`）、`event_sequence`。工具 part 的 `state.status` 為 `completed` 26986、`error` 403、`running` 8，`state` 欄位有 `input`、`output`、`metadata`、`title`、`time`、`error`。另有 `storage/session_diff/<session>.json`。**這個資料庫還有 `account`、`credential`、`control_account` 等表（含憑證欄位，本研究沒有讀其內容）**；任何正式實作必須明確避開這些表。

**模型能不能裝（逐項）**

| 概念 | Codex | OpenCode | `convmodel` | 判斷 |
|---|---|---|---|---|
| 使用者訊息 | `message(role=user)`／`UserMessage` | `message.role=user`＋`text` part | `UserMessage` | 有 |
| 對 agent 訊息 | `message(assistant)`／`AgentMessage.phase` | `text` part | `AgentText` | 有（`phase` 如 commentary／final 可忽略或加欄位） |
| 思考 | `reasoning`，內容加密，只有 `summary` | `reasoning` part，有明文 | `Thinking` | 有；建議加旗標區分「只有摘要」，現有 `thinking: duration` 能力要加 `summary` 值 |
| 工具步驟 | `function_call`／`custom_tool_call`／`CommandExecution`／`FileChange` | `tool` part（`state.status` 四態） | `Step` | 大致有；**輸入不是物件**：Codex 的 `custom_tool_call.input` 是整段 apply_patch 文字，`Step.Input` 是 `json.RawMessage` 技術上可放字串，但 `ccnorm` 的 `object` 取值方式（`in.str("command")`）假設物件，需要新的 summary 規則 |
| 步驟狀態 | `status`、`exit_code` | pending／running／completed／error | `StepStatus`（running／done／failed／denied） | 有；OpenCode 的 pending 併到 running |
| diff | `FileChange.changes`（可多檔）、apply_patch 文字 | `patch` part（多檔清單）、`session_diff` | `Diff`（單檔） | **缺：多檔**；建議加 `Step.Diffs []Diff` 或 `Diff.Paths`（orca 的 `AgentJournalDiffItem.paths?: string[]` 就是這樣） |
| 指令與輸出 | `CommandExecution` | `bash` 工具 | `Command`＋`Output` | 有 |
| subagent | `SubAgentActivity`、`CollabAgentToolCall`，子對話是另一個 thread／rollout 檔 | `session.parent_id` 指向父；子 session 是同一個資料庫的另一筆 | `Subagent{agent_id,...}`＋`children` | 部分有：缺 `state`、`model`、`tokens`、最後訊息（orca 的 `NativeChatSubagentEntry` 都有）；子對話的取得方式不同（Claude 是 `subagents/agent-<id>.jsonl`） |
| 計畫／待辦 | `update_plan` 工具 | `todo` 表、`todo.updated` 事件 | `Capabilities.Todo` 只有名稱，無 `Item` | **缺**：建議加 `step.todo[]` 或新 `plan` 項目 |
| 回合邊界與結果 | `task_started`／`task_complete`／`turn_aborted`、`duration_ms` | `step-start`／`step-finish`（`finish`、`cost`、`tokens`）、`message.error` | `Turn{outcome,duration_ms,error}` | 有；OpenCode 需自己依 user message 切回合 |
| 用量 | `token_count.info`、`rate_limits` | `message.tokens`、`session.tokens_*`、`cost` | `Usage{context,rate_limits,cost_usd}` | 有（`Usage.At` 也夠） |
| 模型與強度 | `turn_context.model`／`effort` | `message.model`／`variant` | `Usage.Model`／`Effort` | 有 |
| 模式／權限／沙箱 | `collaboration_mode`、`approval_policy`、`sandbox_policy` | `agent`／`mode`（build／plan） | 無 | **缺**：建議 `Conversation.Settings{mode, approval, sandbox}`（Claude 的 plan 模式也受益） |
| 圖片 | `message.content` 內含圖片項（orca 解碼器有 `codexImageItemBody`） | `file` part | `Image{media_type,bytes}` | 有 |
| 壓縮 | Codex 有 compact（orca 能力表 `compact`） | `compaction` part | `System{compacted}` | 有（本機 Codex 資料沒出現 compaction 列，沒驗證） |
| 來自其他 agent 的訊息 | `agent_message`、`inter_agent_communication_metadata` | 無 | `Source=peer`＋`From` | 有，需驗證語意 |
| 提問（AskUserQuestion 類） | 沒在本機資料中看到對應列（沒查到） | `question.asked` 事件（外掛有收） | `Step.Question` | OpenCode 有概念；Codex 沒查到 |
| 目標（goal） | `goals_1.sqlite` 與 `/goal` | `opencode-goal-updates.ts`（orca） | 無 | 缺，但優先級低 |
| cursor | `ordinal`（頂層，連號）與位元組偏移 | `event.seq` 或 `part.time_updated` | Go 側 `Offset int64`，不上線；上線的是 `convfeed` 的 `epoch+revision` | 模型本身不依賴偏移；`ccnorm.Normalizer` 與 `convfeed.File` 依賴 |
| 檔案辨識 | `rollout-*-<uuid>.jsonl`，路徑由 hook 帶 | 無檔案，用 session id 查表 | `transcriptpath`、`convfeed.Resolver` 針對 Claude 的 `projects/<slug>/` | 要新增 resolver |

**需要新增的欄位與能力旗標（全部 additive）**

1. `Step.Input` 允許字串：新增 `Step.InputText string`（或在 summary 規則內處理），並讓 `kindOf` 以輸入形狀而非只靠工具名稱。
2. 多檔 diff：`Step.Diffs []Diff`，舊 `Diff` 保留給單檔。
3. 計畫：新增 `Step.Todo []TodoItem{text,status}`（與既有 `Question` 對稱）。
4. `Subagent` 加 `state`、`model`、`tokens`、`last_message`。
5. `Conversation.Settings{mode,approval,sandbox}`，以及 `Capabilities` 的 `mode` 欄位（誰能切換）。
6. `Capabilities.Source` 的值域：`transcript`（現有）、`sqlite`、`rollout`；`Thinking` 增 `summary`；新增 `fork`、`rewind`、`compact`、`goal`（先全部 not_wired，讓 UI 以 fail-closed 隱藏）。
7. 把「provider 必須是 claude」的硬編碼抽成註冊表：`provider → {resolver, normalizer 工廠, 能力基線}`。這是 orca `StructuredAgentRegistry` 的精神：宣告與實作一致才允許註冊。

### 7.1 路徑 A：直接搬 orca 的程式碼

- **搬得動的最小單位**：(1) `src/main/native-chat/transcript-decoding/` 的 Codex／OpenCode 解碼器與 `src/shared/native-chat/tools/native-chat-begin-patch.ts`、`native-chat-unified-patch.ts`（apply_patch 解析，純函式）；(2) `src/shared/native-chat/tools/native-chat-tool-run-sentence.ts` 與 `native-chat-tool-icon.ts` 的分類詞彙。
- **搬不動的**：journal 層（`agent-session-journal`，6.6 萬行，綁 SQLite worker、submission、queue、rewind、fork）、timeline assembler、wire 型別（`agent-session-wire`，6.6 萬行）、渲染元件（綁 orca 的 zustand store、i18n、`@orca/*` 工作區套件、`node:sqlite` 與 `process-host`）。
- 語言不通：orca 全是 TypeScript，Purdex 的正規化在 Go daemon；為了讓 iOS 也吃同一份模型，正規化不能放進 SPA。所以即使搬解碼器，也只能當「讀法說明書」逐段翻成 Go，不是搬檔。
- 要動：daemon（翻寫）、SPA（無）、Electron（無）、iOS（無）。新增相依：無。工作量：解碼器翻寫等同路徑 B。主要風險：授權與出處註記（MIT，帶出處即可）、orca 解碼器隨 agent 版本漂移，翻寫後失去上游更新。
- 結論：**只當參考**，不整包搬。

### 7.2 路徑 B：照它的做法，在 Purdex 的架構內重寫（建議）

- 做法：新增 `internal/convmodel/cxnorm`（Codex rollout 正規化器，約 2～2.5 千行 Go，比 ccnorm 的 3.5 千行小，因為 Codex 的列型態較少、工具輸出已是完成事件）與 `ocnorm`（OpenCode），共用 `convmodel`，並把 provider 抽成註冊表。
- daemon 要動：`internal/convmodel`（新欄位與能力值）、新增正規化器、`internal/convfeed`（`File` 介面為 ReaderAt 的追檔法可直接餵 Codex JSONL；OpenCode 要新增 `Source` 介面，輸入是 SQLite 查詢加 event seq 而非位元組）、`internal/module/conversation`（六處硬編碼 provider 改查註冊表）、Codex resolver（hook 帶 `transcript_path`，沒帶時掃 `~/.codex/sessions/<年>/<月>/<日>/*-<uuid>.jsonl`）。
- SPA 要動：`StepViews.tsx` 加計畫與多檔 diff 的呈現；`DeckView`／`ChatHeader` 依 capabilities 隱藏不支援的控制項（既有 fail-closed 機制）；`AgentHeader.tsx` 已有按 agent 顯示的位置。
- Electron：無。iOS：吃新增欄位（additive，舊版忽略）；要新增 Codex 案例的黃金檔供 iOS 驗證。
- 契約資料：`testdata/conversation/v1/MANIFEST.json` 新增 `source: "codex-rollout"` 案例；洗資料器要為 Codex 另寫 `ReadFields`（對應 `ccnorm/readfields.go`）。
- 新增相依：OpenCode 需要唯讀的 SQLite 驅動（Go 側目前是否已有 `modernc.org/sqlite` 或 cgo 版本，沒查；daemon 要求單一靜態執行檔時，優先選純 Go 驅動）。
- 工作量：Codex L、OpenCode XL。主要風險：(1) Codex 的 rollout 格式隨版本變（本機同一批資料就同時有舊的 `function_call` 與新的 `custom_tool_call`＋`item_completed`），需版本矩陣與黃金檔；(2) OpenCode 的 SQLite 在 OpenCode 執行中是 WAL 寫入，唯讀開啟要走 `mode=ro`，且不能碰 credential 表；(3) 送訊與回答。

### 7.3 路徑 C：不做，或只做一小部分

- 小部分選項：Codex 只讀（read-only）的對話檢視，不送訊、不回答；`send` 與 `answer_*` 維持 not_wired，使用者點進終端機操作。這其實就是路徑 B 的第一期，成本最低且能先驗證模型。
- 完全不做的代價：Purdex 對多家 agent 的狀態燈有，但點進 deck 看對話只限 Claude；使用者若同時用 Codex，會被迫回終端機。
- 要動：同 B 的第一期。風險：低。

### 7.4 ACP 值不值得採用

ACP（Agent Client Protocol）是由編輯器端（client）以 JSON-RPC over stdio **啟動 agent 子行程**並與之對話的開放協定：`initialize` 協商能力，`session/new`／`session/load` 開或載入對話，`session/prompt` 送訊，`session/cancel` 中斷，agent 以 `session/update` 通知串流 `agent_message_chunk`、`agent_thought_chunk`、`tool_call`／`tool_call_update`、`plan`、`usage_update` 等，並以 `session/request_permission` 向 client 要權限（種類見 `src/main/acp/generated/acp-protocol.generated.ts` 的 `SessionUpdate`；以上方法名稱來自 orca 的生成檔與 `acp/protocol/` 實作，我沒有另外上網核對官方文件）。orca 用到的支援者見 4.1 表：OpenCode、Gemini、Cursor、Grok、Copilot、OMP、Kimi、Kiro、Goose、Auggie、Droid、Qwen、Hermes 等。

對 Purdex 的判斷：

- **模式不合**：ACP 的前提是 client 擁有 agent 行程。Purdex 的對話都長在 tmux 裡的 TUI 上，agent 行程已由使用者啟動，ACP 無法「附著」到一個正在跑的 TUI。若為了用 ACP 而另起一個 ACP 行程去 `session/load` 同一個 session，就是 orca 刻意防止的「兩個寫入者」（native-chat.mdx 要求先結束終端機裡的 agent）。
- **適合的位置**：Nexen 無頭執行（Purdex 自己擁有行程的那一側）。若之後要讓 Nexen 跑 Gemini、OpenCode 等，ACP 可省下各家專用傳輸；那是另一條線，不是 deck 的擴充。
- **省多少工**：orca 在 ACP 上仍花了 4.3 萬行（方言 5.9 千、session 4.3 千、timeline 4.9 千、turns 4.5 千、launch 5 千…），且最重要的 Claude 與 Codex 都不走 ACP。也就是 ACP 省的是「傳輸與事件形狀」的重複，省不了「各家對模型清單、subagent、用量、steering 的差異」。對 Purdex 的 transcript 路線，ACP 完全不減少解碼器（transcript 的格式與 ACP 無關）。
- **建議**：現在不採；等 Nexen 要支援第三家以上 agent 時再評估，屆時可參考 orca 的 `acp/protocol`、`acp/transport` 的分層與其生成型別的做法（Apache-2.0 schema，腳本生成並記錄 sha256）。

### 7.5 送訊與中斷：其他家走哪條

| 動作 | Claude（現況） | Codex（建議） | OpenCode（建議） |
|---|---|---|---|
| 送訊 | mod（`promptq`），後備 keys | **keys**（`typed_keys.go` 的三步法要重新量測 Codex TUI：`typed_keys.go` 檔頭的實測是針對 Claude Code 2.1.296，不能直接沿用） | keys，同樣要量測；OpenCode 的外掛可收 `chat.message`，但外掛是否能注入 prompt 沒查證 |
| 中斷 | mod | Esc；Codex 有 `PdxInterrupt` hook 可確認已中斷 | Esc 兩次（orca `nativeChatStopSendsSecondEscape`：OpenCode 要二次確認） |
| 回答權限 | mod | 打鍵（orca 的數字鍵／方向鍵＋Enter），Purdex 已有 `PdxPermissionRequest` hook 能知道在等 | 打鍵（orca 的 `nativeChatApprovalAcceptKey` 對 OpenCode 是 Enter 而非 `1`） |
| 回答提問 | mod | 沒查到 Codex 對應的提問卡 | 打鍵步進 |

orca 在這一側的做法是「寫入前先確認終端機的模式，並分段、驗證每次寫入是否被確認」（`use-native-chat-interactive-send.ts`、`native-chat-pty-send-queue.ts`），與 Purdex 的 keys 模式同一思路。**不建議在第一期做**，因為殘餘風險（手上的草稿被併入、對話框吃掉按鍵）在沒有 mod 的 agent 上更難控。

### 7.6 加一家 agent 要動哪裡，以及估算

| 層 | 要動的 | Codex | OpenCode |
|---|---|---|---|
| daemon 正規化 | 新 `*norm` 套件、`ReadFields`、黃金檔洗資料器 | L（約 2～2.5 千行加測試） | XL（SQLite 讀取、回合重組、subagent 為子 session、cursor） |
| 來源與 resolver | `convfeed` 的來源介面、檔案定位 | S～M（hook 帶路徑；掃描後備） | L（沒有檔案、需新 `Source` 抽象與唯讀 DB 存取） |
| API 層 | provider 註冊表替換六處硬編碼、能力基線 | S | S |
| 能力表 | `Capabilities` 新值、`TranscriptCapabilities` 的 provider 版本 | S | S |
| SPA | 計畫、多檔 diff、Settings 顯示、依能力隱藏控制項 | M | M |
| iOS | 新欄位 additive；新增案例的黃金檔 | S（只吃 expected） | S |
| 契約測試資料 | `testdata/conversation/v1/` 新案例＋MANIFEST sha256 | M | M |
| 送訊／中斷 | keys 量測與模式 | 第二期，M | 第二期，M |

建議的先後：**Codex 先，OpenCode 後**。理由：Codex 已有 hook 帶來的檔案路徑與一份 spec 預留位置；JSONL 的追檔方式與現有 `convfeed` 同構；OpenCode 的 SQLite 需要新增來源抽象與驅動，應在 Codex 把「provider 註冊表」與新欄位做穩之後再做。

### 7.7 建議與分期

每期一個 PR（≤ 800 行 diff 或 ≤ 20 檔）：

1. **P1（S）provider 註冊表**：把 `http.go:133`、`subagent.go:29`、`turns.go:14/35`、`submit.go:242`、`ws.go:228`、`http.go:253` 的 `"claude"` 改成註冊表查詢，行為不變，測試證明 Claude 路徑位元組一致。只動 daemon。
2. **P2（M）`convmodel` additive 欄位**：`Step.Diffs`、`Step.Todo`、`Subagent` 狀態欄位、`Conversation.Settings`、`Capabilities` 新值；`validate.go` 與 `json.go` 更新；`testdata/conversation/v1` 新案例（Claude 側用到的先補）與 iOS 說明。
3. **P3（L，可能需拆兩個 PR）Codex 正規化器**：`cxnorm`、`ReadFields`、洗資料器、黃金檔（至少涵蓋舊式 `function_call`、新式 `custom_tool_call`、`item_completed`、`turn_aborted`、subagent、`token_count`）、Codex resolver。
4. **P4（M）SPA**：Codex 只讀對話的呈現（計畫、多檔 diff、能力旗標隱藏），Header 顯示 agent。
5. **P5（M，另案評估）Codex 送訊與中斷**：先量測 TUI 行為再決定。
6. **P6（XL，另案）OpenCode**：先寫 spec，確認 SQLite 唯讀策略與外掛能否補送訊。

## 8. 介面建議

沿用既有介面語彙，不新增次要標籤與說明文字：

- **agent 的區別放在既有位置**：`spa/src/components/deck/AgentHeader.tsx` 與 `ChatHeader.tsx` 已經有 agent 識別的位置，Codex 對話沿用同一個標頭，只換圖示與名稱；不另加「此對話來自 Codex」之類說明。
- **能力用控制項的狀態表達**：沒有 `send` 能力時，輸入框 `SessionInput` 直接呈現為停用（既有 fail-closed 行為），不寫理由文字；`answer_*` 未宣告時，提問與權限步驟以既有的「等待中」燈號呈現，不顯示可按的選項。
- **計畫（todo）**：參考 orca 的做法「最新一份計畫釘在輸入框上方、可摺疊」，在 Purdex 放進 `PendingTail`／輸入框上方既有的釘住區（`footer-pin`），而不是塞在訊息流中重複出現；訊息流內只留一行「更新了計畫」。
- **多檔變更**：沿用 `StepViews` 的 diff 卡，回合結尾加一行「改了 N 個檔案」摘要（orca 的 changed-files 摘要），展開才看每檔 diff。
- **工具連續段**：目前 `ChatWorkRow` 已收攏工作列；可參考 orca 的「Read 3 files、Edited 1 file」一句式標題與活著時的進行式，作為收合狀態的標題，不加額外圖例。
- **subagent**：沿用既有 subagent 展開方式，補上狀態點（working／completed／failed）；不另開名冊面板。
- **對話層級模式**（plan／build、權限）：放在標頭右側的既有狀態區，以圖示與顏色呈現，不加文字標籤。

## 9. 風險與未決問題

需要使用者決定：

1. **第一個支援的 agent 是 Codex 嗎？** 建議是。理由見 7.6。若使用者實際最常用的是 OpenCode，答案會變，但 OpenCode 的成本高出一級。
2. **第一期是否只讀？** 建議是：先驗證模型與 SPA 呈現，送訊與回答留到 P5。理由：Codex／OpenCode 沒有 mod，keys 模式的殘餘風險在 Claude 上已被接受，是因為 mod 缺席才退而求其次；Codex 沒有同樣的接受基礎。
3. **`convmodel` 是否接受上述 additive 欄位？** 建議接受，並要求每個新欄位同步補黃金檔與 iOS 說明，因為 iOS 原始碼不在這台機器，無法確認它如何處理未知欄位；契約 README 寫「Ignore unknown fields」，但需要 iOS 那邊確認。
4. **OpenCode 的 SQLite 讀取是否可以接受「讀別人的資料庫」？** 該資料庫同時存有帳號與憑證表。建議：只開 `mode=ro`，白名單列出 `session`、`message`、`part`、`todo` 四張表，且設計文件中明文禁止讀其餘表。
5. **ACP 是否納入長期路線？** 建議只留給 Nexen 無頭執行，並在 Nexen 要支援第三家 agent 時再評估。

未決的技術問題：

- Codex rollout 隨版本變動的相容範圍（本機有新舊兩種寫法並存），需要決定最低支援的 Codex 版本，並從錄製檔建立版本矩陣。
- Codex 是否有「提問卡」類型的 transcript 列：本機資料沒看到，沒查到。
- OpenCode 外掛能否注入 prompt 或回答權限：沒查證，影響第二期的送訊方案。
- `convfeed` 對 OpenCode 的增量機制：以 `event.seq`、`part.time_updated` 還是整段重算，需要實驗；OpenCode 資料庫目前 `event` 表有 17 萬列，不宜每次全掃。
- Go 側是否已有 SQLite 驅動相依：沒查。

沒查到或不確定的地方：

- orca 的 SSH／WSL 終端機為底讀取細節（只確認檔案存在）。
- ACP 方法名稱只依 orca 的生成檔與實作，未對照官方網站。
- orca 手機端 `mobile/` 如何共用這些型別，沒有讀。
- Purdex 的 iOS 端對 additive 欄位的實際行為。
- Gemini、Pi、Cursor 等在本機沒有 session 檔（沒有檢查本機是否安裝），因此只有 orca 側的證據，沒有格式驗證。

## 10. 證據索引

### orca 路徑

- `docs/site/content/docs/agents/native-chat.mdx`：Chat UI 文件，兩種對話、互轉、composer、subagent、提問與限制。
- `docs/site/content/docs/agents/supported.mdx`：支援 agent 清單與是否有結構化對話。
- `src/shared/native-chat/native-chat-agent-support.ts`：終端機為底支援哪些 agent、各家送停止／核准的鍵。
- `src/shared/native-chat/native-chat-availability.ts`：何時可切換成對話檢視（含「transcript 須本機可讀」）。
- `src/shared/native-chat/native-chat-types.ts`：解碼層統一型別 `NativeChatMessage`／`NativeChatBlock`。
- `src/shared/agent-session/journal/agent-session-journal-types.ts`：journal 層統一型別。
- `src/shared/agent-session/capabilities/agent-session-capabilities.ts`：能力旗標。
- `src/shared/agent-session/agent-session-wire.ts`：snapshot／batch／reset 訂閱協定。
- `src/main/native-chat/transcript-decoding/`：各家 transcript 行解碼器與回合生命週期。
- `src/main/native-chat/transcript-discovery/session-file-id-layouts.ts`：各家 session 檔的辨識方式。
- `src/main/native-chat/transcript-watching/`：fs.watch、debounce、補漏、增量讀取。
- `src/main/native-chat/transcript-history/opencode/`：OpenCode SQLite 歷史讀取。
- `src/main/native-chat/conversation-adoption/`、`src/shared/agent-session/view/structured-agent-cli-conversation-adoption.ts`：終端機對話收養。
- `src/main/native-chat/agent-session-timeline/`：provider 時間線事件與 assembler。
- `src/main/native-chat/agent-session-wire/providers/`：agent 定義、註冊表與 adapter 介面。
- `src/main/runtime/agent-session/installation/structured-agent-runtime-registrations.ts`：各家傳輸如何註冊。
- `src/main/claude/claude-stream-json-connection.ts`、`src/main/claude/structured/`：Claude 的 SDK／stream-json 路徑。
- `src/main/codex/app-server/`、`src/main/codex/codex-conversation-copy.ts`：Codex app-server 路徑與對話副本。
- `src/main/pi/rpc/`：Pi 的 RPC 路徑。
- `src/main/acp/`（`acp-dialects/`、`generated/`、`protocol/`、`session/acp-structured-agent-definitions.ts`）：ACP 實作與方言。
- `src/main/opencode/acp/`、`src/main/gemini/gemini-acp-launch-spec.ts`、`src/main/cursor/cursor-acp-launch-spec.ts`：三家的 ACP 啟動。
- `src/shared/native-chat/tools/`（`native-chat-tool-fold.ts`、`native-chat-tool-run-sentence.ts`、`native-chat-begin-patch.ts`）：摺疊與工具標題的純函式。
- `src/renderer/src/components/native-chat/`（`tools/runs/`、`prompts/`、`queue/`、`subagents/`、`mcp-apps/`、`session/terminal/send/`）：畫面與終端機為底的送字。

### Purdex 路徑

- `internal/convmodel/item.go`、`model.go`、`capabilities.go`、`validate.go`：對話模型契約。
- `internal/convmodel/ccnorm/`（`readfields.go`、`kinds.go`、`normalizer.go`、`steps.go`）：Claude 正規化與讀取欄位總表。
- `internal/convfeed/`（`reader.go`、`resolve.go`、`entry.go`）：追檔、窗口與 resolver。
- `internal/module/conversation/`（`http.go:133`、`subagent.go:29`、`turns.go`、`submit.go`、`ws.go`、`typed_keys.go`）：API、硬編碼 provider、送訊與 keys 模式。
- `internal/agent/codex/`（`events.go`、`testdata/codex-0.153.4-payloads/`）：Codex hook 目錄與 payload（含 `transcript_path`）。
- `internal/agent/opencode/`（`events.go`、`plugin_template.go`、`status.go`）：OpenCode 外掛與事件。
- `spa/src/components/deck/`、`spa/src/lib/conversations/`：畫面與文件狀態。
- `testdata/conversation/v1/`（`README.md`、`MANIFEST.json`）：與 iOS 共用的契約資料。
- `docs/specs/2026-10-08-interface-u1-spec.md`：§8.1 對話模型；U5（Codex）排程。
- 本機資料（只看欄位名稱）：`~/.codex/sessions/`、`~/.local/share/opencode/opencode.db`。
