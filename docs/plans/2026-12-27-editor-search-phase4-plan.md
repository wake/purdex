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
- 開檔：`lib/register-modules/file-open-bootstrap.ts:131` `defaultTabOpener` → `opener.createContent(source, file)` → `openSingletonTab`（只比對每個分頁的**主窗格**：同一檔開在主窗格就切過去、不重建；只開在分割的次要窗格時會另開一個分頁，`useTabStore.ts:702`）。`openFileAsBufferDirect(file, source, ctx)`（`:161`）是直接開檔的入口，檔案樹也用它。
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
- 上限：files 預設 20000、硬上限 50000；content 預設 200、硬上限 1000。`limits.maxResults` 超過硬上限就夾到硬上限。收到第 max 筆就停、`truncated: true`（剛好 max 筆也算，不再多讀一筆確認）。
- `truncated` 的意思是「**結果可能不完整**」，不只是碰到上限：逾時、用戶端中斷、有項目讀不到（WalkDir／Lstat／Open／讀檔錯誤、rg 結束碼 2）、有檔名無法無損放進 JSON（非 UTF-8）而略過，也都設 `truncated: true`，已收集的照回。（PR 4a codex 攻擊方 A1／A3／A4）
- 逾時：沒給 `timeoutMs` 時新模式預設 10 秒（basename 照舊沒有預設）。同一個期限照舊包住查 session 與搜尋兩段：**查 session 那段**失敗（含期限到）維持現有錯誤碼（什麼都還沒搜，沒有部分結果可回）；**搜尋那段**逾時或用戶端中斷：已收集的照回、HTTP 200、`truncated: true`（不是錯誤）。用戶端已斷線時寫不出去也無妨。
- `line` 從 1 起算；`column` 從 1 起算、以 **UTF-16 code unit** 計（Monaco 的欄位就是 JS 字串索引；BMP 外的字元如 emoji 算 2），由該行第一個命中位置之前的位元組換算；只回每行第一個命中（同一行多處不重複列）。`preview` 是那一行去掉行尾換行後、從命中處往前最多 60 個字元起算、最多 240 個字元（rune 邊界截斷）：命中在長行的後段也看得到。SPA 標粗時在 `preview` 裡自己找查詢字串，不另回位移。
- 長行：兩個引擎都**略過長於 1 MiB 的單行**（該檔其餘的行照比），不截斷後再比（避免命中落在截斷處之後而兩個引擎答案不同）。
- `limits.maxDepth` 對新模式不適用（兩個引擎都不限深度，靠筆數與逾時收束）。
- 排除：強制排除的資料夾與檔名樣式兩個引擎都套；`respectGitignore` 預設 true。**新模式不收 `filters.excludeDirs`／`excludeBasenameGlobs`**（非空就 400 `invalid_request`）：basename 那邊的語意是「名稱完全相等」與 Go 的 `filepath.Match`，轉成 rg glob 會因特殊字元變義，而目前沒有呼叫端需要；要時再做跳脫。隱藏檔（`.` 開頭）**列入**（與 basename 一致；`.git` 已在強制排除）。content 跳過大於 1 MiB 的檔與二進位檔。

### 4a-2 引擎選擇

- `lookRg()`：照 `gh.go` 的 `look()` 寫一份（PATH → `/opt/homebrew/bin` → `/usr/local/bin` → `~/.local/bin`），結果不快取（`LookPath` 很便宜，裝了 rg 不必重啟 daemon）。`FsModule` 加一個測試可注入的欄位（例如 `m.rgPath func() (string, error)`，預設 `lookRg`），測試能強制走 Go。
- 找得到就用 rg；**rg 啟動失敗**（`Start` 回錯）才退回 Go 走訪。rg 跑起來但結束碼是 2（部分檔案讀不到）時，照用它的輸出，不重跑。

### 4a-3 rg

`execstat.CommandContext(ctx, "fs-search", rg, args...)`，`cmd.Dir = root`，不給路徑參數（輸出就是相對路徑，不帶 `./`）。共同旗標：`--no-config --no-messages --hidden --no-require-git`（沒有 git 也讀 `.gitignore`，對齊 Go 走訪），每個強制排除各一個 `-g '!<名>'`（rg 的不含斜線 glob 比對任一層的名稱，資料夾與檔名都適用；清單是寫死的常數，沒有特殊字元）；`respectGitignore: false` 加 `--no-ignore-vcs`。

- files：`--files`。
- content：`--json --fixed-strings --max-filesize 1M`（**不用 `--max-columns`**：它會截掉命中所在的那段，見 4a-1 長行），大小寫不敏感時加 `--ignore-case`，**查詢字串一律放在 `-e` 後面、旗標最後再接 `--`**（查詢以 `-` 開頭也不會變成旗標）。只取 `type == "match"` 的行：`data.path.text`、`data.line_number`、`data.lines.text`、`data.submatches[0].start`（位元組，換算 column）。`path.bytes`（非 UTF-8 檔名）略過。
- 讀 stdout 用 `bufio.Reader`（JSON 一行可能很長：`lines.text` 長於 1 MiB 的那筆略過；讀 stdout 的單行上限 4 MiB，超過就丟掉那一行、繼續讀，不中止）。收滿上限就 cancel 子行程的 ctx 並 `Wait`，`truncated: true`。

### 4a-4 Go 走訪（沒有 rg 時）

- 把 `Search` 走訪裡「要不要略過這個資料夾／這個檔」的判斷抽成 `searchSkip`（或同名小函式），basename 與新模式共用；**basename 的深度限制與比對留在原處**。`search_engine_test.go` 照過即是證據。
- files：每個沒被略過的一般檔案收進 `files`（`filepath.ToSlash(rel)`）。
- content：先 `Lstat` 大小 > 1 MiB 略過；讀前 8 KiB 有 NUL 視為二進位略過；`bufio.Reader` 逐行讀（長於 1 MiB 的行丟掉、繼續下一行，與 rg 那邊同語意；不用 `Scanner`，它遇到長行會讓整檔中止）逐行比對：`caseSensitive` 用 `strings.Index`，否則兩邊 `strings.ToLower` 後找（rune 長度可能變的特殊字母不追求與 rg 完全一致，註解寫明）。每檔之間檢查 `ctx.Err()`。
- **兩個引擎不保證結果完全相同**（rg 會讀每一層的 `.gitignore`、`.ignore`，Go 只讀根的 `.gitignore`；排序也不同）；保證的是欄位與語意相同。寫進 `search_text.go` 檔頭。

### 4a-5 能力名

`info_handler.go` 加 `"fs.search.v2"`（註解：`POST /api/fs/search` 的 `mode: "files"` 與 `mode: "content"`）。`cmd/pdx/fs_search_register_test.go` 照 `fs_tree_register_test.go`：真 daemon mux、打 `/api/info` 看得到，再打一次 `mode: "files"` 拿到 200。

### 4a 測試（TDD，先紅再綠）

`search_text_test.go`，fixture 用 `t.TempDir()`（含 `node_modules/x.js`、`.gitignore` 列 `ignored/`、`.hidden/a.txt`、二進位檔、2 MiB 檔、中文行、行首是 `-` 的內容）。**每條行為在兩個引擎各跑一次**（table 加 `engine: rg|go`；`rg` 找不到時 `t.Skip`，mlab 有 rg）：
- files：列出一般檔、相對路徑、`/` 分隔；`node_modules`、`.git`、`*.log`、`.gitignore` 列的都不在；`.hidden/a.txt` 在；`respectGitignore: false` 時 `ignored/` 出現；上限 3 → 3 筆＋`truncated`。
- content：命中的 `path`／`line`／`column`；`column` 是 UTF-16：`"中文abc"` 找 `abc` → 3，**`"😀abc"` 找 `abc` → 3**（emoji 兩個 code unit；用 rune 數會錯成 2、用位元組會錯成 5）；大小寫（預設不敏感、`caseSensitive` 敏感）；查詢 `"-e"`、`"--files"` 當字面比對、不改變行為；二進位與 2 MiB 檔不出現；同一行兩處只回一筆；`preview` 截到 240 字元；**長行**：一行 5000 個字元、命中在第 3000 字 → 兩個引擎都回、`column` 3001、`preview` 含查詢字串；一行長於 1 MiB → 兩個引擎都不回、同檔下一行的命中照回；上限 → `truncated`。
- 逾時（引擎層）：Go 引擎用已取消的 ctx → `truncated: true`；rg 引擎用注入的慢 rg 腳本（`m.rgPath` 指向一支先印一筆再 sleep 的 shell）＋短期限 → 有那一筆且 `truncated`，子行程被收掉。
- 逾時（handler 層，打 HTTP）：注入會擋到期限的引擎 → **HTTP 200**、`truncated: true`；查 session 時期限就到（假 session provider 卡住）→ 維持既有錯誤碼，不是 200。
- `filters.excludeDirs` 或 `excludeBasenameGlobs` 非空 → 400（只有新模式；basename 照收）。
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

- 狀態在 `quick-open-store.ts`（zustand，非 persist）：`target: {hostId, sessionCode, sourceWorkspaceId, mode: 'files' | 'content'} | null`（`sourceWorkspaceId` 在**打開的當下**由入口算好存進來，Enter 時不再看作用中的窗格）、`open(target)`、`close()`；另有模組層快取 `filesCache: Map<'<hostId>:<sessionCode>', {root, files, truncated, at}>`。
- `QuickOpenDialog` 掛在 App 根層一次，`target` 有值才畫。打開時：有快取先用快取畫，背景重列一次（`AbortController`，關閉時中止）；沒有快取顯示「讀取中」。輸入即時重算（純前端，不發請求）。
- 鍵盤：↑↓ 移動、Enter 開檔、Esc 關閉、點外面關閉；焦點進來在輸入框、關閉後還給原本的元素。列表最多畫 50 列（不必虛擬清單）。`truncated` 時列表底下一列「結果可能不完整」（筆數到上限時寫「只列出前 N 個」）。
- 開檔：`openFileAsBufferDirect({name, path: join(root, rel), extension, size: 0, isDirectory: false}, {type: 'daemon', hostId}, {hostId, cwd: root, sessionCode, sourceWorkspaceId: target.sourceWorkspaceId})`。入口算 workspace 照檔案樹的做法：`lib/resolve-pane-workspace.ts` 的 `resolveWorkspaceId(paneId)`（⌘P 用傳進 handler 的 `pane.id`；檔案樹的鈕用自己的 `paneId`；不另寫第四份，#4117 另案）。
- 沒有 `fs.search.v2`：對話框只畫一列「這台主機的 daemon 太舊，更新後才能用快速開檔」。請求失敗：一列錯誤＋「重試」。

### 4b-4 入口

- `quick-open-shortcuts.ts` 在模組載入時 `registerTabShortcuts('tmux-session', { print: (_tab, pane) => open({hostId, sessionCode, mode: 'files'}) })`，在註冊模組的地方 import 一次（照 `browser-shortcuts.ts` 被 import 的位置）。
- 編輯器分頁也接 ⌘P：`registerTabShortcuts('editor', {print})`，`source.type === 'daemon'` 時在 `useSessionStore` 找這台 host 上 cwd 是該檔祖先的 session，取最長的那個；找不到就不動作。純函式 `sessionForFile(sessions, filePath)` 單獨測。
- 檔案樹工具列加放大鏡鈕（`MagnifyingGlass`，`aria-label`「搜尋檔案」），打開 `mode: 'files'`。
- 瀏覽器分頁的 ⌘P 仍是列印（不動）。選單上那一項的標題還是「Print」：不改 Electron（改了要重新打包 App），在 PR 說明註記。

### 4b 測試

- `fuzzy.test.ts`：子序列、不分大小寫、檔名優先（`src/foo/bar.ts` 與 `bar/foo.ts` 查 `foo`）、連續與分段開頭加分、空查詢、`limit`、`hits` 位置。
- `QuickOpenDialog.test.tsx`（假 API）：打開就列、輸入篩選、↑↓＋Enter 呼叫 `openFileAsBufferDirect` 帶絕對路徑與 sessionCode、**打開後切換作用中分頁到別的 workspace，Enter 仍帶打開時的 `sourceWorkspaceId`**、Esc 關閉且中止請求（斷言 `signal.aborted`）、第二次打開先畫快取再重列（斷言呼叫次數）、`truncated` 列、錯誤＋重試、沒有能力名不發請求。
- `quick-open-shortcuts.test.ts`：作用中分頁是 session → `print` 打開帶對的 host／session；瀏覽器分頁仍走列印 handler；`sessionForFile` 取最長祖先、別台 host 不算、`/a/bc` 不算在 `/a/b` 底下。
- `FileTreePane` 加一條：放大鏡鈕打開對話框。

PR 層：`pdx test spa-related -- <改到的來源> <測試> src/locales/locale-completeness.test.ts ${=G}`、`pdx test tsc-force`、eslint 改到的檔。

## PR 4c：SPA 內容搜尋＋開檔捲到該行（預估 550 行）

新檔：`lib/editor-reveal.ts`（待捲動的行）、`components/quick-open/ContentResults.tsx` 與測試；改：`types/fs.ts`（`FileInfo.line?`、`column?`）、`file-open-bootstrap.ts`（`defaultTabOpener` 記下要捲的行）、`MonacoWrapper.tsx`／`EditorPane.tsx`（消化它）、`QuickOpenDialog.tsx`（內容模式）、`FileTreePane.tsx`（放大鏡鈕改成兩種都能進，見下）、語系檔。

### 4c-1 `FileInfo.line`（git 線會用，ready 時點名）

- `types/fs.ts` 的 `FileInfo` 加 `line?: number`、`column?: number`（1 起算；`column` 是 UTF-16 欄位）。
- `lib/editor-reveal.ts`：模組層 `Map<paneId, {line, column}>`＋訂閱（`useSyncExternalStore`，照 `file-tree-memory` 的做法）：`requestReveal(paneId, pos)`、`takeReveal(paneId)`（取了就刪）、`usePendingReveal(paneId)`。**key 用窗格 id，不用 buffer key**：同一檔可能同時開在別的分頁的次要窗格（共用 buffer），用 buffer key 會被那個已經掛著的編輯器先取走。窗格釋放時清掉（`pane-release.ts` 的 `releasePane`，同檔案樹的記憶）。
- `defaultTabOpener`：`file.line` 有值時，在 `openSingletonTab` 回傳 `tabId` **之後**，取那個分頁的主窗格 id（`getPrimaryPane(tab.layout).id`）`requestReveal(paneId, {line, column: column ?? 1})`。zustand 的更新是同步的、React 的重畫在之後，所以新窗格 mount 時已經看得到。主窗格已開著同檔 → 那個窗格捲；只開在次要窗格 → 新開的分頁捲（跟現在 singleton 的行為一致，不另改）。所有經 opener 開檔的路徑（快速開檔、內容搜尋、檔案樹、終端機連結、日後 git 檢視）自動支援。
- `EditorPane` 用 `usePendingReveal(paneId)` 訂閱（mount 時與之後的 request 都會觸發重畫）：
  - raw：把 `reveal` 交給 `MonacoWrapper`（新 prop `reveal`、`onRevealed`）；`MonacoWrapper` 在編輯器已 mount 且 `reveal` 有值時 `ed.setPosition({lineNumber, column})`、`ed.revealLineInCenter(line)`，再呼叫 `onRevealed` → `takeReveal(paneId)`。行數超過檔案時 Monaco 自己夾到最後一行。mount 時的捲動在 `restoreViewState` **之後**，才不會被存下的捲動位置蓋掉。
  - wysiwyg（markdown 預設）：有 `reveal` 就 `takeReveal` 丟掉（含已經掛著、之後才收到 request 的情形，靠同一個訂閱），避免切到原始碼模式時才突然跳行。不做 Tiptap 的行定位（見「不做」）。
  - buffer 還在 Loading：不消化，等 `MonacoWrapper` mount 再取。

### 4c-2 內容搜尋 UI

- 對話框上方兩顆切換：「檔案」「內容」（`role="tablist"`）；⌘P 開「檔案」，對話框裡 `Tab` 鍵在兩者間切換（輸入框內容保留）。**不加 ⌘⇧F**：要改 Electron 選單、重新打包 App，留給之後（見「不做」）。
- 檔案樹的放大鏡鈕開「內容」模式（檔名篩選有 ⌘P 了，樹上的鈕給內容搜尋比較有用）。4b 的那顆鈕在 4c 改成開內容模式，測試跟著改。
- 內容模式：輸入停 250 ms 才送、少於 2 個字不送；新請求送出前中止上一個（`AbortController`）；「區分大小寫」一個切換鈕（`Aa`，`aria-pressed`）。結果依檔案分組（檔案一列＋其下每個命中一列：行號＋`preview`，命中字標粗），↑↓ 只在命中列間移動，Enter 開檔帶 `line`／`column`。`truncated` 底下一列「結果可能不完整」（筆數到上限時寫「只列出前 N 筆」）。
- 結果與查詢存在 `quick-open-store`（不放元件 state）：關掉再打開（同一個 host＋session）還在。

### 4c 測試

- `editor-reveal.test.ts`：request／take；take 之後空；訂閱收到通知；`releasePane` 之後清掉。
- `file-open-bootstrap.test.ts` 加：`line` 有值時 `requestReveal` 用的是開出來（或切過去）那個分頁的主窗格 id；沒有 `line` 不記。
- `MonacoWrapper.test.tsx`（現有測試怎麼假 Monaco 就照做）：mount 時有 `reveal` → `setPosition`＋`revealLineInCenter`，且在 `restoreViewState` 之後，接著 `onRevealed`；已 mount 後才給 `reveal` → 也捲。
- `EditorPane`：wysiwyg 已掛著、之後才 `requestReveal` → 被丟掉（`takeReveal` 後為空），切到 raw 不捲。
- 整合（**真的 `TabContent`**、真的 `useTabStore`、`useEditorStore`，只假 Monaco 與網路；照 `WorkerDeckPane.tab-switch.test.tsx`）：(a) 檔案已開在主窗格且作用中 → 從內容結果開同一檔第 40 行 → 沒有開新分頁、那個編輯器捲到 40；(b) 同一檔只開在別的分頁的次要窗格 → 開第 40 行 → 新分頁的編輯器捲到 40，次要窗格那個不動（待捲行沒被它取走）。
- `ContentResults`／對話框：250 ms 防抖（fake timers）、少於 2 字不送、新輸入中止舊請求、分組畫法、↑↓ 跳過檔案列、Enter 帶 line／column、區分大小寫帶進請求、關掉再開結果還在、`Tab` 切模式保留輸入。

PR 層同 4b；`MonacoWrapper`、`EditorPane`、`file-open-bootstrap` 是大量被引用的檔，related 改列它們的直接測試檔（接力備忘的死路）。

## 突變測試

每張只對新增的測試，一次一處、前後 `git status` 為空：4a 拿掉 `-e`／`--`（查詢 `-e` 那條要紅）、column 改成位元組、column 改成 rune 數（emoji 那條要紅）、preview 改成從行首起算（長行那條要紅）、拿掉上限判斷、拿掉 `--no-require-git`、Go 引擎拿掉二進位略過、`Start` 失敗不退回；4b 拿掉檔名優先、拿掉 Esc 的 abort、快取不用；4c 拿掉 `requestReveal`、mount 時順序對調（先捲再 `restoreViewState`）、拿掉訂閱（已開著的檔不捲）、key 改回 buffer key（次要窗格那條要紅）、wysiwyg 不丟（那條要紅）、防抖拿掉。

## 不做

regex 搜尋、取代、⌘⇧F（要改 Electron 選單＋重新打包）、Tiptap（wysiwyg）的行定位、搜尋結果即時更新（檔案變了要重搜）、跨 session 或整個 workspace 搜尋、選單「Print」改名、虛擬清單。
