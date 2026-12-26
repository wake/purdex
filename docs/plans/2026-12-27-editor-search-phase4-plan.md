# 編輯器止血 第 4 期（搜尋）實作 plan

Spec：`docs/specs/2026-12-21-editor-stop-bleeding-spec.md` §7.2。本檔只寫「怎麼做」與 spec 沒寫到的決定。

三張 PR，依序：**4a** daemon（files／content 兩個模式＋能力名）→ **4b** SPA ⌘P 快速開檔 → **4c** SPA 內容搜尋＋開檔捲到該行（`FileInfo.line`）。4a 單獨出版時沒有用戶端呼叫新模式；4b、4c 對沒有新能力名的 daemon 在對話框裡顯示一列「這台主機的 daemon 太舊」，不發請求。

## 現況（2026-12-27 盤點，行號以現場為準）

- `internal/module/fs/search_handler.go:53` `handleSearch`：`mode` 空值當 `basename`，其他 mode 一律 400；`limits.timeoutMs` 包住整個請求的 ctx（含查 session）；`resolveCapabilityRoots`（`:138`）只收 `session-cwd`，經 `resolveSessionCwd(ctx, code, validateNotSystemPath)`（`:202`），系統路徑（`/`、`/Users/<名>`、`$HOME` 本身）400。
- `search_engine.go:111` `Search`：`filepath.WalkDir`；強制排除資料夾 `mandatoryExcludeDirs`（`:85`）與檔名 `mandatoryExcludeBasenameGlobs`（`:97`）；只讀根目錄的 `.gitignore`（`preflightGitignore` 擋壞掉的樣式 → 400）；預設 50 筆、上限 200、深度 8；回 `{matches:[{path(絕對), modTime, sizeBytes, root}], partial}`。
- 子行程：一律 `execstat.CommandContext(ctx, tag, name, args...)`（`internal/execstat/tagged.go:281`），守門測試 `internal/execstat/guard_test.go` 只認裸 `os/exec`。找執行檔照 `internal/module/git/gh.go:71` `look()`：PATH 找不到再看 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`（launchd 起的 daemon PATH 沒有 Homebrew）。
- 能力名：`internal/core/info_handler.go:78` 的清單；真 daemon 測試 `cmd/pdx/fs_tree_register_test.go`；SPA selector `stores/useNexHostStore.ts:243` `selectFsTreeV1`。
- SPA 唯一的呼叫點 `lib/file-open/fs-search.ts` `fsSearchByCapability`（basename，給 `FileNotFoundPopup` 用），錯誤是 `FsSearchError(status)`；取消靠 `fetch` 的 `signal`。
- **⌘P 已經被 Electron 選單綁成 `print`**（`electron/keybindings.ts` 最後一條，Browser 類），送到 SPA 的 `hooks/useShortcuts.ts`，最後一段依**作用中分頁主窗格的 kind** 查 `lib/tab-shortcut-registry.ts`（`registerTabShortcuts(kind, {action: handler})`）；目前只有 `browser` 註冊了 `print`（`lib/browser-shortcuts.ts:9`）。所以別的 kind 註冊 `print` 就能接 ⌘P，**不用改 Electron、不用重新打包 App**。
- 開檔：`lib/register-modules/file-open-bootstrap.ts:131` `defaultTabOpener` → `opener.createContent(source, file)` → `openSingletonTab`（同一檔已開就切過去，不重建）。`openFileAsBufferDirect(file, source, ctx)`（`:161`）是直接開檔的入口，檔案樹也用它。
- 編輯器：`components/editor/EditorPane.tsx` 沒有 buffer 時畫 Loading，有了才畫 `MonacoWrapper`（`key={buffer.modelId}`）；markdown 預設 wysiwyg（Tiptap），沒有「行」的概念。`MonacoWrapper.tsx:69` `handleMount` 拿得到 `ed`，目前只有 `restoreViewState`。buffer key 是 `bufferKey(source, filePath)`（`lib/editor-buffer-key.ts:3`）。
- 浮層：`lib/file-open/file-not-found-popup-service.tsx` 是「React 樹外命令式掛載」的先例（自己 `createRoot`）。沒有現成的模糊比對依賴。

## PR 4a：daemon（預估 550 行）

新檔 `internal/module/fs/search_text.go`（兩個新模式的引擎：`rg` 與 Go 走訪）、`search_text_test.go`；改 `search_handler.go`（分派新模式）、`search_engine.go`（把排除規則抽成兩邊共用的小函式，basename 行為不變）、`internal/core/info_handler.go`（能力名）、新檔 `cmd/pdx/fs_search_register_test.go`。

### 4a-1 請求與回應

既有 basename 請求與回應一個字都不動。新模式：

| mode | 請求（另有 `roots`、`limits`、`filters`，同 basename） | 回應 |
|---|---|---|
| `files` | 不需要 `query` | `{root, files: ["src/a.ts", …], truncated}` |
| `content` | `query: {text, caseSensitive?}`，`text` 非空、≤ 256 bytes | `{root, matches: [{path, line, column, preview}], truncated}` |

- `roots` 必須**剛好一個** `session-cwd`（多個或零個 400 `invalid_request`）；解析沿用 `resolveCapabilityRoots`，系統路徑照樣 400（與 basename 一致）。`root` 回解析後的絕對路徑；`files[]` 與 `matches[].path` 是相對 `root`、以 `/` 分隔的路徑（SPA 自己 join，跟檔案樹一樣）。
- 上限：files 預設 20000、硬上限 50000；content 預設 200、硬上限 1000。`limits.maxResults` 超過硬上限就夾到硬上限。滿了就停、`truncated: true`。
- 逾時：沒給 `timeoutMs` 時新模式預設 10 秒（basename 照舊沒有預設）。逾時或用戶端中斷：已收集的照回、`truncated: true`（不是錯誤）。用戶端已斷線時寫不出去也無妨。
- `line` 從 1 起算；`column` 從 1 起算、以 **UTF-16 code unit** 計（Monaco 的欄位就是 JS 字串索引），由該行第一個命中位置之前的位元組換算；`preview` 是那一行去掉行尾換行、最多 240 個字元（rune 邊界截斷），只回每行第一個命中（同一行多處不重複列）。
- `limits.maxDepth` 對新模式不適用（兩個引擎都不限深度，靠筆數與逾時收束）。
- 排除：強制排除的資料夾與檔名樣式兩個引擎都套；`filters.excludeDirs`、`excludeBasenameGlobs` 照收；`respectGitignore` 預設 true。隱藏檔（`.` 開頭）**列入**（與 basename 一致；`.git` 已在強制排除）。content 跳過大於 1 MiB 的檔與二進位檔。

### 4a-2 引擎選擇

- `lookRg()`：照 `gh.go` 的 `look()` 寫一份（PATH → `/opt/homebrew/bin` → `/usr/local/bin` → `~/.local/bin`），結果不快取（`LookPath` 很便宜，裝了 rg 不必重啟 daemon）。`FsModule` 加一個測試可注入的欄位（例如 `m.rgPath func() (string, error)`，預設 `lookRg`），測試能強制走 Go。
- 找得到就用 rg；**rg 啟動失敗**（`Start` 回錯）才退回 Go 走訪。rg 跑起來但結束碼是 2（部分檔案讀不到）時，照用它的輸出，不重跑。

### 4a-3 rg

`execstat.CommandContext(ctx, "fs-search", rg, args...)`，`cmd.Dir = root`，不給路徑參數（輸出就是相對路徑，不帶 `./`）。共同旗標：`--no-config --no-messages --hidden --no-require-git`（沒有 git 也讀 `.gitignore`，對齊 Go 走訪），每個強制／呼叫端排除各一個 `-g '!<名>'`（rg 的不含斜線 glob 比對任一層的名稱，資料夾與檔名都適用）；`respectGitignore: false` 加 `--no-ignore-vcs`。

- files：`--files`。
- content：`--json --fixed-strings --max-filesize 1M --max-columns 1000 --max-columns-preview`，大小寫不敏感時加 `--ignore-case`，**查詢字串一律放在 `-e` 後面、旗標最後再接 `--`**（查詢以 `-` 開頭也不會變成旗標）。只取 `type == "match"` 的行：`data.path.text`、`data.line_number`、`data.lines.text`、`data.submatches[0].start`（位元組，換算 column）。`path.bytes`（非 UTF-8 檔名）略過。
- 讀 stdout 用 `bufio.Reader.ReadLine` 或大緩衝的 `Scanner`（單行可能很長，緩衝 4 MiB；超過就略過那一行）。收滿上限就 cancel 子行程的 ctx 並 `Wait`，`truncated: true`。

### 4a-4 Go 走訪（沒有 rg 時）

- 把 `Search` 走訪裡「要不要略過這個資料夾／這個檔」的判斷抽成 `searchSkip`（或同名小函式），basename 與新模式共用；**basename 的深度限制與比對留在原處**。`search_engine_test.go` 照過即是證據。
- files：每個沒被略過的一般檔案收進 `files`（`filepath.ToSlash(rel)`）。
- content：先 `Lstat` 大小 > 1 MiB 略過；讀前 8 KiB 有 NUL 視為二進位略過；`bufio.Scanner`（緩衝 1 MiB，太長的行讓該檔中止、跳下一檔）逐行比對：`caseSensitive` 用 `strings.Index`，否則兩邊 `strings.ToLower` 後找（rune 長度可能變的特殊字母不追求與 rg 完全一致，註解寫明）。每檔之間檢查 `ctx.Err()`。
- **兩個引擎不保證結果完全相同**（rg 會讀每一層的 `.gitignore`、`.ignore`，Go 只讀根的 `.gitignore`；排序也不同）；保證的是欄位與語意相同。寫進 `search_text.go` 檔頭。

### 4a-5 能力名

`info_handler.go` 加 `"fs.search.v2"`（註解：`POST /api/fs/search` 的 `mode: "files"` 與 `mode: "content"`）。`cmd/pdx/fs_search_register_test.go` 照 `fs_tree_register_test.go`：真 daemon mux、打 `/api/info` 看得到，再打一次 `mode: "files"` 拿到 200。

### 4a 測試（TDD，先紅再綠）

`search_text_test.go`，fixture 用 `t.TempDir()`（含 `node_modules/x.js`、`.gitignore` 列 `ignored/`、`.hidden/a.txt`、二進位檔、2 MiB 檔、中文行、行首是 `-` 的內容）。**每條行為在兩個引擎各跑一次**（table 加 `engine: rg|go`；`rg` 找不到時 `t.Skip`，mlab 有 rg）：
- files：列出一般檔、相對路徑、`/` 分隔；`node_modules`、`.git`、`*.log`、`.gitignore` 列的都不在；`.hidden/a.txt` 在；`respectGitignore: false` 時 `ignored/` 出現；上限 3 → 3 筆＋`truncated`。
- content：命中的 `path`／`line`／`column`；中文行的 `column` 是 UTF-16（`"中文abc"` 找 `abc` → 3）；大小寫（預設不敏感、`caseSensitive` 敏感）；查詢 `"-e"`、`"--files"` 當字面比對、不改變行為；二進位與 2 MiB 檔不出現；同一行兩處只回一筆；`preview` 截到 240 字元；上限 → `truncated`。
- 逾時：Go 引擎用已取消的 ctx → 200、`truncated: true`；rg 引擎用 `timeoutMs: 1` 打大 fixture（或注入的慢 rg 腳本）→ 200、`truncated`。
- 退回：`m.rgPath` 回錯 → 走 Go，結果同欄位；`m.rgPath` 回一個不存在的路徑 → `Start` 失敗 → 走 Go。
- handler：沒有 `roots`／兩個 root → 400；content 沒有 `text`、`text` 超過 256 bytes → 400；未知 mode 仍 400；basename 既有測試照過。
- 能力名的 `cmd/pdx` 測試。

PR 層：`pdx test go-changed ./internal/module/fs/ ./internal/core/ ./cmd/pdx/`、`pdx test lint`、`pdx test execstat-guard`（新增子行程）。沒有新鎖與 goroutine 共享狀態（讀 stdout 在呼叫端 goroutine），不跑 race。

## PR 4b：SPA ⌘P 快速開檔（預估 600 行）

新檔：`lib/quick-open/fuzzy.ts`、`lib/quick-open/quick-open-store.ts`、`components/quick-open/QuickOpenDialog.tsx`、`lib/quick-open/quick-open-shortcuts.ts`，與各自的測試；改：`lib/file-open/fs-search.ts`（加 `fsListFiles`）、`stores/useNexHostStore.ts`（檔尾加 `selectFsSearchV2`）、App 根層掛載對話框的那支（照現場，`App.tsx` 或等同處）、`components/file-tree/FileTreePane.tsx`（工具列加搜尋鈕，打開同一個對話框）、語系檔。

### 4b-1 API

`fsListFiles(hostId, sessionCode, signal): Promise<{root, files, truncated}>`、（4c 用）`fsSearchContent(hostId, sessionCode, text, caseSensitive, signal)`。共用 `fsSearchByCapability` 的 base／header／錯誤處理（抽成同檔的 `postSearch(hostId, body, signal)`，basename 函式改呼叫它，行為不變）。

### 4b-2 比對 `fuzzy.ts`

`rankFiles(files, query, limit=50): {path, score, hits: number[]}[]`：查詢去空白、不分大小寫，**子序列比對**（每個查詢字元依序出現在路徑裡）；分數：命中在檔名（最後一段）優先於資料夾、連續命中加分、命中在分段開頭（`/`、`-`、`_`、`.` 後或駝峰）加分、路徑越短越前。空查詢：回清單前 `limit` 筆（照收到的順序）。`hits` 給畫面標粗。純函式，不依賴外部套件。

### 4b-3 對話框

- 狀態在 `quick-open-store.ts`（zustand，非 persist）：`target: {hostId, sessionCode, mode: 'files' | 'content'} | null`、`open(target)`、`close()`；另有模組層快取 `filesCache: Map<'<hostId>:<sessionCode>', {root, files, truncated, at}>`。
- `QuickOpenDialog` 掛在 App 根層一次，`target` 有值才畫。打開時：有快取先用快取畫，背景重列一次（`AbortController`，關閉時中止）；沒有快取顯示「讀取中」。輸入即時重算（純前端，不發請求）。
- 鍵盤：↑↓ 移動、Enter 開檔、Esc 關閉、點外面關閉；焦點進來在輸入框、關閉後還給原本的元素。列表最多畫 50 列（不必虛擬清單）。`truncated` 時列表底下一列「檔案太多，只列出前 N 個」。
- 開檔：`openFileAsBufferDirect({name, path: join(root, rel), extension, size: 0, isDirectory: false}, {type: 'daemon', hostId}, {hostId, cwd: root, sessionCode, sourceWorkspaceId})`，workspace 照檔案樹的做法取：`lib/resolve-pane-workspace.ts` 的 `resolveWorkspaceId(paneId)`（⌘P 時用作用中分頁的主窗格；不另寫第四份，#4117 另案）。
- 沒有 `fs.search.v2`：對話框只畫一列「這台主機的 daemon 太舊，更新後才能用快速開檔」。請求失敗：一列錯誤＋「重試」。

### 4b-4 入口

- `quick-open-shortcuts.ts` 在模組載入時 `registerTabShortcuts('tmux-session', { print: (_tab, pane) => open({hostId, sessionCode, mode: 'files'}) })`，在註冊模組的地方 import 一次（照 `browser-shortcuts.ts` 被 import 的位置）。
- 編輯器分頁也接 ⌘P：`registerTabShortcuts('editor', {print})`，`source.type === 'daemon'` 時在 `useSessionStore` 找這台 host 上 cwd 是該檔祖先的 session，取最長的那個；找不到就不動作。純函式 `sessionForFile(sessions, filePath)` 單獨測。
- 檔案樹工具列加放大鏡鈕（`MagnifyingGlass`，`aria-label`「搜尋檔案」），打開 `mode: 'files'`。
- 瀏覽器分頁的 ⌘P 仍是列印（不動）。選單上那一項的標題還是「Print」：不改 Electron（改了要重新打包 App），在 PR 說明註記。

### 4b 測試

- `fuzzy.test.ts`：子序列、不分大小寫、檔名優先（`src/foo/bar.ts` 與 `bar/foo.ts` 查 `foo`）、連續與分段開頭加分、空查詢、`limit`、`hits` 位置。
- `QuickOpenDialog.test.tsx`（假 API）：打開就列、輸入篩選、↑↓＋Enter 呼叫 `openFileAsBufferDirect` 帶絕對路徑與 sessionCode、Esc 關閉且中止請求（斷言 `signal.aborted`）、第二次打開先畫快取再重列（斷言呼叫次數）、`truncated` 列、錯誤＋重試、沒有能力名不發請求。
- `quick-open-shortcuts.test.ts`：作用中分頁是 session → `print` 打開帶對的 host／session；瀏覽器分頁仍走列印 handler；`sessionForFile` 取最長祖先、別台 host 不算、`/a/bc` 不算在 `/a/b` 底下。
- `FileTreePane` 加一條：放大鏡鈕打開對話框。

PR 層：`pdx test spa-related -- <改到的來源> <測試> src/locales/locale-completeness.test.ts ${=G}`、`pdx test tsc-force`、eslint 改到的檔。

## PR 4c：SPA 內容搜尋＋開檔捲到該行（預估 550 行）

新檔：`lib/editor-reveal.ts`（待捲動的行）、`components/quick-open/ContentResults.tsx` 與測試；改：`types/fs.ts`（`FileInfo.line?`、`column?`）、`file-open-bootstrap.ts`（`defaultTabOpener` 記下要捲的行）、`MonacoWrapper.tsx`／`EditorPane.tsx`（消化它）、`QuickOpenDialog.tsx`（內容模式）、`FileTreePane.tsx`（放大鏡鈕改成兩種都能進，見下）、語系檔。

### 4c-1 `FileInfo.line`（git 線會用，ready 時點名）

- `types/fs.ts` 的 `FileInfo` 加 `line?: number`、`column?: number`（1 起算；`column` 是 UTF-16 欄位）。
- `lib/editor-reveal.ts`：模組層 `Map<bufferKey, {line, column}>`＋訂閱（`useSyncExternalStore` 或小 zustand store，照 `file-tree-memory` 的做法）：`requestReveal(key, pos)`、`takeReveal(key)`（取了就刪）、`peekReveal(key)`。
- `defaultTabOpener`：`file.line` 有值時，在 `openSingletonTab` **之前** `requestReveal(bufferKey(source, file.path), {line, column: column ?? 1})`。所有經 opener 開檔的路徑（快速開檔、內容搜尋、檔案樹、終端機連結、日後 git 檢視）自動支援。
- `MonacoWrapper` 加 prop `revealKey`（`EditorPane` 傳 buffer key）：mount 時與 `peekReveal(revealKey)` 變動時，有值就 `takeReveal` → `ed.setPosition({lineNumber, column})`、`ed.revealLineInCenter(line)`；行數超過檔案時 Monaco 自己夾到最後一行。**同一個檔已經開著**（singleton 切過去、不重新 mount）也要捲：靠訂閱，不靠 mount。mount 時的捲動在 `restoreViewState` **之後**，才不會被存下的捲動位置蓋掉。
- wysiwyg（markdown 預設）：`EditorPane` 在畫 Tiptap 時若 `peekReveal(key)` 有值就 `takeReveal` 丟掉（避免切到原始碼模式時才突然跳行）。不做 Tiptap 的行定位（見「不做」）。
- buffer 還在 Loading 時不消化：`MonacoWrapper` 那時還沒 mount，等它 mount 再取。

### 4c-2 內容搜尋 UI

- 對話框上方兩顆切換：「檔案」「內容」（`role="tablist"`）；⌘P 開「檔案」，對話框裡 `Tab` 鍵在兩者間切換（輸入框內容保留）。**不加 ⌘⇧F**：要改 Electron 選單、重新打包 App，留給之後（見「不做」）。
- 檔案樹的放大鏡鈕開「內容」模式（檔名篩選有 ⌘P 了，樹上的鈕給內容搜尋比較有用）。4b 的那顆鈕在 4c 改成開內容模式，測試跟著改。
- 內容模式：輸入停 250 ms 才送、少於 2 個字不送；新請求送出前中止上一個（`AbortController`）；「區分大小寫」一個切換鈕（`Aa`，`aria-pressed`）。結果依檔案分組（檔案一列＋其下每個命中一列：行號＋`preview`，命中字標粗），↑↓ 只在命中列間移動，Enter 開檔帶 `line`／`column`。`truncated` 底下一列「結果太多，只列出前 N 筆」。
- 結果與查詢存在 `quick-open-store`（不放元件 state）：關掉再打開（同一個 host＋session）還在。

### 4c 測試

- `editor-reveal.test.ts`：request／take／peek；take 之後空；訂閱收到通知。
- `file-open-bootstrap.test.ts` 加：`line` 有值時 `requestReveal` 用對的 key；沒有 `line` 不記。
- `MonacoWrapper.test.tsx`（現有測試怎麼假 Monaco 就照做）：mount 時有待捲行 → `setPosition`＋`revealLineInCenter`，且在 `restoreViewState` 之後；已 mount 後才 `requestReveal` → 也捲；捲完 `peekReveal` 是空的。
- `EditorPane` 一條：wysiwyg 時待捲行被丟掉。
- 整合一條（真的 `useTabStore`、`useEditorStore`，只假 Monaco 與網路）：檔案已開著 → 從內容結果開同一檔的第 40 行 → 沒有開新分頁、編輯器捲到 40。
- `ContentResults`／對話框：250 ms 防抖（fake timers）、少於 2 字不送、新輸入中止舊請求、分組畫法、↑↓ 跳過檔案列、Enter 帶 line／column、區分大小寫帶進請求、關掉再開結果還在、`Tab` 切模式保留輸入。

PR 層同 4b；`MonacoWrapper`、`EditorPane`、`file-open-bootstrap` 是大量被引用的檔，related 改列它們的直接測試檔（接力備忘的死路）。

## 突變測試

每張只對新增的測試，一次一處、前後 `git status` 為空：4a 拿掉 `-e`／`--`（查詢 `-e` 那條要紅）、column 改成位元組、拿掉上限判斷、拿掉 `--no-require-git`、Go 引擎拿掉二進位略過、`Start` 失敗不退回；4b 拿掉檔名優先、拿掉 Esc 的 abort、快取不用；4c 拿掉 `requestReveal`、mount 時順序對調（先捲再 `restoreViewState`）、拿掉訂閱（已開著的檔不捲）、防抖拿掉。

## 不做

regex 搜尋、取代、⌘⇧F（要改 Electron 選單＋重新打包）、Tiptap（wysiwyg）的行定位、搜尋結果即時更新（檔案變了要重搜）、跨 session 或整個 workspace 搜尋、選單「Print」改名、虛擬清單。
