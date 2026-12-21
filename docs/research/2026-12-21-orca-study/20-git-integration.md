# orca 的 git 深度整合，與 Purdex 的實作／移植路徑

orca@193a79ad（v1.4.316，2026-12-20）｜Purdex main@fded08d32（alpha.789）

## 1. 結論

- **值得做，但只做「人審 agent 改動」那一條線，不做 IDE 式的 Source Control。** 最有價值的是：某個 agent 工作目錄的 git 變更檢視（staged／unstaged／untracked 合併）、行內評論、把評論整批送回該 agent 的 session。這三件事 Purdex 現在都沒有，而且評論送回 agent 的「最後一哩」（`POST /api/sessions/{code}/submit`）已經存在。
- **不要搬 orca 的 git 層程式碼。** `src/main/git` 約 4.1 萬行（不含測試），絕大部分是 WSL 路徑翻譯、Windows 長路徑、行程准入排程、快取失效戳記；它們綁在 orca 的 Electron 主行程與 runtime 模型上。可以抄的只有「組哪些 git 指令、怎麼解析輸出」的邏輯（約幾百行的量級），用 Go 重寫更合適，因為 git 必須在遠端主機的 daemon 上跑。
- **diff 呈現不要抄 `@pierre/diffs`。** 它在 orca 只用在聊天裡的「agent 編輯卡片」（等於 Purdex 的 `ToolDiffView`），orca 的審查用 diff 其實是 Monaco。Purdex 已有 Monaco（`editor/DiffView.tsx`）與自己的 `ToolDiffView`，兩者足夠。
- **評論的送出機制可以照抄，錨定機制要簡化。** orca 的評論存「檔案＋行號範圍」，用「共同前後綴」做最簡單的編輯後位移；格式化成 prompt 只是純文字（`File:` `Line:` `User comment:`）。Purdex 先做這個，不要做 orca 那一堆 diffIdentity 追蹤。
- **PR／CI 先做 GitHub（`gh`），第二期才做 Gitea。** 憑證全部留在 daemon 那台主機：`gh`、`tea` 自己管 token，SPA 永遠不碰 token。orca 的 Gitea 只有「找分支的 PR、建 PR、一個彙總狀態」，沒有逐項 check，這個深度對 Purdex 夠用。
- **worktree：先做「看得到既有的」，不做「建立介面」。** agent 自己用工具建 worktree（`.claude/worktrees/`），orca 也把 Claude Code 的 worktree 當成「Non-Orca worktrees」只列出來讓你選擇顯示。CoW 快速複製（`native/worktree-cow-clone`，1454 行 C）不值得，除非 Purdex 自己要大量建 worktree。
- 工作量級距：變更清單＋diff 檢視＋評論送回 agent，M～L（三到四個 PR）；GitHub PR／checks，M；Gitea，S～M；worktree 清單，S；建立 worktree 與 CoW，不建議。

## 2. orca 的功能面

以下依文件（`docs/site/content/docs/review/*.mdx`、`model/*.mdx`）加上程式碼核對；文件宣稱但我沒在程式找到對應實作的，會註明。

### 2.1 Source Control 面板

- **變更清單**：分 staged／unstaged／untracked（型別在 `src/shared/git/status/git-status-types.ts`，`GitStagingArea = 'staged'|'unstaged'|'untracked'`），可切換樹狀或清單；每列可 stage、unstage、discard；右鍵可複製路徑。清單超過上限會截斷，但「Stage all」由 host 重新解析全部路徑，不受截斷影響。
- **衝突狀態**：型別明列 7 種衝突（both_modified、both_added、added_by_us…），並區分 merge／rebase／cherry-pick／revert 進行中，行上顯示該操作與下一步（Continue、Retry、Abort 需點兩次確認）。
- **Commit**：訊息輸入、`Cmd-Enter` 送出、amend 要明確選（已 push 的不會預設 amend）。pre-commit hook 照跑，失敗輸出直接顯示在面板。
- **主按鈕隨狀態變**：有未 stage 的是 Stage Files，接著 Commit，再來 Push／Pull／Sync，依分支相對 upstream 的位置決定。
- **Push**：預設推 `origin` 並設 upstream；落後時不會自動 force。改寫歷史後另外出現獨立動作「Force push with lease」，標籤顯示要取代的 commit 數與 upstream 名稱，用 `--force-with-lease`，永遠不當成 Push 失敗的退路。
- **分支內容列**：顯示 `branch → base`、建 PR 或既有 PR 連結、對 merge-base 的總增刪行數 chip（滑過顯示 Source／Tests／Generated 分項，純路徑啟發式）。
- **AI 動作（action recipes）**：十種，分文字產生與「啟動 agent」兩類。文字類：commitMessage、pullRequest、branchName（另有 conversationName、dictationCleanup 屬全域）；啟動類：fixCommitFailure、fixPushFailure、fixChecks、resolveConflicts、resolveComments（`src/shared/source-control/ai/recipes/source-control-ai-actions.ts`）。每種可選 agent、模型、effort、參數、prompt 模板，全域或單一 repo 覆寫。模板變數有 `{stagedFiles}`、`{stagedPatch}`、`{linkedIssue}`、`{commitSummary}`、`{patch}` 等。
- **Commit 失敗交給 agent**：「Fix with AI」會在該 worktree 啟動預設 agent，餵 hook 輸出、嘗試過的訊息、staged 檔清單；prompt 明講不准略過 hook、不准 commit／push／開 PR。
- **Git Graph**：分頁式視圖，瀏覽本地與遠端分支、tag、commit、各 commit 的變更檔；commit 可 checkout、cherry-pick、revert（`src/renderer/src/components/editor/git-graph/`）。
- **多 repo**：Multi-Repo Project 會建「Task Folder」，每個選定 repo 一個同分支 worktree，Source Control 合併成一個面板，PR 也彙總。

### 2.2 Diff 檢視

- **合併檢視**：同一個 worktree 的 staged＋unstaged＋untracked 一次看（combined diff），可顯示檔案樹並記住寬度。
- **比對基準**：預設對「start-from ref」，可從工具列改成任一 commit、分支或 base ref。另有 `Committed` 範圍：與選定 base 的共同祖先之後的變更，只在 base 上發生的變更不算。
- **內容型別**：文字（Monaco 並排）、圖片（並排、滑動、洋蔥皮三模式）、PDF 預覽、HTML 預覽（在側邊開瀏覽器分割）、二進位、過大檔案（有「載入」提示與 fallback）、submodule 指標變更、LFS 指標。
- **選項**：行號、顯示空白字元、摺疊未變更區、自動換行、`F7`／`Shift+F7` 跳下一個／上一個變更。
- **三方合併與行內解衝突**：有獨立的 conflict review 介面（`editor/conflict-review/`）。
- **逐行 AI／人類歸屬（attribution）**：文件說有（`review/attribution.mdx`，說明 agent 寫入時記錄範圍、在 gutter 標記）。**我在程式碼裡搜不到對應實作**（搜 attribution、line provenance 只有不相關的帳號與 PTY 命中），文件自己也寫「只存在 orca 本地、不進 git」。當作未驗證的宣稱，不納入評估。

### 2.3 行內評論送回 agent（Annotate AI Diff）

- 游標移到行首出現 `+`，可拖曳或 Shift 選多行（限同一 hunk），按 `c` 也行；markdown 輸入，Enter 存。
- 評論資料型別 `DiffComment`（`src/shared/file-review/diff-comment-types.ts`）：`filePath`、`startLine?`、`lineNumber`、`body`、`scope`（unstaged／staged／branch）、`oldPath`、`diffIdentity`、`sentAt`、`side: 'modified'`（註解寫「保留給未來的原版側評論，v1 一律 modified」）。**只能評論修改後那一側**。
- 持久化在 `WorktreeMeta`（orca-data.json），跟著 worktree 走。
- 「已送出」用 `sentAt` 標記，編輯會清除；下次按 Send 只帶未送出的。**Resolve** 只是收合。
- **送出**：按「Send to agent」→ 彈出「Send notes to」選單，列出此 worktree 內所有可接收的 agent（終端機裡的 agent 與 orca 原生聊天，disabled 的會附原因），也可從同一選單開新 agent。範圍可選「這個檔案」或「全部未送出」。
- **prompt 格式**（`src/shared/file-review/diff-comments-format.ts`，約 40 行，整份就是這樣）：每則評論三到四行：`File: <path>`、`Line: 12` 或 `Lines: 12-15`、`User comment: "<跳脫後內文>"`；markdown 來源另加 `Source: markdown` 與 `Excerpt:` 引用。多則以空行分隔。沒有前言、沒有任務指令。
- 「為何批次」：一次送完避免 agent 來回擺盪。

### 2.4 PR 與 CI

- **建立**：Source Control 的 hosted review 動作，確認 base、標題、描述、draft。可用 AI 產生標題與描述，空描述會被拒。已 push 的分支按 Create PR 會先跑生成。GitHub 還可「Stack this PR above #N」建 stack。
- **狀態與 checks**：GitHub 最深（Actions、逐項 check、失敗 job log、重跑、review 留言與 thread、reaction、auto-merge、merge queue、stack 地圖）。GitLab 有 MR、pipeline（含 bridge／child pipeline job 與 trace）。其餘三家較淺（見 4.4）。
- **送給 agent**：GitHub PR 有失敗 check 時「Fix broken checks」把失敗 check 名稱與連結交給 agent（`src/renderer/src/lib/source-control/checks/fix-checks-agent-launch.ts`）；另有 `resolveComments` 動作對應 review 留言。注意這兩個走的是「啟動新 agent 分頁」而不是插話給已在跑的 agent。
- **平台深度**：見 4.4 的表。
- **Linear／Jira**：用來連結 issue 到 worktree、由 issue 建 worktree（分支名沿用 Linear 提供的名稱）。Linear 在 `src/main/linear`（7 個子目錄），Jira `src/main/jira` 約 5.5k 行，其中一大塊是 ADF（Atlassian 文件格式）與 markdown 互轉。與「人審 agent 改動」無直接關係，列為不做。

### 2.5 Worktree 生命週期

- 每個任務一個 git worktree；每 repo 有 base ref（通常 `origin/main`），每 worktree 有 start-from ref。
- **建立在背景進行**：送出 dialog 就關閉，`git fetch` 與 `git worktree add` 繼續跑，側欄有進度列。start-from 可選 base ref、其他本地分支、特定 SHA、遠端分支（會 fetch）。本地 base 比遠端多 commit 時可「Sync」（存到備份分支再移到遠端 tip，可 Undo）。
- **路徑與忽略檔**：三層補齊 gitignored 內容：每 repo 設定的 Shared Paths、`orca.yaml` 的 `worktree.sharedDirectories`（symlink）、`.worktreeinclude`（逐檔複製，只支援字面路徑，不支援 glob 與否定）。
- **`orca.yaml`**：`scripts.setup`（新 worktree 內執行）、`scripts.archive`（移除前執行）、`defaultTabs`、`environmentRecipes`、`worktree.sharedDirectories`；腳本是否執行由 Settings 的 setup run policy 與 command source policy 決定，不是 yaml 自己決定（文件明說這兩個不是 yaml 的 key）。環境變數 `$ORCA_WORKTREE_PATH`。
- **刪除**：移除目錄與分支，有確認；git 移除失敗時 workspace 留在清單，可重試或 Force Delete；批次刪除時有未合併 commit 的分支會被保留並提示「Review N Branches」。另有自動清理規則（預設關），與 `orca workspace cleanup` CLI。
- **既有 worktree**：自己用 `git worktree add` 建的，預設不顯示，側欄出現「hidden worktrees」卡，進 **Non-Orca worktrees** 選擇顯示；設定裡明列 **Claude Code worktrees** 與 GSD worktrees 為可辨識的來源。
- **CoW 快速複製**：`native/worktree-cow-clone/main.c`（1454 行 C，Apple `clonefile` 與 Linux `FICLONE`）。流程是先維護一個乾淨且鎖定的「template worktree」，建新 worktree 時用 `git worktree add --no-checkout --lock`，再把 template 整棵 clone 過去，寫 `.git` 檔，並行驗證每個 index 項目的檔案中繼資料，就地修補 index 的 stat 欄位並重算 checksum，原子取代 index。任何一步不合條件（index 格式、有初始化的 submodule、stat 驗證失敗）以 exit 12 退回一般 git checkout。這是為了大 repo 的建立速度。

## 3. orca 的介面面

- **位置**：右側欄的 Source Control 活動頁（`src/renderer/src/components/right-sidebar/source-control/`，進入點 `panel/SourceControl.tsx`）。Diff 與 Git Graph 是編輯器區域的分頁（`components/editor/diff/`、`editor/combined-diff/`、`editor/git-graph/`），PR 是另一個完整頁（`components/pull-request-page/`），checks 在右側欄的 `checks-panel`。
- **面板由上而下**：分支內容列（`panel/branch-context-row.tsx`，含行數 chip）→ 變更範圍列（`panel/change-scope-bar.tsx`：Uncommitted／Committed／對 base 等範圍）→ 檔案清單（`listing/uncommitted-sections.tsx`，分 Staged／Changes／Untracked 三區）→ 底部 commit 區（`commit/commit-area.tsx`，訊息輸入、主按鈕、Generate with AI）。主按鈕是 split button，狀態決定字樣。
- **狀態呈現**：衝突有專用徽章與狀態卡（`listing/conflict-status-cards.tsx`）；進行中的 rebase／merge 在分支列下有「operation row」；commit 失敗是一則帶輸出的通知，附 Fix with AI；push 前的 fork 目標有專用提示（`panel/fork-push-notice.tsx`）。
- **Diff 內**：每個檔案一個 section（`editor/diff/sections/DiffSectionItem.tsx`，標頭有增刪統計與開檔控制），底層是 Monaco `DiffEditor` 包裝（`editor/diff/monaco-view/DiffViewer.tsx`）。評論卡用 Monaco 的 view zone 嵌進 diff 行之間（`components/diff-comments/diff-comment-view-zone-entry.ts`、`diff-comment-zone-card.tsx`），草稿卡與已存卡不同元件；gutter 的 `+` 是疊加層（`diff-comment-add-button-overlay.ts`）。
- **評論送出**：diff 頂端「Send N notes」按鈕（`editor/review-note-delivery/SendNotesButton.tsx`），旁邊選單含 Copy 與 Clear；選單內列出 agent 目標，順序依該 worktree 的 agent 列順序（`review-notes-send-target-order.ts`）。側欄還有一個 notes shelf（`source-control/notes/notes-shelf.tsx`）彙整所有評論。
- **PR 頁**：分頁式（`pull-request-page/` 下有 checks、comments、conversation、files、reviewers）；checks 失敗列有 Fix 動作。
- **worktree 側欄**：依 project 分組，卡片可選簡約或偏 PR 樣式；有 Jump Palette 快速切換；篩選有 Sleeping、Default branch、Automation-created、Detached HEAD 等。

## 4. orca 的程式面

### 4.1 分層與行程邊界

- `src/main/git`：只做 git。`command-runner/` 是執行層（`git-exec-file.ts` 305 行，含 span 追蹤、WSL 路由、准入排程、optional-locks 處理）；`source-control/` 是讀寫（`status/`、`diffs/`、`mutations/`、`comparisons/`、`blame/`）；`worktrees/` 是建立、移除、移動、sparse checkout；`remotes/` 是 fetch／push／upstream。共用型別與純函式在 `src/shared/git`（status 解析、衝突分類、鎖、逾時等）。
- 讀取結果走快取與去重：`settledDiffCache` 以「輸入戳記」（HEAD、index、檔案 mtime、gitattributes、textconv 設定）判斷可否重用（`diffs/file-diff.ts`）；status 有共享租約（lease）避免重複讀。
- 渲染行程只透過 preload／IPC 或 `callRuntimeRpc` 呼叫。orca 另有 **Remote Orca Server**（`docs/.../remote-servers.mdx`）：伺服器那台持有 repo、worktree、終端機、agent，另一台只出 UI；所以它的 git 呼叫本來就是「在擁有 checkout 的那台跑」，這點與 Purdex 的模型一致，只是它的傳輸是自己的 runtime RPC（`src/main/runtime/rpc`）。

### 4.2 Status 與 Diff 的資料形狀

- status：`git status --porcelain` 的 NUL 分隔輸出，解析器很小（`status/porcelain-v1-records.ts`，約 25 行：切 `\0`、取 XY 與路徑、R／C 記錄多吃一個欄位）。其餘（`status-read.ts` 308 行）是行數統計、upstream 探測、鎖等待、截斷上限。
- **diff 不是 unified patch，而是兩邊的完整內容**：`GitDiffTextResult = { originalContent, modifiedContent, ... }`（`src/shared/git/diff/git-diff-compare-types.ts`），由 `getDiff(worktreePath, filePath, staged, compareAgainstHead)` 用 `git cat-file --batch` 池（`diffs/git-cat-file-batch-pool.ts`）讀 HEAD、index、工作樹的 blob，再交給 Monaco 自己算差異。二進位／圖片／過大檔回 `kind: 'binary'`，含 `tooLarge`、`mimeType`、`modifiedDeleted`。這個設計讓並排、行內評論、摺疊未變更都由 Monaco 處理，代價是整檔內容都過傳輸（有 10 MiB 讀取上限與傳輸預算）。

### 4.3 `@pierre/diffs` 負責什麼

- 套件版本 `@pierre/diffs 1.7.3`、`@pierre/highlights 0.7.0`（`package.json:273-274`）。使用處只有 `src/renderer/src/components/native-chat/tools/diffs/`（`NativeChatDiffCardBody.tsx` 等，共約 1430 行）與語法高亮設定（`lib/syntax-highlighting/pierre-highlights-core-entry.ts`、建置別名 `config/build-plugins/pierre-*.ts`）。
- 它做的事：給一個 `FileDiff`（`parseDiffOptions: { preferredDiffLib: '@pierre/patches' }`）就渲染成帶行號、hunk 分隔、字級強調的 unified 或並排 diff，包在 shadow DOM 裡，用 `--diffs-*` CSS 變數換色，用 worker pool 做 Shiki 高亮（`native-chat-diff-worker-pool.ts`）。
- orca 自己寫的：把 agent 的編輯步驟（`NativeChatEditFile`）轉成 diff 的轉換器（`native-chat-edit-file-diff.ts`，135 行）、worker pool 與預載、卡片外殼與整輪 diff 彙總（`NativeChatTurnDiffRollup.tsx`）、無障礙標註。
- **結論：它對應 Purdex 的 `ToolDiffView`／deck 步驟 diff，不是審查用的 diff。** 審查用 diff 在 orca 是 Monaco。這個套件的授權與商業條款我沒查（沒讀到），要採用前要先確認。

### 4.4 各平台的 PR／CI 深度與憑證

| 平台 | 程式量（不含測試） | 傳輸 | 憑證來源 | 範圍（依程式碼） |
|---|---|---|---|---|
| GitHub | `src/main/github` 約 3.3 萬行 | **`gh` CLI**（REST 與 GraphQL 都透過 `gh api`），`src/main/git/command-runner/hosted-cli/gh-exec-file.ts` 含重試、rate limit 斷路器、GHES host、綁定帳號、WSL 後援 | `gh` 自己的登入 | 最完整：PR、逐項 check 與 job log、重跑、review thread、issues、Projects、stack、merge queue、PR watch |
| GitLab | 約 5.8k 行 | `glab` CLI（`src/main/gitlab/work-items/*` 有引用）；細節沒深讀 | `glab` 登入、`GITLAB_HOST` | MR、pipeline（含 bridge／child）、issues |
| Bitbucket Cloud | 約 1.4k 行 | REST | 環境變數優先，其次 App 內加密憑證庫（Email＋API token 或 access token，`bitbucket/resolve-auth.ts`、`credential-store.ts`） | PR 查詢與建立、build status |
| Azure DevOps | 約 1.5k 行 | REST | 環境變數（`ORCA_AZURE_DEVOPS_TOKEN/PAT/ACCESS_TOKEN`，`azure-devops-api-request.ts:92`） | PR 查詢與建立、狀態歷史 |
| Gitea | 約 1.3k 行 | REST（`mainSessionFetch`，逾時 5 秒） | **環境變數 `ORCA_GITEA_TOKEN`**，API base URL 來自環境變數或設定，並檢查同主機才送 token（`gitea/auth-config.ts`） | 以分支找 PR（含 fork 分支）、建 PR、單一彙總 commit status（`pull-request-mappers.ts`：把多個 status 折成一個狀態，**沒有逐項 check**）、auth 狀態 |

- 抽象層是 `ForgeProvider`（`src/main/source-control/forge-provider.ts`）：`getReviewForBranch`、`getReviewByNumber`、`createReview?`，五家各一個實作，結果都映射到共用的 `HostedReviewInfo`（`forge-review-mappers.ts`）。這個介面很小，值得參考。
- 這一層另有大量快取、退避、重複查詢合併（`source-control/hosted-review-*.ts`）。

### 4.5 評論錨定的程式面

- 儲存：`DiffComment` 存行號，不存內容快照（markdown 評論才存 `selectedText`）。
- 追蹤編輯：`diff-comment-draft-remap.ts`（57 行）把一次更新視為「共同前綴與共同後綴之間的單一編輯」：行在前綴內不動、在後綴內平移，落在被改範圍中間就回傳 null 並夾到檔案行數內。註解明說這樣是為了「重複行不會吸引草稿」。這是**草稿**的位移；已存評論靠 `diffIdentity` 與 `unstagedDiffContentId`（內容識別）判斷是否仍對應同一份 diff，我沒逐行讀完這部分，不下結論。
- Monaco 專屬：整個 `components/diff-comments/`（約 3.5k 行含測試）建立在 Monaco 的 view zone、decoration、滑鼠事件上，搬到 Purdex 的 Monaco 沒問題，搬到非 Monaco 的 diff 元件不行。

### 4.6 Worktree 的程式面

- 建立：`worktrees/creation/`（約 60 個檔）。主要步驟：解析 base（`worktree-base-ref-probe.ts`）、刷新 base（`worktree-base-refresh.ts`）、`worktree-add.ts`、準備／最終化／丟棄的狀態機（`worktree-preparation-*.ts`，含「所有權標記」與 PID＋機器鎖，讓 prune 與當機復原不互相踩）、CoW 範本（`worktree-cow-*.ts`）、sparse checkout。
- 移除：`worktrees/removal/`（約 20 個檔）：預檢、有風險的本地檔（未追蹤的重要檔）偵測、已合併分支驗證、Windows 特例、submodule。
- `.worktreeinclude`：`content-paths/worktree-include-file.ts`；shared directories：`worktree-shared-directories.ts`。

### 4.7 測試

- 大量單元測試與「real-git」測試（`*-real-git.test.ts`，在暫存 repo 上跑真的 git），加上 performance 測試與 fixture。命名一致，值得 Purdex 的 Go 端借鏡：解析器用真 git 輸出驗證。

### 4.8 這份程式的規模提醒

- `src/main/git` 約 4.1 萬行、`src/main/github` 約 3.3 萬行，其餘平台各 1～6k。orca 把「git 與 gh 在各種環境（WSL、Windows、SSH、rate limit、並發）下不出錯」做成了主要工程，這就是它不可直接搬的原因。

## 5. Purdex 現況

- **git 讀取**：`internal/gitbranch/gitbranch.go` 只讀 `.git/HEAD` 顯示分支，刻意不 spawn git，並防範惡意 repo（大小、檔案型別、UTF-8 驗證）。
- **daemon 已有跑 git 的先例**：`internal/wwd/snapshot/worktree.go` 以暫存 index 對工作樹拍快照（含 untracked、排除 ignored），用 `internal/execstat`（行程統計）與 `internal/gitenv`（清掉 `GIT_*` 環境變數、防 `core.fsmonitor`／`core.sshCommand` 之類執行命令的設定）。**這是將來所有 git 呼叫該走的模式**；CLAUDE.md 還要求新增 `exec.Command` 時加跑 `./internal/execstat/`。
- **檔案存取**：`internal/module/fs`（`/api/fs/list|read|write|stat|mkdir|delete|rename|search`）是遠端檔案的唯一入口，SPA 編輯器透過 `spa/src/lib/fs-backend-daemon.ts` 使用。
- **Diff 元件有兩個**：
  - `spa/src/components/room/ToolDiffView.tsx`（188 行）：unified diff，列、行號、增刪統計、`foldPlan` 摺疊；資料是 agent 編輯步驟帶來的 hunk（`lib/nex/diff-lines.ts`、`lib/conversations/deck-format.ts` 的 `toActivityDiff`）；在 deck 的 `StepViews.tsx` 與 `PanelBody.tsx` 使用。
  - `spa/src/components/editor/DiffView.tsx`（24 行）：Monaco `DiffEditor` 唯讀並排，只有 `original`、`modified`、`language` 三個 props，被 `EditorPane.tsx` 用在編輯器檔案的比較。沒有評論、沒有 gutter 動作、主題寫死 `vs-dark`。
- **projects**：`spa/src/components/hosts/ProjectsSection.tsx` 與 `internal/module/hostconfig`（`KeyProjects`）管每台主機的專案路徑，並有路徑檢查（`checkpath.go`，`dir|not_dir|missing|error`）。這是「某台主機上的某個 repo」的現成登記。
- **送訊給 agent**：`POST /api/sessions/{code}/submit`（`internal/module/conversation/typed_submit.go`），請求含 `text`、`client_msg_id`、`expected_tmux_instance`；有統一的 `sanitizePrompt`（**開頭是 `/` 或 `!` 會被拒**）、最大長度、結尾反斜線補丁。這是「評論送回 agent」的現成出口。
- **worktree**：沒有 worktree 管理介面。deck 的 `session-line.ts` 以路徑正則 `/\.claude\/worktrees\/([^/]+)/` 從 cwd 認出 worktree 名稱用於顯示；`internal/wwd/clones` 是另一個概念（測試複本），不是 git worktree 管理。
- **PR／CI**：沒有。daemon 內沒有呼叫 `gh` 或 `tea`（搜尋 `"gh"`、`"tea"` 無結果）；兩個 CLI 在主機上都有（`/opt/homebrew/bin/`）。
- **已知限制**：`DiffView` 與 `ToolDiffView` 完全獨立，沒有共用資料型別；Monaco 的 diff 內容要整檔字串，對很大的檔沒有 orca 那種上限與降級處理（`fs/read` 的上限我沒查）。

## 6. 落差對照表

| 項目 | orca | Purdex | 落差 |
|---|---|---|---|
| 讀 git 狀態（status） | porcelain＋行數＋upstream＋衝突，有快取與租約 | 只讀 HEAD 分支名 | 完全缺；需 daemon 新增 git 讀取模組 |
| staged／unstaged／untracked 合併 diff | Monaco 並排，兩側完整內容經 `cat-file` 池取得 | 無（只有編輯器的檔案比較與 agent 步驟 diff） | 缺 diff 資料 API 與檢視 |
| stage／unstage／discard／commit／push | 有，含 amend、force-with-lease、衝突操作 | 無 | 缺，且人機分工下優先度低 |
| commit 訊息 AI 產生 | spawn agent CLI 無頭產生 | 無 | 缺；Purdex 的 commit 者是 agent，優先度低 |
| commit 失敗交給 agent | 啟動新 agent，帶 hook 輸出 | 無 | 缺；agent 自己 commit 時它自己看得到失敗 |
| Git Graph | 有 | 無 | 缺；非核心 |
| 行內評論 | Monaco view zone，單側，範圍限 hunk | 無 | 缺 |
| 評論送回 agent | 批次、可選目標、已送出標記 | 有 submit 出口，無 UI | 只缺前端與格式化 |
| 目標 agent 選擇 | 列出 worktree 內全部可接收的 agent | session 以 code 定址 | 簡單：目標＝該 diff 所屬的 session |
| PR 狀態／checks | 五家平台，GitHub 最深 | 無 | 缺 |
| 失敗 check 送 agent | 啟動新 agent | 無 | 缺；Purdex 可直接 submit 給原 session |
| 憑證 | `gh` 登入與環境變數／加密憑證庫 | 無 | daemon 側使用主機上的 `gh`／`tea`，不需新增 |
| worktree 列出既有 | 有（含 Claude Code 來源） | 只從 cwd 路徑認名字 | 缺清單與狀態 |
| worktree 建立／刪除 | 完整，含背景建立、進度、CoW | 無（agent 自己建） | 缺，但是否需要未定 |
| `orca.yaml` setup／archive | 有 | 無 | 缺；agent 工作流程下需求不明 |
| 多 repo 專案 | Task Folder | projects 為每台主機的路徑清單 | 概念不同，不對應 |
| 行歸屬（AI／人） | 文件有，程式找不到 | 無 | 不評估 |

## 7. 移植路徑

### (A) 直接搬 orca 的程式碼

- **耦合深度**：
  - git 層（`src/main/git`）綁 Node 的 `child_process` 包裝、WSL 路由、`withGitSpan` 追蹤、以及 orca 自己的 runtime 選項型別；且在 Purdex 裡它必須跑在遠端主機的 daemon（Go），搬 TypeScript 過去沒有執行環境。**不可行**。
  - `src/shared/git/*` 的純函式（porcelain 解析、衝突分類、`formatDiffComments` 之類）零相依，可以抄，但量很小，直接用 TS 或 Go 重寫更快。
  - `components/diff-comments/`（Monaco view zone 評論）與 `review-note-delivery/` 是最有價值的 UI，但都依賴 orca 的 zustand store（`useAppStore`、`diffNotesSendMenuOpenRequest`、worktree 擁有者與 agent 目標的整套型別），搬出來要改寫資料來源，實際接近重寫。
  - `@pierre/diffs`：可以單獨裝來取代 `ToolDiffView`，但沒有必要，見 4.3。
  - `native/worktree-cow-clone`：獨立的 C 程式、子命令介面乾淨（`probe`、`clone-tree`、`clone-worktree`，退出碼約定），**搬得動的最小單位是整個 C 檔**，由 daemon 以子行程呼叫。但它依賴一個「乾淨且鎖定的 template worktree」與 orca 的 template 註冊流程（`worktree-cow-template*.ts`），沒有這些周邊就只剩 `clone-tree`。
- **要動 Purdex**：若只搬純函式與 CoW 程式，動的是 SPA 的 lib 與 daemon 的行程呼叫。
- **新增相依**：授權為 MIT，需註記出處；C 工具要在發版時編譯進 daemon 安裝包（目前 daemon 是純 Go）。
- **工作量**：搬純函式 S；搬評論 UI 實際等同 L 的重寫；搬 git 層不可行。
- **風險**：搬進來的是 orca 的 Windows／WSL 複雜度與它的 store 假設，維護成本高於收益。

### (B) 照 orca 的做法，在 Purdex 架構內重寫（建議）

- **daemon（Go）**：
  - 新模組 `internal/module/git`（或掛在 fs 旁）：唯讀端點，所有路徑先經 hostconfig 的 projects 或 session cwd 驗證（沿用 `checkpath` 與 fs 模組的路徑限制），指令走 `gitenv.Clean`、`execstat`、逾時與輸出上限、`GIT_OPTIONAL_LOCKS=0`。端點：`status`（porcelain `-z`，沿用 orca 的 NUL 解析邏輯）、`diff`（兩側內容，語意同 orca 的 `GitDiffTextResult`，含 binary／tooLarge 旗標）、`compare`（對某個 base 的 `diff --name-status` 加 numstat）、`log`（簡版，給選基準用）、`worktrees`（`git worktree list --porcelain`）。
  - 寫入端點（stage、commit）**先不做**。
  - 變更通知：先用輪詢或在 agent 步驟完成時重抓，不做檔案監看。
- **SPA**：
  - 在 deck 右側面板（Purdex 已有把大 diff 送到右面板的慣例，`PanelBody.tsx`）加「變更」分頁：檔案清單＋Monaco 並排 diff；沿用並擴充 `editor/DiffView.tsx`（加 props：評論 decoration、gutter 動作、主題跟隨 App 主題）。
  - 評論：自己實作最小版（見第 8 節），資料存 SPA 端 per session 的 store；`formatDiffComments` 的輸出格式照抄。
  - 送出：呼叫既有 `/api/sessions/{code}/submit`。
- **Electron**：不需動（SPA 即 renderer）。
- **iOS**：原始碼不在這台主機，無法評估；若 iOS 要看 diff，daemon 的 diff API 是現成的來源，這點只能從 API 推斷，我沒查證手機端的需求。
- **新增相依**：無（Monaco 已有）。
- **工作量**：L。
- **風險**：整檔內容過網路在大檔上要設上限與降級；`submit` 會拒絕開頭為 `/` 或 `!` 的文字，評論 prompt 的開頭要避開；agent 忙碌時 submit 的行為（排隊或拒絕）要沿用現有規則，不要自創。

### (C) 不做，或只做一小部分

- 最小版：只加「列出此 session 專案的 worktrees」與「未提交變更的檔案清單與行數」兩個唯讀端點與一個清單；不做 diff 與評論。
- 工作量 S；風險是人仍然得開外部工具審 diff，核心痛點沒解。

### 建議與分期

建議走 (B)，且只做人審 agent 改動需要的部分。每期為一個 PR（≤ 800 行 diff 或 ≤ 20 檔）：

1. **P1 daemon 唯讀 git：status＋worktrees**。新模組、路徑驗證、`gitenv`／`execstat` 規範、真 git 的 Go 測試（仿 orca 的 real-git 測試）。
2. **P2 daemon diff 端點**：兩側內容、binary／tooLarge、對 HEAD 與對指定 base 的比較。
3. **P3 SPA 變更檢視**：deck 右面板的檔案清單＋Monaco diff（擴充 `DiffView`），不含評論。
4. **P4 行內評論＋送回 agent**：評論 store、gutter 動作與評論卡、`formatDiffComments` 的 Purdex 版、`submit` 串接與已送出標記。
5. **P5 PR 狀態（GitHub）**：daemon 以 `gh pr view --json` 與 `gh pr checks --json` 取得，缺 `gh` 或未登入時回明確錯誤碼；SPA 在變更檢視頂端顯示 PR 與 checks 摘要。
6. **P6 失敗 check／review 留言送回 agent**：整理成文字經 `submit` 送給原 session。
7. **P7 Gitea PR 狀態**：daemon 以 `tea` 或 REST（見第 9 節）取彙總狀態。
8. 後續視需求：stage／commit 的寫入、worktree 建立介面、CoW。

## 8. 介面建議

- **位置**：不新增頂層導覽。放在對話檢視（deck）既有的右側面板，增加一個與現有分頁並列的「變更」分頁；這個面板已經承接「超過 16 列的步驟 diff」（`PanelBody.tsx`），語意上是同一件事的延伸。分支名與 worktree 名已在狀態列顯示（`StatusRow.tsx`、`session-line.ts`），不再重複標籤。
- **檔案清單**：上方一列範圍切換（未提交／對 base 分支），預設「未提交」。每列只放：狀態圖示、路徑、`+N −M`（沿用 `ToolDiffView` 的 U+2212 負號與 tabular-nums 慣例）。分組用「已 stage／未 stage／未追蹤」三區標題即可，不再加說明文字。有評論的檔案列尾顯示評論數。
- **Diff**：點檔案後在同一面板展開並排 Monaco（擴充 `DiffView`）。圖片與二進位檔顯示「無法比較」的簡單佔位與大小，圖片 diff 的三種模式（並排、滑動、洋蔥皮）晚做。
- **與 `ToolDiffView` 的關係**：兩者資料不同、用途不同，**不合併元件**。`ToolDiffView` 是「這一步 agent 改了什麼」（對話裡的歷史片段，可摺疊，無評論）；新檢視是「現在工作樹相對 base 的累積結果」（可評論）。要共用的是**資料語彙**：行號欄寬、增減色、`+N −M` 統計格式。並建議在 `ToolDiffView` 的右面板版（`PanelBody`）加一個「在變更檢視中開啟此檔」的連結，讓人從某一步跳到累積 diff 的同一檔案。
- **評論互動**：滑到行首出現 `+`，點擊在該行下方展開輸入卡（Monaco view zone）；`Enter` 存、`Esc` 取消，沿用 orca 的鍵位。已存評論以小卡顯示在行下。**只做單行與同 hunk 多行**，不做 Resolve 收合（刪除即可）。
- **送出**：面板頂端一個「送出 N 則」按鈕，**目標固定是這個 diff 所屬的 session**，不做 orca 的目標選單（Purdex 的 diff 屬於某個對話，目標是唯一的）。送出後評論標為已送出並淡化；agent 修改後下一次重抓 diff，已送出的評論若所在行已不存在就歸入檔案層級的評論，不自動消失。
- **prompt 格式**：照抄 orca 的三行格式（檔案、行號、評論），前面加一行簡短指示（例如請依下列行內評論修改，不要 commit），避開開頭 `/`、`!`。這行指示的措辭需使用者確認。
- **PR／checks**：變更檢視頂端的一行摘要：PR 編號（連結）、狀態圖示、checks 通過／失敗數；失敗時旁邊一個「送給 agent」圖示按鈕。不顯示說明文字。
- **worktree**：不做建立介面。在 Projects 或 deck 的 session 資訊裡，為專案列出其 `.claude/worktrees/*` 與狀態（分支、是否有未提交變更），只讀。

## 9. 風險與未決問題

1. **要不要有寫入操作（stage、commit、push）？** 建議先不做：commit 者是 agent，人只審。若要做，另開 spec。
2. **評論送出時，agent 忙碌怎麼辦？** 沿用 `submit` 現有的排隊與 `expected_tmux_instance` 檢查，評論面板顯示「已排隊」即可。建議不自創新規則。
3. **diff 的比對基準預設值？** 建議預設「未提交（對 HEAD）」，在 agent 於 worktree 裡累積多個 commit 的情境下，再提供「對 base 分支」。base 預設值 orca 用 repo 設定的 base ref；Purdex 可先用 `origin/HEAD` 指向的分支。請使用者確認。
4. **PR／CI 先支援誰？** 建議 GitHub（`gh`）先，Gitea 後。Gitea 的憑證有兩個選項：呼叫主機上的 `tea`（與使用者既有工具一致，token 在 `tea` 自己的設定檔，不進 Purdex）；或像 orca 一樣讀環境變數的 token 走 REST（token 要出現在 daemon 的環境）。建議前者；但 `tea` 的 JSON 輸出對 PR 與 CI 狀態的完整度我沒查，需在 P7 動工前驗證。
5. **CoW 快速建立 worktree 值不值得？** 建議不做。orca 做這個是因為它自己大量建 worktree；Purdex 是 agent 自己建。除非日後 Purdex 要接管建立。
6. **`@pierre/diffs` 要不要引入？** 建議不引入。若將來想把 `ToolDiffView` 換成更好的渲染，再評估，屆時要先確認授權。
7. **Monaco 大檔與整檔傳輸**：需決定上限（orca 用 10 MiB 讀取上限，並有「過大不 diff」的降級）。建議採相同做法，數值待量測 `fs/read` 現有上限。
8. **多 repo 與 SSH／WSL**：Purdex 不需要 WSL；跨主機靠各主機 daemon，所以 orca 在這些環境下的複雜度全部不用移植。
9. **逐行 AI 歸屬**：文件有、程式找不到，建議不追。若真要，Purdex 的 deck 本身已有每一步的編輯記錄，歸屬資料比 orca 更容易取得，但這是另一個題目。
10. **安全**：diff 內容與路徑來自 agent 產生的 repo，是不受信任資料；daemon 的 git 呼叫要沿用 `gitbranch` 的防禦立場（大小上限、路徑逃逸檢查、不執行 repo 設定所指定的命令）。

## 10. 證據索引

### orca（`orca-src/` 之下）

- `docs/site/content/docs/review/{diff-viewer,commit-push,annotate-ai-diff,attribution,github,linear,jira}.mdx`：使用者可見行為的宣稱。
- `docs/site/content/docs/model/{worktrees,orca-yaml,multi-repo-projects}.mdx`：worktree、yaml、多 repo 行為；`remote-servers.mdx`：遠端伺服器模型。
- `src/shared/file-review/diff-comment-types.ts`：`DiffComment` 型別。
- `src/shared/file-review/diff-comments-format.ts`：評論轉 prompt 的整份邏輯。
- `src/renderer/src/components/diff-comments/diff-comment-draft-remap.ts`：草稿位移（共同前後綴法）。
- `src/renderer/src/components/diff-comments/`：Monaco view zone 評論 UI。
- `src/renderer/src/components/editor/review-note-delivery/`：送出按鈕與目標選單；`review-notes-send-target-order.ts` 排序。
- `src/renderer/src/lib/agent-session/messaging/{agent-message-send,notes-send-agent-targets}.ts` 與 `messaging/terminal/active-agent-note-send-delivery.ts`：目標推導與以 bracketed paste 寫入終端機 agent。
- `src/renderer/src/lib/source-control/checks/fix-checks-agent-launch.ts`：失敗 check 交給 agent。
- `src/shared/source-control/ai/recipes/source-control-ai-actions.ts`：十種 AI 動作與模板。
- `src/main/text-generation/commit-message-text-generation.ts`：以 agent CLI 產生文字。
- `src/main/git/command-runner/git-exec-file.ts`：git 執行層（含 WSL、准入、追蹤）。
- `src/main/git/source-control/status/{status-read,porcelain-v1-records}.ts`：status 讀取與解析。
- `src/main/git/source-control/diffs/{file-diff,diff-result,git-cat-file-batch-pool}.ts`、`src/shared/git/diff/git-diff-compare-types.ts`：diff 兩側內容模型。
- `src/main/git/source-control/mutations/commit-changes.ts`：commit（62 行）。
- `src/main/git/worktrees/{creation,removal,catalog,content-paths}/`：worktree 生命週期。
- `native/worktree-cow-clone/main.c`、`src/main/git/worktrees/creation/worktree-cow-add.ts`：CoW 快速複製。
- `src/main/source-control/forge-provider.ts`、`forge-review-mappers.ts`：平台抽象。
- `src/main/git/command-runner/hosted-cli/gh-exec-file.ts`：`gh` 呼叫層。
- `src/main/gitea/{auth-config,api-request,client,pull-request-creation,pull-request-mappers}.ts`：Gitea。
- `src/main/bitbucket/resolve-auth.ts`、`src/main/azure-devops/azure-devops-api-request.ts`：另兩家憑證解析。
- `src/renderer/src/components/native-chat/tools/diffs/`、`package.json`（273–274 行）：`@pierre/diffs` 的實際使用處。
- `src/renderer/src/components/right-sidebar/source-control/`、`components/editor/{diff,combined-diff,git-graph,conflict-review}/`：Source Control 與 diff 介面。

### Purdex（`/Users/wake/Workspace/wake/purdex/` 之下）

- `internal/gitbranch/gitbranch.go`：只讀 HEAD 的分支偵測與防禦寫法。
- `internal/wwd/snapshot/worktree.go`：daemon 內現有的 git 行程呼叫範例。
- `internal/gitenv/gitenv.go`：清掉 `GIT_*` 變數的環境。
- `internal/module/fs/module.go`：遠端檔案 API。
- `internal/module/hostconfig/{checkpath.go,store.go}`：projects 與路徑檢查。
- `internal/module/conversation/{module.go,typed_submit.go}`：`/api/sessions/{code}/submit`。
- `spa/src/components/room/ToolDiffView.tsx`、`spa/src/lib/nex/diff-lines.ts`、`spa/src/lib/conversations/deck-format.ts`：步驟 diff。
- `spa/src/components/deck/{PanelBody,StepViews,StatusRow,session-line}.{tsx,ts}`：deck 面板與 worktree 名稱顯示。
- `spa/src/components/editor/{DiffView,EditorPane}.tsx`：Monaco 並排 diff 與其使用處。
- `spa/src/components/hosts/ProjectsSection.tsx`、`spa/src/lib/fs-backend-daemon.ts`：projects 設定與前端檔案後端。
