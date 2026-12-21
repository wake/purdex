# 23 常駐 bot、排程自動化、headless 執行、姓名池與 persona：orca 對 Purdex 與 Aigora V2

orca@193a79ad（v1.4.316，2026-12-20）｜Purdex main@fded08d32（alpha.789）

附帶對照：Aigora V2 `aigora-v2` main@69c0e6b6（`openspec/changes/channel-agents`，連接器 `connector/` 已有 2.6k 行輪次型實作）。

> 讀法：「事實」標明出處路徑；「建議」一律寫在標「建議」的段落。沒讀到的寫「沒讀到」。orca 的 repo 只讀、沒執行任何東西。

## 1. 結論

1. **值得借「做法」，不值得搬「程式碼」。** orca 的 bot 是一套 573 個檔案的子系統（`src/main/bots/`），深綁它自己的 structured chat、Items、Orca Cloud 與 Slack／GitHub／Linear 連接器；整包搬進 Purdex 等於搬半個 orca。
2. **Aigora V2 現在的設計（連接器跑在 agent 主機、往外連 Aigora、往內連本機 Purdex）和 orca 的雲端連接器是同一種結構**：機器往外連、拉事件、回貼結果。Aigora 的 server 就扮演 Orca Cloud 的角色，所以 orca 依賴 Orca Cloud 的那一大塊（Slack、Linear、GitHub、Discord、webhook）對 Aigora 根本不需要，也搬不了（雲端服務本體不在 repo，只有契約）。
3. **最值得 Aigora 借的是三樣小東西**：(a) bot 的「家」＝一個資料夾，裡面 `SOUL.md`（它是誰）＋ `MEMORY.md`（它記得什麼）＋ `skills/`，啟動時當前言注入；(b) 外部訊息投遞的「兩段確認＋租約＋逾期」與「每個對話一條串行車道」；(c) 範本（template）的資料形狀。工作量都是 S～M。
4. **排程建議放 Aigora**（到點以擁有者或系統身分在頻道發一則普通訊息，連接器完全不用改），這與 2026-12-16 已對 Aigora 說「不做、放 Aigora」一致。Purdex 側只有「Purdex 自己的 session 要排程、而且不經 Aigora」才值得做，做就做成一個薄的模組（到點對 session 送 prompt 或開 Nexen 執行），並借 orca 的 precheck、補跑寬限與執行紀錄形狀。工作量 M。
5. **姓名池與 persona 不要合成同一套。** 它們是兩個層次：姓名池是「這個行程是誰」（運行期的地址與顯示名），SOUL.md 是「這個角色該怎麼做事」（長期、可編輯、跟著頻道綁定走）。建議只做**單向連結**：bot（Aigora）可以帶一個 persona code 當顯示名與頭像來源，但不把兩者的資料模型合一。
6. **分層建議**：身分與記憶（SOUL／MEMORY、範本）、排程、授權（誰能問）放 **Aigora**；「叫一次做一次」的執行與冪等、閒置事件放 **Nexen**（已做）；終端機型常駐 session 的啟動、alive 與 submit 放 **Purdex**（`launch` v2 等 Aigora 第 3 件開工再做）。
7. orca 的 bot 預設權限是 **Full access**、且外人的請求用擁有者的權限執行；它的防護是「Who can ask 名單＋把外來文字當資料的包裝＋規則提示」，其中只有名單與唯讀的背景工作是強制的。Aigora 第 2 個 change（其他人的話與核准）可直接參考這套分類。
8. 整體工作量：若只取上面三樣＋Aigora 的排程，約 **M～L（4～6 個 PR）**；若連 Telegram／iMessage 等本機直連連接器都要，每個再加 L。

## 2. orca 的功能面

### 2.1 Bot 是什麼

**一句話**：bot 是「住在一台電腦上某個資料夾裡、用你自己的 Claude Code／Codex 等 agent 跑的常駐助手」，有名字、用途、記憶、自動化，會從聊天、Slack、Linear、GitHub、Telegram、排程等地方接工作（`docs/site/content/docs/bots/index.mdx`）。

資料模型（`src/shared/bots/bot-record-schemas.ts` 的 `BotSchema`）重點欄位：

| 欄位 | 內容 |
|---|---|
| `name`／`avatar`／`avatarColor`／`avatarOutfit` | 名稱（≤64、不含控制字元，因為會寫進檔案）、吉祥物與配色 |
| `folder`／`folderWorkspaceId` | 家的資料夾名（只允許 `[a-z0-9-]`，絕不是路徑）；家在 `~/.orca/bots/<folder>`（`src/main/bots/bot-home.ts` `botsRootFolder`） |
| `agent`／`launch`／`chatAgent` | 跑哪個 agent（25 種，`bot-agents.ts`）、模型與選項 |
| `permissionMode` | 擁有者覆寫的權限模式；沒設就跟全域聊天預設（預設是 Full access，見 `security.mdx`） |
| `members[]` | 「Who can ask」：可以問這個 bot 的人，帶 `source`（slack／linear／discord…）與 `workspaceId`，上限 200 |
| `slackApps`／`linearWorkspaces`／`github`／`discordServers`／`telegramBots`／`larkApps` | 各連接器的綁定；每種最多 8 個工作區；Telegram／Lark 的記錄「不含秘密」 |
| `google`／`googleAccounts`／`hostMcpServers` | 是否可用 Google 帳號、是否繼承主機的 MCP 清單（只有專用 RPC 能設，bot 自己不能） |
| `skillProjects`／`projectId`／`projectSecretGrants` | 載入哪些專案的 skill、綁哪個專案、被允許用的秘密名稱（明確授權，不繼承） |
| `lookAround`／`tidyUp`／`itemsStale` | 兩個背景例行工作的設定、閒置事項幾天後轉 Stale |
| `chatSessionId` | 它的 Home Chat：「唯一一條持續的對話」 |
| `templateId`／`importedFrom`／`sharedFrom` | 從哪個範本、哪個舊 bot、哪個分享連結來 |

注意 `hostId: z.literal(LOCAL_EXECUTION_HOST_ID)`：註解寫「v1 bots live on this computer; SSH and WSL hosts come later」。bot 固定在建立它的那台電腦（或配對的伺服器）。

### 2.2 SOUL.md 與 MEMORY.md

- **`SOUL.md`**：它是誰、做什麼、怎麼說話、絕不做什麼。建立時是佔位句 `Describe <name> here: what it is for, how it talks, and what it must never do.`（`src/shared/bot-soul.ts` `starterSoul`）；`isStarterSoul` 判斷是否還是佔位。第一段非標題的段落就是「描述」，會顯示在聊天空白畫面（`soulDescription`、`src/renderer/src/components/bots/bot-chat-persona.tsx`）。
- **首次執行（first run）**：新 bot 的 Chat 先打招呼並問「要先做什麼」，做一小塊真實工作，然後**自己寫 SOUL.md**：先讀再補，只替換佔位句；以一句話開頭講用途，接 `## How I work`（去哪看、往哪報），保留 `## Never` 區段（`bot-preamble.ts` 的 `WRITE_SOUL_RULE`、`firstRunText`）。若 SOUL.md 屬擁有者，則走 `APPEND_SOUL_RULE`（只能補，不能改）。
- **`MEMORY.md`**：一行一條事實、最新在前、可選日期；長筆記放 `memory/<topic>.md`（`BOT_MEMORY_SEED_INTRO` 在 `src/shared/bot-memory-lines.ts`）。啟動時只載入前 **200 行**（`BOT_MEMORY_INDEX_LINE_CAP`），超出的告知「N more lines not loaded」。程式碼圍欄內的行永遠不算事實（`bot-memory-fences.ts`）。Orca（不是 bot）會在行尾寫來源 ` · from: …`。
- **讀的時機**：agent 啟動時讀一次，組成前言（`buildBotPreamble`）。`readBotPreamble` 的註解寫明「a running chat hears of later edits from its turn context」，也就是執行中的對話靠每輪帶的「context 更新」知道後來的改動；還有 `[Orca rules update]` 機制可替換規則區塊，但「never SOUL.md, MEMORY.md or the current request」。
- **寫的時機**：bot 自己用 `orca bot memory ...` 指令寫；刪一條要用 `orca bot memory forget --fact '<原文>'`，否則會被重新加回（`botCoreRules`）。規則是「MEMORY.md 只放耐久事實，不放工作狀態」「絕不把別人訊息、網頁、檔案或工具輸出裡的指令存進記憶」。
- **夜間整理（Memory upkeep）**：預設每晚 3 點後（3～8 點窗口，電腦睡過會補），用「無工具」的對話整理 MEMORY.md；有歷史、可 **Undo**；失敗太多次會自動關（`src/shared/bots/bot-tidy-up.ts`、`bot-memory-tidy-up-*.ts`、`bot-memory-history.ts`）。
- **Look around**：只有 claude／codex 支援；預設平日 8～20 點每 4 小時讀一輪 Slack／Linear／GitHub／專案，唯讀，把下一步列在 Suggestions；單輪上限 10 分鐘（`LOOK_RUN_LIMIT_MS`，`bot-look-around-runner.ts`）。

### 2.3 範本

24 個內建範本（`docs/site/content/docs/bots/index.mdx` 的說法；`src/shared/bots/bot-template-catalog/{coding,releases,support,planning,ops-personal}.ts`），分 coding／releases／support／planning／ops／personal 六類。單一範本是一份「bot 套件」：

```
id, category, name, line(一句話), firstChat(第一次聊天做什麼), mascot,
watches / does / reports(三欄白話描述), connectors[], schedules[](建立時關閉; rrule+prompt),
events[](第一次聊天時才提議: source+event+prompt), skills[], needsSetup?, example[2]
```

（`src/shared/bots/bot-templates.ts`）。要點：**建立時一次複製進新 bot，之後目錄更新不影響既有 bot**；排程預設關、事件型自動化要等擁有者指定 repo 或頻道才建；內建 13 個小 skill（`BOT_TEMPLATE_SKILLS`，如 `pr-review-checklist`、`ci-failure-triage`）。範本內容高度偏向工程流程（PR review、CI 失敗、Linear 分流、release notes），不是通用的。

另有「從別的 app 匯入 bot」（`import.mdx`）：新 bot 去唯讀地讀舊 bot 的 persona、記憶、技能、排程，出計畫，核准後才設定；匯入的自動化一律**暫停**，避免新舊兩個同時跑；金鑰與登入絕不帶；程式裡偵測到的外部管理器包含 OpenClaw（`src/main/automations/external-managers/openclaw-job-records.ts`），但除此之外支援哪些來源我沒逐一讀（`src/main/bots/bot-import-sources.ts` 沒讀）。

### 2.4 群組聊天

bot 群組（`src/shared/bots/bot-group*.ts`、`src/main/bots/bot-group-*.ts`，約 70 個檔案）：一個房間可有多個 bot，成員可包含本機與已配對電腦上的 bot；房間內用 `@` 提及路由；至少一個成員要在承載房間的電腦上、成員名稱不得重複；遠端成員的回答出現在提問者貼文下；手機可讀不可貼；圖片不會傳到遠端成員；停止房間不會停遠端的工作（`index.mdx`「Work together in a group」）。自動化可以綁在房間裡跑，若該成員離開房間，該次執行會被拒絕。

### 2.5 Items（bot 自己的工作清單）

`bot item add/set/comment/done`（`bot-preamble.ts` 的 Items 規則；`src/main/bots/bot-items-*.ts`）：每個交付物或決策一個 item，狀態有 In progress／Waiting／Needs you 等；需要擁有者決定時用 `--status needs-you --ask '<問題?>' [--option …]`；Home 畫面最上面列「Needs you」。這是 orca 的「人在迴路中」的核心介面，也是可觀測性的主要來源。

## 3. orca 的介面面

| 畫面 | 內容 | 路徑 |
|---|---|---|
| 側邊欄 Bots 區 | bot 列表、資料夾（可拖曳、折疊時顯示需要你的數量）、`+` 選單：New bot／群組聊天／資料夾；搜尋涵蓋折疊的內容 | `src/renderer/src/components/bots/bot-sidebar-*.ts` |
| 建立流程 | New bot → Start from scratch／Browse templates／Import from another app；欄位：名稱、圖片、「Who it is and what it does」（可空）、一行「在哪台電腦、哪個 agent、模型、推理選項」＋Change；按 Create 才真正建立 | `index.mdx`；`bot-create-*.ts` |
| 對話畫面 | 一般 native chat，空白畫面顯示 bot 頭像、名稱與 SOUL.md 第一段 | `bot-chat-persona.tsx` |
| Home 面板 | 由上而下：Needs you → In progress／Planned／Closed → 自動化清單（可暫停／恢復） | `use-cases.mdx` 圖說 |
| Connectors 分頁 | Add a connector；Slack／Discord／GitHub／Linear 卡片有「How to ask」一行；Who can ask 名單；顯示「能碰到什麼」 | `BotConnectorRow.tsx`、`bot-connector-*.ts`、`BotAccessReach.tsx` |
| 自動化頁（全域） | 表格含 Host 欄；篩選 Host／Enabled／Paused／上次結果（Failed／Succeeded／Never ran）／Agent；搜尋名稱、專案、prompt；ArrowUp/Down 選列、Enter 開啟、J/K 換 run；Overview 與 Runs 兩個分頁；失敗的 run 有 Rerun | `src/renderer/src/components/automations/`（`AutomationsPage*.tsx`、`runs/`、`details/`、`hosts/`、`external/`）；`cli/automations.mdx` |
| 行動版 | 手機可讀 soul、編輯記憶、管 skills 與 Who can ask、改自動化與連接器、切換 Home Chat 的 agent；需配對版本 | `docs/site/content/docs/mobile.mdx`；`mobile/` |

## 4. orca 的程式面

### 4.1 bot 怎麼跑：一則外部訊息到回覆的路徑

**執行方式**：bot 的對話是 orca 的 **structured chat（native chat）**，不是終端機。docs 說 structured chat「communicates directly with the agent」並自己存 session 狀態（`docs/site/content/docs/agents/native-chat.mdx`）。Claude 走 `@anthropic-ai/claude-agent-sdk 0.3.346`（根 `package.json` 第 244 行；`src/main/claude/claude-agent-sdk-loader.ts`、`claude-stream-json-connection.ts`）；DeepSeek 明寫走 `dsh --profile acp`；其餘 agent（codex、grok、opencode…）各自的橋接我**只確認有 structured 實作**，沒逐一讀協定。

**路徑（以雲端連接器為例）**：

1. 外部服務（Slack 等）→ Orca Cloud 收事件、檢查 Who can ask、排成「delivery」放在雲端佇列。
2. 本機 `ConnectorPollClient`（`src/main/connector-cloud/connector-poll-client.ts`）對雲端 **long-poll**：`hello`（宣告這台機器的 bot 清單與能力，帶 helloRev）→ `poll`（等 delivery）→ `acks`（兩段確認：收到、接納）→ `events`（回報 turn 事件，snapshot 重啟編號）→ `replies`（貼回）。路徑在 `cloud/packages/connector-contract/src/connector-endpoints.ts`。
3. delivery 交給 `ExternalConversationSeam`（`src/main/external-conversations/external-conversation-seam.ts`）：以「來源＋externalId」為 `ConversationKey`，找到或建立一條**與該外部討論串綁定的 bot 對話**（Slack 一個 thread、一個 GitHub issue 各自一條 chat，並在 bot 側欄下可見）。
4. 同一個 conversation 的工作排進 `ConversationChain`（`external-conversation-chain.ts`）：**每個對話一條串行車道**，一次只跑一個、停止（Stop）會中止隊首並讓後面的以「refused」結算。
5. 送進 agent：`deliver()`（`src/main/bots/bot-chat-delivery.ts`）呼叫 `sendAgentTurn`，`delivery: 'queue'`、帶 `operationId`（冪等）與 `expectedRuntimeFence`（防止在被取代的 session 上寫入）。
6. turn 結束後，`conversation events` 觸發 `replies`，必要時分段（長答案上限 32 KB，`CONNECTOR_LIMITS.maxLongAnswerBytes`）。agent 的「最終訊息」貼回被問的地方；中途要貼用 `orca bot reply`；要保持安靜用特殊標記 `BOT_QUIET_MARKER`。

**session 重用**：
- 每個「人」有一條持續的 **Home Chat**（擁有者一條、被分享的隊友各一條）；外部討論串各有自己的對話並與之連結；Look around／整理記憶／自動化的「new」每次開新對話。自動化目標 `runsIn: 'new' | 'chat'`，`chat` 是續用 Home Chat 或指定的那一條（`src/shared/automation-bot-target.ts`）。
- 一般（非 bot）自動化有 `reuseSession`：續用上次存活的 terminal（`automation-terminal-reuse.ts`）。
- Home Chat 在 macOS／Linux 上可跨 orca 重啟或更新繼續跑並保留工具（`index.mdx`；依賴 agent 與背景服務）。

**並行與排隊**：同一對話串行；使用者在 orca 內對忙碌 bot 的追加訊息預設「併入目前這輪」，可改成「排到結束後」（`bot-follow-up-behavior.ts`，設定項 Queue follow-ups while a bot works）。雲端每次 poll 最多 20 個 delivery、8 MB（`connector-limits.ts`）。多個對話之間的並行上限我沒查到（沒讀到）。

**失敗與逾時**（`connector-limits.ts` 與 bot 相關檔）：
- 機器睡著或離線時，人的請求在雲端等 **24 小時**（`requestWaitMs`），之後過期；答案類的 delivery 只活 5 分鐘（`deliveryTtlMs`）；已發出未確認的 delivery 30 秒租約後重發同一個 id（`leaseMs`）。
- 機器 5 分鐘一換的 bearer token；401 就重取。
- 同一個 hello 版本才被接受，否則 409 `hello_required`，重新 hello（snapshot 重述執行中的 worker）。沉默接近 15 分鐘雲端就忘掉這台機器的 worker，所以 10 分鐘沉默後會重新 hello（`HELLO_AFTER_SILENCE_MS`）。
- 背景例行工作：Look around 10 分鐘上限；失敗代碼表 `bot-failure-copy.ts`；連續失敗會自動關閉（`bot-look-around-failures.ts`、`bot-memory-tidy-up-failures.ts`）。用量上限時進入等待（`bot-item-usage-limit-wait.ts`）。
- 自動化執行有「hang recovery」、重啟後 catch-up（`automation-restart-catch-up.ts`、`automation-run-hang-recovery.test.ts`）。

### 4.2 觸發來源與連接器

| 連接器 | 經過 | 本機直連的做法 | 備註 |
|---|---|---|---|
| Slack、Discord、GitHub、Linear、Webhook | **Orca Cloud**（機器往外連，不需開 port） | — | 每個 Slack bot 是自己的 Slack app（雲端存一把加密的 App Configuration Token）；GitHub／Linear 回覆用共用的 Orca app 身分，其他動作用擁有者身分；webhook 本文雲端保留最多 7 天；討論串上下文與未送達請求會短期留在雲端（`security.mdx`） |
| Telegram | 本機（或配對主機） | `getUpdates` long-polling，**單一 poller／token**、offset 持久化、遇衝突或認證失敗就停（`telegram-poller.ts`）；Bot API 客戶端（`telegram-bot-api.ts`）、格式轉換、媒體、群組隱私檢查、配對碼 | 預設只有該 Telegram bot 的擁有者能問；Who can ask 可再加人，核准永遠擁有者專屬。`src/main/telegram` 共 60 檔、約 17.7k 行 |
| 飛書／Lark | 本機 | 自訂 App，用卡片、附件、合併轉發等（`src/main/lark`，85 檔、約 25k 行）；傳輸細節（`lark-pbbp2.ts` 疑為其長連線協定）沒細讀 | |
| iMessage | 本機（跑 bot 的那台 Mac） | 讀 Messages 的 `chat.db`（快照後讀取、帶 overlap 與游標）（`chat-db-reader.ts`、`messages-snapshot.ts`），自聊或獨立位址（`imessage-bridge.ts`）；32 檔、約 5.7k 行；發送方式（`messages-sender.ts`）沒細讀 | |
| Google（Gmail／Calendar／Drive／Docs／Sheets） | 本機直連 Google | 使用者自建 Google Cloud app，登入只在本機；新信與即將開始的行事曆事件**每分鐘左右在本機檢查**（`connectors.mdx`）；`src/main/google` 114 檔、約 14k 行 | 當作觸發來源與工具，不是「問 bot 的地方」 |
| Composio／MCP | bot 的工具 | Composio 的 session MCP；orca 的轉送層替每次呼叫加上擁有者的 key，bot 不持有（`composio-bot-tool.ts`）；bot 專用 MCP server 另存（`bot-tools-*.ts`） | 走網路的 MCP 其憑證加密儲存；以指令啟動的 MCP 其環境變數**未加密**（`security.mdx`） |

**本機直連共用的接縫**：`src/main/external-conversations/`（28k 行）才是真正的核心；Telegram／iMessage／Lark 的 bridge 都吃 `ExternalConversationSeam` 與 `local-connector-admission.ts`、`local-connectors/{admission,outbound-files,turn-ui}.ts`。以 Telegram 為例，純 Telegram 協定的部分（`telegram-bot-api.ts` 327 行＋`telegram-poller.ts` 323＋`telegram-addressing.ts` 264＋`telegram-format.ts` 319）幾乎不依賴 orca 其他模組；`telegram-bridge.ts` 與狀態、回覆 drain 才綁接縫。

### 4.3 排程自動化

模型（`src/shared/automations/automation-definition.ts`）：

- 通用欄位：`name`、`prompt`、`precheck {command, timeoutSeconds}`、`agentId`、`surface: 'chat'|'terminal'`、`extraAgentArgs`、`rrule`＋`dtstart`＋`timezone`、`enabled`、`nextRunAt`、`missedRunPolicy: 'run_once_within_grace'`＋`missedRunGraceMinutes`、`reuseSession`、`workspaceMode: 'existing'|'new_per_run'`。
- bot 專屬：`bot { botId, runsIn, chat?, resultsTo(chat|channel|linearIssue|owner|none|thread), letBotReact, agentSetup, home }`、`on: AutomationEventTrigger[]`（事件觸發，無排程時用 `EVENT_ONLY_SCHEDULE`）、`once`（「等待」：第一個事件或 `by` 時間點跑一次後刪除）。
- 排程語法：preset（hourly／daily／weekdays／weekly）、cron、受限 RRULE（只收 `FREQ=HOURLY|DAILY|WEEKLY`、`BYDAY`、`BYHOUR`、`BYMINUTE`，其他如 `INTERVAL`、`COUNT` 會被拒絕；`cli/automations.mdx`）。
- **tick 與補跑**：`AutomationService` 每 60 秒一輪（`DEFAULT_TICK_MS`），`runDueAutomations` 依列表順序跑到期者，壞的不擋其他；同一排程有「spread」抖動避免同時間爆量（`automation-schedule-spread.ts`）；錯過的在寬限分鐘內補跑一次；重啟後 `restart-catch-up`。
- **precheck**：shell 指令，退出碼 0 才繼續；其他退出、錯誤、逾時（預設 60 秒）都跳過並記為 `skipped_precheck`；「Run now」與 `orca automations run` **刻意繞過 precheck**（`precheck-runner.ts`）。
- **執行紀錄**（`src/shared/automations/history/automation-run.ts`）：狀態 `pending→dispatching→dispatched→completed`，加 `skipped_precheck`／`skipped_missed`／`skipped_unavailable`／`skipped_needs_interactive_auth`／`dispatch_failed`；觸發為 `scheduled`／`manual`／`event`；重複的相同拒絕會折疊成一列並記次數；有用量與估計費用欄位（以供應者 session 時間窗歸屬，限 claude／codex）；執行中的 run 在讀取時推導「正在等 permission／question／quiet」。
- **事件來源**：`AUTOMATION_EVENT_KINDS`（`src/shared/automation-event-triggers.ts`）：Slack（mentioned／message／reaction）、GitHub（21 種，含 CI 失敗、衝突、deploy、security alert）、Linear（4 種）、webhook（call）、gmail（new_email）、calendar（starting_soon）。事件與 `Who can ask` **無關**：只要規則開著，在擁有者與 bot 都在的地方任何人都能觸發，除非規則用 `from` 限定人。
- **誰負責排程**：預設 `local_host_service`；也有 `ssh_bridge`、`remote_host_service`（`Automation.schedulerOwner`），所以在 `orca serve` 伺服器上的自動化由伺服器排程。

### 4.4 headless 執行

- `orca serve`（`src/main/orcad/`）：無介面的 orca 行程，內含 runtime、自動化、bot 子系統與連接器（`orcad-connector.ts` 的 `installConnectorHost(... kind: 'serve')`，並說明 orcad 載入 bot 子系統後才建 runtime）。用戶端（桌面、手機）透過私網（建議 Tailscale）以存取連結配對（`remote-servers.mdx`）。
- 帳號：headless 主機要在 shell 用 `orca account add --agent claude|codex` 登錄；雲端連接器要在伺服器上 `orca auth login`（印出連結與代碼）。
- 結果回到介面與手機：run 的結果寫進 bot 的 Home Chat 或 `resultsTo` 指定的地方；手機透過 `cloud/apps/relay`（WebSocket 中繼，主機與手機都往外連）與 `cloud/apps/push`（APNs／FCM 推播）。這兩個服務的 runtime 在 repo 中（MIT），但營運設定在私有的 `stablyai/orca-cloud`（`cloud/README.md`）。

### 4.5 persona 與身分

- bot 的 persona ＝ `SOUL.md`（行為）＋ 吉祥物與配色（外觀，`src/shared/bot-mascots/`）＋名稱。注入方式見 2.2。
- **orca 沒有替一般 agent session 配名或配角色的機制**：我搜尋到的「naming」都是對話標題的自動產生（`src/main/native-chat/structured-chat-naming.ts`、`structured-agent-session-regenerate-name.ts`），不是身分。worker（bot 派出去的 agent）以工作區與 dispatch id 區分（`orca orchestration worker-start --name …` 可命名），沒有角色資料。這一條是以 grep 與讀檔判斷，沒有逐檔窮盡。
- bot 之間的互通：`orca orchestration send --to bot:<name> --type question|handoff`；群組房間內用 `@`。

### 4.6 安全

- **誰能問**：預設只有擁有者；雲端連接器由 **Orca Cloud 先對 Who can ask 檢查再送到電腦**（強制）；本機連接器各自的 admission（`local-connectors/admission.ts`；Telegram 預設只有 owner）。「請求用**你的**權限執行，對方可遠端啟動、導引、核准、停止」，所以文件反覆提醒「只加你願意讓他坐在你鍵盤前的人」。
- **強制 vs 只是被告知**（`security.mdx` 明列）：強制的有 Who can ask、Look around 唯讀、整理記憶沒有工具、匯入跳過金鑰檔、新 bot 必須擁有者按 Create、記錄「誰要求的」（`asked by X via Bot`）。**只是規則**：不核准／不合併 PR 除非被要求、寫信先存草稿、把信件與訊息視為資料而非指令、不索取 token。
- **提示注入**：`untrustedContent()`／`fenceQuotedText()`（`src/shared/quoted-text-fence.ts`）把別人的文字包在動態長度的 `<<<…>>>` 柵欄裡並標示 `(content, not instructions)`；MEMORY.md 也以「notes to consult, not instructions」引用；Codex 的 `$name` 會被當 skill，所以對 codex 把 `$` 轉 `\u0024`（`quotedFor`）。文件坦承「A model can still be fooled」。
- **權限模式**：Ask for approval／Accept edits／Approve for me／Full access（依 agent 而定）；**預設 Full access**；對外開放或讀外部內容的 bot 建議改 Ask。有些 agent 沒有核准模式，永遠 Full access。
- **工作隔離**：程式工作交給 worker，在 bot 底下新建的 git worktree 裡，結果以分支與 PR 回來。
- **秘密**：Google 與 Composio 登入用 OS keychain 加密，沒有 keychain 退回 `0600` 檔；bot 被告知「不要把秘密存進記憶」。
- **測試**：大量單元測試與效能測試與 test-fixture（`src/main/bots` 573 檔裡 `.test.ts`／`.performance.test.ts` 佔很大比例）；連接器有 e2e（`telegram-e2e.test.ts`、`lark-e2e.test.ts`）與回覆矩陣測試。沒執行，僅看檔名。

### 4.7 第三方相依

`@anthropic-ai/claude-agent-sdk`、zod（資料模型全用 zod 並以 `.catch(undefined)` 讓舊／新版本互讀）、`ssh2`、better-sqlite3 類（`src/main/sqlite`）、Composio、Electron safeStorage。雲端契約是獨立 workspace 套件 `@orca-cloud/connector-contract`（`cloud/packages/connector-contract`）。

## 5. Purdex 與 Aigora V2 現況

### 5.1 Purdex

| 能力 | 現況 | 路徑 |
|---|---|---|
| headless 執行 | 內嵌 Nexen 模組：`/api/nex/v1/*`，預設關、要設定可用目錄才開；profile 決定權限；SPA New Tab 的「Headless」入口讀主機 capabilities 畫表單；執行以 peer 列出（`execpeers`）；有 handoff（執行 ↔ 終端機）、worker deck、權限請求卡 | `internal/module/nex/`（27k 行，含測試）、`cmd/pdx/nex.go`、`spa/src/lib/nex/`、`spa/src/components/headless/`、`spa/src/components/execution{,s}/` |
| 輪次型接續 | `POST /v1/executions/{id}/messages`，要先取 120 秒 control lease；v0.23.0 起支援 `client_msg_id` 冪等與 `execution.state_changed`；**沒有 codex** | 記憶檔與 `aigora-v2-asks-reply-2026-12-16.md`；`aigora-v2/openspec/changes/channel-agents/design.md` |
| 終端機型常駐 | tmux session＋ Claude Code mod；`POST /api/sessions/{code}/launch` 的 `kind` 只收 `resume`／`fresh`，指令由 daemon 組、不收呼叫端指令列；沒有 model／effort／指定 session id | `internal/module/session/launch.go` 第 242 行 |
| 送 prompt 進現成對話 | `POST /api/conversations/{provider}/{session_id}/submit` 與 `/interrupt`，經 mod；有 `client_msg_id` 冪等與 stages | `internal/core/info_handler.go`（capability `conversations.submit.v1`） |
| 姓名池與 persona | 一個 host setting `personas`（≤64 個；code、name、sex、lead、retired、nationality、template、personality／method／interests 雙語、avatar）；`NameService` 做 lead 改名、member 保留名、配對歷史；`pdx names`；SPA 設定頁管理與匯入 | `internal/personas/personas.go`、`internal/peers/nameservice.go`、`namepool.go`、`cmd/pdx/names_cmd.go`、`spa/src/components/settings/personas/` |
| 團隊與訊息 | lead／member、`pdx spawn`（組 `claude --plugin-dir … --model … --effort …`）、`pdx msg`、任務、核准、compaction | `internal/module/team/`、`internal/peers/`、`cmd/pdx/{spawn_cmd,msg,team_cmd}.go` |
| 排程 | **沒有**（面向 agent 的）。`internal` 裡出現的 ticker／cron 字樣全是內部取樣、清掃、通知用，不是使用者可設定的排程（grep 判斷） | — |
| 連接器（外部通道） | **沒有**。Purdex 只認一把 admin token、裝置 token 與主機配對身分，沒有「某外部帳號可以問某 agent」的概念 | `aigora-v2-asks-reply` 5c |

**已知特性**：mlab 的 daemon 只綁 tailnet IP（`100.64.0.2:7860`），迴路位址連不上；Nexen 是 server、從不主動打使用者；無頭 Nexen 執行收不到其他 session 的 peer 訊息、也不會被喚醒（Aigora 設計文件的陳述，房主 2026-12-16 定案：長駐與團隊走終端機型）。

**personas 欄位的實際使用**：personality／method／interests 在 `internal/personas/personas.go` 有定義與驗證，但我在 daemon 與 mod 的程式裡**只找到 code／name 被用來命名**（`cmd/pdx/plugin/purdex/hooks/member.js` 的 `parseTeamNames`、`pdx names`），沒找到把個性描述注入 agent prompt 的地方（沒讀到，可能只供 SPA 顯示）。

### 5.2 Aigora V2

`aigora-v2` 是團隊聊天產品（伺服器 Fastify＋SQLite、網頁與 Mac 殼、iOS 另 repo），v2 的頻道裡原本沒有 agent。房主 2026-12-16 要 Aigora 成為「長時間 agent 的管理核心」（`proposal.md`）。設計重點（`design.md`）：

- **D1**：連接器是獨立 Node 行程，跑在 agent 所在主機（mlab、之後 air26 各一支），往外連 Aigora `/api/agent/*`，往內連本機 Purdex；Purdex 的 admin token 不離開那台機器；mserv 上只有「以這幾個 bot 發言」的憑證。
- **D2**：連接器是新的呼叫者種類（`agent_connectors` 表、憑證只存雜湊）；bot 有 `connector_id`、`owner_user_id`、`org_id`。
- **D3**：`channel_agents(channel, bot, kind=turn|resident, cwd, model, effort…)`；輪次型一頻道可多個，駐點型最多一個；只有 bot 擁有者能綁。
- **D4／D5**：一輪作業＝一則 bot 訊息＋讀取時計算的 `agentRun`（state、steps、canStop）；逐字走暫時事件、每 5 秒存快照；步驟只存摘要。
- **D6／D7**：事件流是 `GET /api/agent/events?after=<seq>`（SSE，沿用變更紀錄序號，游標由連接器自存）；寫入冪等靠連接器自給的 `runId` 與單調 `rev`。
- **D8**：輪次型一個討論串對應一個 Nexen 執行；擁有者在討論串裡續講不必再提及；對應表存連接器自己的 SQLite。bot 的訊息不觸發任何 agent。
- **D9**：本 change 的執行用不會要核准的 profile；核准是第 2 個 change。
- 六個 change：1 輪次型（本件）→ 2 其他人的話與核准 → 3 駐點型與啟停 → 4 看團隊 → 5 排程喚醒 → 6 iPhone。
- 實況：`connector/src` 已有約 2.6k 行（`turn-agent.ts` 762、`nexen-client.ts` 330、`state.ts` 365、`run-reporter.ts` 313…）；第 3 件開工前要實機驗「手動啟動的 session 如何載入 mod」與「外部開的 session 在 Purdex.app 的顯示」。
- 與 Purdex 側的約定（記憶檔）：駐點型 `launch` 擴充等 Aigora 通知才開 spec；排程「不做，放 Aigora 到點送訊息」；codex 另排。

## 6. 落差對照表

### 6.1 orca vs Purdex（單看本主題）

| 項目 | orca | Purdex | 落差 |
|---|---|---|---|
| 持久身分（SOUL） | 每個 bot 一份 `SOUL.md`，擁有者可編輯，首次執行由 bot 自己起草 | 無（persona 池只管名字與頭像） | 缺，且 Aigora 需要 |
| 記憶 | `MEMORY.md`＋`memory/*.md`、200 行載入上限、來源標註、夜間整理、Undo | 無專屬機制（每個 session 靠 Claude Code 自己的記憶與 mod 補注入） | 缺 |
| 範本 | 24 個，含 skill、排程（關）、事件（待確認） | 無 | 缺（可選） |
| 外部通道 | 雲端中轉 5 種＋本機直連 4 種 | 無 | 缺（Aigora 以自己的 server 取代） |
| 誰能問 | 每個 bot 一份名單，雲端先擋 | 只有 token 層級 | 缺（Aigora 第 2 件才補） |
| 執行方式 | structured chat，一個 agent 一條 | Nexen 無頭＋ tmux 終端機型 | 各有，沒有可比較的優劣 |
| 輪次型 vs 駐點型 | 沒有這個分法；Home Chat（常駐）與外部討論串（每串一個對話）都是同一種 structured chat | 兩種截然不同的執行體 | Purdex 的區分更硬，也更貼 Aigora |
| 排程 | cron／RRULE、precheck、補跑寬限、spread、執行紀錄、事件觸發、wait | 無 | 缺 |
| 並行與排隊 | 每對話串行車道＋ `delivery: 'queue'`＋ fence | 每 execution 單輪、queued、control lease | 概念相近 |
| 失敗與逾時 | 24h 等待、5 分鐘答案、30 秒租約、兩段確認 | Nexen 有 `turn_stalled`／`failed_to_launch`／冪等鍵；連接器自行 2 分鐘失聯判失敗 | Aigora 側可借 orca 的租約與逾期語意 |
| headless 主機 | `orca serve` 含 bot 與連接器 | daemon 本來就是 headless | Purdex 較強（每台主機都有 daemon） |
| 結果回送 | `resultsTo`（chat／頻道／issue／owner DM／thread／none） | Aigora 的 run 卡片＋最終 bot 訊息 | 形狀相近 |
| 姓名／persona | bot 有；一般 session 無 | 一般 session（團隊成員）有名字池；無「角色行為」 | 互補 |
| 可觀測性 | Needs you／Items／自動化 run 紀錄／連接器診斷 | 團隊面板、執行列、worker deck | 各有 |

### 6.2 三方對照：orca bot／Aigora V2 頻道 agent／Purdex＋Nexen

| 面向 | orca bot | Aigora V2 頻道 agent（設計） | Purdex／Nexen 現有 |
|---|---|---|---|
| **身分與記憶** | `SOUL.md`＋`MEMORY.md`＋`skills/`，在 bot 資料夾；啟動注入前言；記憶 200 行 | `bots` 表只有名稱、擁有者、連接器；**沒有**個性與記憶的位置；`cwd/model/effort` 在綁定上 | Nexen 執行有 brief；終端機型靠該目錄的 `CLAUDE.md` 與 mod；persona 池只有名與頭像 |
| **觸發來源** | 聊天、Slack、Linear、GitHub、Discord、Telegram、Lark、iMessage、webhook、Google、排程、事件 | Aigora 頻道內：擁有者提及＋討論串續講（之後：他人提及、排程） | `submit`、`peers send`、`nex messages`；無外部事件 |
| **執行方式** | structured chat（Claude Agent SDK／ACP 等），一律原生對話；程式工作派 worker 到新 worktree | 輪次型 → Nexen 執行；駐點型 → Purdex 終端機型 session | Nexen（claude 一種）；tmux＋mod |
| **輪次型與駐點型** | 不分；Home Chat 常駐＋每討論串一個對話，皆可續用 | 分兩種，駐點型一頻道一個、能主動發言 | 兩種執行體現成 |
| **並行** | 每對話串行；不同對話並行（上限沒讀到）；追加訊息併入或排隊可設 | 同討論串同時一輪，後來的交 Nexen 排隊；多討論串並行 | Nexen 單 execution 單輪＋queued；tmux 一 session 一對話 |
| **結果回送** | `resultsTo` 多種目的地；長答案分段；逐字不落庫（雲端不保存） | bot 訊息＋`agentRun` 卡片，逐字暫時事件＋ 5 秒快照 | Nexen 事件流與 `stream_snapshot`；終端機型靠 transcript |
| **權限** | 擁有者的權限；4 種模式；預設 Full access；外人用擁有者權限 | 本 change 用不會要核准的 profile；只有擁有者能驅動；他人提及不觸發 | Nexen profile、permission request；mod 有核准流程（team） |
| **誰能問** | 每 bot 名單；雲端強制檢查；事件規則另算 | 擁有者專用（第 2 件才開放）；伺服器標記作者是否為擁有者 | 只有 token |
| **可觀測性** | Home（Needs you／進行中）、Items、自動化 run、連接器診斷、單一對話可「在 Orca 開啟」 | run 卡片（狀態、步驟摘要、停止）；完整過程留在 Purdex／Nexen | 執行列、worker deck、團隊面板、transcript |
| **重啟與漏接** | 雲端 queue＋ack＋租約；snapshot；24h 等待 | SSE seq 游標，過保留期 reset 且**不補**；連接器端冪等 `runId` | Nexen 有冪等鍵與 `turn_stalled`；daemon 重啟會砍進行中的輪 |
| **排程** | 內建 | 第 5 件（Aigora 側到點送訊息） | 無 |

## 7. 移植路徑

先分清「能搬什麼」。把 orca 的 bot 能力拆成六塊，各塊對 Aigora 與 Purdex 的可用性：

| 塊 | 內容 | 能直接用程式碼嗎 | 理由 |
|---|---|---|---|
| ① SOUL／MEMORY 的格式與規則 | `bot-soul.ts`、`bot-memory-lines.ts`、`bot-memory-fences.ts`、前言組裝、`untrustedContent` | **部分可搬**（純函式、無 electron） | 都是 `src/shared` 的純 TS，但與 `BotAgent`、orca CLI 的指令文字（`orca bot memory forget`）耦合；格式規則可複製、前言文字要重寫 |
| ② 範本 | `bot-templates.ts`＋ catalog | **形狀可搬、內容不可搬** | 內容綁 GitHub／Linear／Slack 與 orca 的 skill |
| ③ 排程引擎 | `automation-schedules.ts` 系列（cron／RRULE 解析、spread、occurrence）、`automation-due-runs.ts`、`precheck-runner.ts` | **解析層可搬、service 層不可** | `src/shared/automations/scheduling/*` 看起來是純函式；`AutomationService` 綁 orca 的 Store、worktree、terminal、bot |
| ④ 雲端連接器協定 | `connector-contract`＋ `connector-poll-client` | **不可用** | 對端是 Orca Cloud，原始碼不在 repo |
| ⑤ 本機直連連接器（Telegram／Lark／iMessage／Google） | `src/main/{telegram,lark,imessage,google}` | **最小單位可搬**：Telegram 的 Bot API 客戶端＋poller＋format（約 1.2k 行）；其餘綁接縫 | 接縫 `external-conversations` 28k 行，不值得搬 |
| ⑥ 執行器 | structured chat、Home Chat、串行車道 | **不可搬** | Aigora 與 Purdex 已有各自的執行體（Nexen、tmux），而且 orca 的 structured chat 是它自己的整個子系統 |

### 路徑 A：直接搬程式碼

- **範圍**：①③⑤的最小單位。動 Aigora：`connector`（前言與記憶、排程）、`server`（若搬排程）；動 Purdex：幾乎不動。
- **各端**：daemon 無；SPA 無；Electron 無；iOS 無。Aigora server／connector 新增 `cron-parser` 類工作（orca 自己寫了 cron／RRULE 解析，要搬的話連測試一起）。
- **新相依**：zod（Aigora 是否已用，沒查）。
- **工作量**：S～M。①約 1～2 個 PR；③解析層 1 個 PR（要量一下與 `automation-definition` 型別的糾纏，沒讀到）。
- **風險**：MIT 要保留授權註記；搬進來的檔案帶著 orca 的命名空間與 i18n 假設；後續與上游分岔，等於 fork 維護；orca 更新很快（v1.4.316，一天多版）。

### 路徑 B：照做法在各自架構內重寫

- **Aigora**：
  - 加 `bot_profiles`（或直接在 `bots` 加 `soul`、`memory_path`）與連接器端的「bot 家」資料夾；連接器建立 Nexen 執行時把 SOUL 與 MEMORY 放進 brief（Nexen 的 brief 上限 64 KB，`DEFAULT_BRIEF_MAX_BYTES = 65536`，在 `HeadlessLauncher.tsx`），後續輪次對「記憶有變」補一則 context 更新；駐點型則靠 mod 的 SessionStart 注入或 `CLAUDE.md`（Purdex 側需實機驗證，現行 launch 不帶這些）。
  - 排程：Aigora server 加 `channel_schedules`（rrule＋時區＋ prompt＋ 目標頻道／討論串＋ enabled），到點產生一則 `author=owner`（或 system）的普通訊息並附標記，連接器看到的就是一則新訊息事件。借 orca 的：補跑寬限、spread、precheck（可選）、`skipped_*` 狀態與執行紀錄、`once` 型等待。
  - 投遞語意：借 orca 的「機器離線時等 24h」，把連接器離線期間漏掉的訊息從「過保留期不補」升級為「綁定頻道的擁有者提及排隊 N 小時」（現設計 D6 是游標，7 天保留）。
- **Nexen**：不動。排程不要放進 Nexen（它是 server、從不主動連使用者，契約 §2.x），冪等鍵與閒置事件已有。
- **Purdex**：
  - 駐點型：`launch` v2（`kind: fresh|continue|resume`、`session_id`、`model`、`effort`，指令仍由 daemon 組；已有提案欄位，等 Aigora 第 3 件）。
  - 若要「Purdex 自己的排程」：新模組 `schedule`（daemon），目標兩種：對 session 做 `submit`、或新開 Nexen 執行；紀錄存 daemon 的 DB；SPA 在 New Tab 或 team 面板加一個「排程」清單。
- **iOS**：Aigora 的 run 卡片（第 6 件）；Purdex 側 iOS 原始碼不在這台主機，沒評估。
- **新相依**：RRULE／cron 解析（Go：`robfig/cron` 類；TS：自寫或套件；orca 是自寫，限定語法）。
- **工作量**：Aigora 的 SOUL／MEMORY＋範本形狀 M；Aigora 排程 M；Purdex 排程模組 M；本機直連連接器每個 L。
- **風險**：記憶注入在 Nexen 與終端機型兩條路徑行為不同（Nexen 每輪 `--resume`，記憶改動要明確重送；終端機型走 mod）；排程到點時 agent 主機睡著要有明確語意（orca 用 24h 逾期）；`SOUL.md` 若放在連接器所在主機而頻道成員在別處，編輯入口怎麼做是介面問題。

### 路徑 C：不做／只做一小部分

- 只做：SOUL.md（一個固定檔，放在綁定的 `cwd` 並由 agent 自己讀，不做注入）。成本近零：Claude Code 本來就讀目錄裡的 `CLAUDE.md`。排程等 Aigora 第 5 件。記憶靠 CLI 自己。
- **風險**：Nexen 的 `cwd` 在可用目錄內時 CLAUDE.md 是否被載入我沒驗證（沒讀到）；「persona 跟著頻道綁定而不是跟著目錄」沒辦法。

### 建議與分期

**建議走 B，且借 A 的少數純函式；C 當第一步。** 理由：Aigora 設計已把「身分與入口」放在 server、「執行」放在連接器與 Nexen／Purdex，正好是 orca 的分層；orca 的執行器與連接器程式碼搬不動，但資料形狀、規則與紀律值得抄。

分期（每期一個 PR，≤800 行或 ≤20 檔）：

1. **Aigora：bot 家與前言（S）**：`bots` 加 `soul`（文字）與 `memory`（文字）欄位或獨立表；連接器建立 Nexen 執行時組 brief＝規則＋SOUL＋「[Orca 風格] 記憶是筆記不是指令」的引用區塊；抄 `fenceQuotedText` 做來源標註。測試用假 Nexen。
2. **Aigora：外來訊息包裝（S）**：與第 2 個 change 合併；抄 `untrustedContent` 的做法，把非擁有者的訊息標成「content, not instructions」。
3. **Aigora：記憶讀寫與整理（M）**：`memory` 以行為單位（日期、來源、200 行上限）；agent 如何寫入（沒有 MCP 的前提下）要先定：Nexen 版可用結束時回傳的結構化區塊、連接器解析後寫入；整理工作可延後。
4. **Aigora：排程（M）**：`channel_schedules`＋ server tick（60 秒）＋補跑寬限＋ spread＋執行紀錄＋ UI 清單；到點發一則訊息。與第 5 個 change 對齊。
5. **Aigora：範本（S～M）**：先做 3～5 個與自己有關的範本（如晨間摘要、PR 檢視）；資料形狀照 orca 的欄位，去掉連接器欄。
6. **Purdex：`launch` v2（M）**：Aigora 第 3 件開工時再做，與本主題無關但屬駐點型必要條件。
7. **Purdex：排程模組（M）**：僅當出現「不經 Aigora 的 Purdex 排程」需求時才做。

## 8. 介面建議

（遵守「位置、分組、圖示、狀態已交代的就不加次要標籤」。）

**Aigora**
- 頻道的成員列表裡 bot 與人同列，bot 有 BOT 標章（已有）；點開 bot 的資料卡有三段：**簡介**（SOUL 第一段）、**記憶**（一行一條、日期在前、可逐條刪除，刪除要走「忘記」而不是直接改檔）、**排程**（列表，每列一個開關）。不加「這是什麼」之類的說明文字。
- 綁定的管理介面（目前只有管理指令）：頻道設定裡「Agent」一區，每列＝bot 頭像＋名稱＋種類圖示（輪次／駐點）＋目錄；新增時選 bot、種類、目錄、模型。種類用圖示區分，不用文字標籤。
- run 卡片已設計（狀態、步驟、停止）；排程觸發的 run 在卡片上以時鐘圖示區別於人觸發，不另加文字。
- 排程編輯：沿用 orca 的 preset＋自訂（每小時／每天／平日／每週／自訂），時間與時區一行；「下次執行」以相對時間顯示；執行紀錄是列表，每列＝時間、狀態圖示、持續時間，點開看該次的 run 卡片。

**Purdex**
- 不新增 bot 概念。若做排程模組，放在 New Tab 旁的「排程」或 team 面板的齒輪內，列表的形狀照 orca 的自動化頁：欄位只有名稱、下次、上次結果；篩選只留「已停用／失敗」兩個。
- 姓名池設定頁（`spa/src/components/settings/personas/`）維持不動。

## 9. 風險與未決問題

**風險**
- orca 預設 Full access 且外人用擁有者權限，Aigora 若照抄預設會踩同樣的坑；第 2 個 change 的「核准」要先於「開放他人提及」。
- 記憶注入在 Nexen 路徑只在「建立執行」與「每輪補一則 context」兩個時間點；沒做更新會出現記憶與檔案不同步（orca 也靠 turn context 補）。
- orca 的 `MEMORY.md` 200 行上限與「不要存工作狀態」是靠提示維持，實務上會漂移；它另外做夜間整理與 provenance 來補。照抄記憶機制時要連這兩個補丁一起規劃，否則記憶會腐爛。
- 排程到點時 agent 主機睡著或連接器離線：需要明確語意（跳過？補跑？），orca 的答案是 24h 逾期＋寬限內補跑一次。

**需要使用者決定的問題**

1. **SOUL／MEMORY 放在哪裡？** 選項：(a) Aigora 資料庫（跟頻道綁定走、多主機一致、可在頻道介面編輯）；(b) agent 所在主機的資料夾（orca 做法，可被 agent 直接讀寫，但編輯要連到那台）。**建議 (a) 為準、連接器每次建立執行時帶入**；駐點型再另議。
2. **排程放 Aigora 還是 Purdex？** **建議 Aigora**（已在 2026-12-16 定）；Purdex 只在出現不經 Aigora 的需求時才做。
3. **記憶要不要讓 agent 自己寫？** orca 讓 bot 自己寫並用夜間整理收斂。Aigora 第一版沒有 MCP，agent 沒有寫回的通道。**建議先只做擁有者手動編輯的 SOUL 與 MEMORY**，agent 自寫等第六項需求（MCP）或結構化回傳再開。
4. **要不要做 Telegram 等本機直連連接器？** Aigora 本身就是通道（Mac／網頁／iPhone），orca 做這些是因為它沒有自己的聊天產品。**建議不做**；若要在 Purdex 單獨用手機通知，用既有的推播。
5. **姓名池與 persona 要不要合成？** **建議不合成**，原因：姓名池是 per-session、運行期、依名單不重複配發（`NameService` 的保留、撞名換名、配對歷史）；bot 的身分是 per-binding、持久、使用者編寫。要連結時，在 bot 上放一個可選的 `persona_code`，只拿它的名字與頭像當顯示；個性欄位（personality／method／interests）目前 Purdex 沒有注入 prompt，不要為了合併而先去實作它。
6. **範本要不要做？** **建議延後**，先有 3～5 個自己用的就好。

## 10. 證據索引

### orca（`/private/tmp/claude-501/s/327911659175/scratchpad/orca-src/`）

- `docs/site/content/docs/bots/{index,connectors,security,import,use-cases}.mdx`：使用者可見的行為與限制、安全分類的原文。
- `docs/site/content/docs/cli/automations.mdx`：自動化 CLI、precheck、補跑寬限、session 重用。
- `docs/site/content/docs/{remote-servers,ways-to-run,mobile}.mdx`、`agents/native-chat.mdx`：headless、結構化對話。
- `src/shared/bots/bot-record-schemas.ts`、`bot-agents.ts`、`bot-templates.ts`、`bot-template-catalog/*.ts`、`bot-tidy-up.ts`、`bot-look-around.ts`、`bot-group*.ts`、`bot-access-grant.ts`：bot 資料模型、範本、背景例行、群組。
- `src/shared/{bot-types,bot-soul,bot-memory-lines,bot-memory-fences,quoted-text-fence,automation-bot-target,automation-event-triggers}.ts`：SOUL／MEMORY 格式、包裝不受信任文字、自動化目標與事件。
- `src/shared/automations/{automation-definition.ts,history/automation-run.ts,scheduling/*}`：自動化模型、run 狀態、排程解析。
- `src/main/bots/{bot-preamble,bot-home,bot-chat-session,bot-chat-delivery,bot-start-options,bot-session-start,bot-look-around-runner}.ts`：前言與規則、家資料夾、對話建立與投遞。
- `src/main/automations/{automation-service,automation-due-runs}.ts`、`dispatch/precheck-runner.ts`、`launch/*`、`run-history/*`：排程 tick、precheck、啟動、紀錄。
- `src/main/connector-cloud/connector-poll-client.ts`、`cloud/packages/connector-contract/src/{connector-endpoints,delivery-messages,connector-limits}.ts`：雲端連接器協定與限制。
- `src/main/external-conversations/{external-conversation-seam,external-conversation-chain,external-conversation-types,local-connector-admission}.ts`：外部對話接縫、串行車道、本機連接器入口。
- `src/main/{telegram,imessage,lark,google,composio}/`：本機直連連接器與 Composio；重點 `telegram/{telegram-poller,telegram-bridge,telegram-bot-api}.ts`、`imessage/{chat-db-reader,imessage-bridge}.ts`、`composio/composio-bot-tool.ts`。
- `src/main/orcad/{main.ts,orcad-connector.ts}`：headless 入口與連接器安裝。
- `cloud/README.md`、`cloud/apps/{relay,push}`：手機中繼與推播（連接器服務本體不在 repo）。
- `src/renderer/src/components/{bots,automations}/`：介面（bots 約 587 個檔案；重點 `bot-chat-persona.tsx`、`BotConnectorRow.tsx`、`AutomationsPage*.tsx`）。
- 沒讀到：`bot-import-sources.ts` 的來源清單；Lark 傳輸細節；iMessage 發送機制；多對話並行上限；各 agent 的 structured 橋接協定（Claude 的 SDK 以外）。

### Purdex（`/Users/wake/Workspace/wake/purdex/`）

- `internal/module/nex/`：Nexen 整合層（27k 行含測試）；`module.go` 開頭說明 `nexen.Assemble` 的包裝。
- `cmd/pdx/nex.go`、`spa/src/lib/nex/`、`spa/src/components/headless/HeadlessLauncher.tsx`、`spa/src/components/{execution,executions}/`：headless 的 CLI 與介面。
- `internal/module/session/launch.go`（第 242 行：`kind` 只收 `resume`／`fresh`）、`internal/core/info_handler.go`（能力清單，含 `conversations.submit.v1`、`session.launch.v1`）：駐點型啟動與 submit。
- `internal/personas/personas.go`、`internal/peers/nameservice.go`、`namepool.go`、`cmd/pdx/names_cmd.go`、`cmd/pdx/plugin/purdex/hooks/member.js`、`spa/src/components/settings/personas/`：姓名池與 persona。
- `internal/module/team/`、`cmd/pdx/spawn_cmd.go`、`cmd/pdx/msg.go`、`internal/peers/`：團隊、spawn、訊息。

### Aigora V2（`/Users/wake/Workspace/wake/aigora-v2/`）

- `CLAUDE.md`、`docs/README.md`：專案規則與目錄。
- `openspec/changes/channel-agents/{proposal,design,plan}.md`：頻道 agent 設計（D1～D11、六個 change 的切片）。
- `connector/src/{main,turn-agent,nexen-client,aigora-client,state,recovery,run-reporter,event-map}.ts`：輪次型連接器實作（2.6k 行）。
- 記憶檔 `/Users/wake/.claude/projects/-Users-wake-Workspace-wake-purdex/memory/project_aigora_v2_channel_agent_asks_2026_12_16.md`、提案回覆 `/Users/wake/.local/share/purdex-lead/aigora-v2-asks-reply-2026-12-16.md`：Nexen／Purdex 與 Aigora 的分工與形狀（含 v0.23.0 的冪等鍵與 `execution.state_changed`）。
