# orca（stablyai/orca）功能盤點

**取樣**
- clone 的 commit 是 `193a79ad34582d4219136388f655708ac00cd4b7`，日期 2026-12-20 23:30 UTC。clone 在 `/private/tmp/claude-501/s/327911659175/scratchpad/orca-src/`。
- 最新 release 是 v1.4.316（2026-12-20）。三天內連出 v1.4.314、v1.4.315、v1.4.316，幾乎每天發版。
- 另有手機版獨立發版：`android-v0.0.81` 與 `mobile-ios-symbols-v0.0.81`，標為 Pre-release。
- 倉庫內 `package.json` 的 version 停在 1.4.214，與 release 版號不一致，推測 release 時才寫入版號。
- 授權 MIT。star 198,788（`gh` 回傳值）。repo 建立於 2026-03-17，最後 push 2026-12-20。
- `gh api` 的 `open_issues_count` 是 15,084，這個數字含 PR。
- 規模：clone 後約 49,000 個檔案。`src/main` 有數百個子目錄，`runtime` 約 3,500 檔，`native-chat` 約 1,200 檔。
- 驗證範圍與方法：我沒有逐檔讀完實作。我的做法是讀 README、`docs/site/content/docs/*.mdx`、最近 release notes，再用目錄結構、`package.json`、`native/`、`src/shared/` 型別與 `src/main/agent-hooks/README.md` 交叉確認。
- 因此下面「已實作」的意思是：文件有寫，而且找到對應原始碼目錄。沒讀到實作細節的，我另外標「僅確認目錄存在」。

---

## 1. 定位與平台

- **定位**：「Bots inside your agent IDE」。這是用自己的 Claude Code／Codex 訂閱跑多個 agent、並行 worktree 的 IDE，另有手機 App、遠端 server、可在 Slack／Linear／GitHub 觸發的 bot 層。`package.json` description 是 "Next-gen IDE for parallel agentic development"。
- **OS**：macOS（arm64／x64）、Windows（含 ARM64）、Linux（AppImage，AUR）。Windows 另有 WSL host 支援（`docs/wsl-hosts.mdx`，`src/main/wsl`）。
- **發佈**：dmg、exe、AppImage、Homebrew cask（`stablyai/orca/orca`，另有 rc 通道 `orca@rc`）、AUR。
  - 自動更新用 `electron-updater`（`src/main/updater/`）。
  - macOS 有 Developer ID 簽章與 notarize（`config/electron-builder.config.cjs`）。
  - Windows 簽章由 SignPath 提供（README 的 Signed Builds）。
  - 官方有 dev／rc／stable 通道。
- **授權**：MIT。
- **技術棧**：Electron 45.6.1、React、zustand、Tailwind、Monaco、TipTap（markdown 編輯）、xterm.js 6.x beta、node-pty、ssh2、`@modelcontextprotocol/sdk`、`@anthropic-ai/claude-agent-sdk`、zod、i18next、PostHog、Playwright。
  - 另有大量 Rust 原生元件放在 `native/`，包括：
    - `orca-terminal-host`（PTY host，含 unix_pty、windows_conpty）
    - `orca-sidecar`（檔案 watcher：FSEvents／inotify／ReadDirectoryChangesW）
    - `computer-use-{macos,linux,windows}`
    - `worktree-cow-clone`
    - `windows-agent-hook`
  - 有 Bun AOT runtime 與獨立 `orcad` 無頭 server（`src/main/orcad`，`package.json` 的 `build:orcad`）。
- **自帶 PTY daemon**：有。`src/main/daemon`（約 500 檔）加上 `orca-terminal-host`。daemon 擁有 PTY，所以 App 關閉後行程還活著（詳見第 3 類）。
- **tmux**：不依賴。`src` 內提到 tmux 的檔案只有 OSC 52 剪貼簿、predictive echo 等周邊處理。
- **Web 版**：有。`vite.web.config.ts`、`src/renderer/web-index.html`、`src/renderer/src/web`，文件稱「paired web client」，可連到 server。
- **手機版**：有。`mobile/`（Expo／React Native），iOS App Store 與 Google Play 都有，也提供 APK。文件標為 beta。

## 2. Agent 支援

- **支援清單** — 文件宣稱「任何 CLI agent，能在終端跑就能在 Orca 跑」。預設選單內建約 40 個，`docs/agents/supported.mdx` 有表。
  - 深度整合：Claude Code、Codex、Muse、Grok、Copilot CLI、OpenCode（含 2.x）、Pi、OMP、Antigravity（agy）、Gemini、Cursor CLI、Droid、Kimi、Qoder、ZCode、DeepSeek Harness 等。
  - 僅自動設定：Aider、Amp、Cline、Goose、Continue、Hermes、Kiro、Mistral Vibe 等。
  - 證據：`docs/agents/supported.mdx`、`src/main/<agent>/` 目錄（claude、codex、gemini、grok、opencode、cursor、droid、kiro、goose、hermes、zcode…）。已實作。
- **啟動方式** — 終端機內從 agent combobox 選擇啟動。啟動時預設帶各 CLI 的 permission-bypass 旗標，例如 `--dangerously-skip-permissions`、`--dangerously-bypass-approvals-and-sandbox`、`--yolo`。可在 Settings 切 Yolo 或 Manual。證據：`supported.mdx`、`src/main/agent-launch`。已實作。
- **狀態偵測：hook** — Orca 替各 agent 安裝 hook、plugin 或 extension，POST 到本機 loopback 的 hook server。Claude、Codex、Gemini、Cursor 等走 hook，OpenCode、Pi 走 plugin／extension。hook 端點寫在磁碟檔，App 重啟後 agent 仍能連回。證據：`src/main/agent-hooks/`（約 200 檔）、`docs/agents/hooks-memory.mdx`。已實作。
- **狀態偵測：OSC 7501** — 採用 "Program Status Protocol"。agent 把自己的狀態寫進終端串流，Orca 讀 PTY 輸出並回應 `?` probe。hook 優先，OSC 補洞，涵蓋 hook 關閉、SSH 新主機、手動啟動的 agent。README 有支援矩陣，標明哪些 agent 在哪個版本實測過（Claude 2.1.302、Grok、pi、Codex 0.163 等）。證據：`src/main/agent-hooks/README.md`、`src/shared/program-status/`。已實作。
- **狀態詞彙** — `working`、`monitoring`、`blocked`、`waiting`、`interrupted`、`failed`、`done`、`idle`、`unverifiable`、`unconfirmed`、`permission`。其中 `unverifiable`（有 PTY 但回報過期）和 `unconfirmed`（結束但無法證明結果）是明確標示「缺證據」的狀態。證據：`src/shared/agent-status/presentation/agent-list-status.ts`。已實作。
- **畫面解析** — 沒找到靠解析終端畫面文字判斷狀態的主路徑。我只看到 hook、OSC 7501、transcript 三個來源。
- **通知** — agent 由 working 轉 idle 時觸發系統通知、音效、worktree chip。另有：
  - header 未讀鈴鐺、macOS Dock badge
  - 每個 workspace 靜音、每台機器的通知過濾
  - 自訂音效（MP3／WAV／OGG／M4A／AAC／FLAC）
  - 手機推播，可用 `ORCA_MOBILE_PUSH_MODE=disabled` 在 host 端關閉
  - 證據：`docs/notifications.mdx`、`src/main/notifications`。已實作。
- **Activity 動態** — 側欄 Agents 項目是跨 worktree 的事件串（完成、被問問題、未讀、worktree 建立）。另有實驗性的 Activity Center 單一收件匣。證據：`docs/activity.mdx`。已實作／實驗性。
- **結構化 Chat UI（native chat）** — 對支援的 agent 提供對話式介面，不是終端畫面。內容有：
  - 附件、`/slash` skills、排隊追問、subagent 檢視、`/plan`、`/usage`
  - MCP Apps 內嵌在對話裡
  - 背景 compaction（Claude、Codex、Pi、OpenCode 2.3.1+）
  - 終端機與 Chat 之間可互切並保留 context（README 稱 "move a conversation between the two"）
  - 實作路徑：`src/main/native-chat`（transcript-reader、transcript-tail-reader、transcript-watch、agent-session-journal）與 `src/main/acp`（Agent Client Protocol，約 320 檔）
  - 文件：`docs/agents/native-chat.mdx`
  - 限制：WSL 與 SSH 工作階段仍用終端機版 Chat UI。
  - 已實作。
- **讀 agent transcript** — 會。`transcript-discovery`、`transcript-watching`、`transcript-find`。另有 Agent Session History 側欄：掃描各 CLI 留在磁碟的 session 檔，可搜尋、Resume，也能搜其他主機的已索引 transcript。證據：`docs/agents/session-history.mdx`、`src/main/ai-vault`。已實作。
- **多帳號 hot-swap** — Claude、Codex 等可加多個帳號，一鍵切換，不必重新登入。手機上也能切。證據：`docs/agents/codex-hot-swap.mdx`、`src/main/{claude,codex,cursor,grok}-accounts`。已實作。
- **Agent hibernation** — 閒置且 done、畫面上看不到的 agent 終端會被停掉，回來時自動 resume 同一 session。預設關閉，在 Experimental。證據：`docs/agents/hibernation.mdx`。實驗性。
- **Claude Agent Teams** — 預設停用，啟用後用 `orca claude-teams` 啟動，每個 teammate 有原生窗格。證據：`supported.mdx`。實驗性。
- **Agent 更新提示** — 偵測 agent CLI 版本更新（`src/main/agent-cli-update`、`managed-agent-cli`）。僅確認目錄存在。

## 3. 終端機

- **元件** — xterm.js 6.x（beta），加 WebGL、ligatures、image（Kitty 與 inline 圖片）、search、serialize、unicode11、web-links addons。證據：`package.json`、`docs/terminal.mdx`。已實作。
- **分頁與分割窗格** — 分頁分組、拖到窗格邊緣分割，可跨 worktree 排版。tab 可以是終端、編輯器、瀏覽器、diff、PR。多視窗（v1.4.310 起），tab 可「Move to New Window」。證據：`docs/model/tabs-panes-splits.mdx`、release notes v1.4.310。已實作。
- **Session 持久化** — Cmd-Q、自動更新重啟、App crash 時，背景 daemon 持有 PTY，下次啟動會 warm-reattach，agent 不中斷。
  - 還原內容：worktree、分頁與分割、scrollback（含關閉期間的輸出）、焦點分頁、各窗格最後 cwd。
  - host 重開機、OS 更新、daemon crash 時，agent 行程就沒了，但版面與最後 scrollback 仍會還原。
  - 「Quit Completely」會殺掉全部 session。
  - 證據：`docs/model/session-restore.mdx`、`src/main/daemon`、`native/orca-terminal-host`。已實作。
- **Daemon 安全機制** — `src/main/daemon/AGENTS.md` 記載 socket endpoint 擁有權協定：用 `link` 加 `rename` 做 liveness 證明，並說明踩過的坑。這是工程成熟度的訊號。已實作。
- **Scrollback 搜尋** — Cmd-F，支援大小寫、regex、比對導覽。已實作。
- **連結偵測** — web-links addon，v1.4.316 新增停留預覽。我沒細看檔案路徑連結。已實作（預覽）。
- **終端機相關** — 都已實作：
  - Ghostty／Warp 主題匯入（`src/main/ghostty`、`warp-themes`）
  - Kitty keyboard protocol、inline 圖片
  - OSC 52 剪貼簿（預設允許，可關）
  - 遠端 predictive local echo（預設 Off，可選 Auto／Always）
  - Quick Commands（可存終端指令或 agent prompt，與手機同步）
  - 拖放檔案到終端會貼路徑
  - 終端／PTY 資源管理員，可 End 個別終端
  - 聽寫（Dictation）：按快捷鍵說話，文字輸入 agent prompt

## 4. Worktree／repo／workspace 管理

- **建立與刪除 worktree** — 每個任務一個 `git worktree`。建立在背景進行，有進度列。「Branch from」可選 base ref、其他分支、commit SHA、遠端分支。刪除會同時刪目錄與分支（需確認）。證據：`docs/model/worktrees.mdx`。已實作。
- **基底分支同步** — 本地 base 領先遠端時，建立時提供 Sync：先把多出的 commit 存到備份分支，再移到遠端 tip，可 Undo。已實作。
- **快速建立** — v1.4.314 稱新 workspace 最多快 22 倍、省約 95% 磁碟，限 macOS 與 Linux Btrfs／XFS。對應 `native/worktree-cow-clone`。已實作。
- **Setup script／設定檔** — repo 根的 `orca.yaml` 與 `.worktreeinclude`：
  - `scripts.setup` 與 `scripts.archive`、`setupAgentStartupPolicy`、`defaultTabs`、共享目錄、複製被 gitignore 的檔案
  - 證據：`docs/model/orca-yaml.mdx`、`docs/model/secrets-and-environment.mdx`、skills `orca-per-workspace-env`
  - 已實作。
- **封存** — 有 archive script 與 `src/main/archive`。另有 workspace cleanup、低磁碟通知與「pin 保留」對話框（v1.4.307）。已實作。
- **多 repo／Multi-Repo Project** — 把多個 repo 與純資料夾組成一個專案，建立 workspace 時產生 Task Folder，內含各 repo 同分支的 worktree。另有統一 Source Control 與 PR 彙總。v1.4.312 起可跨機器連結資料夾專案。證據：`docs/model/multi-repo-projects.mdx`、`src/main/project-groups`。已實作。
- **排序分組** — 側欄 Projects，有 Card style（精簡／PR 導向）、workspace 狀態與備註。專案分組在 `project-groups`。細節我沒深讀。已實作。
- **跳轉** — Quick Open（Cmd-P 檔案）、new-tab omnibox（搜 tab、檔案、URL、agent）、Jump Palette（跨 worktree 與 host）。證據：`docs/model/quick-open.mdx`。已實作。
- **agent 自填 worktree 狀態** — `orca worktree set --comment` 與 card status，供 agent 回報進度。證據：`docs/cli/worktree-checkpoints.mdx`。已實作。
- **Floating Workspace** — settings 有此段，我沒深讀內容。僅確認文件存在。

## 5. Git／diff／review／PR

- **內建 diff** — combined diff（staged、unstaged、untracked）、影像 diff（並排／swipe／onion-skin）、HTML 預覽、三方 merge conflict UI 與行內解衝突、顯示空白、收合未變動區、word wrap，可選比對基準（commit、分支、base ref）。證據：`docs/review/diff-viewer.mdx`，使用 `@pierre/diffs`。已實作。
- **stage／commit／push** — Source Control 面板。AI 產生 commit message。commit 失敗時有 Fix with AI，把 hook 輸出交給 agent。force-push-with-lease 是獨立動作，不自動做。另有 Git Graph。證據：`docs/review/commit-push.mdx`。已實作。
- **行內評論回饋 agent（Annotate AI Diff）** — 單行或多行評論，錨定 hunk，隨編輯追蹤。按 Send to agent 會組成一個批次 prompt，並讓你選要送給哪個 agent。證據：`docs/review/annotate-ai-diff.mdx`。已實作。
- **行級 AI／人類歸屬** — 記錄 agent 寫入的行範圍，diff gutter 標示，人工改動後會翻回人類。只存在本機，不進 git，也沒有帶出到 PR 的路徑。證據：`docs/review/attribution.mdx`。已實作。
- **建 PR 與 CI** — 推送後建立 PR／MR，可確認 base、標題、描述、draft。Create PR 會用 agent 產生標題與描述。可看 PR 狀態、checks，並把失敗的 checks 或 review 留言送給 agent。
  - 平台：GitHub（最深，含 Actions、issues、Projects）、GitLab（MR 與 issues）、Bitbucket Cloud、Azure DevOps、Gitea。
  - 證據：`docs/review/github.mdx`、`src/main/{github,gitlab,bitbucket,azure-devops,gitea}`。已實作。
  - GitLab 與 Gitea 的深度我只看到目錄與文件摘要。
- **Linear／Jira** — 任務列表、從 issue 建 workspace、CLI 讀寫（`orca linear …`）、due date（v1.4.312）。證據：`docs/review/linear.mdx`、`docs/review/jira.mdx`、`src/main/linear`、`src/main/jira`、skills `orca-linear`、`orca-jira`。已實作。
- **Stacked PR** — 文件提到，細節我沒查。

## 6. 檔案瀏覽與編輯器

- **檔案樹** — 右側面板，即時追蹤（`orca-sidecar` watcher）、git 狀態著色、sparse checkout 範圍、拖放上傳（含 SSH 會先上傳到遠端）、compact folders。證據：`docs/editing/file-explorer.mdx`。已實作。
- **編輯器** — Monaco。自動儲存（blur 與閒置）、磁碟變動偵測與衝突橫幅、format on save（自訂 formatter 指令，SSH 檔案尚不支援）、行尾處理、行內 git blame、TextMate grammar、monaco-vim。證據：`docs/editing/monaco.mdx`。已實作。
- **Markdown 編輯／預覽** — TipTap 所見即所得編輯，含表格與數學。證據：`docs/editing/markdown.mdx`、`package.json`。已實作。
- **內建預覽** — HTML（沙盒）、Mermaid、PDF、圖片、音訊、影片、可編輯 CSV／TSV、Jupyter notebook（含互動 Python）。證據：`docs/editing/viewers.mdx`、`src/main/notebook`。已實作。
- **搜尋** — Quick Open 檔名搜尋；資料夾搜尋與 ripgrep（`src/main/ripgrep`、`config/bundled-ripgrep-resources.cjs`）。已實作，細節未深讀。

## 7. 內建瀏覽器與預覽

- **每個 worktree 一個 Chromium 瀏覽器** — 有位址列、歷史、devtools（可 dock 或彈出）、找頁面文字、靜音。tab 隸屬 worktree。證據：`docs/browser/overview.mdx`、`src/main/browser`（約 870 檔）。已實作。
- **Design Mode** — 在頁面點選元素，把 HTML、computed CSS、selector、截圖送進 agent 對話。另有 Grab page element 與 Draw on screenshot。證據：`docs/browser/design-mode.mdx`。已實作。
- **瀏覽器 Profile 與 Cookie** — 多 profile 隔離、從 Chrome／Edge／Vivaldi 匯入 cookie、瀏覽器 identity 切換（Native／Cleaned UA）、USB passkey。證據：`docs/browser/profiles.mdx`。已實作。
- **密碼管理與延伸功能** — `src/main/browser-passwords`、Chrome Web Store 擴充功能（Experimental）。已實作／實驗性。
- **讓 agent 操作瀏覽器** — `orca browser …` CLI（`docs/cli/reference.mdx` 的 Built-in browser 一節）。agent 可自動化內建瀏覽器。已實作。
- **行動裝置模擬器** — iOS Simulator 與 Android emulator 可擺在 agent 旁，agent 能點擊、輸入、自我檢查。證據：README、skills `orca-emulator`、`orca-emulator-android`、`src/main/emulator`。已實作。
- **Computer Use** — `orca computer`：列出 App、讀 accessibility tree、點擊、輸入、截圖。需要輔助使用與螢幕錄製權限，用 `native/computer-use-*` 各平台原生 helper。flag 名稱可能再改。證據：`docs/cli/computer-use.mdx`。已實作（文件標為 command surface 尚可能變動）。

## 8. 多 agent 協作與編排

- **Orchestration（Run／Task／Dispatch／Message／Decision gate）** — 這是結構化的多 agent 層：
  - Run 是持久 namespace 加 coordinator 收件匣；Task 有 spec、依賴（DAG）與狀態；Dispatch 是任務在某終端上的一次嘗試。
  - 訊息類型有 status、dispatch、worker_done、escalation、question、heartbeat。
  - decision gate 會阻擋任務直到 coordinator 解決。
  - `orca orchestration worker-start --task … --worktree new-child --agent codex` 可替 worker 開新 worktree。可指定每個 worker 的 model 與 effort。
  - worker 可再啟動 helper，巢狀深度預設 4。
  - 終端中的 `task_...` ID 可點擊，會跳到被指派的終端（含遠端）。
  - 證據：`docs/cli/orchestration.mdx`、`src/main/runtime/orchestration/{coordinator,crew,mailbox,workers,db,federation}`、`src/cli/orchestration/*`、skill `orchestration`。已實作。
  - 但文件寫明：需在 Settings → Experimental 啟用；實驗性的 Orchestration 面板與開關「暫時不可用」；`orca orchestration run` 與 `coordinator-start` 不產生任何效果，只回傳復原提示。實際可用的是 run-create 加 worker-start 流程。標為實驗性。
- **agent 之間單向訊息** — `orca orchestration send --to <handle> --subject --body`，不需要 Run 或 Task。已實作。
- **Bots（Orca Bots）** — 命名的常駐 agent，有名稱、用途、memory、automations，住在某台電腦的資料夾裡。
  - 觸發來源：Slack、Linear、GitHub、Telegram、Feishu／Lark、iMessage、Discord、webhook、排程、Google（信件與行事曆規則）。
  - 記憶與人格是純 Markdown：`SOUL.md`、`MEMORY.md`。
  - 另有 24 個範本、群組聊天、資料夾分類、誰能問它（Who can ask）、四種權限模式。
  - bot 執行於使用者自己的 agent 訂閱。
  - 證據：`docs/bots/*`、`src/main/bots`（約 510 檔）、`src/main/{telegram,imessage,lark,google}`、`src/main/connector-cloud`、`cloud/apps/*`。已實作，且是目前最活躍的開發區。
- **Bot 連線路徑** — Slack、GitHub、Linear、webhook 透過 Orca Cloud 中轉。使用者電腦對外輪詢，不需開 port；雲端最多保留請求一天。Google 直接由本機呼叫，不經雲端。證據：`docs/bots/security.mdx`。已實作。
- **排程自動化** — `orca automations create`：cron、RRULE、weekdays 等預設；`--precheck`（shell 指令決定是否跳過）、`--workspace` 或 `--repo`、session 重用、額外 agent 參數。也有事件觸發（GitHub 觸發、Google 觸發、`src/shared/automation-*`）。證據：`docs/cli/automations.mdx`、`src/main/automations`。已實作。
- **任務看板** — Agent Dashboard（Needs You／Working／Done 的 kanban）已「不再提供給新使用者」，只對原本開過的人顯示。證據：`docs/settings.mdx` Experimental。標為退場中。
- **批次派工** — 沒有專門的批次派工 UI。用 orchestration 加 CLI 腳本達成。
- **Threads view** — 實驗性，左側欄列出跨 workspace 的 agent 對話。證據：`session-history.mdx`、v1.4.316。實驗性。

## 9. 遠端與多主機

- **SSH 遠端** — 在遠端 Linux／macOS／Windows 跑 agent 與 `git worktree`，編輯器與 diff 留在本機。Orca 首次連線會在 host 上設定自己的 managed server。另有 port forwarding、MFA、SFTP 下載、用 VS Code／Cursor／Zed 開遠端。證據：`docs/ssh.mdx`、`src/main/ssh`（約 200 檔）、`ssh2`。已實作。
- **遠端 daemon（Remote Orca Server）** — 一台電腦跑 Orca 桌面版或無頭 `orca serve`，另一台當 UI。server 持有 repo、worktree、終端、provider 帳號與 agent session。官方建議走 Tailscale 或 LAN。文件標為 beta。無頭 host 上用 `orca account add --agent claude`、`orca skills install` 管理。證據：`docs/remote-servers.mdx`、`src/main/{orcad,managed-server,server}`。已實作（beta）。
- **Cloud VM／per-workspace 環境** — 每個 worktree 可由 repo 內的 recipe（`orca.yaml` 加生命週期腳本）啟動自己的雲端沙盒、VM 或本機 Docker，並有 suspend、resume、destroy。連線方式有兩種：recipe 啟動 `orca serve` 並回傳配對 URL，或回傳 SSH 連線資訊。文件列的 provider 有 Vercel Sandbox、Fly、Modal、SSH、Docker。BYO 雲端帳號，Orca 不賣主機。證據：`docs/ways-to-run.mdx`、`src/main/{ephemeral-vm,environment-providers}`、plugin 的 `vmRecipes`。實驗性。
- **手機 App** — iOS／Android（beta）。
  - 看各電腦的 agent 狀態與 worktree，開 Chat UI 或原始終端、讀 scrollback、傳終端輸入、回覆 agent。
  - 附照片或檔案、語音聽寫（手機端離線或回退到電腦）。
  - 瀏覽檔案樹與編輯、看 source control、切換 agent 帳號與看用量、在 workspace 跑 Quick Commands。
  - 新建 workspace 與新增專案。
  - 證據：`docs/mobile.mdx`、`mobile/`、`src/main/runtime/mobile-desktop-relay`。已實作。
  - 手機 JS 與 UI 資產可由已配對的桌面經授權連線下發，並以 manifest hash 驗證。
- **配對與驗證** — 桌面產生配對碼（桌面 UI 的 offer，手機 10 分鐘、runtime client 1 小時過期），手機貼上或走 deep link。配對後得到每支手機的 device token，授權持續到手動撤銷。連線路徑：
  - LAN 或 Tailscale 直連（預設埠 6768）
  - Orca Relay 雲端中繼（需登入，行動網路也可用）
  - 撤銷需在 host 側做。
  - 證據：`docs/mobile.mdx`、`src/main/runtime/mobile-cloud-relay/{pairing,authentication,session-lifecycle}`、`cloud/apps/relay*`、`cloud/security`。已實作。
  - 文件明確說：已配對手機可讀檔、送終端輸入、控制 agent，不是唯讀或 per-repo 沙盒。
  - 我沒有核實 relay 是否為端對端加密。程式裡有 relay 驗證相關檔案，但我沒讀密碼學細節。
- **跨機器工作** — 一個 UI 能同時列多台 host 的 worktree、跨機 session 搜尋、per-machine 通知過濾、跨機器資料夾專案。已實作。

## 10. CLI／API／MCP／hook／plugin／skill

- **`orca` CLI** — 隨桌面版附帶，可在設定中註冊到 PATH（Linux 上叫 `orca-ide`）。涵蓋：runtime、repos、worktrees（含 cleanup）、ports、terminals、已安裝 agent 的啟動、bots、chats、files、內建瀏覽器、desktop computer use、mobile emulator、Linear、skills、account、artifacts、automations、environments、hooks、session search。
  - 可被 agent 自己呼叫：README 寫 "Anything you can do in Orca, your agents can do too"。
  - 證據：`docs/cli/reference.mdx`、`src/cli/*`。已實作。
- **Skills** — 內建技能包：`orca-cli`、`orchestration`、`orca-computer-use`、`orca-emulator`、`orca-linear`、`orca-jira`、`orca-per-workspace-env`、`orca-plugin-authoring`。用 `npx skills add` 或 `orca skills install` 安裝，stub 會用 `orca skills get` 取得與版本匹配的完整指南。證據：`skills/`、`docs/cli/skills.mdx`、`src/main/skills`。已實作。
- **MCP** — 在 Settings → MCP servers 加一次，同一台 host 上所有 agent 共用，並由 Orca 處理一次登入。每台 host 各有自己的清單，可「Copy from」其他 host。CLI 有 `orca mcp list|connect|exec`，附 stdio bridge。證據：`docs/agents/mcp-servers.mdx`、`src/cli/mcp/`、`src/main/mcp-servers`。已實作。
- **Orca 自己是否提供 MCP server** — `src/cli/mcp` 看起來是橋接或管理已設定的 MCP，我沒確認 Orca 自己有沒有以 MCP 暴露 worktree 操作。見最後一節。
- **Plugin 系統** — manifest（`docs/reference/plugin-manifest.md`）有 `execution` 等級：`data`（主題、語法、翻譯）、`declarative`、`sandboxed-ui`、`trusted-worker`。可貢獻 panels、commands、events、hooks（before／after）、languagePacks、keybindings、vmRecipes、themes、terminalThemes。附 plugin 目錄、marketplace、Git 或本機安裝、權限審閱、回滾；企業可集中管理 catalog。範例在 `examples/plugins/`。證據：`docs/plugins/*`、`docs/reference/plugin-*.md`、`src/main/plugins`。已實作（v1.4.312 才有 marketplace 檢視）。
- **Agent hook／記憶檔** — 讀取各 repo 的 `.claude/` 與 `.codex/` 設定與 hook；CLAUDE.md 與 AGENTS.md 不動，只在檔案總管提供編輯。worktree setup hook 可設在 Settings → Repository → Hooks。已實作。
- **Bot 的 Composio 工具** — `src/main/composio`。僅確認目錄存在。

## 11. 設定與外觀

- **主題** — 內建深淺色，終端主題可匯入 Ghostty、Warp，另可由 plugin 貢獻 App 主題與終端 ANSI 調色盤（目錄有 Orca Midnight、Nord、OLED 等）。已實作。
- **快捷鍵** — Settings → Shortcuts，自訂放在 `~/.orca/keybindings.json`。已實作。
- **語系** — en、de、es、fr、ja、ko、pt、ru、tr、zh、zh-Hant（`src/renderer/src/i18n/locales`）。另可透過 plugin 的 languagePacks 加語言。已實作。
- **設定同步** — 沒有「雲端同步個人設定」的功能。我找到的是 Remote Orca Server 上各 host 各自的設定，加 `configuration-import`（從別的終端匯入）。「找不到」。
- **多帳號切換** — 見第 2 類 hot-swap。另有 orca-profiles（`src/main/orca-profiles`）。已實作。
- **其他** — 應用程式視窗與 tray（Linux 關閉時最小化到 tray）、macOS menu bar、Keep the screen on、狀態列可隱藏項目、Floating Workspace、App rail（v1.4.312 新增，待使用者決定留不留）。已實作。
- **企業設定** — MDM 管理設定：macOS plist、Windows 登錄檔 Policies、Linux 檔案，涵蓋 Desktop、orcad、CLI。證據：`docs/managed-configuration.mdx`。已實作。

## 12. 用量與資源

- **用量與 rate limit 追蹤** — 狀態列顯示目前用量、5 小時／每日／每週重置倒數、超過 80% 警示、供應商點數餘額（Claude usage credits、OpenCode Zen、Codex credits、DeepSeek 預付額度）。涵蓋 Claude、Codex、Muse、Gemini、Antigravity、OpenCode／Go、Kimi、MiniMax、Grok、Cursor、DeepSeek、Copilot、ZCode、GLM Coding Plan。
  - 來源依供應商不同：呼叫供應商 API、讀本機狀態、cookie、或 `agy -p /usage`。
  - Claude 輪詢 `api.anthropic.com/api/oauth/usage`，可關，關閉後改讀 Claude Code 的 status-line 資料。
  - 證據：`docs/agents/usage-tracking.mdx`、`src/main/{claude-usage,codex-usage,rate-limits,opencode-usage,muse-usage}`。已實作。
- **花費估算** — API-key 登入可顯示今日估計花費（v1.4.308）。已實作。
- **使用上限時換帳號** — Claude／Codex 對話遇上限時，可從 limit card 切換帳號並選擇是否自動繼續。已實作。
- **主機負載控制** — 沒找到排程或限流式的負載控制。我只找到資源管理員（終端與 PTY 清單）、低磁碟通知、hibernation、效能預算與 ratchet（`config/*-baseline.txt`、`docs/readme/fleet-perf-gate.md`）。「找不到」類似 Purdex 的主機負載閘門。

## 13. 安全性

- **權限** — 預設對各 agent 帶 permission-bypass 旗標。官方文件警告 worktree 只是隔離 checkout，不是安全沙盒。可在 Settings → Agents → Agent Permissions 切 Manual。Bot 與 chat 有四種權限模式：Ask for approval、Accept edits、Approve for me、Full access。已實作。
- **驗證** — 手機用配對碼加 device token，host 端可撤銷。Remote server 建議走私有網路。bot 的 Slack／GitHub／Linear 走 Orca 帳號登入與 Orca Cloud。證據：`docs/mobile.mdx`、`docs/bots/security.mdx`。已實作。
- **Bot 存取控管** — 「Who can ask」設定，並與提示注入有專文討論。已實作。
- **憑證存放** — `src/main/{macos-keychain,linux-secret-service,windows-dpapi,credentials}`。已實作。
- **Telemetry** — 有，是封裝版桌面端的 PostHog。內容是版本、OS、CPU、隨機安裝與 session ID、功能使用、agent 種類與 token 用量摘要、plugin 安裝。官方宣稱不含 prompt、agent 回應、終端輸出、repo 名、分支名、路徑、commit 訊息。可用 `DO_NOT_TRACK=1`、`ORCA_TELEMETRY_DISABLED=1` 或 Settings → Privacy 關閉。證據：`docs/telemetry.mdx`、`posthog-node`。已實作。
  - 預設是否開啟：文件稱「opt-out」，我沒在程式中找到明確的預設值。
- **崩潰回報／診斷** — `src/main/crash-reporting`、`diagnostics`、`hang-watchdog`。僅確認目錄存在。
- **供應鏈與工程紀律** — 依賴安全審計、cargo-deny、reliability gates、大量 ratchet 與 baseline 檔，另有 SECURITY.md。證據：`config/`、`.github/SECURITY.md`。已實作。

## 14. 其他值得一提

- **AI Vault** — `src/main/ai-vault*`。索引各 agent 的本機對話與 prompt，供標題、搜尋與 session history 使用。Claude 與 Codex 分頁標題可顯示對話名稱。已實作。
- **Artifacts** — `orca artifacts`、`src/main/artifacts`、Settings 有 Artifacts 一節。我沒讀細節。僅確認文件與目錄存在。
- **MCP Apps 內嵌** — Claude 或 Codex 工具帶的小 App（例如 Excalidraw）可在對話內操作。已實作（v1.4.307）。
- **Dictation／語音** — 桌面與手機都有，可在桌面、手機、web client 同時使用。`src/main/speech`、`native` 內有 transcribe-cpp 打包設定。已實作。
- **跨平台原生整合** — Dock／tray badge、Windows 通知、Linux Wayland 剪貼簿、macOS 輔助功能權限與 menu bar。已實作。
- **從 Conductor 遷移** — `docs/migrate-from-conductor.mdx`。已實作。
- **更新相關** — Bun AOT runtime 下載與回滾、macOS 更新需求檢查。已實作。
- **README 的「Orca Bots」佔據主要賣點** — 近期 release 大半在做 bot、手機、Chat UI、遠端。核心 IDE 功能反而不是近期焦點。

---

## 我沒查到或不確定的

1. **Orca 是否自己以 MCP server 暴露操作**。`src/cli/mcp` 看起來是橋接已設定的 MCP 給 agent，我沒讀實作確認。
2. **手機與 Orca Relay 是否端對端加密**。有 pairing／authentication 目錄與 `cloud/security`，但我沒讀密碼學細節，所以不能說是或否。
3. **Orchestration 的實際可用度**。文件說相關面板暫時不可用，部分指令不執行效果。要對比 lead／worker 時，請以「CLI 層可用、UI 層未啟用」為準。
4. **多數功能我只確認到「文件加目錄存在」，沒逐檔讀實作**。特別是 bots、connector-cloud、ephemeral-vm、plugins、GitLab／Gitea／Azure DevOps／Bitbucket 的深度。
5. **telemetry 預設值**：文件講 opt-out，我沒在程式中找到預設值。
6. **Stacked PR、Floating Workspace、Artifacts 的具體行為**，只在文件標題或摘要層看到，沒細讀。
7. **各 agent 的 OSC 7501 支援**會隨 CLI 版本變動。README 矩陣的驗證日期是 2026-11-17，現況可能已不同。
8. **star 198,788 這個數字很大**，來自 `gh repo view` 回傳值。我沒另外核對是否合理，引用時請自行判斷。
9. **找不到的項目**：設定雲端同步、主機負載閘門、專門的批次派工 UI、靠畫面文字解析 agent 狀態。
10. **tmux 依賴**：沒有。我是用 grep 確認 `src` 內只有周邊提及，不是讀完所有檔案。

我沒有執行 repo 內的任何腳本，也沒安裝或建置。clone 目錄保留在上面那個路徑，之後要追哪一項我可以直接去讀對應原始碼。
