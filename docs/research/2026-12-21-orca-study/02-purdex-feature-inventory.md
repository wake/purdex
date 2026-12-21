# Purdex 功能盤點（以原始碼為證據）

版本 `1.0.0-alpha.789`，HEAD `fded08d32 2026-12-16`。全程唯讀（rg、讀檔、git log），沒跑測試或建置。

成熟度標記：【已實作】在 main 上有程式碼；【實驗】有程式碼但屬 dev 或 opt-in；【只有 spec】找不到實作。路徑都相對於 `/Users/wake/Workspace/wake/purdex`。

## 1. 定位與平台

- **產品定位**：人與 agent 協作的工作站，不是 IDE 也不是純終端機。關鍵詞是 workspace、tab、pane、agent（Mode × Role）。證據：`PRODUCT.md`、`README.md`。【已實作】
- **作業系統**：Electron 殼只做 macOS，arm64 與 x64 兩個 slice。`package.json` 的 `build.mac.target` 只有 `dir`，沒有 dmg 或 pkg。【已實作】
- **Daemon 平台**：Go 寫的，同時有 darwin 與 linux 的分支碼（`internal/agent/process_info_{darwin,linux}.go`、wwd 有 `GOOS=linux`）。mserv 這類 Linux 主機可跑 daemon。【已實作】
- **技術棧**：Go daemon、React 19 SPA、Electron 41、Tailwind 4、zustand。證據：`go.mod`、`spa/package.json`、`package.json`。
- **終端機元件**：`@xterm/xterm` 6，搭 fit、unicode11、web-links、webgl 插件，另有 DOM 渲染可選。證據：`spa/src/hooks/useTerminal.ts`、`spa/src/stores/useUISettingsStore.ts`（`TerminalRenderer = 'webgl'|'dom'`）。【已實作】
- **依賴 tmux**：是。終端機分頁就是 tmux session，daemon 用 `internal/tmux/` 操作。tmux 只用來掛 session，沒有內建的 tmux 之外的 pty 方案。
- **授權**：MIT，Copyright 2026 Wake Liu。證據：`LICENSE`。
- **發佈方式**：
  - 沒有公開安裝檔或 dmg，也沒有 electron-updater。更新靠「dev update」：Electron 從 daemon 的 `/api/dev/update/check|download` 抓打包的 `out/`，需要 `PDX_DEV_MODE`。證據：`electron/updater.ts`、`electron/CLAUDE.md`。【實驗／僅開發者用】
  - 簽章：目前是 ad-hoc 簽，加 Hardened Runtime 與 `disable-library-validation` entitlement。證據：`scripts/mac-sign.mjs`、`electron/entitlements.mac.plist`、`electron/signing.test.ts`。
  - Developer ID 簽章與 notarize 是 Stage 3，標記為 pending；規劃是 brew formula 加 curl 下載、不做 dmg。證據：`docs/release/macos-signing.md`。【只有 spec】
- **App 內建本機 daemon 安裝**：IPC `dev:local-daemon-install|start|restart|status|path-link|path-add-to-shell`，以及 `pdx path link|add-to-shell`。證據：`electron/local-daemon/`、`cmd/pdx/path*.go`。【已實作】
- **Web 版**：repo 裡沒有獨立發佈入口。SPA 由 daemon 與 Electron 載入，`useIsMobile`、`BottomNav` 等響應式碼還在。我的記憶筆記說 Web 版已撤，但 repo 內沒有直接證據。
- **手機版**：iOS App 的原始碼不在這個 repo（沒有 `.swift` 或 `.xcodeproj`）。CHANGELOG 多處提到 iOS 與 OTA 換版，所以它存在，但是獨立 repo。daemon 這邊只提供協定：APNs 推播、配對、對話 API。

## 2. Agent 支援

- **Claude Code**：一級支援。
  - hook 事件約 29 個，事件目錄在 `internal/agent/cc/events.go`（`PdxSessionStart`、`PdxStop`、`PdxPreToolUse`、`PdxPreCompact` 等）。
  - 內嵌的 Claude Code「mod」（見第 10 節）。
  - statusline 代理（`pdx statusline-proxy`、`/api/agent/cc/statusline/*`）。
  - 【已實作】
- **Codex**：hook 事件 14 個（`internal/agent/codex/events.go`）。另有 `internal/agent/codex/probe_intent_*`（畫面變化與行程死亡偵測）。【已實作】
- **OpenCode**：以 plugin 範本注入，事件約 20 個，含 `PdxPermissionAsk`、`PdxChatParams`、`PdxToolDefinition`。證據：`internal/agent/opencode/{events,plugin_template}.go`。【已實作】
- **安裝 hook**：`pdx setup cc|codex|opencode`，也可從 SPA 的主機頁「Hooks」「Agents」分頁安裝（`POST /api/hooks/{agent}/setup`）。
- **怎麼啟動**：新分頁的 session launcher 與 `LaunchPanel` 帶 cwd、agent、resume 範本。證據：`spa/src/components/session-launcher/`、`spa/src/lib/launch-plan.ts`、`resume-templates.ts`。每台主機可自訂 resume 範本與「Commands」（指令加圖示，`HostCommand`）。
- **狀態偵測**：多來源疊加。
  - agent hook 事件，經 `DeriveStatus` 轉成 `running|waiting|idle|error|clear`（`internal/agent/status.go`）。
  - 行程偵測（`internal/agent/process_*`，含 ps 快照、祖先行程解析）。
  - 畫面變化與活躍探測（`internal/agent/probe/`：activity、liveness、readiness、shell_prompt）。
  - Claude Code mod 以 Unix socket（`mod_socket`）送出事件，每 10 秒心跳，帶出主回合、subagent、背景工作、壓縮中等狀態。證據：`cmd/pdx/plugin/purdex/hooks/events.js`、`internal/module/agent/modlights.go`。
- **狀態燈與通知**：
  - tab 與側欄有狀態燈，可選指示樣式、cc 與 codex 圖示變體、subagent 小點（`SubagentDots`）。證據：`spa/src/lib/agent-lights/`、`components/TabStatusIndicator.tsx`。
  - 通知有三條路：macOS 原生（Electron `Notification`）、iOS APNs 推播（`internal/push/`），以及 App 內 toast 與 badge。
  - 通知有 dedup、點擊深連結，以及「人不在才推」的 presence 機制。證據：`spa/src/lib/notification-*.ts`、`electron/presence/`、`electron/badge.ts`。
- **結構化對話檢視（deck）**：
  - 讀 Claude Code 的 transcript，由 `internal/convmodel/ccnorm/` 正規化。對話 API 路由有檢查 provider 必須是 `claude`（`internal/module/conversation/http.go:133`）。所以 deck 只有 Claude Code 與 Nexen worker，Codex 與 OpenCode 沒有。
  - 項目種類（`internal/convmodel/item.go`）：
    - `user`，來源有 user、queued、peer、slash、bash、task、scheduled。
    - `agent_text`、`thinking`。
    - `step`，種類有 edit、execute、read、search、fetch、task、other；狀態有 running、done、failed、denied。
    - `system`，種類有 interrupted、compacted、handoff、model_changed、resumed、command_output、notice。
  - 能力表是分級且 fail-closed 的（`capabilities.go`）：文字串流、thinking、回答提問、回答權限、回答 plan、usage、todo、subagent、背景工作、peer 進來、send、interrupt、steer、send-now。
  - UI 在 `spa/src/components/deck/`，有以下項目：
    - 對話氣泡與輸出摺疊。
    - Find bar。
    - 圖片燈箱與附件縮圖。
    - 排隊中訊息 `QueuedMessages`。
    - Send-now（立刻送出）與收回（take-back）。
    - 草稿記憶與輸入歷史。
    - 快速回覆 `QuickReplies`。
    - 提問與權限 dock（`QuestionDock`、`AskStrip`）。
    - 「older turns」分頁載入。
  - 【已實作】
- **對話摘要**：`dialogue` 模組每回合產生 turn summary，並產生 session recap。LLM 呼叫透過 mod 的 `$.model.complete` 在該 session 自己的行程內跑。SPA 有 `RecapView`、`TitleBarRecap`。證據：`internal/module/dialogue/`、`spa/src/components/recap/`。【已實作】

## 3. 終端機

- **分頁與分割**：workspace、tab、pane tree 結構，可分割、拖曳、移動 pane。證據：`spa/src/lib/pane-tree.ts`、`PaneLayoutRenderer.tsx`、`PaneSplitter.tsx`、`pane-move.ts`。tab 可釘選、鎖定、重新開啟、拖曳排序（dnd-kit）。【已實作】
- **tab alive pool**：`keepAliveCount`、`keepAlivePinned` 設定控制幾個分頁保持掛載，`terminalRevealDelay` 控制顯示延遲。證據：`useTabAlivePool.ts`、`TerminalSection.tsx`。
- **Session 持久化**：session 屬於主機的 tmux，關掉 App 不影響，重開重新 attach。tmux 重啟後分頁標成 terminated，「Rebuild」機制重建：
  - 依分頁記錄的 cwd、agent、resume 資訊，從 provenance 還原。
  - `revive.ts` 在 tmux 重啟後，以同名 session 重新接回 pane。
  - 還原只帶回 agent，不含 scrollback、shell 歷史與其他行程（`rebuild.limits_agent_only`）。
  - 證據：`spa/src/lib/rebuild/*`、`RebuildScreen.tsx`、`RebuildModeChoice.tsx`、`GET /api/sessions/{code}/provenance`。【已實作】
- **主機重開後自動還原**：只找到「分頁一鍵還原」，不是 daemon 開機自動重建 session。kickoff_daemon_boot_restore 在我的記憶裡標 pending，我沒看到對應的自動還原碼。
- **Scrollback**：沒找到 App 層的 scrollback 設定；用 xterm 預設。
- **終端機內搜尋**：沒找到。`useTerminal.ts` 沒載入 search 插件。搜尋只存在於 deck（`FindBar`）與檔案搜尋。
- **連結偵測**：有可擴充的 provider 架構（`spa/src/lib/terminal-link/`），matchers 為 url 與 file-path。檔案路徑會用 App 內編輯器開，URL 可開內建瀏覽器。設定在 `LinkDetectionSection.tsx`。【已實作】
- **上傳圖片與貼上**：
  - 拖放檔案進終端機，會有 drop overlay，經 `POST /api/agent/upload` 上傳到主機。
  - `DELETE /api/upload/files*` 管理，主機頁有「Uploads」分頁。
  - deck 輸入框支援附件上傳與 `[Image #N]` placeholder（`lib/conversations/attachment-upload.ts`、`image-placeholder.ts`）。
  - 另有 Shift+Enter 在 Claude Code 裡送換行的特別處理（alpha.786 的修正）。
- **CJK 寬度**：`cmd/pdx/cellwidth.go`、`internal/textwidth/`、`spa/src/lib/textwidth.ts`。

## 4. Worktree／repo／workspace 管理

- **Workspace**：有，是中性容器（不等於 project 或 repo）。多個 workspace 並行 alive，可改名、換圖示、刪除，Unsorted 是固定 id 的預設容器。證據：`spa/src/features/workspace/`、`WorkspaceIconPicker.tsx`、`WorkspaceSettingsPage.tsx`。【已實作】
- **視窗層級**：Electron IPC 有 `window:tear-off`、`tear-off-workspace`、`merge`、`merge-workspace`，可把分頁或整個 workspace 拆成新視窗，再合併回來。證據：`electron/window-manager.ts`。【已實作】
- **分組**：手動分組（`useManualGroupsStore`）、任務編組（task groups，跨主機、隨 profile 同步）、team 編組（`TeamTabGroup`）。
- **Projects（依 cwd 的名稱與圖示）**：每台主機有 `projects`（id、name、slug、path），有路徑檢查（`POST /api/hostconfig/check-path`）。tab 圖示可依 cwd 對應。證據：`spa/src/components/hosts/ProjectsSection.tsx`、`internal/module/hostconfig/checkpath.go`。【已實作】
- **分支顯示**：`internal/gitbranch` 不 spawn git，直接讀 `.git/HEAD`（含 worktree 的 gitdir 指標）。`GET /api/sessions/{code}` 與 deck 的 `StatusRow` 顯示分支。【已實作】
- **建立與刪除 worktree 的介面**：沒有。`rg worktree` 在 `spa/src` 與 `internal` 只命中 branch 讀取、codex broker 與 CLI skill 說明，沒有任何建立或刪除 worktree 的 UI 或 API。

## 5. Git／diff／review／PR

- **內建 stage、commit、git status UI**：沒找到。
- **GitHub／GitLab 整合、PR 與 CI 狀態**：沒找到。daemon 與 SPA 沒有任何 GitHub API 呼叫。
- **行內評論回饋給 agent**：沒找到。
- **Diff 顯示（唯讀）**：
  - deck 內 Claude Code 編輯步驟的 diff（`spa/src/components/room/ToolDiffView.tsx`、`spa/src/lib/nex/diff-lines.ts`）。
  - 編輯器內的 Monaco `DiffEditor`（`components/editor/DiffView.tsx`，唯讀，並排）。
  - 【已實作，但不是 git diff】
- **權限審核**：這塊取代了行內 review。Claude Code 的 AskUserQuestion 與權限請求會被分流到所有連線的 client（Mac 與手機）回答，先答者勝。證據：`hooks/ask.js`、`/api/ask/*`、`/api/hooks/decide`、`ApprovalDialogHost`、`PermissionPrompt`。見第 8 節。

## 6. 檔案瀏覽與編輯器

- **檔案樹**：「Storage」pane（`components/editor/storage/StoragePane.tsx`、`StorageTree.tsx`），支援拖放（`storage-dnd.ts`）、刪除確認、新增、改名。【已實作】
- **編輯器**：
  - Monaco（`MonacoWrapper.tsx`），程式碼語言依副檔名。
  - Tiptap（`TiptapEditor.tsx`），Markdown 所見即所得，含表格、task list、圖片與 table bubble menu。
  - 另有 `EditorToolbar`、`EditorStatusBar`、麵包屑與 `BreadcrumbPopover`、尋找。
  - PRODUCT.md 明說不跟 VS Code 比編輯深度，定位是 session context 內的快速編輯。【已實作】
- **預覽**：`ImagePreviewPane`、`PdfPreviewPane`。副檔名角色（image、pdf、download、text）由 `file-extension-roles.ts` 決定。
- **儲存與緩衝**：editor store 有 buffer 管理、「Manage buffers」新分頁卡片、檔案找不到彈窗、最近檔案（`useRecentFilesStore`）。
- **遠端主機檔案**：`POST /api/fs/{list,read,write,delete,mkdir,rename,stat,search}`，前端有 `fs-backend-daemon.ts`（遠端主機）、`fs-backend-local.ts`（本機，Electron IPC `fs:*`）、`fs-backend-inapp.ts`。檔案搜尋為 daemon 端引擎（`internal/module/fs/search_engine.go`）。【已實作】
- **檔案備份與快照**：`backup` 模組（`/api/backup/snapshot|history|blob|missing`），編輯器有備份歷史與快照視窗（`BackupHistoryList`、`BackupSnapshotModal`）。【已實作】
- **佔位檔**：`usePlaceholderFilesStore`、`PlaceholderSettingsSection`，細節沒細查。

## 7. 內建瀏覽器

- **Browser pane**：Electron `WebContentsView`（`electron/browser-view-manager.ts`），只允許 http 與 https。IPC：open、navigate、go-back、go-forward、reload、stop、resize、print、move-to-tab、open-mini-window。有 `BrowserToolbar`、瀏覽歷史 store、新分頁區塊與設定、背景與前景狀態管理。【已實作】
- **迷你瀏覽視窗**：`electron/mini-browser-window.ts`。
- 沒找到書籤、DevTools 整合、頁內搜尋的程式碼（只掃檔名，沒逐行讀）。
- **自動化**：沒有 Purdex 自家的瀏覽器自動化 API。

## 8. 多 agent 協作與編排

- **`pdx msg` 與 peers**：
  - 跨 session、跨主機訊息，地址形如 `<host>/<name>`，也可用 `<host>/_<ref>`（ref 是由 sessionId 導出的 6 碼）與 `<host>/tmux:<名>`。
  - 名字由 daemon 配的虛擬名（姓名池），可有別名，撞名換名時舊名仍送得到。
  - `pdx msg send|log|deliver on|off|status|selftest|name|whoami`。
  - 訊息以 Claude Code 原生 peer 訊息送進對方 session（CHANGELOG 有記載）。
  - 證據：`internal/peers/`、`internal/module/peers/`、`cmd/pdx/msg.go`、`peers.go`。【已實作】
- **姓名池與 persona**：每個 persona 有名字、性別、國籍、外觀樣板、個性與方法論（雙語），可在設定頁編輯、匯入、挑來源、有 credits。證據：`internal/personas/`、`spa/src/components/settings/personas/`、`pdx names`。【已實作】
- **lead／member／team**：
  - `pdx lead request` 申請成為 lead（需要使用者在 App 核准）。
  - `pdx spawn` 開 member，可跨主機（`--host` 與 `--cwd`）。
  - `pdx adopt` 與 `release` 收編或釋放既有 session。
  - `pdx kill`、`pdx team`（看 roster）、`pdx report`（member 回報：ack、progress、question、ready、merged、blocked、done）。
  - 團隊面板、座位（seat）、團隊名與短名、成員上限、roots 授權、無人值守模式。
  - 證據：`internal/module/team/`、`internal/team/`、`spa/src/components/team/`。【已實作】
- **任務**：`pdx task add|reassign|start|done|delete|ls|mine|show`，支援 `--blocked-by`、`--done-when`。API 為 `/api/team/tasks*`。【已實作】
- **Context 接力（relay）**：
  - mod 在 `turn.complete` 看 context 使用率，超過門檻（預設 70%）就向 daemon 申請接力。流程：寫交接檔、`/clear`、種子 prompt 續跑。
  - 另有閒置接力、member 向 lead 請求、lead 以控制訊息命令 member 接力。
  - 有 `/relay` 指令，prompt 可在主機頁編輯（`RelayPromptEditor`）。
  - 額度暫停與恢復（pause、reask）。
  - 證據：`cmd/pdx/relay*.go`、`hooks/register.js`、`internal/module/team/relay_*.go`。
  - 我的記憶筆記說 2026-11-07 起自動接力的三個開關在兩台都關了，改由壓縮控制；手動接力保留。這是使用者設定，不是程式移除。【已實作】
- **壓縮控制**：每台主機分 solo 與 team 兩組設定（自動壓縮、門檻、閒置壓縮）。`pdx compact <ref> [--auto] [--threshold] [--idle] [--now]`。mod 自己觸發的壓縮會注入 recap。證據：`internal/module/hostconfig/compaction.go`。【已實作】
- **守門員（watcher）**：
  - 在 `pdx-watch` tmux session 跑的 agent，監看主機負載。
  - 指令 `pdx watch status|config|log|start|wake|wake-settings|ack`。
  - 喚醒條件可設定，有事件日誌與已處理確認。
  - SPA 有 `WatchGuardianPane`、`WatchEventsPane`、`WatchHostPane`。
  - 證據：`internal/watch/`、`internal/module/watch/`、`cmd/pdx/watch*.go`。【已實作】
- **exec／Nexen headless 執行**：
  - 內嵌 Nexen v0.23.0（`lab.protype.tw/wake/nexen`，私有模組）。
  - `pdx nex` 子指令：delegate、ls、show、watch、events、attach、send、interrupt、archive、terminate、host。
  - HTTP 為 `/api/nex/v1/*`，支援 `client_msg_id` 冪等送訊與 `execution.state_changed` 事件。
  - SPA 有 Headless launcher（brief、root、sub path、profile）、worker 指揮台、結束後保留內容。
  - 可在 terminal 與 worker 間交接：`nex-handoff`、`nex-takeback`、`take_to_terminal`。
  - 證據：`internal/module/nex/`、`spa/src/lib/nex/`、`components/execution*`、`headless/`。【已實作】
- **排程**：沒找到 cron 或定時任務功能。`convmodel` 的 `SourceScheduled` 只是辨識 Claude Code 自己的排程訊息。
- **提問分流（ask）**：AskUserQuestion 同時在終端機原生框與連線的 client 開卡，先答者勝；沒人連線時推播到登記的手機。無人值守時有決策日誌。證據：`hooks/ask.js`、`internal/module/team/ask_*.go`、`internal/module/push/openask.go`。【已實作】
- **Session 工作簿（workbook）**：daemon 派摘要工作給 mod，在 session 行程內用模型完成並回報（`/mod/v1/workbook/next|result`）。【已實作】

## 9. 遠端與多主機

- **多主機**：SPA 同時連多台 daemon（`useHostStore`、`host-connection`、`useMultiHostEventWs`），每台主機有獨立設定（`hostconfig`）。分頁、分組、team 都可跨主機。【已實作】
- **主機識別與外觀**：主機徽章（側欄與 tab bar 各自可調線色、框、內縮、圓角）、顏色模式、圖示。證據：`HostBadge.tsx`、`HostColorPicker.tsx`、`HostIconPicker.tsx`、`lib/host-look.ts`。【已實作】
- **配對與驗證**：
  - 主機互連以 token 為準（peer token）：`pdx peers add|set-token|verify|rename|rotate|allow-team|remove`、`/api/peers/hosts*`，含 token 輪替的 rotate、commit、cancel 流程。
  - 主機分享：`/api/host-transfer`（分享碼，token 只在記憶體、不落盤、不入 log）、`ReceiveHostsDialog`、`ShareHostsDialog`。
  - 手機配對：`PairPhoneDialog` 產生 QR code，`/api/pair/setup|verify`，每台裝置有各自 token（`/api/devices`，可撤銷）。
  - `PairedPhonesSection` 列出並撤銷已配對手機。
  - 證據：`internal/module/peers/`、`internal/module/hosttransfer/`、`internal/core/pairing_handler.go`、`internal/devices/`。【已實作】
- **網路假設**：靠 Tailnet（headscale 或 tailscale）的 IP 通訊；PRODUCT.md 的 Non-Goals 寫明不做雲端 SaaS。daemon 有 IP 白名單 middleware（`IPWhitelist`）。
- **SSH 探測**：`internal/fleet` 經 SSH 探測沒有 Purdex daemon 的機器並判斷負載，用 `~/.ssh/config` 的別名（`GET /api/fleet/ssh-aliases`）。【已實作】
- **手機 App 的功能範圍**：原始碼不在此 repo。從 daemon 協定與 CHANGELOG 能確定的有：
  - 對話檢視與送訊、停止。
  - 提問與權限卡。
  - APNs 推播。
  - 已讀同步（`session.read_sync.v1`）。
  - 不讀寫 settings 同步。
  - 以 OTA 換版。
  - 其餘細節我沒查證。

## 10. CLI／API／MCP／hook／plugin／skill

**`pdx` 子指令**（`cmd/pdx/main.go`）：

| 指令 | 用途 |
|---|---|
| `serve` | 啟動 daemon |
| `start`、`stop`、`status` | 管理背景 daemon |
| `hook` | 各 agent hook 的入口 |
| `setup cc|codex|opencode` | 安裝或移除 agent hook 與 mod |
| `token generate` | 產生 daemon token |
| `statusline-proxy` | Claude Code statusline 代理 |
| `peers` | 看 peers，以及主機管理（add、verify、rename、rotate、allow-team、remove） |
| `msg` | 送訊、log、deliver 開關、selftest、name、whoami |
| `lead` | 申請成為 lead |
| `adopt`、`release` | 收編或釋放 session |
| `spawn`、`kill` | 開或關 member，可跨主機 |
| `compact` | 設定或立即觸發壓縮 |
| `team`、`names` | 看 team roster 與姓名池 |
| `task` | 任務 add、reassign、start、done、delete、ls、mine、show |
| `report` | member 回報進度 |
| `relay` | 接力全套（hello、begin、ask、wait、report、op、prompts、lock、claim、seen、compacted、fresh） |
| `ask` | 提問分流（begin、wait、report） |
| `nex` | Nexen 執行管理 |
| `host report` | 主機負載報告（`--since`） |
| `test` | 跑 `.wwd/tasks.toml` 宣告的任務（含 `--adhoc`、`--list`） |
| `entry match` | 判斷一個指令是不是已宣告的 task |
| `jobs` | 看或取消 wwd 工作（ls、show、log、cancel、move） |
| `wwd` | wwd 管理（status、pool、worker、exception、hold、usage、labels） |
| `watch` | 守門員 |
| `path` | 診斷 PATH（link、add-to-shell） |
| `peer-proxy` | 內部用的 peer 代理 |
| `version` | 顯示版本 |

**HTTP／WebSocket API**：路由很多，只列分類（`rg HandleFunc` 結果）。

- 健康與資訊：`/api/health`、`/api/ready`、`/api/info`、`/api/config`。
- 工作階段：`/api/sessions*`（建立、launch、send-keys、send-now、submit、recall、read、cwd、home、transcript、provenance）。
- 對話：`/api/conversations/{provider}/{id}`（含 submit 與 interrupt、subagent）、WS `/ws/conversations/...`。
- 終端機：WS `/ws/terminal/{code}`。
- 事件：WS `/ws/host-events`。
- team：`/api/team/*`（approvals、spawns、relays、tasks、reports、kill、release、unattended）。
- peers 與 watch：`/api/peers/*`、`/api/watch/*`。
- 其他模組：
  - fs：`/api/fs/*`。
  - 上傳：`/api/upload/*`。
  - 備份：`/api/backup/*`。
  - profile：`/api/profiles/*`。
  - 推播裝置：`/api/push/devices`。
  - 配對：`/api/pair/*`。
  - 裝置：`/api/devices`。
  - 負載池：`/api/pool/*`。
  - fleet 與 monitor：`/api/fleet`、`/api/monitor/*`。
  - 資源：`/api/resources*`。
  - 日誌：`/api/logs/*`。
  - dev update：`/api/dev/*`。
  - 偵錯：`/debug/pprof/*`。
- 認證：Bearer token（`TokenAuth`）、WS 用 ticket、裝置 token 與 IP 白名單（`internal/middleware/`）。

**MCP**：Purdex 沒有自己的 MCP server 或 client。`rg mcp` 只命中 transcript 正規化裡對 MCP 工具名的辨識。

**Claude Code mod／plugin**（`cmd/pdx/plugin/purdex/`，嵌入 pdx 執行檔）：

- `register.js`：自動接力狀態機、閒置接力、`/relay` 指令。
- `events.js`：事件回報器，透過 Unix socket 把主回合、subagent、背景工作、壓縮狀態送給 daemon。
- `ask.js`：AskUserQuestion 分流。
- `gate.js`：把測試與建置指令導向 `pdx test`，預設關。
- `workbook.js`：session 工作簿的摘要執行器。
- `member.js`：處理 lead 對 member 的接力控制訊息。
- mod 與 daemon 的協定版本為 `VERSION = '9'`。

**Skills**（`cmd/pdx/plugin/purdex/skills/`）：`pdx-team`、`pdx-test`、`pdx-watch`。

## 11. 設定與外觀

- **主題**：內建 dark、light、nord、dracula。有主題編輯器與匯入（`ThemeEditor.tsx`、`ThemeImportModal.tsx`）。另有 worker 專用主題 registry。【已實作】
- **多語系**：`en` 與 `zh-TW`，有 locale 編輯器與匯入（`LocaleEditor.tsx`、`LocaleImportModal.tsx`）。
- **快捷鍵**：`electron/keybindings.ts` 提供 menu accelerator 清單（切 tab 1–9、上下一個 tab、新增、關閉、重開、設定、主機、歷史、切 workspace 0–8 等）。App 內是否能自訂按鍵，我沒找到使用者可改的設定頁，不確定。
- **設定頁區段**：外觀、終端機、介面（含新分頁版面）、profile、personas、模組開關、瀏覽器、Electron、開發環境（皆 `register-modules/index.tsx`）。主機頁另有 overview、sessions、hooks、agents、uploads、logs、nex、projects、commands、snapshots、peers、relay、compaction 等分頁。
- **新分頁版面**：三欄、兩欄、單欄預設，可用 canvas 與模組 palette 編排（`settings/new-tab/`）。
- **同步（Profile Sync）**：
  - 一台同步主機（SOT）存 profile，區段（hosts、settings、workspaces、每個 workspace 的 tabs）以 revision 加 hash 做 compare-and-set。
  - 兩邊都改過會鎖住，交給使用者選保留哪份。
  - 有「開始同步」精靈、本機 profile 管理、master 切換。
  - 證據：`spa/src/lib/profile/`、`internal/module/profiles/`、`/api/profiles/*`。【已實作】
- **模組開關**：可停用個別模組（`useModuleEnabledStore`、`ModulesSwitchboardSection`）。
- **快照與還原紀錄**：`SnapshotsSection`、`RebuildRecordsBlock`。

## 12. 用量與資源

- **用量顯示**：狀態列有三個環，分別是 context 使用率、5 小時額度與 7 天額度（含重置倒數），資料來自 Claude Code statusLine payload。證據：`spa/src/lib/usage-display.ts`、`components/status/UsageSegments.tsx`。5h 與 7d 取同主機最新的快照。有 statusline 安裝與自測面板。【已實作】
- **token 與花費**：Nexen worker 有累計成本顯示（`lib/nex/cost-summary.ts`、`format-cost.ts`）。Claude Code 側沒找到每 session 的 token 與花費統計頁。
- **主機負載控制（wwd）**：
  - `pdx test`：宣告式測試任務，經佇列與 slot 管理，分 heavy 與 light 兩種 slot，並有 fast lane。
  - `pdx jobs`：列出、查看、取消、調序。
  - `pdx wwd`：pool、worker 開關、exception、hold、usage、labels。
  - 內部模組在 `internal/wwd/`，數量很大（queue、store、jobdb、worker、qualify、fault 等）。
  - 舊的 `pdx gate` 已移除。
  - SPA 有佇列條、工作面板與主機卡（`components/fleet/`、`components/watch/jobs/`）。
  - 【已實作】
- **監控分頁**：
  - `memory-monitor` 頁、`watch-area`、主機 `HostCard` 與 `HostBars`、`ProcTable`、`ResidentsTable`、`Gauge`。
  - daemon 端有 `GET /api/monitor/snapshot`、`/api/pool/facts/*`、`/api/pool/hosts/*`（observations、alerts、qualification）。
  - wwd 警報會推播（`internal/module/wwdalerts/`）。
  - 【已實作】
- **codex broker 清理**：daemon 自動清工作目錄不在的 codex broker（`internal/codexbroker/`，alpha.785）。

## 13. 安全性

- **Token**：admin token 存 `config.toml`，用 `pdx token generate`；peer token 與裝置 token 分開管理，可旋轉與撤銷。
- **配對**：配對狀態機（`StatePairing`），驗證失敗上限 10 次、token 最短 20 字元（`internal/core/pairing_handler.go`）。QR code 帶 base58 編碼。
- **權限**：Claude Code 的權限與提問可從 App 回答；team 層有 lead 與 adopt 申請的核准流程、無人值守開關（決策日誌可查）。
- **敏感資料處理**：host transfer 的 token 只在記憶體；`internal/redact`、`ccnorm/scrub` 做內容清洗。
- **Telemetry**：沒找到。我搜了 telemetry、analytics、sentry，沒有外送遙測的程式碼。crash log 是本機檔（`/api/logs/crash`、`cmd/pdx/crashlog.go`）。
- **網路面**：預設走 Tailnet，有 IP 白名單；Electron 瀏覽器只允許 http 與 https，deep link 為 `purdex://execution/<id>`。
- **簽章**：目前只有 ad-hoc，尚無 notarize（見第 1 節）。

## 14. 其他值得一提的

- **快速回覆（Quick replies）**：每台主機最多 20 個，附預設（繼續、跑測試、解釋），由 daemon 持有。【已實作】
- **指令清單（Commands）**：每台主機可存指令、圖示（agent 圖示或 Phosphor 圖示），在新分頁或啟動器使用。【已實作】
- **Resume 範本**：每台主機可覆寫 `exact` 與 `fallback`。【已實作】
- **歷史頁**：`HistoryPage`（Cmd+Y），含 watch 相關。
- **Dashboard 頁**與 **Hosts 頁**。
- **深連結與通知點擊路由**：`electron/deeplink.ts`、`notification-router.ts`。
- **Electron presence**：偵測使用者離開，決定通知與推播策略。
- **系統匣**：tray 圖示、badge。
- **撤銷 toast 與全域 undo**：`GlobalUndoToast`、`useUndoToast`。
- **已讀同步**：`session.read_sync.v1`，供 Mac 與 iOS 共用。
- **多 agent 抗競爭機制**：codex broker 清理、execstat（追蹤 `exec.Command` 呼叫）。
- **對話搜尋**：`lib/nex/conversation-search.ts`、`transcript-search.ts`、`execution-search.ts`。

## 我沒查到或不確定的

1. **iOS App**：原始碼不在這個 repo，功能範圍只能從 daemon 協定與 CHANGELOG 推斷。要對比的話需要另外看 iOS repo。
2. **終端機搜尋、scrollback 設定**：`useTerminal.ts` 沒載入 search 插件，我沒看到 scrollback 設定。我是用 grep 判斷「沒有」，沒有逐行讀 xterm 初始化。
3. **主機重開後 daemon 自動還原 session**：只找到分頁層的一鍵重建，沒找到 daemon 開機自動重建。我的記憶筆記有 pending 項，但沒對應到程式碼。
4. **快捷鍵是否可自訂**：看到 accelerator 清單，沒找到使用者可改的介面。分割 pane 的快捷鍵也沒逐一核對。
5. **Web 版**：repo 裡沒有發佈入口，是否真的撤掉靠我的記憶筆記，不是程式碼證據。
6. **Nexen 支援哪些 agent**：從欄位與 `claude -p` 的流程看是 Claude Code，但 Nexen 是私有外部模組，我沒讀它的程式碼。
7. **瀏覽器 pane 的細節**（書籤、DevTools、頁內搜尋）：只看了檔名與 IPC 清單，沒逐行讀。
8. **mod 與 hook 的實際運作**：mod 是用 Claude Code 的 `$` mod API，我只讀了檔頭註解與狀態機說明，沒有實測。CHANGELOG alpha.788 記錄 `mod-hooks` 有 4 個測試在 main 上失敗。
9. **wwd**：`internal/wwd/` 很大，我只確認了指令與用途，沒深讀排程與 qualify 邏輯。
10. **成熟度**：「已實作」指 main 上有碼，不代表有真機驗收。CHANGELOG 多處標明「沒有實機驗證」（例如 alpha.787 的無人連線提問推播）。
11. **只有 spec 的項目**：Developer ID 簽章與 notarize、Homebrew 發佈（`docs/release/macos-signing.md`）。其餘 `docs/` 下 spec 我沒逐一比對，以程式碼為準。

這次沒碰任何檔案，也沒有可能含 secret 的設定檔被讀出或印出。
