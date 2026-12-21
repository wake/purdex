# 25｜檔案樹與編輯器：orca 的做法，以及 Purdex 的檔案與編輯器要修還是要換

取樣：orca@193a79ad（v1.4.316，2026-12-20）｜Purdex main@fded08d32（alpha.789）

證據標示：【確定】＝讀過程式碼，行為可從程式碼直接推出；【推測】＝合理推論但沒有實機驗證，或要查相依套件才能確認。全文沒有實機操作。

---

## 1. 結論

1. **不要整塊搬 orca 的編輯器與檔案樹。** orca 的 `components/editor` 有 758 個檔、約 9.2 萬行（不含測試），檔案樹另有 126 檔、約 1.8 萬行，主行程的檔案層又約 5 千行，並且全部綁在 orca 自己的 `AppState`／`OpenFile` slice、runtime 擁有者、WSL／SSH 路徑旗標與 i18n 上。Purdex 要的是「在 session 脈絡裡看檔、小改」，搬過來等於接手一個 IDE 的維護成本。
2. **建議就地修，並從 orca 挑「小而純」的做法抄**：Monaco 本地打包（不走 CDN）、寫入前比對磁碟簽章、自寫回聲抑制、Markdown 往返閘門、檔名自然排序。這幾個單元合計不到 1 千行，沒有 orca 內部相依。
3. **Purdex 現在最嚴重的不是「功能少」而是「會掉資料」**：儲存是盲寫（沒有任何衝突檢查）、外部改檔時 buffer 髒了只印 console.warn、關窗／換檔會靜默丟掉未存內容、二進位或非 UTF-8 檔會被解碼成 U+FFFD 再存回去。這四條不修，加多少功能都不能放心用。
4. **還有一個更根本的落差：Purdex 沒有「遠端主機檔案樹」。** UI 裡唯一的樹是 In-App Storage（IndexedDB 裡的筆記區），daemon 的 `/api/fs/list` 沒有任何畫面在用。遠端檔案只能從終端機路徑連結點開，沒有 Quick Open、沒有內容搜尋、沒有檔案監看。
5. **分期**：P0 止血（S）→ P1 安全寫入與衝突處理（M）→ P2 daemon 檔案監看（M）→ P3 session cwd 檔案樹（L）→ P4 Quick Open 與內容搜尋（M）→ P5 草稿復原與 Markdown 補強（M）。P0 到 P2 做完，現有編輯器才算「可以信任」；P3 以後才是新功能。
6. **總工作量 L～XL**（六個 PR 以上），其中 P0–P2 是 M 級別、約三個 PR。
7. **不做**：vim 模式、LSP／格式化、Jupyter、git blame、TextMate 語法層、SSH 上傳、artifact 分享、minimap 之外的外觀選項。
8. **需要使用者先回答的一題**：「檔案和編輯器是垃圾」指的是**遠端主機上的檔案**，還是 **In-App Storage（筆記區）**？兩者是兩套完全不同的程式碼，修法優先順序不同（見第 9 節）。

---

## 2. orca 的功能面

### 2.1 檔案樹（右側面板 Files）
來源：`docs/site/content/docs/editing/file-explorer.mdx`。

- **即時追蹤**：新增、改名、刪除、移動都對映到實際檔案系統操作，外部（例如 agent）造成的變動即時出現在樹上。
- **排序**：資料夾在前，檔名用**自然排序**（`9`、`99`、`100`）。同一套排序也用在 SSH、遠端 runtime、Source Control 樹、資料夾選擇器與手機版（`src/shared/file-listing/file-name-sort.ts`）。
- **Compact folders**：單一子資料夾鏈合併成一列，可在工具列切換（`file-explorer/tree/use-compact-folders.ts`）。
- **大目錄**：本地列舉有上限（`DIRECTORY_LISTING_MAX_ENTRIES = 100_000`、保留 8 MiB，`shared/file-listing/directory-listing-budget.ts`）；SSH／遠端資料夾分頁載入，捲動時載入更多（`tree/file-explorer-dir-pages.ts`、`use-file-explorer-load-more.ts`）；名稱篩選在工作區太大、列舉被截斷時會改搜完整本地檔案清單。
- **sparse checkout**：樹會限縮到 checkout 的目錄。
- **git 狀態著色**：untracked、modified、staged、ignored；`use-file-explorer-ignored-paths.ts` 處理被忽略的路徑。
- **右鍵動作**：丟棄、stage、改名、Copy Path、Copy Relative Path（可自訂快捷鍵）、Reveal in Finder、Find in Folder；遠端檔案可 Download，遠端資料夾可 Download Folder（需連線支援遞迴傳輸）。
- **拖放**：從 Finder 拖進樹＝複製進去；拖圖片進 Markdown 編輯器＝在游標處插入；拖到 agent 終端機＝貼路徑；**SSH worktree 會先把檔案上傳到遠端主機再完成拖放**。落點由游標下的元件決定，不是當下的 workspace。樹內拖放有邊緣自動捲動、拖到資料夾自動展開、多選拖曳圖示（`mutations/` 目錄）。
- **刪除與復原**：有 undo/redo（`mutations/fileExplorerUndoRedo.ts`）、批次刪除、垃圾桶失敗時的 fallback。
- **搜尋**：Cmd-F 檔名篩選、Cmd-Enter 內容搜尋、Cmd-Shift-F 針對資料夾；樹在搜尋時仍持續更新。

### 2.2 Monaco 編輯器（`monaco.mdx`）
- **自動儲存**：失焦與短暫閒置後存檔（預設延遲 1000 ms，`src/shared/editor/saving/editor-auto-save-delay.ts`）。所以沒有「髒點」。
- **衝突偵測**：每次存之前，檢查檔案自上次讀寫後是否在磁碟上變了；變了就暫停自動存，顯示「磁碟已變更」橫幅，使用者可比較、重新載入、保留自己的編輯、或明確覆寫。編輯內容留在分頁裡直到使用者選擇。
- **Final newline、行尾（LF／CRLF）**：只在檔案至多一行時才決定行尾；有換行後 orca 永遠不改既有行尾。Shell script 一律 LF。
- **Format on save**：每個專案設定外部 formatter 指令（stdin→stdout），失敗時存原文並提示；**SSH 檔案尚不支援**。
- **每主機獨立的編輯狀態**：不同主機上同路徑的檔案各有自己的文字與 undo 歷史。
- 多游標、查找、go-to-definition（支援的語言）、outline、hover、**Vim 模式**、JSON schema 驗證、**git blame**（狀態列與行內）、**Changes view**（分頁內 HEAD vs 工作樹 diff）、自動換行（Alt+Z）、minimap（預設關）、編輯器字型。
- **語言**：Monaco 內建＋額外的 Solidity、Twig、Quarto、R Markdown、shell dotfiles；Nim 與 Typst 走共用 TextMate 層。orca 明說自己是「editor-first, not IDE-first」，型別檢查與 linter 請在終端機跑。

### 2.3 Markdown（`markdown.mdx`）
- 預設 **TipTap 所見即所得**，`Cmd-Shift-M` 切換到原始碼（Monaco）。
- 斜線選單（標題、清單、程式碼區塊、callout、圖片、mermaid、toggle）、GitHub callout、`[[` wiki 風格連結自動補全、表格完整鍵盤操作與列欄控制、目錄大綱、front matter 顯示／隱藏、審閱註記（選取渲染文字加註解並綁到原始碼範圍）、分享為 artifact（上限 10 MiB）。
- **保護機制（最值得抄）**：
  - 超過 **600 KB** 先開原始碼，橫幅可選「仍然開啟」（`src/shared/editor/markdown/rich-markdown-size-limit.ts:2`）。
  - **含有富編輯器無法安全保存的構造，就留在原始碼模式**：HTML／JSX／MDX、footnote、reference-style link（`render-mode/markdown-rich-mode.ts` 的 `UNSUPPORTED_PATTERNS`）。
  - **實際往返比對**：小於 50,000 code units 的文件，真的用 TipTap `Editor` 解析再序列化一遍，結果與原文不同就不開富編輯器（`markdown-rich-mode.ts:18` 的 `FULL_ROUND_TRIP_MAX_CODE_UNITS`、`markdown-round-trip.ts` 的 `getRichMarkdownRoundTripOutput`）。有 20 筆的快取。
  - 還有 `rich-markdown/document/rich-markdown-three-way-merge.ts`、`rich-markdown-source-reconcile.ts`：富編輯器內部維護與原始碼的三方合併／對帳，目的是讓一個字的編輯不會重寫整份檔案。

### 2.4 預覽器（`viewers.mdx`）
- **HTML**：在沙盒瀏覽器分頁渲染，透過 workspace 的檔案連線讀取相對資源；額外讀取其他資料夾要詢問、只授權核准的資料夾；外部連結要確認；下載停用；**對 SSH 與配對 runtime 同樣可用**。
- **Mermaid**：Markdown 預覽內嵌；`.mmd` 有專屬檢視器（pan/zoom）。
- **PDF**：pdf.js，適合寬度、縮放與捲動位置記憶、文字選取、表單草稿（`components/editor/pdf/`）。
- **圖片**：png/jpg/svg/webp/gif，另有圖片 diff。**音訊／影片**：原生控制項、本地／SSH／配對伺服器都是串流，另有影片畫格註記。
- **CSV／TSV**：可編輯表格，保留 BOM、行尾、引號、結尾換行；自動偵測分隔符；**1 MiB 以上改為唯讀分頁預覽**（只渲染可見列欄）。
- **Jupyter**：`.ipynb` 渲染與編輯，本地 Python 可執行 cell（需 trust 提示）；SSH 與其他語言只能檢視編輯。

### 2.5 搜尋與跳轉（`quick-open.mdx`）
- **Quick Open（Cmd-P）**：限當前 worktree，依「最近使用＋比對分數」排序，多段 query 跨路徑段比對，可帶位置（開檔到該行）；放棄的搜尋會被取消；結果列以**檔名優先**、父目錄在空間不足時截斷；**被 gitignore 的檔案放在第二輪，不污染主清單**。
- **新分頁 omnibox**：同一欄搜尋已開分頁、檔案、URL、agent；已開的 editor 分頁優先於重複的檔案結果。
- **內容搜尋**：內建 ripgrep（`src/main/ripgrep/`，含 WSL 路由）。
- 另有 Worktree Jump Palette（Cmd-K），不在本主題範圍。

### 2.6 遠端檔案
- 本地、SSH、配對 runtime 共用同一個 `IFilesystemProvider` 介面（`src/main/providers/filesystem/provider-contract.ts`）：`readDir`、`readFile`、`readFileRange`、`writeFile`、`writeFileBase64(Chunk)`、`stat`、`rename(NoClobber)`、`copy`、`search`、`listFiles`、`watch`、`openFileUploadSession` 等，大量方法是 optional，**由舊版主機沒有就退化**（例如 `supportsFileRangeRead`、`supportsQuickOpenSearch`）。
- **能力協商**：`files.write.disk-precondition.v1`、`files.write.identical-noop.v1` 等 capability 字串（`shared/file-write/file-write-disk-precondition.ts:4-12`）；舊主機沒有「寫入時比對」就由用戶端先讀回比對。
- **遠端不支援**：SSH 檔案不跑 formatter；SSH 的「即時監看」是 `unsupported` 或靠輪詢（`FileWatchResult.status: 'unsupported'`，`shared/file-watch/file-watch-types.ts`；自寫回聲 TTL 遠端放寬到 3 秒，`editor-self-write-registry.ts` 的 `SELF_WRITE_REMOTE_TTL_MS`）；Download 只在桌面 App、不在 web client。

### 2.7 agent 改檔時
- 開著的檔案由 `editor-visible-file-watches.ts` 以引用計數監看；變動事件進入 `external-changes/` 一整組邏輯：
  - **乾淨的分頁**：直接重新載入（有合併短時間內多次事件的 coalescer）。
  - **髒的分頁**：標記 `externalMutation = 'changed'`（`editor-changed-on-disk-mark.ts`），出現橫幅（`ExternalFileChangeBanner.tsx`）與比較對話框（`ExternalFileChangeCompareDialog.tsx`），**自動儲存暫停**。
  - **自己寫的回聲**：`editor-self-write-registry.ts` 在寫入時記一筆「路徑＋內容」，TTL 750 ms（遠端 3 s），事件到時比對掉，避免 TipTap 因回聲重載而重置選取與吃掉輸入。
  - 檔案被刪、改名、符號連結、Windows 磁碟機焦點切換、watcher 溢位後的整體重掃，各有專屬模組。
- 從 diff 跳到檔案：`diff/`、`combined-diff/`、`conflict-review/` 都能點進檔案編輯器；Changes view 在分頁內切換 HEAD 對工作樹。

---

## 3. orca 的介面面

- **版面**：檔案樹在右側面板（`src/renderer/src/components/right-sidebar/file-explorer/panel/FileExplorer.tsx`），上方 `FileExplorerToolbar.tsx`（搜尋、compact、dotfiles 切換等），列由 `FileExplorerVirtualRows.tsx` 虛擬化（`@tanstack/react-virtual`）。編輯器在主區域的 editor group 分頁（`components/editor/EditorPanel.tsx`、`EditorContent.tsx`）。
- **狀態呈現**：
  - 樹：載入中／空／讀取失敗各有狀態元件（`tree/FileExplorerTreeStatus.tsx`、`panel/EmptyFileExplorer.tsx`、`file-explorer-read-error.ts`）；WSL 啟動中有專屬狀態。
  - 編輯器：沒有髒點；磁碟變更是**橫幅**（比較／重新載入／保留／覆寫）；大檔 diff 有 `DiffTooLargeNotice.tsx`；Markdown 太大或含不支援構造時是**橫幅**說明原因；刪檔與重新載入有 `EditorReloadFromDiskButton.tsx` 與回饋。
  - 編輯器標題列的 `⋯` 選單收納 Vim、Word Wrap、Changes view、Hide front matter、Share as artifact。
- **搜尋面板**：`combined-search/`＋`content-search/`，檔名結果與文字結果並列，結果列用 `HighlightedName`。
- **拖放**：落點高亮由 `file-drop/` 決定（樹、側欄、編輯器、分頁列、特定終端機窗格）。
- **鍵盤**：`selection/useFileExplorerKeys.ts` 處理方向鍵、重新命名、dotfiles 快捷鍵。

---

## 4. orca 的程式面

### 4.1 分層
```
renderer（React＋zustand）
  right-sidebar/file-explorer/      樹、watching、mutations、content-search
  components/editor/                編輯器：autosave、external-changes、save、monaco、rich-markdown、csv、pdf、notebook…
  lib/editor/monaco/monaco-setup.ts Monaco 全域設定
shared（跨行程純 TS）
  file-write/    寫入前置條件、磁碟基準簽章
  file-watch/    事件型別、忽略目錄、批次視窗
  file-listing/  目錄項、分頁、預算、自然排序
  editor/markdown  大小上限等
main（Electron 主行程）
  ipc/filesystem/{reads,mutations,watchers,watcher-process,imports,search,downloads}
  providers/filesystem/provider-contract.ts   IFilesystemProvider（本地／SSH／runtime 共用）
  filesystem/    原子寫入、耐久寫入（fsync）、重新命名碰撞處理、跨磁碟、ACL…（46 檔、約 4.9 千行）
  ripgrep/       內建 rg 搜尋
native/orca-sidecar（Rust，約 8.3 千行）檔案監看 sidecar
```

### 4.2 檔案監看
- **子行程隔離**：主行程不直接用 OS 監看，而是起一個監看子行程（`main/ipc/filesystem/watcher-process/`，內含 `parcel-watcher-process-entry.ts`、`rust-sidecar-discovery.ts`、`supervision/`、`child-lifecycle/`），崩潰有 fuse 與重新訂閱（`filesystem-watcher-crash-fuse-resync.ts`）。
- **Rust sidecar**（`native/orca-sidecar/README.md`、`src/*.rs`）：以 NDJSON 走 stdin/stdout；macOS 用 FSEvents（`notify`，並用 FIFO ring cache 壓掉黏住的 `ItemCreated` 旗標），Linux 直接用 `inotify`（`linux_inotify.rs`，`poll(2)`＋`eventfd`、遞迴註冊、佇列溢位後延遲復原），Windows 用 `ReadDirectoryChangesW`；路徑過濾**只看字串、不 stat** 被排除的樹（避免 macOS TCC 彈窗）；50 ms 合併視窗；佇列滿載折成 `overflow` 訊號；**canary**（`canary.rs`）定期探測 OS 事件是否還在送，回報 `healthy`／`stalled`／`unknown` 讓 orca 能偵測卡死的串流；`.git` 有 shallow 模式與 include 白名單。
- **忽略目錄**：`WATCHER_IGNORE_DIRS`＝`.git node_modules dist build .next .cache target .venv __pycache__ .dart_tool .gradle .turbo .jj .pytest_cache .codegraph`（`shared/file-watch/watcher-ignore-dirs.ts`），註明跟隨 VS Code 的遞迴監看預設。
- **渲染端的樹監看**：`file-explorer/watching/` 共 25 個檔——批次、延後事件、已展開目錄重整、過期目錄快取、子樹清除、整合（reconcile）、Windows 磁碟機焦點重整、重整併發控制、「coverage debt」（無法監看到的範圍要補償）。
- **單檔監看**：`FileWatchArgs{id,filePath,access,connectionId}` → `FileWatchResult{status: watching|unavailable|unsupported, snapshot}`；`FileChangedPayload{kind: update|delete|unavailable}`；同一路徑的呼叫者共用一個 OS watch。`FileWatchSnapshot` 是 `{state:'bound', identity, stamp}` 或 `{state:'missing'}`，相等就不重載。

### 4.3 寫入與衝突
- **磁碟基準簽章**：`getDiskBaselineSignature(content)`＝兩條 FNV 加長度（`shared/file-write/disk-baseline-signature.ts`），註解說明是為了避免碰撞造成「靜默覆寫」（#7265）。
- **寫入前置條件**：`FileWriteDiskPrecondition{expectedSignature, allowMissing, requireLosslessUtf8, createMode}`；`compareDiskWritePrecondition()` 回傳 `identical|changed|missing|not-utf8|null`；`FileWriteResult` 為 `{ok:true, unchanged?}` 或 `{ok:false, diskConflict}`。方法名 `files.writeIfUnchanged`。**注意：它拒絕 U+FFFD 相等的情形**（註解：U+FFFD 可能代表被丟掉的位元組）。
- **主行程寫檔**：原子發佈、耐久寫（`durable-file-write.ts`）、檔案交易鎖、`coalescing-file-writer.ts`、`concurrent-file-edit-guard.ts`、滾動備份（`rolling-file-backup.ts`）。
- **渲染端**：`autosave/`（due records、holds、非 UTF-8 時暫停）→ `save/queue/`（`editor-save-disk-precondition.ts`）→ `external-changes/`。

### 4.4 Monaco 整合
- `lib/editor/monaco/monaco-setup.ts`：`import … from 'monaco-editor/esm/vs/editor/editor.worker?worker'`（Vite worker 匯入）設定 `globalThis.MonacoEnvironment.getWorker`（json/css/html/ts 各一個 worker，其餘用 editor worker），並 **`loader.config({ monaco })`（第 137 行）**讓 `@monaco-editor/react` 用本地打包的 Monaco。另有一批針對 Monaco 的修補（delayer 取消守衛、diff editor 釋放守衛、TS worker 閒置停止、peek 預覽選項、context menu 貼上、大文字貼上分塊）。
- 語言：`monaco-languages/` 自註冊（Zig 等）、`use-plugin-syntax-language.ts`。
- 編輯器模型壽命：`components/editor/model-lifetime/`（buffer-text、identity、retention）。

### 4.5 相依與測試
- 相依：`monaco-editor`、`@monaco-editor/react`、TipTap 3、`marked`、pdf.js、`@tanstack/react-virtual`、`@parcel/watcher`（子行程）、`notify`（Rust）、ripgrep 二進位。
- 測試：每個模組都有同目錄 `.test.ts`，另有大量 `*.performance.test.ts`（樹監看、名稱篩選、搜尋切換、符號連結資料夾）與 fixture 元件。這份測試資產是 orca 品質的主要來源，也是「搬過來」時最難一併帶走的部分。

### 4.6 耦合深度（搬移評估）
- 編輯器元件匯入 `@/store`（`AppState`、`OpenFile`、editor slice）、`@/i18n`、runtime 擁有者與連線（`runtimeEnvironmentId`、`connectionId`）、WSL／Windows 路徑旗標、worktree 與 git 狀態。多數檔案不是「純元件」。
- **相對乾淨、可抄的單元**（都在 `src/shared` 或自成一體）：
  - `shared/file-write/disk-baseline-signature.ts`、`file-write-disk-precondition.ts`（純函式）
  - `shared/file-watch/watcher-ignore-dirs.ts`、`filesystem-watch-batch-window.ts`
  - `shared/file-listing/file-name-sort.ts`、`directory-listing-budget.ts`
  - `external-changes/editor-self-write-registry.ts`（約 150 行，只依賴路徑正規化）
  - `markdown/render-mode/markdown-rich-mode.ts`、`markdown-round-trip.ts`（但依賴 `rich-markdown/` 的擴充，Purdex 要換成自己的 `tiptapExtensions`）
  - `lib/editor/monaco/monaco-setup.ts` 的 worker 設定段落
  - `shared/editor/markdown/rich-markdown-size-limit.ts`

---

## 5. Purdex 現況

### 5.1 有什麼
| 區塊 | 位置 | 規模 |
|---|---|---|
| 編輯器窗格 | `spa/src/components/editor/EditorPane.tsx`（423 行）＋ `hooks/`（載入、儲存、改名、Live Mode 閘門） | — |
| Monaco 包裝 | `MonacoWrapper.tsx`（121 行）、`DiffView.tsx`（24 行，只比 buffer 與 savedContent） | — |
| Markdown Live Mode | `TiptapEditor.tsx`（181 行）、`tiptapExtensions.ts`（StarterKit、Markdown、TableKit、TaskList、TaskItem、Image）、`lib/markdown/round-trip-safety.ts`（295 行，**預設拒絕**閘門）、`normalize-serialized.ts` | — |
| 預覽 | `ImagePreviewPane.tsx`、`PdfPreviewPane.tsx` | — |
| Buffer 與窗格狀態 | `stores/useEditorStore.ts`（402 行，**無 persist**） | — |
| FS 抽象層 | `lib/fs-backend.ts`、`fs-backend-daemon.ts`（121）、`fs-backend-local.ts`（49，走 Electron `fs:*` IPC）、`fs-backend-inapp.ts`（451，IndexedDB）、`register-modules/fs-backends.tsx` | 介面僅 `read/write/stat/list/mkdir/delete/rename` |
| In-App Storage | `components/editor/storage/`（StoragePane 870 行、storage-actions 737 行、StorageRow、dnd）、`internal/module/backup/`（內容定址快照，SQLite） | 約 3 千行以上（SPA）＋ daemon 模組 |
| 開檔流程 | `lib/file-open/`（終端機路徑連結 → stat 驗證 → 多候選時彈窗 → 開分頁）、`lib/open-in-app-file.ts`、`file-extension-roles.ts` | — |
| 搜尋 | `internal/module/fs/search_engine.go`、`search_handler.go`：**只有 basename 搜尋，root 只能是 `session-cwd` 這類 capability**，預設 50／上限 200 筆 | — |
| daemon fs | `internal/module/fs/handler.go`（318 行）：`list/read/write/stat/mkdir/delete/rename` ＋ `search` | — |
| Electron IPC | `electron/fs-ipc.ts`（65 行），路徑必須在 `$HOME` 內 | — |
| 最近檔案 | `stores/useRecentFilesStore.ts`（上限 50，persist） | — |

### 5.2 具體缺陷（每條附路徑與行號）

#### A. 會掉資料的

| # | 缺陷 | 位置 | 把握 |
|---|---|---|---|
| A1 | **儲存是盲寫。** 沒有任何「磁碟自載入後是否變動」的檢查；agent 在你編輯期間改了同一檔，你按 ⌘S 就蓋掉 agent 的版本，沒有提示。 | `components/editor/hooks/useEditorSaveFlow.ts:200`（`backend.write` 直接呼叫）；`internal/module/fs/handler.go:161-195`（無任何前置條件） | 確定 |
| A2 | **外部改檔＋buffer 已髒時只印 console.warn，使用者什麼都看不到**，下一次 ⌘S 即覆蓋。 | `EditorPane.tsx:228-232` | 確定 |
| A3 | **外部變更偵測只在「分頁變成 active」時跑一次**，且比較的是 `mtime` 與 `size`（毫秒精度）。沒有監看；agent 持續寫檔時，編輯器永遠是舊的，直到切走再切回。同大小同毫秒的改動偵測不到。 | `EditorPane.tsx:185-237` | 確定 |
| A4 | **寫完後的 `stat` 與寫入是分開的兩次請求**，兩者之間的外部寫入會被當成「自己的基準」。寫入端點不回傳 stat。 | `useEditorSaveFlow.ts:213`、`readStatAfterWrite` | 確定 |
| A5 | **daemon 寫入非原子**：`os.WriteFile` 先截斷再寫；在寫到一半 daemon 重啟、磁碟滿或斷線，檔案就是半截的。 | `handler.go:189` | 確定 |
| A6 | **二進位／非 UTF-8 檔被當文字開啟再存回去會損毀。** 載入用 `new TextDecoder().decode(data)`（非 fatal），無效位元組變 U+FFFD，存回去寫 `TextEncoder().encode(content)`。副檔名不在 `IMAGE_EXTS`／`PDF_EXTS`／`DOWNLOAD_EXTS` 的一律走文字（無副檔名、`.db`、`.sqlite`、`.pyc`、`.ttf`…）。 | `hooks/useEditorPaneLoadState.ts:98`；`EditorPane.tsx:224`；`lib/file-extension-roles.ts:62-68`；`useEditorSaveFlow.ts:200` | 確定 |
| A7 | **UTF-8 BOM 被吞掉**：`TextDecoder` 預設會剝 BOM，存回時不補，BOM 檔被靜默改寫。`EditorEncoding` 型別只有 `'utf8'`，沒有編碼偵測、也沒有 CRLF／LF 混用的處理（Monaco 會正規化成一種）。 | `stores/useEditorStore.ts:9`；上列載入點 | 確定（BOM 行為依 `TextDecoder` 規格；混合行尾依 Monaco 行為，【推測】） |
| A8 | **換檔會靜默丟掉髒 buffer。** `attachPane` 發現窗格改綁別的 buffer 時，若舊 buffer 沒有其他窗格引用，**直接從 `buffers` 移除**，不看 `isDirty`。 | `useEditorStore.ts:198-209` | 確定 |
| A9 | **關窗格也一樣**：`closePane` 在最後一個引用消失時移除 buffer，不看 `isDirty`；保護只存在 `tab-lifecycle.closeTab`（`lib/tab-lifecycle.ts:19-26`）。已知問題 #853（split pane X、workspace 搬移、視窗關閉）仍為 OPEN。 | `useEditorStore.ts:289-305`；issue #853 | 確定 |
| A10 | **buffer 只活在記憶體**：`useEditorStore` 沒有 persist，App 當掉、重新載入、視窗關閉都會丟掉全部未存內容。 | `useEditorStore.ts:160`（`create` 無 middleware） | 確定 |
| A11 | **「換 buffer」與「新 buffer」的髒保護鍵寫死為 inapp**：`bufferKey({ type: 'inapp' }, filePath)`。daemon／local 來源的檔案從不觸發確認。 | `EditorPane.tsx:285`、`:305` | 確定 |

#### B. 行為錯誤的

| # | 缺陷 | 位置 | 把握 |
|---|---|---|---|
| B1 | **目錄列舉一律隱藏 dotfile**：`.env`、`.github`、`.gitignore`、`.claude` 看不到。daemon 與 Electron 都濾。 | `handler.go:88`；`electron/fs-ipc.ts:45` | 確定 |
| B2 | **錯誤訊息是原始 JSON**：daemon 回 `{"error":"…"}`，用戶端 `res.text()` 直接當 `Error.message`，載入失敗與存檔失敗的畫面／toast 會顯示 `{"error":"file too large (max 10 MB)"}`。 | `fs-backend-daemon.ts:27-30`；`handler.go:52-56` | 確定 |
| B3 | **錯誤碼不分**：`list` 與 `stat` 不論什麼錯（權限、不是目錄）都回 404；`mkdir`／`rename` 失敗一律 500。用戶端 `isNotFoundError` 因而會把權限錯誤當「檔案不存在」。已知 #368。 | `handler.go:80-84,211-214,248-251`；issue #368 | 確定 |
| B4 | **讀取上限 10 MB、寫入上限約 15 MB（base64 後 20 MB）**，兩者不對稱：可以寫出自己讀不回來的檔；超過上限只有一行原始錯誤，沒有「檔案過大，改用只讀／下載」的引導。 | `handler.go:15-19,151-154` | 確定 |
| B5 | **`rename` 會靜默覆寫既有目的檔**（`os.Rename` 語意）。 | `handler.go:312` | 確定 |
| B6 | **`fetch` 沒有逾時**。主機斷線時載入／存檔可無限卡住；`write` 也不接受 `AbortSignal`。 | `fs-backend-daemon.ts:20-32,40-48` | 確定 |
| B7 | **語言偵測只有約 25 個副檔名**，`.toml`、`.xml`、`.vue`、`.scss`、`.lua`、`.txt`、`.mdx`、`.markdown`、`.jsonc`、`Dockerfile`、`Makefile`、`.env` 都是 `plaintext`。 | `lib/editor-language.ts:6-14` | 確定 |
| B8 | **`.markdown`、`.mdx` 不會進 Live Mode 也不會被視為 Markdown**（`isMarkdown` 取決於 `language === 'markdown'`）。 | `editor-language.ts:9`；`EditorPane.tsx:93` | 確定 |
| B9 | **Live Mode 的 `internalUpdateRef` 可能卡在 true**：`onUpdate` 會設為 true，只有「`content` prop 之後真的變了、同步 effect 跑到」才會歸零。若某次編輯序列化後的字串（經 `normalizeSerializedMarkdown`）與 buffer 現有 `content` 相同，store 不變、prop 不變、effect 不執行，旗標留在 true；下一次**外部重載**（`reloadBuffer`）就會被當成「自己的回聲」跳過，編輯器顯示舊內容，之後使用者再打字，舊內容加編輯會蓋掉磁碟上的新內容。 | `TiptapEditor.tsx:58,64-68,116-127` | 推測（需實機重現，觸發條件是「有編輯但序列化結果不變」，例如切換不影響輸出的格式） |
| B10 | **PDF 預覽用 `<iframe sandbox="">` 載入 blob PDF**：Chromium 的內建 PDF 檢視器在帶 sandbox 的 iframe 裡通常被擋。 | `PdfPreviewPane.tsx:49` | 推測（需在 Electron 實機驗證） |
| B11 | **Live Mode 的圖片是原樣 `Image` 擴充**，相對路徑（`./a.png`）沒有任何解析成可讀 URL 的邏輯；`README` 徽章（連結包圖片）被閘門擋住（#951）。 | `tiptapExtensions.ts:27`；issue #951 | 推測（沒有找到解析程式碼，不排除在別處） |
| B12 | **兩個 FS 後端註冊並存**：`getFsBackend(source)` 對有 hostId 的 daemon 來源用「綁主機」實例，但無 hostId 時退回「跟著 active host」的代理（`fs-backends.tsx:56-76`）。`ImagePreviewPane` 等元件靠「backend 物件是否為同一個」判斷 session，註解已記載曾因此無限重渲染。結構脆弱但目前有測試守著。 | `register-modules/fs-backends.tsx` | 確定（結構），風險為推測 |

#### C. 效能
| # | 缺陷 | 位置 | 把握 |
|---|---|---|---|
| C1 | **Monaco 不是本地打包**：repo 內沒有 `loader.config({ monaco })`、沒有 `MonacoEnvironment`、沒有 `?worker` 匯入；`@monaco-editor/react` 4.7 在這種情況下的預設行為是**從 CDN（jsdelivr）執行時載入 Monaco**。結果：離線或 tailnet 內無外網時編輯器永遠是 "Loading…"；每次冷啟動多一次網路往返；版本漂移；無 CSP 可管。 | `MonacoWrapper.tsx:1,100`、`DiffView.tsx:1`；全 `spa/src` 搜尋無 `loader.config` | 「沒有設定」為確定；「預設走 CDN」為推測（我沒有讀 `node_modules/.pnpm` 內 loader 的原始碼，依該函式庫已知預設行為） |
| C2 | **每次按鍵整份文字進 zustand**：`onChange → updateContent` 每鍵複製整個字串並比對 `savedContent`；`eol` 每鍵 `includes('\r\n')` 掃描。一般檔案無感，MB 級檔案會卡。Live Mode 每次 `onUpdate` 整份序列化（`TiptapEditor.tsx:66`），沒有節流。 | `useEditorStore.ts:212-226`；`TiptapEditor.tsx:64-68` | 確定（機制）；影響大小為推測 |
| C3 | **Live Mode 閘門每次 `savedContent` 變動都用 `marked` 全文詞法分析**（有 `useMemo`，只在儲存／載入時重算，成本可接受）；但**沒有大小上限**，大型 Markdown 會整份進 TipTap。orca 的上限是 600 KB。 | `hooks/useLiveModeGate.ts:69-76` | 確定（無上限）；影響為推測 |
| C4 | **Storage 樹是一次遞迴載完整棵**，且每層 `await` 串行。IndexedDB 筆記區小時沒問題；若用在遠端目錄就會是 O(目錄數) 次往返。 | `lib/storage-tree.ts:40-62` | 確定 |

#### D. 缺功能（相對「在 session 脈絡裡看檔、小改」的最低需求）
| # | 缺 | 說明 | 把握 |
|---|---|---|---|
| D1 | **沒有遠端主機檔案樹** | 全 `spa/src` 中，`backend.list` 只有 `storage-tree.ts`（In-App 專用）與後端轉接層在用；daemon 的 `/api/fs/list` 沒有任何畫面使用。 | 確定（以 `rg "\.list\("` 全域搜尋） |
| D2 | **沒有檔案監看**（daemon 無任何 fsnotify，`go.mod` 無相依；SPA 無訂閱） | agent 改檔，編輯器不會知道 | 確定 |
| D3 | **沒有 Quick Open、沒有內容搜尋** | `/api/fs/search` 只有 `mode: "basename"`（`search_handler.go:62-64`），root 只有 capability；唯一呼叫者是終端機路徑連結解析（`lib/file-open/fs-search.ts`） | 確定 |
| D4 | **沒有 git 資訊**：無狀態著色、無對 HEAD 的 diff（`DiffView` 只比 buffer 與 savedContent） | | 確定 |
| D5 | **沒有「從 diff／對話跳到檔案並定位到行」**：開檔流程只收路徑，不收行號（`FileInfo` 型別無 line） | `types/fs.ts` | 確定（型別層面），搭配終端機連結是否解析 `:行:列` 為【推測】未查 |
| D6 | **沒有超大／唯讀模式**：>10 MB 直接失敗 | | 確定 |
| D7 | **沒有 CSV／HTML／Mermaid／影音預覽**；圖片只支援 7 種副檔名、PDF 一種 | `file-extension-roles.ts:17-20` | 確定 |
| D8 | **沒有 Monaco 與 Purdex 主題整合**（#362 OPEN），固定 `vs-dark` 衍生 | `MonacoWrapper.tsx:10-19` | 確定 |
| D9 | **沒有草稿復原**（A10 的另一面） | | 確定 |

#### E. 介面難用的
| # | 問題 | 位置 | 把握 |
|---|---|---|---|
| E1 | 工具列的 Purdex chip 與麵包屑只在 `source.type === 'inapp'` 時可點出 buffer 清單；對遠端檔案，編輯器只是一個孤立分頁，沒有同目錄的鄰居或樹。 | `EditorToolbar.tsx`、changelog 11052 行 | 確定（chip 條件來自 CHANGELOG 描述，我未逐行核對 `EditorToolbar.tsx`） |
| E2 | 儲存結果只靠底部 toast（`useUndoToast`，同一個元件裝 undo 與存檔訊息），失敗原因是 B2 的原始 JSON。 | `useEditorSaveFlow.ts:89-91,204` | 確定 |
| E3 | 髒狀態確認使用 `window.confirm`（#476 已關閉另有 ConfirmDialog，但這裡仍用）。 | `EditorPane.tsx:287,307`；`tab-lifecycle.ts:26` | 確定 |
| E4 | 載入中只有純文字 "Loading..."，沒有大小／逾時／取消。 | `EditorPane.tsx:266` | 確定 |
| E5 | 兩套概念混淆：使用者看到的「檔案」可能是 In-App Storage（IndexedDB 筆記）也可能是遠端檔案，**兩者共用同一個編輯器與同一個 FsBackend 介面**，但可靠性保證完全不同（In-App 有快照備份，遠端沒有）。 | `register-modules/fs-backends.tsx`；`internal/module/backup/` | 確定 |

### 5.3 既有 issue 與紀錄（唯讀查詢）
與本主題相關且仍 OPEN：#853（髒保護未覆蓋）、#949（save/rename flow hook 互相耦合）、#944（untitled 改名後 ⌘S 撞名靜默中止）、#950／#948／#951（Markdown 往返偵測策略混雜、footnote 偵測誤擋 code fence、連結包圖片）、#953／#954（placeholder 除籍散落、StoragePane／storage-actions 過大）、#955／#941（Storage 批次操作與 restore 後近期檔案）、#379（fs module 沒有路徑範圍限制，可刪／改／寫任意使用者可寫路徑）、#368（回傳碼）、#362（Monaco 主題）、#678（Editor 自成一體的啟停）、#607（editor-home-resolver 在混合主機 workspace 洩漏）、#625／#685（singleton 檔案分頁掃描與重定位）。已關閉：#907（讀取失敗靜默開空 buffer，已修）、#906（daemon 檔案走 active host 而非 source host，已修）、#363（二進位檔當文字開，已修一部分，見 A6）、#361。
CHANGELOG 顯示 editor 系列是一路「規格＋多輪 codex review」堆出來的（Plan A 於 #359，Live Mode 預設、Storage、備份快照、placeholder、focus 規則…），**修補的重心都在 In-App Storage 與 Live Mode 的邊角**，**沒有任何一條處理「外部寫入者」與「遠端檔案」這兩個核心情境**。

---

## 6. 落差對照表

| 項目 | orca | Purdex | 落差 |
|---|---|---|---|
| 檔案樹（遠端／工作目錄） | 有，虛擬化、監看、分頁、compact、git 著色、拖放、undo | 無（僅 In-App Storage 樹，eager 遞迴） | 大：從零 |
| dotfile 顯示 | 可切換，預設遵循 ignore | 一律隱藏（daemon 與 Electron） | 小但影響大 |
| 檔案監看 | Rust sidecar／parcel，子行程隔離、合併、溢位處理、canary | 無 | 大 |
| 外部變更處理 | 乾淨→自動重載；髒→橫幅＋比較＋暫停自動存；自寫回聲抑制 | 僅分頁啟用時 stat 一次；髒時 console.warn | 大 |
| 儲存衝突 | 寫入前置條件（簽章比對）＋能力協商＋`not-utf8` | 盲寫 | 大（會掉資料） |
| 寫入原子性 | 原子發佈＋fsync＋交易鎖＋滾動備份 | `os.WriteFile` 直寫 | 中 |
| 編碼／行尾 | 行尾規則嚴謹；非 UTF-8 暫停自動存；BOM 保留（CSV） | 只 UTF-8；BOM 丟失；非 UTF-8 損毀 | 大（會掉資料） |
| 自動儲存 | 失焦＋1 s 閒置 | 只有手動 ⌘S | 中（產品取捨） |
| 髒 buffer 保護 | 無髒點哲學＋自動存＋重啟恢復 | 換檔／關窗格／關窗皆可能丟；不持久化 | 大 |
| Monaco 載入 | 本地打包、worker 明確 | 疑似 CDN | 中（修起來小） |
| 語言支援 | Monaco 全部＋額外＋TextMate | 約 25 個副檔名 | 小 |
| Markdown | TipTap＋實際往返比對＋600 KB 上限＋三方合併 | TipTap＋token 白名單閘門（預設拒絕，已不錯）、無大小上限、無實際往返比對 | 小～中 |
| 預覽器 | HTML／Mermaid／PDF／圖片／影音／CSV／Jupyter | 圖片（7 種）、PDF（疑似壞） | 中；本主題只需補少數 |
| Quick Open | 檔名＋分數＋最近使用，gitignore 二輪 | 只有終端機連結用的 basename 搜尋 | 大 |
| 內容搜尋 | 內建 rg | 無 | 中 |
| 大檔 | 分頁預覽、貼上分塊、Markdown 600 KB 門檻 | 10 MB 硬擋、無降級 | 中 |
| 遠端 | provider 介面＋能力協商 | `FsBackend` 7 個方法、無能力協商 | 中（介面要擴） |
| agent 改檔→跳轉 | diff、combined diff、衝突審查 | 無 | 大（但屬別的主題） |
| 測試 | 大量單元＋效能＋fixture | 單元測試完整（本 repo 以測試為準），缺「外部寫入者」與「斷線」情境 | 中 |

---

## 7. 移植路徑

### (A) 直接搬 orca 的程式碼
- **搬得動的最小單位**（見 4.6）：磁碟簽章與前置條件比較、自寫回聲登記、忽略目錄清單、自然排序、Monaco worker 設定、Markdown 大小上限與往返比對（需換擴充）。合計約 600～900 行，且多為純函式，可帶 MIT 出處註記。
- **搬不動的**：整個 `components/editor`（92k 行）、`file-explorer`（18k 行）、`main/ipc/filesystem`（監看、掃描）、Rust sidecar。理由：依賴 orca 的 store slice（`OpenFile`、`externalMutation`、`AppState`）、runtime 擁有者、worktree／git 模型、i18n、WSL 與 Windows 專案路徑；而且 Purdex 的檔案在**遠端 daemon**，orca 的監看假設是「主行程與檔案在同一台」（SSH 時走另一條 provider 與輪詢，且 SSH 即時監看是 `unsupported`）。
- 要動的 Purdex 模組：`fs-backend.ts`（介面）、`useEditorStore`（加 externalMutation 與基準簽章）、`useEditorSaveFlow`、daemon `fs` 模組（加前置條件寫入）。
- 各端工作：daemon＝寫入端點加 `expectedSignature` 欄位與 409；SPA＝簽章工具、衝突橫幅；Electron＝`fs:write` 同步加前置條件；iOS＝（原始碼不在本機，無法評估）。
- 新增相依：無（純 TS 複製）。
- 工作量：S～M（只抄小單元）。
- 風險：簽章用 JS 字串 UTF-16 長度算，**daemon 端（Go）要以同一演算法重算或改成位元組級雜湊**；若抄演算法，Go 側要處理 UTF-8→UTF-16 對應與孤立代理（orca 為此寫了 `getWrittenContentDiskSignature`），建議**改用位元組 SHA-256**，不抄這一段。

### (B) 照 orca 的做法，在 Purdex 架構內重寫（建議的主路徑）
要動：
- **daemon**（`internal/module/fs/`）：
  1. `read` 回傳 metadata（mtime 納秒、size、sha256）；改成 JSON 或回應標頭。
  2. `write` 增 `expect: {sha256|mtime_ns, size}`、`allowMissing`、`requireUtf8`；不符回 409 `{code:"changed"|"missing"|"not-utf8"}`；寫入用「同目錄暫存檔＋fsync＋rename」，保留原檔權限；回應帶新的 metadata（解 A4）。
  3. 錯誤碼分流（404／403／400／409／413），訊息用 `{code, message}`，用戶端解包（解 B2、B3）。
  4. `list` 加 `showHidden`、分頁（`cursor`、`limit`）、`ignore` 旗標、符號連結資訊；可選 `git status`（對 session cwd 的 repo 跑 `git status --porcelain=v2`）。
  5. **監看**：新增 `fs.watch` 子模組。Go 側用 `github.com/fsnotify/fsnotify`（新相依；Linux inotify、macOS kqueue、不遞迴）。**不要照抄 orca 的遞迴監看**：只監看「被訂閱的檔案所在目錄」與「使用者已展開的目錄」，引用計數、50 ms 合併、忽略 `WATCHER_IGNORE_DIRS`、每主機訂閱總數設上限（超過回 `unsupported`，用戶端退回輪詢）。事件走**已存在的每主機事件 WebSocket**（`spa/src/hooks/useMultiHostEventWs.ts` 已有 backup、profile、reads、team 等 dispatch 模式），新增 `fs.changed` 事件類型。訂閱以 HTTP `POST /api/fs/watch`（帶連線 id）或 WS 訊息，**連線斷線時伺服器端自動清除**。macOS 的 kqueue 每個被監看目錄佔一個 fd，所以上限必須有。
  6. **搜尋**：`/api/fs/search` 增 `mode: "files"`（列出 session cwd 下所有檔，供 Quick Open 在 SPA 端模糊比對，gitignore 二輪）與 `mode: "content"`（呼叫 `rg --json`；daemon 主機若沒有 rg 則退回 Go 實作或回 501）。
  7. 路徑範圍：順手處理 #379（寫入／刪除限制在使用者設定的根目錄內）。
- **SPA**：
  - `FsBackend` 介面增補（見下表）；`DaemonBackend` 實作。
  - `useEditorStore`：buffer 增 `diskSignature`（來自 read／write 回應）、`externalMutation: null|'changed'|'deleted'`、`lastWriteAt`。
  - 新增 `lib/editor/external-changes/`：自寫回聲登記（抄 orca 的 `editor-self-write-registry.ts` 概念）、事件處理（乾淨→重載；髒→標記）。
  - 衝突橫幅元件（重載／保留我的／比較／覆寫），比較沿用既有 `DiffView.tsx`。
  - Monaco 本地打包（`monaco-setup.ts` 模式）。
  - 髒保護集中到 store 層（修 A8、A9、A11）；草稿持久化到 IndexedDB（含來源、路徑、基準簽章，重開提示復原）。
  - 載入側：讀回的位元組先做 UTF-8 嚴格解碼（`new TextDecoder('utf-8', {fatal:true, ignoreBOM:true})`），失敗或含 NUL 就走「二進位／非 UTF-8」路徑（唯讀＋下載）；BOM 記在 buffer 上存回時補；`EditorEncoding` 擴充。
  - Markdown：加 600 KB 上限（抄）；閘門之外加「實際往返比對」（小於 5 萬字元時）。
- **Electron**：`fs-ipc.ts` 同步簽章與前置條件（本地檔案路徑），並解除 dotfile 過濾；為了簡單，**建議本地檔案也盡量走本機 daemon**，只留 Electron IPC 給 `~` 外的特殊情況（減少兩份實作）。
- **iOS**：原始碼不在這台主機；手機端只能走 daemon API，所以 daemon 端新增的端點與欄位需保持向後相容（舊用戶端不帶 `expect` 就維持現行行為）。
- 新增相依：Go `fsnotify`（daemon）；SPA 可選 `@tanstack/react-virtual`（P3 樹虛擬化，若尚未有）。
- 工作量：M（P0–P2）＋L（P3）＋M（P4）＋M（P5）。
- 主要風險：fsnotify 在 macOS 的 fd 消耗與符號連結語意；事件 WS 負載（要與現有 WS 的背壓規則一致）；mserv 這類 Linux 主機的 inotify 上限（`fs.inotify.max_user_watches`）；前置條件寫入造成舊用戶端相容問題（用「欄位缺省＝舊行為」解決）。

### (C) 不做，或只做一小部分
- **C1：只止血（P0＋P1 的最小版）**：Monaco 本地打包、嚴格解碼、髒保護、寫入前置條件＋橫幅，不做監看與樹。工作量 M。能消除所有「會掉資料」類問題，但 agent 持續改檔的情境仍要靠切換分頁才發現。
- **C2：砍到只剩檢視**：移除編輯（Monaco 唯讀＋Live Mode 下架），遠端檔案只讀。工作量 S，掉資料風險歸零，但違反「小改」的產品定位，且 In-App Storage（筆記）仍需要編輯，等於留兩套模式。**不建議**。
- **C3：整個 In-App Storage 與備份下架**（若其實沒人用）：可刪約 3 千行以上 SPA 程式與 `internal/module/backup`，大幅降低維護面；需使用者確認（見第 9 節）。

### 建議與分期
**建議：(B)，以 C1 為第一個里程碑；從 (A) 只抄 Monaco 設定、回聲登記、忽略清單、Markdown 上限四個小單元。**

| 期 | 內容 | 規模 | 修掉 |
|---|---|---|---|
| **P0 止血** | ① Monaco 本地打包（`monaco-setup.ts`＋`loader.config`）；② 髒保護鍵改為 `bufferKey(source,…)`；③ `attachPane`／`closePane` 在髒時不丟 buffer（先保留並提示）；④ 載入嚴格 UTF-8＋NUL 偵測＋BOM 保留；⑤ 用戶端解包 `{error}`、daemon 錯誤碼分流；⑥ `list` 增 `showHidden`（預設仍隱藏，新增參數） | S～M，約 400–600 行，2 個 PR（前端、daemon） | A6 A7 A8 A9(部分) A11 B1 B2 B3 C1 |
| **P1 安全寫入** | daemon `read`/`write` metadata＋前置條件＋原子寫＋409；`useEditorSaveFlow` 帶 `expect`；`externalMutation` 狀態與衝突橫幅（重載／保留／比較／覆寫）；啟用分頁時的 stat 檢查改走同一狀態；修 A2 | M，約 600–800 行，2 個 PR | A1 A2 A3(部分) A4 A5 B4 |
| **P2 監看** | daemon `fs.watch`（fsnotify、引用計數、合併、上限）＋事件 WS；SPA 訂閱已開檔案、自寫回聲登記、乾淨自動重載／髒標記；斷線重連後補一次 stat 對帳；退回輪詢（每 3 s，僅 active 分頁） | M，約 700 行，2 個 PR | A3 B6(部分) D2 |
| **P3 session cwd 檔案樹** | 以 session cwd 為根的側邊／窗格樹：分頁 `list`、虛擬化、dotfile 切換、compact folders、自然排序、新增／改名／刪除（`rename` 改 no-clobber）、樹監看（展開目錄）、點擊開編輯器；沿用 `StorageRow`／`StorageTree` 的列視覺，但資料層換成**懶載入** | L，2～3 個 PR | D1 C4 B5 |
| **P4 搜尋** | daemon `files`／`content` 模式；SPA Quick Open（⌘P，檔名優先、最近使用加權、gitignore 二輪）、內容搜尋面板；結果可帶行號開檔（`FileInfo` 加 `line`） | M，2 個 PR | D3 D5 |
| **P5 補強** | 草稿持久化與重開復原（#853）、Markdown 600 KB 上限與實際往返比對、`.markdown`／`.mdx`、語言對照擴充（或改用 Monaco `getLanguages()` 的副檔名表）、PDF 預覽驗證與修（改用 `<embed>` 或 pdf.js）、Monaco 主題整合（#362） | M，2 個 PR | A10 B7 B8 B10 C3 D8 D9 |
| 暫不做 | git 著色／diff（待 P3 之後視使用情況）、CSV／HTML／Mermaid 預覽、自動儲存、format on save、vim、LSP、blame | — | — |

每期都可獨立出貨。**P0 與 P1 是任何新功能的前提**。

#### `FsBackend` 需新增的方法（供 P0–P4 對照）
| 方法 | 用途 | 期 |
|---|---|---|
| `readWithMeta(path, {signal, maxBytes})` → `{bytes, mtimeNs, size, sha256}` | 載入、重載、基準 | P1 |
| `writeIfUnchanged(path, bytes, {expect, allowMissing, requireUtf8})` → `{ok, meta} \| {conflict}` | 安全寫入 | P1 |
| `statBatch(paths)` | 輪詢退路、斷線重連對帳 | P2 |
| `watch(paths\|dirs, onEvent)` → `unsubscribe`；`capabilities().watch` | 監看 | P2 |
| `listPage(path, {cursor, limit, showHidden})` | 樹 | P3 |
| `createNoClobber(path)`、`renameNoClobber(from,to)` | 樹的新增／改名 | P3 |
| `searchFiles(root)`、`searchContent(root, query, opts)` | Quick Open／內容搜尋 | P4 |
| `capabilities()` | 能力協商（抄 orca 的 capability 字串做法，舊 daemon 回退舊行為） | P1 |

---

## 8. 介面建議

- **衝突橫幅**：放在編輯器工具列正下方、編輯區上方，一列高度。只在 `externalMutation` 為 `changed` 或 `deleted` 時出現，文案一句話（「檔案已在磁碟上變更」），右側四個按鈕：**重新載入**、**保留我的**、**比較**、**覆寫**。「比較」沿用現有 `DiffView`（左磁碟、右 buffer）。乾淨 buffer 的外部變更不出橫幅，直接重載並在狀態列短暫顯示一個小圖示（呼應「位置與狀態已交代清楚，就不加次要說明文字」）。
- **存檔狀態**：維持現有工具列髒標記與 ⌘S，不新增獨立的「已儲存」標籤；失敗改用橫幅而非 toast（toast 留給成功）；失敗訊息用解包後的 `message`，不顯示原始 JSON。
- **斷線**：編輯器標題列的主機標籤（既有 `host-look`）加斷線態樣式，buffer 保持可編輯，存檔按鈕轉為「待連線」，不另開提示文字。
- **檔案樹**：放在 session 的側邊（與終端機並排）或獨立窗格類型，**根固定為該 session 的 cwd**，不做「任意目錄瀏覽器」。列樣式沿用 `StorageRow`（圖示、縮排、選取、右鍵選單），工具列只放三個圖示：搜尋（Quick Open）、顯示隱藏檔、重新整理（無監看的主機才顯示）。不做 git 著色（P3 之後再議）、不做 compact folders 的切換開關（預設開，單子資料夾鏈合併）。
- **Quick Open**：⌘P 浮層，沿用現有指令面板／New Tab 搜尋的視覺語彙；結果列「檔名＋截斷的父目錄」，最近使用優先，被忽略的檔案在第二段；選中開啟，`:行號` 後綴支援。
- **大檔／二進位**：不載入編輯器，窗格內顯示檔名、大小，兩個按鈕「以文字唯讀開啟」、「下載」。不加長篇說明。
- **復原草稿**：App 重開後，在該檔案分頁頂端出現同一個橫幅元件，按鈕「還原草稿」「捨棄」。
- **Markdown**：維持目前預設 Live Mode；因閘門或大小回退到原始碼時，沿用現有 `rawReason` 的一行說明。

---

## 9. 風險與未決問題

**需要使用者決定：**

1. **「檔案」到底指哪一套？**（遠端主機檔案，或 In-App Storage 筆記區。）
   我的建議：先假設是遠端主機檔案（因為那是 Purdex 的主要場景，也是目前最缺的），P0 的止血對兩者都有效；P3 之前不動 Storage。
2. **要不要保留 In-App Storage 與備份快照？**（約 3 千行以上 SPA ＋ daemon 備份模組。）
   我的建議：先不砍，但**不再加新功能**；等 P3 檔案樹上線後，視實際使用情況決定（若沒人用，走 C3）。
3. **要不要自動儲存？** orca 的哲學是「沒有髒點」；Purdex 是明確 ⌘S。
   我的建議：**P1 之前不做**。沒有衝突檢查就開自動儲存，會把盲寫的風險放大成連續發生。P2 之後再提供「失焦儲存」的選項，預設關。
4. **本地檔案（Electron `fs:*`）是否合併到本機 daemon 路徑？** 現在有兩套實作（IPC 與 HTTP）要各自補前置條件與 dotfile 規則。
   我的建議：合併；只留 IPC 給 Electron 專屬的選檔對話框與 `$HOME` 外的路徑。
5. **#379（fs 模組沒有路徑範圍限制）要不要在 P1 一起處理？** 現在持有 token 的用戶端可寫／刪任意使用者可寫路徑。
   我的建議：P1 同步做「根目錄白名單（預設為使用者家目錄與 session cwd）」，因為 P3 的樹會讓暴露面變大。
6. **daemon 檔案監看的負載上限**（每主機最大訂閱數、macOS fd 預算）。
   我的建議：每主機 200 個目錄訂閱、超過退回輪詢；實測後再調。

**風險：**
- 簽章演算法跨語言一致性（見 A 路徑）：直接用位元組 SHA-256。
- Live Mode 的 `internalUpdateRef`（B9）與回聲抑制互相影響，加入外部重載後要補測試。
- 事件 WS 的背壓：檔案事件突增（如 `git checkout` 一次改上千檔）要在 daemon 合併成「目錄已變更」＋用戶端重新列舉，而不是逐檔推送（orca 同樣折成 `overflow`）。
- 舊版 daemon 與新版 App 混用：用 capability 協商，缺能力就退回舊行為並在橫幅上隱藏「覆寫」以外的選項。

---

## 10. 證據索引

### orca（`/private/tmp/claude-501/s/327911659175/scratchpad/orca-src/`）
- `docs/site/content/docs/editing/{file-explorer,monaco,markdown,viewers}.mdx`、`docs/site/content/docs/model/quick-open.mdx` — 使用者可見行為的權威描述。
- `native/orca-sidecar/README.md`、`src/{watcher,file_watch,linux_inotify,windows_watcher,macos_shallow_kqueue,filter,canary,protocol}.rs` — Rust 監看 sidecar。
- `src/main/ipc/filesystem/{watchers,watcher-process,reads,mutations,imports,search,downloads}/` — 主行程檔案 IPC、監看生命週期、崩潰復原、上傳暫存。
- `src/main/filesystem/`（46 檔）— 原子／耐久寫入、交易鎖、重新命名碰撞、滾動備份。
- `src/main/providers/filesystem/provider-contract.ts` — 本地／SSH／runtime 共用的檔案 provider 介面。
- `src/main/ripgrep/`、`src/main/notebook/`、`src/main/editor/format-editor-text.ts` — 內容搜尋、Jupyter kernel、formatter。
- `src/shared/file-write/{disk-baseline-signature,file-write-disk-precondition}.ts` — 簽章與前置條件。
- `src/shared/file-watch/{file-watch-types,watcher-ignore-dirs,filesystem-watch-batch-window}.ts` — 事件型別與忽略目錄。
- `src/shared/file-listing/{directory-listing-budget,file-name-sort,file-dir-page}.ts` — 列舉預算、自然排序、分頁。
- `src/shared/editor/markdown/rich-markdown-size-limit.ts`、`shared/editor/saving/editor-auto-save-delay.ts` — 600 KB、1000 ms。
- `src/renderer/src/components/right-sidebar/file-explorer/{panel,tree,watching,mutations,selection,navigation,combined-search,content-search}/` — 檔案樹。
- `src/renderer/src/components/editor/{autosave,external-changes,save,monaco,rich-markdown,markdown/render-mode,csv,pdf,notebook,diff,file-drop,model-lifetime}/` — 編輯器。
- `src/renderer/src/components/editor/external-changes/{editor-self-write-registry,editor-changed-on-disk-mark}.ts`、`watching/editor-visible-file-watches.ts` — 回聲抑制、髒標記、單檔監看。
- `src/renderer/src/components/editor/markdown/render-mode/{markdown-rich-mode,markdown-round-trip,markdown-rich-mode-eligibility-cache}.ts` — 往返閘門。
- `src/renderer/src/lib/editor/monaco/monaco-setup.ts` — worker 與 `loader.config({ monaco })`。

### Purdex（`/Users/wake/Workspace/wake/purdex/`）
- `spa/src/components/editor/EditorPane.tsx` — 窗格、外部變更偵測（185–237）、髒保護鍵（285、305）。
- `spa/src/components/editor/hooks/{useEditorSaveFlow,useEditorPaneLoadState,useLiveModeGate}.ts` — 存檔（200、213）、載入（98）、Markdown 閘門。
- `spa/src/components/editor/{MonacoWrapper,DiffView,TiptapEditor,tiptapExtensions,PdfPreviewPane,ImagePreviewPane}.tsx|ts` — 編輯與預覽元件。
- `spa/src/stores/useEditorStore.ts` — buffer 生命週期（198–209、289–305）、無 persist。
- `spa/src/lib/{fs-backend,fs-backend-daemon,fs-backend-local,fs-backend-inapp}.ts`、`register-modules/fs-backends.tsx` — FS 抽象與註冊。
- `spa/src/lib/{file-extension-roles,editor-language,tab-lifecycle,storage-tree}.ts`、`lib/markdown/{round-trip-safety,normalize-serialized}.ts`、`lib/file-open/` — 開檔角色、語言、關分頁保護、Storage 樹、往返閘門。
- `spa/src/components/editor/storage/` — In-App Storage UI（僅 IndexedDB）。
- `internal/module/fs/{handler,module,search_handler,search_engine}.go` — daemon 檔案端點（list 88、read 151、write 185–192、rename 312）。
- `internal/module/backup/` — In-App 快照備份。
- `electron/fs-ipc.ts` — 本地檔案 IPC（dotfile 過濾 45、$HOME 範圍）。
- `spa/src/hooks/useMultiHostEventWs.ts` — 既有每主機事件 WebSocket（P2 的搭載點）。
- GitHub issues：#853、#379、#368、#362、#949–#955、#941、#944、#678（唯讀查詢）。

---

## 附：沒查到／不確定

- 沒有讀 `node_modules/.pnpm` 內 `@monaco-editor/loader` 原始碼，C1 的「預設走 CDN」依該函式庫已知行為。
- `EditorToolbar.tsx`、`EditorStatusBar.tsx`、`BreadcrumbPopover.tsx` 與 `StoragePane.tsx` 只讀了標頭與部分，E1 的 chip 條件取自 CHANGELOG。
- 沒有讀 orca 的 `src/main/ipc/filesystem/mutations`、`imports` 內部實作細節（SSH 上傳的分塊協定），只讀了檔名與 provider 介面。
- 沒有確認終端機連結是否解析 `:行:列`（D5）。
- iOS 端沒有原始碼可讀。
