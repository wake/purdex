# Plan — git 變更檢視第 3 期：App 的變更面板

Spec：`docs/specs/2026-12-21-git-change-review-spec.md` §4。拆成三張 PR，各自不含 docs 約 800 行以內，各自送審：

- **3a-1**（Task 1～3）：資料層：daemon 帶基準分支名、API、記憶、什麼時候查。**沒有畫面，使用者看不到差別**；驗收是各自的單元測試。
- **3a-2**（Task 4～5，依賴 3a-1）：狀態列的「變更」鈕、右側面板、檔案清單、兩種比較。合併後就能看到「改了哪些檔、各幾行」。
  原本 3a 是一張，實作後約 1,150 行，超過尺度才再拆。
- **3b-1**（Task 6～8）：點一列展開並排 diff、面板寬度 60%。
- **3b-2**（Task 9）：worktree 清單。實作後 3b 約 1,000 行，所以再拆。

codex 審過一輪（job `task-mxwnt73r-advl98`，8 條），全部採納，已寫進各 task。

一個 task 一個 commit，先寫會失敗的測試。SPA 路徑省略 `spa/src/`。

## 測試

- 開發中：`pdx test spa-file <測試檔>`；Go 只跑 `pdx test go-pkg ./internal/module/git/`。
- PR 前（併入最新 `origin/main` 之後）：`pdx test spa-related <改到的檔案>`、`pdx test tsc`（由 wwd 派送，不自己在 mlab 跑）、eslint 只跑改到的檔案；有 Go 改動時加 `pdx test go-changed ./internal/module/git/`、`pdx test lint`。
- 一律 mock `pinnedHostFetch`，不起 dev server。3b 的 Monaco 一律 mock `components/editor/monaco-lazy`。

## 3a

### Task 1 — daemon：兩種範圍都帶基準分支名

`internal/module/git/status.go`。`uncommitted` 的回應也帶 `base`（只多一次 `for-each-ref`，不算 merge-base）；沒有任何候選分支時省略，不是錯誤。
把 `resolveBase` 拆成「挑出 ref」與「算 merge-base」兩步。測試：有 origin/main、只有本地 main、都沒有（省略而且回 200）、unborn。

### Task 2 — API 與型別

`lib/git-review/api.ts`：`fetchGitStatus(hostId, sessionId, scope, signal)`，用 `pinnedHostFetch` 與既有的 `ConversationApiError`（把 `conversations/api.ts` 的 `readJson` 匯出共用，不複製）。型別 `GitStatus`、`GitFile`。
`stores/useNexHostStore.ts` 加 `selectGitFileV1`，照鄰近的寫法。
測試：路徑與查詢字串編碼、錯誤碼、主機沒宣告能力時為 false。

### Task 3 — 記憶與查詢

`lib/git-review/changes-memory.ts`：模組層的 Map，鍵 `${paneId}\0${conversationBinding}`，值 `{scope, status?, error?, loading}`；`useSyncExternalStore` 讀取，寫法同 `panel-memory`。status 也留在這裡，切走再切回時先畫舊資料，捲動位置才還原得了。
`pane-release.ts` 的 `releasePane` 與 `retireStaleSessions` 各加一行，檔頭表格加一列。
`refreshChanges(key, hostId, sessionId)`：取消同一個鍵的前一個請求；回來時範圍已換或已被取代就丟棄；失敗時保留舊資料、記錯誤碼（沒有 code 的網路錯誤記為 `offline`）。釋放之後才回來的回應不可把記憶種回去。
`hooks/useChangesRefresh.ts`：`{visible, running, stepsDone}` →
- `visible` 由否變是（含掛載）→ 立刻查；`visible` 變否或卸載時清掉排程，**也取消進行中的請求**（取消不算錯誤，不動舊資料）。
- `running` 由是變否 → 立刻查。
- 同一次更新裡 `running` 變否又有步驟完成（回合結束時常態）→ 只發一個請求；做法是一個 effect 看全部輸入、只決定一次。
- 執行中 `stepsDone` 改變 → 距上次查詢滿 10 秒就查，否則排到滿 10 秒那一刻，只排一個。這種查詢**不取消進行中的請求**：一次查詢最長約 15 秒，比間隔長，取消的話慢的主機永遠拿不到結果；還沒回來就再等 10 秒。
測試（fake timers）：上面每一條；切範圍時舊回應晚到被丟棄；10 秒內完成 5 個步驟只多查 1 次；隱藏時步驟完成不查；請求進行中切到背景會被取消、切回來重查；最後一步完成與回合結束同時到只有一個請求；卸載後計時器清掉；釋放之後晚到的回應。

### Task 4 — 面板內容多一種

- `panel-memory.ts`：`PanelContent` 加 `{kind: 'changes'}`；另匯出 `StepPanelContent = Exclude<PanelContent, {kind: 'changes'}>`，`resolvePanel` 只收這種，其餘不動。
- `SessionPanelSplit` 與 `SessionRightPanel` 加 props `visible`（分頁在前景，不看焦點）、`status`。`DeckPane` 傳 `isActive`；`ChatPane` 經 `ChatView` 傳下去。`active`（Esc 用）的意思不變。兩個都是必填，漏接會編譯失敗。
- `SessionRightPanel`：內容是 `changes` 時標題是「變更」，內文畫 `ChangesPanel`，不走 `resolvePanel`。`stepsDone` 是字串 `<最後一個 turn 的 index>:<它已結束的步驟數>`，只比對變了沒有，不當數字相加（相加會撞號：第 0 回合 1 步與第 1 回合 0 步）；往上載入舊回合不會改變它。
- 測試：分割窗格裡前景但非焦點的 pane `visible` 為真、Esc 不關它；對話換掉時面板收掉；從某一步切到變更可返回；既有的 chain／output／subagent 測試不改就過。

### Task 5 — 畫面

`components/git-review/ChangesButton.tsx`：Phosphor `GitDiff`，`aria-label`「變更」、`aria-pressed`；沒有能力時不畫；再按一次關閉；開啟用 `keepBack: true`。
`StatusRow` 加選填 `actions?: ReactNode`，畫在最右邊；`SessionStatusRow`（終端機）與 `WorkerDeckPane` 各傳一次。
`components/git-review/ChangesPanel.tsx`：
- 一列控制：分支名（detached 時顯示 rev 前 8 碼）、`未提交｜<base>` 兩段切換（`base` 沒有時不畫切換）、重新整理鈕（查詢中轉圈，`aria-busy`）。
- 清單：`ChangeRow`，狀態圖示（`title` 是狀態名）、路徑（從前面截斷，保留檔名；改名時 `title` 帶舊路徑）、`+N −M`（`null` 時不畫）。3a 的列不可點。
- 沒有變更一句話；`truncated === true` 時清單尾端「只列出前 1,000 個檔案」（App 自己不截斷）；錯誤一句話；有舊資料時錯誤列在清單上方、清單留著。不另放重試鈕，上面就有重新整理。
- 每個錯誤碼一個 i18n 鍵 `changes.error.<code>`，不認得的用 `changes.error.unknown`。`en.json`、`zh-TW.json` 都加。
測試：清單各狀態、`truncated` 有無、切換範圍、錯誤保留舊資料、按鈕的能力閘門與 `aria-pressed`、終端機與 worker 兩個 footer 都有按鈕。
另以真的 `TabContent` 寫切走再切回（`keepAliveCount: 0`）：面板還開著、範圍與捲動位置還在；`keepAliveCount: 1` 時背景分頁不發出請求。

## 3b

### Task 6 — `DiffView` 的兩個選填 props（lead 已授權，只加這兩個）

`onMount?: DiffOnMount`、`options?`（併入現有選項，後者優先）。先寫測試釘住不傳時 `DiffEditor` 收到的 props 與現在完全相同，再改。`EditorPane` 不動。

### Task 7 — 讀檔與展開

`fetchGitFile`；`changes-memory` 加 `expanded?: path`、`file?`、`fileError?`、`diffHeight?`、`diffView?`（Monaco 的檢視狀態）。
- 點一列展開、再點收合，同時只開一個（`aria-expanded`）。status 回來後展開中的檔案重抓；已不在清單上就收合。
- 讀檔只有一條流程：`loadFile(key, path, {retry})`。`stale_rev`／`root_changed` 且 `retry` 為真 → 重抓 status，成功後 `loadFile(…, {retry: false})`；再失敗就顯示錯誤並停住。
  一般的 status 更新完成後呼叫 `loadFile(…, {retry: true})`；**重試途中的那次 status 不走這條通用路徑**，否則額度會被重設成無限循環。下一次查詢時機（步驟完成、重新整理…）才有新的額度。
- 內容沒變時不換物件，Monaco 不重設。
測試：`fetchGitFile` 的四個參數原樣編碼帶回（路徑含 `?`、`#`、`&`、`%`、空白、中文）、錯誤碼保留；上面每一條；daemon 永遠回 `stale_rev` 時，一次展開總共 2 次 file、1 次額外的 status，之後不再有請求；切到背景時讀檔請求也取消；快速連點兩列時先點的回應晚到不蓋掉後點的。

### Task 8 — diff 畫面與寬度

`components/git-review/FileDiff.tsx`：`DiffView` 加 options `{hideUnchangedRegions: {enabled: true}, renderSideBySideInlineBreakpoint: 560, useInlineViewWhenSpaceIsLimited: true, scrollBeyondLastLine: false, minimap: {enabled: false}, scrollbar: {alwaysConsumeMouseWheel: false}}`，語言由 `detectLanguage`。
高度取兩個編輯器 `getContentHeight` 的較大者，上限是面板可視高度減一列。`onMount` 當下的值不準（diff 計算、摺疊、換行都在之後）：兩個編輯器都監聽 `onDidContentSizeChange`，面板可視高度用 `ResizeObserver`，任一變動就重算；算出來與現值相同時不設，避免互相觸發。
高度記進記憶，切回來先用它佔位，外層捲動才還原得了。**第一次 `onDidUpdateDiff` 之前不量高度**：那時還沒摺疊，量到的是整份檔案，畫面會先撐開再縮回。
位置用 modified 編輯器的 `saveViewState`（離開時、內容更新前各存一次），第一次 `onDidUpdateDiff` 之後才還原。不用像素：編輯器剛掛上時寬度是 0，先走上下對照的排版，刪除的行會佔高度，真的 Monaco 裡量到偏 17 行。
卸載時先 `setModel(null)` 再釋放兩份文字：包裝層的順序相反，Monaco 會丟未捕捉的錯誤。
`binary`／`too_large`／`submodule` 各一行說明，不掛編輯器。
寬度：`panelWidth`、`PANEL_WIDTH_STYLE`、`panelDocks` 改收內容種類，`changes` 是 60%、下限 320、無上限，其他完全不變；`SessionSplit` 由 `SessionPanelSplit` 傳入。
測試：高度在內容變高、面板變矮時跟著變而且不超過上限；兩側任一變動都會重算；捲動在第一次 diff 算完後還原；卸載時解除所有監聽；寬度表（兩種內容 × 並排／覆蓋的分界）。

### Task 9 — worktree 清單

`fetchGitWorktrees`；分支名是按鈕，點開是唯讀清單：分支（detached 時目錄名）、未提交檔案數（`null` 不畫）、目前的打勾、鎖定的圖示。只在點開時查，沿用專案既有的選單／浮層元件，Esc 先關浮層、不關面板。結果只放在浮層元件裡，不進記憶。
測試：沒點開不查、每次點開查一次；關閉或換對話後晚到的回應丟棄；Esc 只關浮層，再按一次才關面板（並排與覆蓋兩種模式）；`changed: null`、detached、目前、鎖定的呈現；錯誤一句話。

## 風險

- `retireStaleSessions` 的鍵用 `\0`，與其他用 `|` 的不同；照 `forgetPanel` 旁邊 chat fold 的寫法。
- 覆蓋模式的 Esc 有兩個監聽（`SessionSplit` 與 `SessionRightPanel`）；Task 9 的清單沿用 `components/Menu.tsx`，它在 capture 階段就攔下 Esc，兩邊都收不到。
