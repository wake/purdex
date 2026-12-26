# 編輯器止血 第 3 期（檔案樹）實作 plan

Spec：`docs/specs/2026-12-21-editor-stop-bleeding-spec.md` §7.1 與 §7.1.1。本檔只寫「怎麼做」與 spec 沒寫到的決定。

三張 PR，依序：**3a** daemon → **3b** SPA 唯讀樹 → **3c** SPA 改動與監看。3a 單獨出版時沒有用戶端呼叫它；3b 對舊 daemon（沒有 `tree/list`，回 404 或 405）在樹裡顯示「這台主機的 daemon 太舊」一列，不壞別的。

## 現況（2026-12-26 盤點，行號以現場為準）

- `internal/module/fs/module.go:44` `RegisterRoutes`，一條一行 `mux.HandleFunc("POST /api/fs/…", …)`；`m.sessions` 是 `session.SessionProvider`。
- `search_handler.go:146-175` 是「查 session → 取 cwd → 驗證」：`session.GetSessionWithin(ctx, m.sessions, code)`、`info.Cwd`（tmux `#{session_path}`）、`validateNotSystemPath`（`:192`）、`EvalSymlinks`。
- 錯誤：`handler.go:55` `jsonError(w, msg, status, code)` → `{error, code}`；`errors.go:43` `fsError(w, err)` 把 `fs.ErrExist`→409 `exists`、`ErrNotExist`／`ENOTDIR`→404 `not_found`、權限→403；`badBody`、`limitBody`。
- 不覆蓋改名：`rename.go:12` `renameNoReplace` → `lockPaths` → `atomic.go:294` `moveNoReplace` → `m.ops.renameExcl(from, to)`；系統呼叫在 `clone_darwin.go:16`（`RenameatxNp(AT_FDCWD,…, RENAME_EXCL)`）與 `clone_linux.go:15`（`Renameat2(…, RENAME_NOREPLACE)`）。`os.Root` 不給 fd，但 `Root.Open(dir)` 回的 `*os.File` 有 `Fd()`。
- 測試：`module_test.go:57` `newTestFsModule(t, provider)`、`:21` `newFakeSessionProvider().setCwd(code, cwd)`；`handler_test.go:34` `postJSON`。裝置身分用 `devices.WithPrincipal(ctx, p)`（`internal/devices/devices.go:67`）。
- 監看：`watch.go` 對每條路徑 `os.Stat`，資料夾也行（看資料夾本身的 mtime，直接子項新增、刪除、改名時會變）。SPA `lib/editor-watch.ts:25` `watchLists` 只收 editor 窗格，`:94` `send` 整份取代，`:178` `handleFsEvent` → `reconcileFiles`（沒有 buffer 就跳過）。
- SPA 可重用：`applyPathMutation(source, from, to)`（`components/editor/storage/storage-actions.ts:137`，改名後換分頁與 buffer 的單一入口，檔案與資料夾都處理）；`DeleteConfirmDialog`（`storage/DeleteConfirmDialog.tsx:15`）；`fileIconForPath(path, {isDir, expanded})`（`lib/file-icon.ts:99`）；`openFileAsBufferDirect(file, source, ctx)`（`lib/register-modules/file-open-bootstrap.ts:161`）；`@tanstack/react-virtual` 已在依賴。
- 刪檔的橫幅（`EditorConflictBanner.tsx:25`）：「保留我的」只關橫幅；「存回」以 `expected: 'missing'` 寫入，重新建立檔案（`useEditorConflictFlow.ts:43`）。
- 新 pane kind 的接觸點（照 `editor-buffers`）：`types/tab.ts` union、`register-modules/editor-module.tsx` `panes`、`lib/pane-labels.ts` 標題與圖示、`lib/route-utils.ts:142` `tabToUrl`（switch 沒有 default）、`lib/profile/host-identity.ts:508` `mapContent`（帶 `hostId` 的要加 case）。不加進 `pane-weight.ts` 的 light 名單（有自己的 fetch）。persist 不用升版。
- 右鍵選單：`components/PaneLayoutRenderer.tsx:132-176`，`extraItems` 加項目、`onAction` 加分支；`useTabStore.splitPane(tabId, paneId, 'h', content)` 新窗格在右邊。

## PR 3a：daemon（預估 450 行）

新檔 `internal/module/fs/tree.go`、`tree_test.go`；改 `module.go`（四條路由）、`search_handler.go`（抽出共用函式）、`clone_darwin.go`／`clone_linux.go`（加 `renameExclAt`）、`cmd/pdx/device_scope_test.go`（守門測試已涵蓋 `/api/fs` 前綴，確認新路由也被擋，必要時補一條）。

### 3a-1 抽出 session 根的解析

- `resolveSessionCwd(ctx, code) (string, int, string, error)`：回 `EvalSymlinks` 後的絕對路徑，或 status 與 code。`search_handler.go` 改呼叫它，**系統路徑檢查留在搜尋那邊**（樹允許 `$HOME`，spec §7.1.1）。搜尋既有測試不動、照樣過。
- 樹這邊：缺 `sessionCode` 400 `invalid_request`；session 查不到或 cwd 空 404 `session_not_found`（搜尋維持 400，只增不改）。

### 3a-2 共同前置 `openTree(w, r, req) (*os.Root, string, bool)`

1. `devices.PrincipalFrom(r.Context())` 是裝置 → 403 `device_forbidden`。
2. `root.kind` 不是 `session-cwd` → 400；解析根；`os.OpenRoot(abs)`，打不開 → 404 `session_not_found`（目錄被刪）。
3. 相對路徑驗證 `relOK(p)`：不能是絕對路徑、`filepath.Clean` 後不能以 `..` 開頭 → 400 `outside_root`。真正的邊界是 `os.Root`。它的逃逸錯誤沒有公開的 sentinel，**不比對錯誤字串**：`treeError(w, abs, rel, err)` 在 `os.Root` 回錯誤時，先看 `errors.Is` 的 `ErrNotExist`／`ErrExist`／`ErrPermission` 照 `fsError` 對應；其餘的錯誤再做一次事後診斷：`filepath.EvalSymlinks(join(abs, rel))`（或它最深的存在的上層）不在 `abs` 底下就回 400 `outside_root`，否則交給 `fsError`。診斷只決定錯誤碼，安全仍由 `os.Root` 擋（診斷判錯最多是回錯的碼，不會放行）。
4. handler 一律 `defer root.Close()`。
5. **威脅模型**：邊界擋的是「請求內容」（相對路徑、根內的符號連結）讓 daemon 碰到根外。不擋同一台主機上的其他行程在請求進行中把根內的資料夾搬出去：那些行程與 daemon 同一個使用者，而這組端點的管理權杖本來就能用絕對路徑端點寫任何地方，擋了也沒有提高門檻。`os.Root` 本身也是這個語意。寫進 `tree.go` 檔頭註解。

### 3a-3 四個端點

- **list**：`root.Open(path)` → `Stat` 不是資料夾 400 `not_dir` → 迴圈 `f.ReadDir(1024)` 直到 `io.EOF`，**先濾隱藏檔再計數**（`showHidden` 為 false 時略過 `.` 開頭），收到第 5001 個可見項就停、截到 5000、`truncated: true`。每項：`DirEntry.Info()`（Lstat 語意）取 `size`、`mtime`（UnixMilli）、`isSymlink`；符號連結再 `root.Stat(join(path,name))`，成功且是資料夾才 `isDir: true`，失敗（外指或斷掉）`isDir: false`。不排序（SPA 排）。回 `{root: abs, entries, truncated}`。
- **create**：`path` 是根 400；`kind: "file"` → `root.OpenFile(path, O_CREATE|O_EXCL|O_WRONLY, 0o644)` 後關掉；`"dir"` → `root.Mkdir(path, 0o755)`；其他 kind 400。回 201 `{path}`。
- **rename**：`from`、`to` 任一是根 400；`to` 在 `from` 底下（`to == from` 或前綴 `from + "/"`）400 `invalid_request`（沿用 `errIntoSelf` 的意思）。先 `lockPaths(join(abs,from), join(abs,to))`，鎖內再 `root.Open(dir(from))`、`root.Open(dir(to))` 取 fd（縮短開 fd 到改名之間的窗口），呼叫 `m.ops.renameExclAt(fromFd, base(from), toFd, base(to))`。只改大小寫（`strings.EqualFold` 且同資料夾）時，不覆蓋旗標在大小寫不敏感的檔案系統會回 `EEXIST`：比照 `rename.go` 既有的大小寫處理（先看它怎麼做，照抄；沒有就回 409，不另寫）。不支援 `RENAME_EXCL` 的檔案系統（`ENOTSUP`／`EINVAL`）回 500 `io_error`，**不退回 link＋remove**（那條路沒有 root 保護）。
- **delete**：`path` 是根 400；先 `root.Lstat(path)` 不存在 404；`root.RemoveAll(path)`。符號連結本身被刪，不跟進去（`RemoveAll` 的行為，測試釘住）。
- 成功狀態：list 200、create 201 `{path}`、rename 與 delete 204 空 body，測試逐一斷言。

### 3a-4 `renameExclAt`

`clone_darwin.go`：`unix.RenameatxNp(fromDir, from, toDir, to, unix.RENAME_EXCL)`；`clone_linux.go`：`unix.Renameat2(fromDir, from, toDir, to, unix.RENAME_NOREPLACE)`。`m.ops` 加 `renameExclAt` 欄位（預設指向它），測試可注入。

### 3a 測試（TDD，先紅再綠）

`tree_test.go`，用 `newFakeSessionProvider().setCwd("s1", t.TempDir())`：
- list：資料夾與檔案欄位正確；隱藏檔預設不列、`showHidden` 列；5001 個檔 → 5000 筆＋`truncated`；路徑是檔案 → `not_dir`；不存在 → 404。
- 符號連結：指向根內資料夾 `isDir: true`、`isSymlink: true`；指向根外資料夾 `isDir: false`；`list` 的 `path` 經由外指連結進去 → 400 `outside_root`；兩層連結（根內連結 → 根內連結 → 根外）、目標是 `../..` 的相對連結，也都 400 `outside_root`；`create`、`rename`、`delete` 各有一條經外指連結的案例；`path: "../x"`、`"/etc"` → 400。
- list 的上限與隱藏檔：4999 個可見＋10 個隱藏 → 預設回 4999、`truncated: false`；`showHidden` 回 5000、`truncated: true`。
- create：檔案與資料夾建立；已存在 → 409 `exists`，原檔內容不變；上層不存在 → 404；`path: ""` → 400。
- rename：成功；目標已存在 → 409 且兩邊內容都不變；搬進自己底下 → 400；`to` 經外指連結的資料夾 → 400 `outside_root` 且沒有東西被搬出去；根 → 400。
- delete：檔案、整個資料夾；連結只刪連結、目標還在；根 → 400；不存在 → 404。
- session：缺 code 400；查不到 404 `session_not_found`；根目錄被刪 404。
- 裝置身分：四個端點帶 `devices.WithPrincipal` → 403，且檔案系統沒變。
- 根是 `$HOME`（用 `t.Setenv("HOME", tmp)` 讓 tmp 成為 home）→ 可以 list。
- 搜尋：既有 `search_handler_test.go` 照過（抽函式不改行為）。

PR 層：`pdx test go-changed ./internal/module/fs/ ./cmd/pdx/`、`pdx test lint`。不改鎖、不加 goroutine，不跑 race。

## PR 3b：SPA 唯讀樹（拆兩張：3b1 元件、3b2 接進 App）

**3b1**（還沒有入口，使用者看不到）：`fs-tree-api.ts`、`file-tree-sort.ts`、`file-tree-memory.ts`、`FileTreePane.tsx`、`FileTreeRow.tsx` 與它們的測試、語系 key，約 12 檔。**3b2**：能力名 `fs.tree.v1`、狀態列「檔案」按鈕、右側面板 `files`、`releasePane` 清理、切走再切回的回歸測試，約 12 檔（見 3b-5）。

新檔：`spa/src/lib/fs-tree-api.ts`（四個端點的用戶端，3b 只用 list）、`spa/src/lib/file-tree-memory.ts`、`spa/src/lib/file-tree-sort.ts`、`spa/src/components/file-tree/FileTreePane.tsx`、`FileTreeRow.tsx`，與各自的測試。改：`types/tab.ts`、`editor-module.tsx`、`pane-labels.ts`、`route-utils.ts`、`host-identity.ts`、`PaneLayoutRenderer.tsx`、`PaneContextMenu.tsx`（action 型別）、`locales/en.json`、`zh-TW.json`。

### 3b-1 API 用戶端 `fs-tree-api.ts`

- `treeList(hostId, sessionCode, path, showHidden, signal)`，走 `DaemonBackend` 既有的 `post`（或同檔 export 的 host 請求 helper，照 `fs-backend-daemon.ts` 現有做法，錯誤帶 `status` 與 `fsCode`）。不加進 `FsBackend` 介面（這組是相對路徑、以 session 為根，不是通用後端）。
- 404 且 `fsCode` 不是 `not_found`／`session_not_found`（即路由不存在）→ 拋 `TreeUnsupportedError`。

### 3b-2 排序 `file-tree-sort.ts`

`sortEntries(entries)`：資料夾在前，`Intl.Collator(undefined, {numeric: true, sensitivity: 'base'})` 比名稱，名稱相同再用二進位順序（穩定）。測試：`file2` < `file10`、資料夾在前、大小寫只差的兩個名稱順序固定。

### 3b-3 元件外的狀態 `file-tree-memory.ts`

以 **`treeId`** 為 key 的模組層 `Map`（不用 pane id：`detachPane` 搬到別的分頁時用 `createTab(pane.content)` 建新的 pane id，`useTabStore.ts:861`；`treeId` 放在 pane content 裡會跟著搬）（照 `lib/relay-prompt-draft-memory.ts`），每個值：`expanded: Set<string>`（相對路徑，`""` 恆展開）、`children: Map<string, {entries, truncated, error?}>`、`scrollTop`、`selected`。export `getTreeMemory(paneId)`、`forgetTreeMemory(paneId)`，外加 zustand 的小 store 讓元件訂閱變動（或在元件內用 `useSyncExternalStore`；照 repo 既有的模組記憶怎麼通知元件，挑同一種）。窗格關閉時清掉：在 `lib/tab-lifecycle.ts` 的 `closePane`（`:128`）與 `closeTab`（`:17`）裡，對被關掉的 `file-tree` 內容呼叫 `forgetTreeMemory(content.treeId)`（照同檔對 browser 的 `destroyBrowserViewIfNeeded` 做法）。`detachPane` 不走這兩條，所以搬窗格不會清。
隱藏檔切換：`useFileTreePrefsStore`（persist，一個 `showHidden: boolean`）。

### 3b-4 元件

- `FileTreePane`（props 照其他 pane：`paneId`、`content: {kind:'file-tree', hostId, sessionCode}`）：掛載時若根沒有 `children` 就 list 根；展開時 list 那一層（已有就直接畫，背景再列一次更新）。工具列三圖示（新增檔案、新增資料夾在 3b 先不放，3c 才加；3b 只有顯示隱藏檔），根目錄名稱放工具列左邊。捲動容器 `onScroll` 寫回 `scrollTop`，掛載時還原。
- 扁平化：展開的節點依序攤平成列陣列，交給 `@tanstack/react-virtual`（列高固定）。
- `FileTreeRow`：縮排 `8 + depth*16`、展開箭頭（`CaretRight`／`CaretDown`）、`fileIconForPath`、名稱；選取高亮；鍵盤上下移動選取、右鍵展開、左鍵收合、Enter 開檔或切換展開（照 `StorageRow` 的按鍵）。`truncated` 的層最後加一列「還有更多，沒有列出」。錯誤的層加一列錯誤訊息＋「重試」。
- 開檔：`openFileAsBufferDirect({name, path: join(rootAbs, rel), extension, size, isDirectory: false}, {type:'daemon', hostId}, {hostId, cwd: rootAbs, sourceWorkspaceId: <照 StoragePane.resolveWorkspaceId 從 pane 反查>, sessionCode})`。
- `TreeUnsupportedError` → 整個樹顯示一列「這台主機的 daemon 太舊，更新後才能用檔案樹」。

### 3b-5 入口與面板（3b2；2026-12-26 lead 選 A：比照變更面板）

- daemon：`internal/core/info_handler.go` 的 `capabilities` 加 `"fs.tree.v1"`（註解寫 `POST /api/fs/tree/{list,create,rename,delete}`），測試照既有能力名的測試（真模組註冊、打 `/api/info` 看得到）。SPA：`stores/useNexHostStore.ts` 加 `selectFsTreeV1(hostId)`，照 `selectGitFileV1`。
- `lib/conversations/panel-memory.ts`：`PanelContent` 加 `{ kind: 'files'; hostId: string; sessionCode: string }`；`StepPanelContent` 也排除 `files`。寬度用預設的 42%。
- `components/file-tree/FilesButton.tsx`：照 `ChangesButton`（圖示 `FolderOpen`、`aria-label`、`aria-pressed`，再按一次 `closePanel`），沒有 `fs.tree.v1` 回 null。掛在 `components/deck/SessionStatusRow.tsx` 的 `actions`，放在 `ChangesButton` 旁邊（用 fragment 包兩個）。`WorkerDeckPane` 不加（執行體沒有 tmux session）。
- `components/deck/SessionRightPanel.tsx`：`content.kind === 'files'` 時畫 `FileTreePane`，標題用 i18n「檔案」。
- `FileTreePane` 的 props 從 `PaneRendererProps` 改成 `{ treeKey, paneId, hostId, sessionCode }`：`treeKey` 是 pane key（記憶的 key），`paneId` 給 `resolveWorkspaceId`。3b1 的 `FileTreeContent` 本地型別與 `treeId` 拿掉。
- 記憶歸屬抽成純函式 `treeMemoryBelongs(mem, hostId, sessionCode): boolean`（`file-tree-memory.ts`），render 與 effect 都用它，直接寫單元測試（lead 指示：3b1 存活的那處突變由此擋下）。
- `lib/conversations/pane-release.ts` 的 `releasePane` 加 `forgetTreeMemory(paneId)`。

### 3b 測試

- `file-tree-sort.test.ts`（上述）。
- `FileTreePane.test.tsx`：假 API；根列出、資料夾在前；展開才 list 子層（斷言呼叫次數）；隱藏檔切換重列且帶 `showHidden`；`truncated` 列；錯誤列＋重試；點檔案呼叫 `openFileAsBufferDirect` 且路徑是絕對路徑；舊 daemon 的訊息。
- `FileTreePane.tab-switch.test.tsx`（3b2）：照 `WorkerDeckPane.tab-switch.test.tsx`，真的 `TabContent`、`keepAliveCount: 0`；測試用的 pane 元件畫 `SessionRightPanel` 或直接畫 `FileTreePane`（以 pane key 為 `treeKey`）。展開兩層、選一列、設 `scrollTop` → 切到別的分頁（斷言已卸載）→ 切回：面板還開著，展開、選取、`scrollTop` 都還在，且沒有重新 list 已記住的層就畫出內容。`releasePane` 之後 `getTreeMemory(key)` 是空的。
- `FilesButton.test.tsx`：沒有 `fs.tree.v1` 不出現；按一下 `openPanel` 帶 `{kind:'files', hostId, sessionCode}`、`aria-pressed`；再按一下關掉。
- `treeMemoryBelongs` 的單元測試；`SessionRightPanel` 畫 `files` 的一條；能力名的 Go 測試。

PR 層：`pdx test spa-related -- <改到的來源檔> <十個守門檔>`、`pdx test tsc-force`、eslint（改到的檔）。語系檔不列進 related，另跑 `locales/locale-completeness.test.ts`。

## PR 3c：SPA 改動與監看（預估 600 行）

拆兩張（每張程式＋測試 ≤800 行）：**3c1** 新增、改名、右鍵選單（3c-1、3c-2、3c-4；選單先放改名與複製兩項）；**3c2** 刪除與三道保護、監看（3c-3、3c-5；選單補「刪除」）。

改：`fs-tree-api.ts`（create／rename／delete）、`FileTreePane.tsx`、`FileTreeRow.tsx`、新檔 `FileTreeContextMenu.tsx`（或沿用 `components/Menu.tsx`）、`lib/editor-watch.ts`、`file-tree-memory.ts`、語系檔。

### 3c-1 新增

工具列加「新增檔案」「新增資料夾」。目標資料夾＝選取的資料夾，選取是檔案就用它的上層，沒選就是根；先展開它，在它的子層最上面插一列輸入框（記在 memory 的 `draft: {parent, kind, name}`，所以切走再切回還在）。Enter → `treeCreate`；409 → 輸入框下方「已經有這個名稱」，輸入框保留；成功 → 重列那一層、選取新項；檔案則接著開編輯器。Esc 或失焦（名稱空白時）取消。名稱含 `/` 或是 `.`／`..` 在送出前擋下。

### 3c-2 改名

右鍵「改名」或選取後按 Enter（Enter 在 3b 是開檔：改成**F2 與右鍵改名**，Enter 維持開檔，避免改掉 3b 的行為；spec 寫 Enter，這裡以 F2 為準並回寫 spec）。列變成輸入框，預選主檔名不含副檔名。送出 `treeRename`；409 同上；送出前先查目標：`useEditorStore` 裡有任何 key 等於 `daemon:<hostId>:<新絕對路徑>` 或以 `daemon:<hostId>:<新絕對路徑>/` 開頭的 buffer（例如刪除後留下、還沒存回的那份）→ 不送，輸入框下方「已經有開著的同名檔案」。否則 `applyPathMutation` 的 `renameBuffer` 會蓋掉它（`useEditorStore.ts:275`）。成功 → 重列兩邊的層、`applyPathMutation({type:'daemon', hostId}, join(rootAbs, from), join(rootAbs, to))`，讓開著的分頁與 buffer 換到新路徑（未存內容跟著走）。展開狀態與選取中的路徑在 memory 裡同步換前綴。

### 3c-3 刪除

右鍵「刪除」或 ⌫（macOS 的 Delete 鍵）。`DeleteConfirmDialog`：`paths` 是要刪的那一條；資料夾時 `message` 寫「連同裡面的所有內容」；`note` 點名底下「有未存內容」的檔案：buffer key 是 `daemon:<hostId>:<絕對路徑>`（`lib/editor-buffer-key.ts`），找 key 等於 `daemon:<hostId>:<目標>` 或以 `daemon:<hostId>:<目標>/` 開頭、`isDirty` 的 buffer，路徑從 key 去掉前綴得到（含沒有分頁的孤兒 buffer）。確認 → `treeDelete` → 重列上層、清掉 memory 裡那個前綴的展開與選取。**不碰 buffer 與分頁**：開著的檔案由第 2 期監看收到 `missing`，出現「檔案已從磁碟刪除」橫幅，「存回」會重新建立。測試要釘住：刪除後 dirty buffer 的內容還在、`closeBuffer` 沒被呼叫。

**刪除的三道保護（layla 12-26 指示，各有測試）**：(a) 確認框打開時焦點在「取消」，直接按 Enter 不會刪；(b) 文字寫明「刪除後無法復原」，資料夾時寫出資料夾名稱與「連同裡面的所有內容」；(c) 列正在改名或新增（輸入框有焦點）時，⌫ 只是刪字，不觸發刪除。`DeleteConfirmDialog` 若預設焦點在確認鍵，加一個參數改掉，筆記區照舊。

### 3c-4 右鍵選單

改名、刪除、複製路徑（絕對）、複製相對路徑。用 repo 既有的選單元件（`components/Menu.tsx`），不自己寫浮層。根那一列只有複製兩項。

### 3c-5 監看

- `file-tree-memory.ts` export `watchedDirs(hostId): string[]`：所有這個 host 的樹裡，展開中的資料夾的絕對路徑（含根），依「最近展開」排序；memory 變動時通知 `editor-watch`（`requestSend(hostId)` 之類；照 `editor-watch.ts` 現有的觸發方式，可能是訂閱 `useTabStore`，這裡加一個訂閱 tree store）。
- `editor-watch.ts` `watchLists`：先收 editor 檔案，再補資料夾，合計到 `MAX_WATCH_PATHS` 為止（編輯器優先）。
- `handleFsEvent`：`reconcileFiles` 照舊；另外把事件裡的路徑交給 `notifyTreeDirsChanged(hostId, paths)`，樹對「展開中且路徑相同」的層重列（同一層的重列合併，進行中的那次完成後最多再補一次）。
- 只列層、不比對內容：資料夾 mtime 變了就重列，沒變就不動。

### 3c 測試

- 新增：檔案與資料夾；409 留在輸入框並顯示訊息；Esc 取消不送請求；含 `/` 擋下；新檔案建好後開編輯器；輸入中切走再切回，輸入框與文字還在。
- 改名：目標已有 buffer（dirty 的孤兒）→ 不送請求、buffer 內容不變；成功後呼叫 `applyPathMutation` 帶絕對路徑；資料夾改名後，裡面展開的子資料夾仍展開；409 不動。整合測試一條：開著且 dirty 的檔案被改名 → 分頁的路徑換新、buffer 內容不變（真的 `useEditorStore` 與 `useTabStore`）。
- 刪除：確認框內容（資料夾字樣、dirty 檔案點名：資料夾底下的子孫、同檔開兩個窗格只列一次、別台 host 同路徑的不列、`/a/bc` 不算在 `/a/b` 底下）；取消不送請求；確認後重列；dirty buffer 內容保留且未被關閉。
- 監看：`watchLists` 合併順序與上限（199 個編輯器檔＋5 個資料夾 → 只送 1 個資料夾）；資料夾事件觸發那一層重列、沒展開的不重列；編輯器既有監看測試照過。

PR 層同 3b，另外 `lib/editor-watch.ts` 的既有測試在 related 裡。

## 突變測試

每張 PR 只對新增的測試做，一次一處、前後 `git status` 為空：3a 拿掉 `showHidden` 判斷、改 5000 上限、`O_EXCL` 拿掉、`renameExclAt` 換成一般 rename、拿掉裝置檢查、刪根檢查；3b 拿掉 memory 還原（`scrollTop`、`expanded`）、排序的 `numeric`；3c 拿掉 `applyPathMutation` 呼叫、刪除時誤呼叫 `closeBuffer`、`watchLists` 的優先序。

## 不做

拖放、多選、git 著色、compact folders、復原、檔名篩選（第 4 期的 ⌘P 涵蓋）、在 Electron 本機或 App 內儲存開樹。
