# Plan — git 變更檢視第 3 期：App 的變更面板

Spec：`docs/specs/2026-12-21-git-change-review-spec.md` §4。拆成兩張 PR，各自不含 docs 約 800 行以內，各自送審：

- **3a**：狀態列的「變更」鈕、右側面板、檔案清單、兩種比較、什麼時候查。合併後就能看到「改了哪些檔、各幾行」。
- **3b**：點一列展開並排 diff、面板寬度 60%、worktree 清單。

一個 task 一個 commit，先寫會失敗的測試。SPA 路徑省略 `spa/src/`。

## 測試

- 開發中：`pdx test` 的 vitest task 只跑指名的測試檔；Go 只跑 `./internal/module/git/`。
- PR 前（併入最新 `origin/main` 之後）：`vitest related --run <改到的檔案>`、`tsc -b --force`（送 mserv，不在 mlab 跑）、eslint；有 Go 改動時加 `pdx test go-changed ./internal/module/git/`、`pdx test lint`。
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
- `visible` 由否變是（含掛載）→ 立刻查；`visible` 為否時不查、清掉排程。
- `running` 由是變否 → 立刻查。
- 執行中 `stepsDone` 改變 → 距上次查詢滿 10 秒就查，否則排到滿 10 秒那一刻，只排一個。
測試（fake timers）：上面每一條；切範圍時舊回應晚到被丟棄；10 秒內完成 5 個步驟只多查 1 次；隱藏時步驟完成不查；卸載後計時器清掉；釋放之後晚到的回應。

### Task 4 — 面板內容多一種

- `panel-memory.ts`：`PanelContent` 加 `{kind: 'changes'}`；另匯出 `StepPanelContent = Exclude<PanelContent, {kind: 'changes'}>`，`resolvePanel` 只收這種，其餘不動。
- `SessionPanelSplit` 與 `SessionRightPanel` 加 props `visible`（分頁在前景，不看焦點）、`status`。`DeckPane` 傳 `isActive`；`ChatPane` 經 `ChatView` 傳下去。`active`（Esc 用）的意思不變。兩個都是必填，漏接會編譯失敗。
- `SessionRightPanel`：內容是 `changes` 時標題是「變更」，內文畫 `ChangesPanel`，不走 `resolvePanel`。`stepsDone` 由 `turns` 算：最後一個 turn 的 `index` 加已結束的步驟數。
- 測試：分割窗格裡前景但非焦點的 pane `visible` 為真、Esc 不關它；對話換掉時面板收掉；從某一步切到變更可返回；既有的 chain／output／subagent 測試不改就過。

### Task 5 — 畫面

`components/git-review/ChangesButton.tsx`：Phosphor `GitDiff`，`aria-label`「變更」、`aria-pressed`；沒有能力時不畫；再按一次關閉；開啟用 `keepBack: true`。
`StatusRow` 加選填 `actions?: ReactNode`，畫在最右邊；`SessionStatusRow`（終端機）與 `WorkerDeckPane` 各傳一次。
`components/git-review/ChangesPanel.tsx`：
- 一列控制：分支名（detached 時顯示 rev 前 8 碼）、`未提交｜<base>` 兩段切換（`base` 沒有時不畫切換）、重新整理鈕（查詢中轉圈，`aria-busy`）。
- 清單：`ChangeRow`，狀態圖示（`title` 是狀態名）、路徑（從前面截斷，保留檔名；改名時 `title` 帶舊路徑）、`+N −M`（`null` 時不畫）。3a 的列不可點。
- 沒有變更、只列前 1,000 個、錯誤一句話；有舊資料時錯誤列在清單上方、清單留著。不另放重試鈕，上面就有重新整理。
- 每個錯誤碼一個 i18n 鍵 `changes.error.<code>`，不認得的用 `changes.error.unknown`。`en.json`、`zh-TW.json` 都加。
測試：清單各狀態、切換範圍、錯誤保留舊資料、按鈕的能力閘門與 `aria-pressed`、終端機與 worker 兩個 footer 都有按鈕。
另以真的 `TabContent` 寫切走再切回（`keepAliveCount: 0`）：面板還開著、範圍與捲動位置還在；`keepAliveCount: 1` 時背景分頁不發出請求。

## 3b

### Task 6 — `DiffView` 的兩個選填 props（lead 已授權，只加這兩個）

`onMount?: DiffOnMount`、`options?`（併入現有選項，後者優先）。先寫測試釘住不傳時 `DiffEditor` 收到的 props 與現在完全相同，再改。`EditorPane` 不動。

### Task 7 — 讀檔與展開

`fetchGitFile`；`changes-memory` 加 `expanded?: path`、`file?`、`fileError?`、`diffHeight?`、`diffScrollTop?`。
- 點一列展開、再點收合，同時只開一個（`aria-expanded`）。status 回來後展開中的檔案重抓；已不在清單上就收合。
- `stale_rev`／`root_changed`：重抓 status 一次再讀一次；還是失敗就顯示錯誤並停住，不可無限重試。
- 內容沒變時不換物件，Monaco 不重設。
測試：上面每一條，特別是連續 `stale_rev` 只重試一次；快速連點兩列時先點的回應晚到不蓋掉後點的。

### Task 8 — diff 畫面與寬度

`components/git-review/FileDiff.tsx`：`DiffView` 加 options `{hideUnchangedRegions: {enabled: true}, renderSideBySideInlineBreakpoint: 560, useInlineViewWhenSpaceIsLimited: true, scrollBeyondLastLine: false, minimap: {enabled: false}, scrollbar: {alwaysConsumeMouseWheel: false}}`，語言由 `detectLanguage`。
高度取兩個編輯器 `getContentHeight` 的較大者，上限是面板可視高度減一列；記進記憶，切回來先用它佔位，外層捲動才還原得了。捲動位置在 `onMount` 還原，內容更新後不跳回頂端。
`binary`／`too_large`／`submodule` 各一行說明，不掛編輯器。
寬度：`panelWidth`、`PANEL_WIDTH_STYLE`、`panelDocks` 改收內容種類，`changes` 是 60%、下限 320、無上限，其他完全不變；`SessionSplit` 由 `SessionPanelSplit` 傳入。
測試：高度上限、記憶還原、卸載時解除監聽、寬度表（兩種內容 × 並排／覆蓋的分界）。

### Task 9 — worktree 清單

`fetchGitWorktrees`；分支名是按鈕，點開是唯讀清單：分支（detached 時目錄名）、未提交檔案數（`null` 不畫）、目前的打勾、鎖定的圖示。只在點開時查，沿用專案既有的選單／浮層元件，Esc 先關浮層、不關面板。

## 風險

- `retireStaleSessions` 的鍵用 `\0`，與其他用 `|` 的不同；照 `forgetPanel` 旁邊 chat fold 的寫法。
- 覆蓋模式的 Esc 有兩個監聽（`SessionSplit` 與 `SessionRightPanel`）；Task 9 的浮層用 `preventDefault` 擋住，兩邊都看 `defaultPrevented`。
