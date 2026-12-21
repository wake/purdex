# orca 與 Purdex：功能對比、能否取代、終端機 daemon 的輸入狀態

`orca@193a79ad（v1.4.316，2026-12-20）｜Purdex main@fded08d32（alpha.789）`

這份是 2026-12-21 對話裡前三個問題的答案整理。兩邊各自的完整盤點在 `01-orca-feature-inventory.md` 與 `02-purdex-feature-inventory.md`。

## 1. 一句話結論

兩者重疊在「同時管多個 agent、結構化對話、手機遙控、遠端主機」，但重心不同。orca 是以 worktree 為中心的 IDE，強在 git／PR／diff、內建瀏覽器、支援的 agent 種類、常駐 bot 與發佈成熟度。Purdex 是以 tmux session 為中心的多主機控制台，強在跨主機的 agent 互傳訊息、lead／member 團隊、context 接力與壓縮控制、主機負載控制、設定同步。

**orca 不能直接取代 Purdex**：它補得上的是 Purdex 沒做的那一半，但使用者每天靠的那一半，orca 不是沒有，就是還在實驗階段。

## 2. 功能對比表

表中「沒找到」是搜尋不到，不等於確定沒有。orca 一側多數項目只確認到「文件有寫、對應原始碼目錄存在」。

### 2.1 定位與發佈

| 項目 | orca | Purdex |
|---|---|---|
| 桌面平台 | macOS、Windows（含 WSL）、Linux | 只有 macOS；daemon 另可跑在 Linux |
| 安裝與更新 | dmg／exe／AppImage／Homebrew，自動更新，已簽章公證 | 沒有公開安裝檔，靠 dev update；只有 ad-hoc 簽章 |
| 手機 | iOS＋Android（beta） | iOS（獨立 repo） |
| Web 版 | 有（配對後的 web client） | 已撤除 |
| 終端機底層 | 自帶 PTY daemon（Rust＋TS），不用 tmux | tmux |
| 授權與規模 | MIT；約 19.9 萬 star，幾乎每天發版 | MIT；自用 |

### 2.2 Agent 支援與狀態

| 項目 | orca | Purdex |
|---|---|---|
| 支援的 agent | 選單內建約 40 個，十多個深度整合 | Claude Code（最深）、Codex、OpenCode |
| 狀態來源 | hook＋OSC 7501（agent 自報狀態）＋transcript | hook＋行程偵測＋畫面變化探測＋Claude Code mod 的 socket 事件 |
| 狀態種類 | 11 種，含「無法驗證」「未確認」 | running／waiting／idle／error，另有 subagent、背景工作、壓縮中 |
| 預設權限 | 啟動時預設帶「略過權限」旗標，可改手動 | 不動 agent 的權限模式 |
| 結構化對話 | Chat UI，支援多家 agent | deck，只有 Claude Code 與 Nexen worker |
| 多帳號切換 | 有，碰到上限可換帳號續跑 | 沒有 |
| 回合摘要與 recap | 沒找到 | 有 |
| 閒置休眠 | 有（實驗性） | 沒有 |
| 通知 | 系統通知、自訂音效、Dock 徽章、手機推播 | macOS 通知、APNs、App 內 toast；人不在才推 |

### 2.3 終端機

| 項目 | orca | Purdex |
|---|---|---|
| 分頁、分割、多視窗 | 有 | 有，分頁與 workspace 可拆成新視窗再併回 |
| App 關閉後行程存活 | 有，由 daemon 持有 | 有，由 tmux 持有 |
| 主機重開機後 | agent 行程消失；版面與 scrollback 還原 | 分頁標成已終止，可一鍵重建並 resume agent；不含 scrollback |
| 終端機內搜尋 | 有（含 regex） | 沒有 |
| 連結偵測 | 網址，含停留預覽 | 網址與檔案路徑，可用內建編輯器或瀏覽器開 |
| 拖放檔案 | 貼上路徑；SSH 時先上傳 | 上傳到遠端主機；deck 支援附件 |
| 輸入預測（遠端延遲時） | 有（預設關） | 沒有 |
| 語音聽寫 | 有（桌面與手機） | 沒有 |

### 2.4 Worktree、Git、PR

| 項目 | orca | Purdex |
|---|---|---|
| 建立與刪除 worktree | 核心功能：選 base、背景建立、CoW 快速複製 | 沒有介面 |
| repo 設定檔 | `orca.yaml`：setup／archive script、預設分頁 | 沒有；有每台主機的 projects、commands、resume 範本 |
| 多 repo 專案 | 有 | 沒有；workspace 是不綁 repo 的容器 |
| diff 檢視 | 完整：staged／unstaged、影像 diff、三方合併 | 只有 agent 編輯步驟的 diff 與編輯器並排 diff |
| stage／commit／push | 有 | 沒有 |
| 行內評論送回 agent | 有 | 沒有 |
| PR 與 CI 狀態 | GitHub（最深）、GitLab、Bitbucket、Azure DevOps、Gitea | 沒有 |
| issue 追蹤 | Linear、Jira | 沒有 |

### 2.5 檔案、編輯器、瀏覽器

| 項目 | orca | Purdex |
|---|---|---|
| 檔案樹 | 有，含 git 狀態著色 | 只有 App 內的筆記區有樹；遠端主機檔案沒有樹 |
| 編輯器 | Monaco（vim、blame、存檔時格式化）＋TipTap | Monaco＋TipTap，定位是快速編輯 |
| 預覽 | HTML、Mermaid、PDF、圖片、影音、CSV、Jupyter | 圖片、PDF |
| 檔案備份與快照歷史 | 沒找到 | 有 |
| 內建瀏覽器 | 每個 worktree 一個，含 devtools、profile、cookie 匯入 | 有瀏覽器 pane 與迷你視窗，功能較少 |
| 點選頁面元素送給 agent | 有 | 沒有 |
| agent 操作瀏覽器、模擬器、桌面 | 三者都有 | 都沒有 |

### 2.6 多 agent 協作

| 項目 | orca | Purdex |
|---|---|---|
| agent 互傳訊息 | 有，屬實驗性編排功能的一部分 | `pdx msg`：跨 session、跨主機，有穩定地址與別名 |
| 分工模型 | Run／Task（可設依賴）／Dispatch／decision gate；CLI 可用，面板暫時下架 | lead／member／team：申請核准、跨主機 spawn、收編、回報、任務 |
| 替 worker 開 worktree | 有 | 沒有 |
| context 管理 | 打開各家 agent 原生的預先壓縮、閒置壓縮、手動交接 | 接力、壓縮門檻控制、壓縮後補注入 recap |
| 提問與權限 | 手機可回覆 agent | 同時出現在終端機、Mac、手機，先答者勝；無人值守有決策日誌 |
| 常駐 bot | 有：Slack、Linear、GitHub、Telegram、Discord、webhook 觸發 | 沒有 |
| 排程自動化 | 有（cron、事件觸發、前置檢查） | 沒有 |
| headless 執行 | 由 bot 與自動化驅動 | Nexen worker，可與終端機互相交接 |
| 姓名池與 persona | 只有 bot 有人格與記憶檔 | 有，每個 session 配名 |

### 2.7 遠端、手機、對外介面

| 項目 | orca | Purdex |
|---|---|---|
| 遠端方式 | SSH（自動在遠端裝 server）、Remote Server（beta）、雲端 VM（實驗） | 每台主機跑 daemon，App 同時連多台 |
| 沒裝 daemon 的機器 | SSH 就能用 | 只能探測負載 |
| 不同網段 | 有官方雲端中繼（需登入） | 不做雲端，只走 Tailnet |
| 手機功能 | 狀態、Chat、終端機、檔案編輯、source control、建 workspace | 對話與送訊、停止、提問與權限卡、推播、已讀同步 |
| CLI | `orca`：幾乎涵蓋全部功能 | `pdx`：團隊、訊息、任務、接力、負載、測試 |
| MCP | 設定一次，全主機 agent 共用 | 沒有 |
| plugin 系統 | 有，四級權限與 marketplace | 沒有 |

### 2.8 設定、用量、安全

| 項目 | orca | Purdex |
|---|---|---|
| 語系 | 11 種 | 英文、繁中，有語系編輯器 |
| 快捷鍵自訂 | 有 | 沒找到自訂介面 |
| 設定同步 | 沒找到 | 有，含兩邊都改過時的鎖定 |
| 額度顯示 | 十多家供應商的用量、重置倒數、點數 | Claude Code 的 context、5 小時、7 天 |
| 主機負載控制 | 沒找到；只有資源管理員與低磁碟通知 | 有：wwd 佇列與名額、`pdx test`／`jobs`、警報、守門員 |
| 遙測 | 有（PostHog，可關） | 沒有 |
| 雲端依賴 | bot 連接器與手機中繼經 Orca Cloud | 無 |

## 3. 能不能用 orca 取代 Purdex

不能直接取代。換過去會失去：

- **主機負載控制**：mlab 16 GB 同時跑多條線，靠 wwd 排隊與守門員。orca 沒有對應的東西。
- **團隊分工**：lead／member、`pdx spawn`、`pdx report`、任務，加上整套開發流程都建在 pdx 上。orca 的編排功能是實驗性的，面板暫時下架、部分指令沒有作用。
- **長時 session 的控制**：接力、壓縮門檻、壓縮後補注入 recap（細節見 `24-background-compaction.md`）。
- **提問分流**：同一個提問同時出現在終端機、Mac、手機，先答者勝，無人值守還有決策日誌。
- **既有的串接**：Nexen 的 headless 執行、Aigora 頻道 agent、iOS App、設定同步。
- **tmux**：orca 用自己的終端機 daemon，文件裡沒有接手既有 tmux session 的做法。

另外兩點與使用者的習慣相反：orca 啟動 agent 時預設帶「略過權限」旗標，而且有遙測（都可關）。它是每天發版、約 49,000 個檔案的專案，沒辦法照自己的流程去改。

orca 真正贏的是 Purdex 完全沒有的功能：worktree 生命週期、完整 diff 與行內評論送回 agent、PR 與 CI、內建瀏覽器點選元素、多家 agent 的結構化對話、三個平台的簽章安裝檔。

沒驗證的事：兩者能不能在同一台並存（兩邊都會往 Claude Code 裝 hook；orca 終端機裡的 agent 不在 tmux，Purdex 看不看得到）。

## 4. orca 的 daemon 能不能像 tmux 一樣把輸入狀態留在 daemon 側

可以，設計上與 tmux 相同。

- **行程與 PTY 在 daemon 側**：`native/orca-terminal-host`（Rust）持有 PTY 與子行程。打進去的字已經寫進 PTY，停在 agent 輸入框的半句話存在 agent 行程裡。
- **畫面狀態也在 daemon 側**：每個 session 一個無畫面的 xterm（`src/main/daemon/emulation/headless-emulator.ts`）。
- **重新接上時送快照**：畫面內容、游標絕對位置、輸入模式（替代畫面、bracketed paste、滑鼠回報、按鍵協定）。見 `headless-emulator-snapshot.ts`、`terminal-mode-rehydrate-sequences.ts`。
- **比 tmux 多**：daemon 升級時 Rust 層繼續握著 PTY，新 daemon 接手，session 不中斷。

與 tmux 不同的地方：

- **daemon 這一層同時只有一個 client**（2026-12-21 更正，原先寫成可多個同時接）。`attachedClients` 雖然是陣列，但每次接上既有 session 都會先 `detachAllClients()`（`terminal-host/terminal-host-session-create.ts:68-70`）。多個視窗與手機共看，是上一層的 runtime 用自己的第二份無畫面模擬器扇出。
- **daemon 崩潰時 session 會死**：Rust 層發現控制者斷線後，60 秒沒有人接手就結束 PTY；為接回而留的 512 KiB 緩衝在正式程式裡沒有被用到。tmux 沒有這個問題。細節見 `10-terminal-daemon-vs-tmux.md` 4.7。

- CLI 只有讀畫面（`orca terminal read --screen`）與送字（`orca terminal send`），沒有像 `tmux attach` 的互動式接手。
- 尺寸規則：誰在操作就照誰的尺寸，手機離開後保留到桌面接手或還原（`remote-desktop-terminal-floor.ts`）。
- Chat UI 的草稿是介面上的輸入框，不經 PTY。
- 主機重開機一樣全沒。

能不能拿它取代 tmux 的完整評估在 `10-terminal-daemon-vs-tmux.md`。
