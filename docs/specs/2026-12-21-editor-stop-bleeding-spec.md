# Spec — 編輯器線：先止血（第 0～2 期），第 3～5 期定契約

日期：2026-12-21。依據：orca 研究文件 `25-file-tree-and-editor.md`（取樣 alpha.789）。本 spec 對 `origin/main@15522c030` 逐條核對過。

## 1. 目標與範圍

目標：現有的編輯器開遠端檔案時，**任何一條操作路徑都不會讓使用者的內容或磁碟上的檔案靜默消失**。

- 「檔案」＝遠端主機上的檔案（`source.type === 'daemon'`）。
- App 內筆記區（In-App Storage）與備份快照凍結：不加功能、不整理。共用的編輯器元件改了，它跟著受益；它自己的程式（`components/editor/storage/`、`lib/storage-backup/`、`fs-backend-inapp.ts`）不動。唯一例外在 0c：髒 buffer 現在會比窗格活得久，所以刪除與還原前的檢查改成也看 buffer，否則刪掉的內容會出現在同名新檔。
- `source.type === 'local'`（Electron `fs:*` IPC）：全 `spa/src` 沒有任何地方產生這種來源，只有後端註冊。不動它，也不補它。
- 不做：自動儲存、format on save、vim、LSP、git 著色、多編碼（Big5 等）轉換。

## 2. 核對結果：會掉資料的路徑

「成立」＝讀程式可直接推出，修的那張 PR 要先寫出重現它的失敗測試。

### 2.1 研究文件列的

| # | 結論 | 證據（現在的行號） | 修在 |
|---|---|---|---|
| A1 盲寫 | 成立 | `useEditorSaveFlow.ts:200`、`handler.go:161-195` | 1a＋1b |
| A2 外部改檔＋髒 buffer 只印 console.warn | 成立 | `EditorPane.tsx:228-232` | 1b |
| A3 只在分頁啟用時查一次 | 成立 | `EditorPane.tsx:185-237` | 2a＋2b |
| A4 寫後另發 stat 當基準 | 成立。**載入端也有同樣的洞**：先 read 再 stat（`useEditorPaneLoadState.ts:96-103`），中間的外部寫入會被當成自己的基準 | 同左 | 1a＋1b |
| A5 寫入非原子 | 成立 | `handler.go:189` | 1a |
| A6 二進位／非 UTF-8 存回去損毀 | 成立 | `useEditorPaneLoadState.ts:98`、`EditorPane.tsx:224` | 0b |
| A7 BOM 被吞掉 | 成立。實測 Monaco 0.55.1：`createModel('\uFEFFx').getValue()` 回 `"x"` | 同上 | 0b |
| A7 混合行尾 | 成立，但不是掉內容。實測 `createModel('a\r\nb\nc\n').getValue()` 回 `a\nb\nc\n`：第一次編輯時整份檔案的行尾會統一成多數那一種。**不修，開 issue**；文字一字不少，但一字之改會讓 git diff 變成多行 | — | issue |
| A8 換檔丟掉髒 buffer | 成立 | `useEditorStore.ts` `attachPane` | 0c |
| A9 關窗格丟掉髒 buffer | 成立 | `useEditorStore.ts` `closePane`、`PaneLayoutRenderer.tsx:169,202` | 0c |
| A10 buffer 只活在記憶體 | 成立，**而且最常見的觸發是更新 App**：`electron/updater.ts:191` 用 `app.exit(0)`，不經過任何關窗事件 | `useEditorStore.ts:160` | 1c |
| A11 未存確認的鍵寫死 inapp | 程式碼成立，但**遠端檔走不到**：這兩個入口（切換清單、新增）只在 `source.type === 'inapp'` 時畫出來（`EditorToolbar` 的 `showInAppPrefix`）。照樣改成用真正的 key，免得之後開放入口時變成洞 | `EditorPane.tsx:285,305` | 0c |
| B5 改名覆蓋既有檔 | 成立，且 SPA 的防護會失效：`useEditorRenameFlow.ts` 先 stat，**任何錯誤**（含斷線、權限）都當成「目標不存在」 | `handler.go:312` | 1a＋1b |
| B9 Live Mode 旗標卡住，外部重載被當成自己的回聲 | 1b2b 重現並修掉：同一次畫面更新之內打一個字又退掉，內容沒變、旗標卻留著，下一次外部重載被跳過。改成比對「窗格為編輯器上一次回報實際存下的文字」（含檔案自己的換行與結尾空行），不再用旗標 | `TiptapEditor.tsx`、`EditorPane.tsx` | 1b |
| C1 Monaco 從外網載入 | 成立：`@monaco-editor/loader` 1.7.0 的預設路徑是 `cdn.jsdelivr.net/npm/monaco-editor@0.55.1/min/vs`，repo 沒有覆蓋它 | `node_modules/@monaco-editor/loader/lib/es/config/index.js` | 0b |

### 2.2 研究文件沒列、核對時找到的

| # | 路徑 | 證據 | 修在 |
|---|---|---|---|
| N1 | **存檔途中打的字被標成已存。** 寫入送出的是當時的內容，回來後 `markSaved` 把 `savedContent` 設成**現在**的內容。之後關分頁不會問，磁碟上也沒有 | `useEditorSaveFlow.ts:200-214`、`useEditorStore.ts` `markSaved` | 0c |
| N2 | **「分離窗格」丟掉髒 buffer。** `detachPane` 產生新的窗格 id，舊窗格卸載時是 buffer 的最後一個引用 | `useTabStore.ts` `detachPane` | 0c |
| N3 | **「交換窗格」兩個編輯器互換，髒 buffer 被丟。** 窗格 id 不變、內容互換，先跑的那個 cleanup 找不到別的引用 | `pane-tree.ts:227`、`PaneLayoutRenderer.tsx` `onSwap` | 0c |
| N4 | **「併到另一個分頁」：先跳出誤導的確認，按繼續後內容不見。** `mergeToTab` 先複製內容再 `closeTab`，舊窗格卸載時目標窗格還沒掛上 | `features/workspace/hooks.ts` `mergeToTab` | 0c |
| N5 | **版面從分割改成單一時，被收掉的窗格不問**（`plan.kind === 'apply'` 與確認後都一樣） | `TitleBar.tsx:77,164` | 0c |
| N6 | 空白佔位檔的自動清理只看磁碟是不是 0 byte；0c 起髒 buffer 會被留下，清理前要多查一次 | `placeholder-sweep.ts` | 0c |
| N7 | **分頁／工作區移到另一個視窗，未存內容不跟著走**（#853 第 2 點） | `useWorkspaceWindowActions.ts`、`hooks.ts` `tearOff` | 1c |

## 3. 設計總則

1. **磁碟的事實由 daemon 判斷。** 寫入前的比對在 daemon 裡做（同一個請求內讀、比、寫），不靠用戶端先查再寫。
2. **比對內容用位元組的 SHA-256，偵測「可能變了」用 stat 戳記。** 只碰了 mtime 而內容沒變，不算衝突。
3. **髒 buffer 只有三種結束方式**：存檔成功、使用者明確放棄（確認框、重新載入）、檔案被 App 自己刪除。其他一切（卸載、換檔、版面變動、遠端套用設定）都不准丟它。
4. **只增不改**：daemon 端點既有欄位與行為保留，新欄位缺省＝舊行為。例外一條：`rename` 改成不覆蓋（見 §5.1）。
5. **裝置權限不放寬。** 手機（device principal）目前碰不到任何 `/api/fs/*`（`deviceAllowed` 預設拒絕），新路由一律不加進去；新的事件類別也不給裝置訂閱（§6.1）。

### 路徑邊界（#379）

第 0～2 期的端點維持「絕對路徑、任意位置」：使用者會從終端機點開工作目錄以外的檔案（`~/.claude/…`、`/etc/…`），而且能呼叫這些端點的是管理權杖，它本來就能開終端機。`..` 由 `filepath.Clean` 消掉。第 3 期的檔案樹端點另立，強制以 session 工作目錄為界（§7.1）。

## 4. 第 0 期：止血

三張 PR，依序合併。

### 4.1 PR 0a — daemon：錯誤分流、隱藏檔、開頭與全檔讀取

錯誤回應由 `{"error": msg}` 變成 `{"error": msg, "code": code}`，HTTP 狀態跟著 code 走：

| code | 狀態 | 何時 |
|---|---|---|
| `not_found` | 404 | `ENOENT`、`ENOTDIR` |
| `permission_denied` | 403 | `EACCES`、`EPERM` |
| `exists` | 409 | `EEXIST`、`ENOTEMPTY` |
| `is_directory` | 400 | 對目錄讀寫 |
| `not_directory` | 400 | 對檔案列目錄 |
| `not_regular` | 400 | 裝置檔、FIFO；讀與寫都擋，寫入不得因 FIFO 沒有讀者而卡住 |
| `too_large` | 413 | 超過讀寫上限（寫入本體超過 `MaxBytesReader` 也是這個，現在誤報成 `invalid request body`） |
| `no_space` | 507 | `ENOSPC`、`EDQUOT` |
| `invalid_request` | 400 | 本體壞掉、路徑不是絕對路徑、base64 壞掉 |
| `io_error` | 500 | 其他 |

`list`、`stat`、`read`、`write`、`mkdir`、`delete`、`rename` 全部走同一個 `fsError(w, err)`。`delete` 的「路徑太淺」維持 403，code 是 `permission_denied`。

- `list` 增 `showHidden: bool`，缺省 `false`＝現行行為。這一期沒有畫面會列遠端目錄，切換鈕在第 3 期的檔案樹上；這裡只把 daemon（0a）與 `FsBackend.list(path, { showHidden })`（0b，含綁主機的包裝與 active-host 代理）備好。
- `read` 增兩個互斥的選項：`head: true` 最多回開頭 10 MB、不報 `too_large`；`full: true` 不設上限、串流輸出（給下載）。都沒帶＝現行行為。
- 寫入上限改成與讀取對稱：解碼後超過 10 MB 回 `too_large`，不再能寫出自己讀不回來的檔（B4）。

### 4.2 PR 0b — SPA：Monaco 進 App、嚴格解碼、不支援的檔案

**Monaco**：新增 `components/editor/monaco-setup.ts`，用 Vite 的 `?worker` 匯入設定 `MonacoEnvironment.getWorker`（editor、json、css、html、ts），呼叫 `loader.config({ monaco })`。它與 `@monaco-editor/react` 一起動態載入（`components/editor/monaco-lazy.tsx` 匯出延遲載入的 `Editor`、`DiffEditor`），App 啟動不多載這 3.6 MB。分塊載入失敗只在那個窗格顯示錯誤與「重試」，不得換掉整個 App；`TiptapEditor` 同樣處理。已在 scratch 專案以無頭瀏覽器驗證：打包成功、沒有對外請求、TS worker 正常。守門測試：`spa/src` 除 `monaco-lazy.tsx` 外不得直接匯入 `@monaco-editor/react` 的值。

**解碼**：新增 `lib/editor-text.ts`：

```ts
export type DecodedText = { text: string; encoding: EditorEncoding }   // EditorEncoding = 'utf8' | 'utf8-bom'
export function decodeText(bytes: Uint8Array): DecodedText | null       // null：含 NUL，或不是合法 UTF-8
export function encodeText(text: string, encoding: EditorEncoding): Uint8Array
```

所有把位元組變成 buffer 或把 buffer 變成位元組的編輯器路徑（載入、外部重載、存檔、未命名檔第一次存檔）都用這一對。`encoding` 跟著 buffer 走，狀態列本來就會顯示它。

**不支援的檔案**：載入結果是「不是文字」或 `too_large` 時，窗格不建立 buffer，改畫 `UnsupportedFileView`：檔名、大小、兩顆按鈕。`too_large` 的回應沒有大小，另發一次 `stat` 取得；取不到就只顯示檔名，按鈕照常可用。

- **以唯讀文字開啟**：以 `head: true` 重讀，寬鬆解碼，建立 `readOnly: true` 的 buffer。Monaco 以 `readOnly` 開，不進 Live Mode；`updateContent` 對它不作用，存檔與改名停用；狀態列在編碼後面標「唯讀」。
- **下載**：以 `full: true` 讀，交給既有的 `triggerDownload`。
- `source` 不是 daemon 時，兩者都用一般的 `read`。

從終端機點開 `.zip`、`.docx` 這類檔，現在因為沒有對應的開啟方式而毫無反應；`defaultTabOpener` 找不到開啟方式時改用文字編輯器那一個，於是會走到這個畫面。

**錯誤訊息**：`DaemonBackend` 解析 `{error, code}`，丟出的 `Error` 帶 `status`、`fsCode`，`message` 是 daemon 的那句話而不是整包 JSON。新增 `lib/fs-error.ts` 的 `fsErrorText(err, t)`：有 `fsCode` 就用對應的翻譯；fetch 失敗（`TypeError`）是「連不上主機」；都沒有才用 `message`。載入失敗畫面、存檔失敗 toast、改名警告三處使用。

### 4.3 PR 0c — SPA：未存內容不再被丟掉

**store 規則**：窗格與 buffer 的關係拆成兩個動作。

- `closePane(paneId, key)`：維持現況，最後一個引用消失就移除 buffer。只給「檔案已被 App 刪除」的呼叫端用（備份還原）。In-App Storage 的刪除改用 `releasePane`，檔案真的刪掉後才丟 buffer：刪除失敗時未存內容要留著。
- `releasePane(paneId, key)`（新）：拿掉窗格狀態；最後一個引用消失時，**乾淨的 buffer 移除，髒的留著**。`EditorPane` 卸載時的 cleanup 改用它；`attachPane` 換綁時套用同一條規則。

留著的髒 buffer：再開同一個檔案，載入流程看到 buffer 已存在就直接用它，使用者看到的是自己沒存的內容。N2、N3、N4、A8 由這一條全部解決，不必逐一處理窗格搬移的順序。

**確認框**：`lib/tab-lifecycle.ts` 增 `closePane(tabId, paneId)` 與 `confirmDiscard(contents)`，與 `closeTab` 共用一條判斷：

> 要被移除的窗格裡，有沒有髒 buffer，而且**移除之後沒有任何其他窗格開著同一個檔案**？有才問；使用者按確定，移除後明確丟掉那些 buffer。

- `closeTab`、窗格標題列的 X、窗格選單的「關閉」、「新增檔案」換掉目前窗格，全部走這條。等新檔建立的期間又打了字，就不丟。
- 版面切換不再另外問：會關掉有內容的窗格時，既有的對話框已經寫明「關閉的編輯器會遺失尚未儲存的變更」，按下確定就丟。
- 「併到另一個分頁」因為目標已經開著同一個檔案，不再跳確認，內容也不會丟。
- 鎖定的分頁照舊不關。
- 「切換清單」開的是另一個分頁，目前窗格不受影響；確認框保留，只把 key 改對。
- 沿用 `window.confirm` 與既有文案。

**存檔**：`markSaved(key, stat, content)` 收下**實際寫出去的內容**當 `savedContent`，`isDirty` 重新計算（N1）。同一檔案的存檔串行（原排在 1b，提前）：兩次寫入同時在路上時，較舊的可能最後落盤。前一次一直沒回應最多等 60 秒，1b 有逾時與前置條件後拿掉這個上限。

**佔位檔清理**：`closePaneAndSweepPlaceholder` 在 buffer 還留著（髒）時不清。

## 5. 第 1 期：安全寫入

### 5.1 PR 1a — daemon

**讀取帶基準**。`POST /api/fs/read` 的回應加兩個標頭，本體不變：

- `X-Pdx-File-Sha256`：回傳的位元組的 SHA-256（hex）。`head`、`full` 模式不帶。
- `X-Pdx-File-Stamp`：**讀之前**對同一個 fd 取的戳記。讀取途中被改，戳記會是舊的，之後一定偵測得到。

CORS 要加 `Access-Control-Expose-Headers`（App 的來源是 `app://`）。

**戳記**是不透明字串，由 mtime 奈秒、ctime 奈秒與大小組成；用戶端只比相等。`stat` 的回應也加 `stamp`。

**前置條件寫入**。`POST /api/fs/write` 增選填的 `expect`：

```jsonc
{ "path": "…", "content": "<base64>", "expect": { "sha256": "…" } }   // 磁碟內容必須是這個
{ "path": "…", "content": "<base64>", "expect": { "missing": true } } // 檔案必須不存在
```

| 磁碟現況 | 結果 |
|---|---|
| 符合 `expect` | 寫入，200 |
| 內容已經等於要寫的 | 不寫，200。上一次寫入其實成功、只是回應丟了的重試會落在這裡 |
| 內容不同 | 409 `changed` |
| `expect.sha256` 但檔案不在 | 409 `missing` |

- 200 的本體是 `{size, mtime, stamp, sha256}`。沒帶 `expect` 時維持舊行為（直接寫），也回這個本體而不是 204；既有用戶端只看 `res.ok`。
- 同一路徑（解開符號連結之後）的寫入與改名在 daemon 內以鎖串行。外部行程不受這把鎖管，讀比寫之間仍有極短的空窗；這是一般檔案系統能做到的極限。

**原子寫入**：解開符號連結找到真正的目標（連結本身不變）→ 同目錄暫存檔（帶原檔的權限、ACL、xattr）→ 寫入、`fsync`、關檔 → `rename` → `fsync` 目錄。`rename` 之前的任何錯誤都不動原檔，之後不再有會失敗的步驟。setuid、setgid 與 Linux 的 file capabilities 在內容改變時由系統清掉，和就地寫入一樣，不重新套回。新檔權限 `0644`（受 umask）。

**已知代價**：換檔會換掉 inode。用 bind mount 掛單一檔案的 Docker 容器、或已經開著這個檔案不放的行程（例如 `tail -f`），存檔後看到的仍是舊內容，要重新掛載或重新開檔。這和 vim、JetBrains 的安全寫入相同，不加設定。

daemon 在寫暫存檔途中被砍掉時，下次啟動依記錄清掉那個暫存檔，不依檔名掃目錄。這個清理與下面的備份還原，前提都是「這份資料目錄只有一支行程在用」：daemon 啟動模組之前已取得資料目錄的執行鎖，拿不到就退出。另起檔案模組的測試或工具要用空的或獨立的資料目錄。

遇到下列情形改成就地覆寫，因為換掉 inode 會破壞東西：檔案有多個硬連結、擁有者或群組不是新檔會得到的那一組、目錄不可寫。就地覆寫會先截斷，所以先把原內容完整寫進 daemon 資料目錄的 `fs-recovery/` 並 `fsync`；備份寫不成就不動原檔、回錯誤。例外：沒帶 `expect`、daemon 只能寫不能讀的檔案無從備份，照舊直接覆寫而不拒絕存檔，代價是中途當掉救不回來。覆寫失敗時用備份還原，還原也失敗就保留備份並在錯誤訊息裡給出路徑；成功才刪備份。還原之前（包括啟動時）先看檔案現況，只有內容是我們自己寫到一半的樣子才動手，截斷前再核對一次戳記；不是就當作別人之後的修改，不動檔案、保留備份。daemon 在中途當掉時，下次啟動若看得出檔案只寫到一半就還原，其他情況不動檔案、備份留在原地。權限、ACL、xattr 有任何一項帶不過去，也改走就地覆寫。

寫入的對象不是一般檔案時回 `not_regular`／`is_directory`，不進上面任何一條。

**改名不覆蓋**：macOS `renamex_np(RENAME_EXCL)`、Linux `renameat2(RENAME_NOREPLACE)`；檔案系統不支援時，一般檔案改用 `link`＋`unlink`（同樣不會覆蓋），資料夾回錯誤。只改大小寫照常可用。目標已存在回 409 `exists`。這是對既有行為的改變：目前沒有任何呼叫端依賴覆蓋。

### 5.2 PR 1b — SPA：存檔與衝突橫幅

**後端能力**照 repo 既有的 `Supports*` 慣例，不動 `FsBackend` 主介面：

```ts
export interface FileMeta { size: number; mtime: number; stamp?: string; sha256?: string }
export type WriteExpect = { sha256: string } | { missing: true }
export interface SupportsSafeWrite {
  readWithMeta(path: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; meta: FileMeta }>  // 舊 daemon 沒有 stamp、sha256
  writeWithMeta(path: string, bytes: Uint8Array, opts?: { expect?: WriteExpect; signal?: AbortSignal }): Promise<FileMeta | null>  // null：舊 daemon；不符 expect 時錯誤帶 fsCode `changed`／`missing`
}
```

沒有這個能力的後端（In-App），或基準裡沒有 sha256（舊 daemon）：存檔前先 stat 一次，與基準不同就當衝突，相同才寫。**這不等於前置條件寫入**：stat 與寫入是兩個請求，中間約一次網路往返的空窗擋不住。保留它而不是拒絕存檔，因為它只在 App 比 daemon 新的過渡期出現，空窗比現在（從載入到存檔全程不查）小得多，而拒絕存檔會讓人在那段時間完全不能用。

**buffer** 的 `lastStat` 擴成帶 `stamp`、`sha256` 的基準（下文的「基準」；欄位名不改），並增 `conflict`：

```ts
type EditorConflict =
  | { kind: 'changed'; meta: FileMeta; disk: { text: string; encoding: EditorEncoding } | null; dismissed: boolean; comparing: boolean; writing?: boolean }  // meta：橫幅看到的那一版，「覆寫」的前置條件；disk 為 null：那份不是文字或太大
  | { kind: 'deleted'; dismissed: boolean; writing?: boolean }  // writing：覆寫已送出、還沒有結果，這期間橫幅的按鈕都停用（記在 buffer 上，切分頁或開在兩個窗格都一致）
```

**一個對帳函式** `reconcileWithDisk(key)`，取代 `EditorPane` 現在的外部變更 effect；分頁啟用、存檔收到 409、第 2 期的監看事件都呼叫它：

1. 戳記等於基準 → 沒事。
2. 檔案不在（只認 404）→ `conflict = deleted`。其他錯誤不下結論。
3. 內容等於基準 → 只更新戳記。
4. 內容等於 buffer 現在的內容 → 視為已存。等於**上一次送出但沒收到回應**的內容 → 那次其實寫成了：更新基準與 `savedContent`，buffer 之後打的字仍是髒的，不算衝突。
5. buffer 乾淨 → 靜默重載（Monaco 的復原紀錄保留）。例外：橫幅正顯示「檔案已刪除」時，buffer 是這份內容唯一還在的地方，檔案帶著不同的內容回來就走第 6 步，由使用者決定。
6. buffer 髒 → `conflict = changed`。

該檔案正在存檔時，對帳等存檔結束再做，自己寫入造成的事件於是在第 1 步就被濾掉，不需要另外登記「自己寫的」。同一檔案的存檔也串行：第一次還沒回來時按第二次 ⌘S，等前一次結束再送，不會撞出假的衝突。

**橫幅** `EditorConflictBanner`，在工具列正下方，一列高，一句話加按鈕：

| 情況 | 文字 | 按鈕 |
|---|---|---|
| 檔案在磁碟上被改了 | 「磁碟上的檔案已變更」 | 重新載入、保留我的、比較、覆寫 |
| 磁碟上那份不是文字或太大 | 同上 | 保留我的、覆寫 |
| 檔案被刪了 | 「檔案已從磁碟刪除」 | 保留我的、存回磁碟 |

- **重新載入**：換成磁碟上的版本，放棄我的修改（⌘Z 可以救回來）。
- **保留我的**：收起橫幅繼續編輯。磁碟不會被動到；之後按 ⌘S 時橫幅會再出現，磁碟又變一次時也會。
- **比較**：左邊磁碟、右邊我的，沿用 `DiffView`；再按一次回到編輯。
- **覆寫／存回磁碟**：以橫幅當下看到的那一版為前置條件寫入。這期間又有人改，會再擋一次，不會盲蓋。

⌘S 遇到 409：不寫、跳出橫幅，不另外跳失敗 toast。對帳之後沒有衝突而內容仍未存（磁碟上其實還是基準的內容，或是自己上次送出的內容）：用新的基準再送一次，只再送這一次。又被拒絕、磁碟上仍看不出原因時跳失敗 toast（「磁碟上的檔案剛被改過，所以沒有存」），不能什麼都不說；橫幅的覆寫不重送，同樣情況直接跳這個 toast。

未命名檔第一次存檔以「檔案不存在」為條件：名字檢查之後、寫入之前有人建了同名檔案，就在命名視窗顯示「File already exists」，不寫、文件維持未命名。

`DiffView` 的對外介面（`original`、`modified`、`language`）不變。

**改名**：目標檢查只把 404 當成「可以用」，其他錯誤照實顯示；daemon 回 `exists` 顯示既有的「File already exists」。

**逾時**：載入 30 秒、存檔 60 秒。存檔逾時的說法是「沒有收到主機的回應，不確定是否已寫入」，buffer 保持髒並記住送出的內容。中止請求不代表 daemon 沒寫；晚到的回應一律忽略，不改狀態。重按 ⌘S：內容沒再變的由 daemon 的「內容已相同」收斂；又打了字的會收到 409，由對帳第 4 步認出是自己上次寫的，更新基準後再送一次。

**改名的回應沒收到**（逾時 60 秒或連線中斷）：改名可能其實成功了，留在舊路徑的話下一次存檔會把舊檔建回來。App 會查兩個路徑：舊路徑不在（只認 404），而且新路徑的時間與大小等於基準，才當成改名成功，把 buffer 與分頁搬到新路徑；其餘情況照實顯示錯誤、留在舊路徑。

原本的三個已知限制，1b2b 的存檔帶條件之後都擋得住（各有測試）：

- 新路徑剛好是別人的檔案，時間（到毫秒）與大小都等於基準、內容不同：仍會被誤認成改名結果，但之後的存檔被擋下、出現橫幅，不會蓋掉它。
- 改名在這次查詢之後才落地：下一次存檔不會把舊路徑建回來，橫幅顯示「檔案已從磁碟刪除」。
- 基準不可信（寫入成功但事後 stat 失敗，基準留著舊的時間與大小）：下一次存檔被擋、對帳補上基準後再送一次；期間改名其實成功了的話，同樣不會把舊路徑建回來。

### 5.3 PR 1c — SPA：未存草稿

研究文件把這項排在第 5 期。**提前到這裡**，因為完成條件要求每條掉資料路徑都修好，而更新 App 會丟掉全部未存內容（A10）；依賴只有 §5.2 的基準與橫幅。

- 髒 buffer 在停止輸入 500 ms 後寫進 IndexedDB（`pdx-editor-drafts`），連續輸入時最長 2 秒寫一次。內容：key、視窗 id、文字、`savedContent`（草稿所根據的磁碟內容全文，比對不依賴 daemon 有沒有給雜湊）、編碼、基準。未命名檔的狀態不存：它在分頁的內容裡，載入時由窗格帶進來。唯讀 buffer 不寫。
- 刪除草稿的時機與 §3 第 3 條一致：存檔成功、明確放棄、重新載入。buffer 單純離開記憶體**不**刪。
- 載入檔案時查草稿，依序判斷：
  1. 磁碟內容等於草稿內容 → 刪草稿，當成乾淨的檔案。
  2. 磁碟內容等於草稿的 `savedContent` → 直接恢復成髒 buffer，不問。
  3. 磁碟內容是別的 → 恢復成髒 buffer 並出 `changed` 橫幅。
  4. 檔案不在了（只認 404）→ 恢復並出 `deleted` 橫幅。
  5. 主機連不上或其他錯誤 → 照常顯示載入失敗，草稿留著。

  草稿在「要拿來用」的當下才認領。查到草稿時窗格已經離開、或這個檔案已經被別處開好，就不認領，草稿原封不動留著，下次開這個檔案時再出現。（先認領再決定不用的話，那份草稿會占著這個視窗自己的位置，下一次寫入就把它蓋掉。）
- **多視窗**：每個視窗各存自己的一份，草稿的主鍵是「視窗 id＋檔案 key」，視窗 id 每次載入頁面時產生。視窗用 Web Locks 持有以自己 id 命名的鎖；載入時只認領「主人已經不在」的草稿，不會拿到另一個開著的視窗正在編輯的內容。
  沒有 Web Locks 的環境（開發版 App 從 http 載入）改用 `BroadcastChannel` 詢問，250 ms 內沒回答就當成不在；兩者都沒有就不認領別人的草稿。誤判（對方還在、只是沒來得及回）的後果是兩個視窗都看得到那份未存內容，不掉資料。
  同一檔案有好幾份無主草稿時，認領最新的一份，其餘留著，下次開這個檔案時再出現。認領＝在同一個 IndexedDB 交易裡改成自己的 id。
- 沒有新的「還原草稿」畫面：重開 App 後，檔案就是使用者離開時的樣子，標題有未存的點。
- **移到另一個視窗**：分頁與工作區的 tear-off／merge 先把草稿寫完再送出，目標視窗載入時自然拿到；分頁那條不再跳「未存變更」確認。來源視窗釋放 buffer，把草稿標成無主但不刪。目標視窗已開著同一檔：乾淨、而且草稿根據的就是它現在顯示的內容 → 套用；有未存內容、或草稿根據的是別的版本 → 不動，草稿留著，下次開這個檔案時再出現。有未存內容時，分頁或工作區先從來源視窗拿掉（之後打不進字）、草稿寫完才送出、對方收下後來源才釋放 buffer；草稿寫不進去或送不出去，就放回原本的工作區與位置，已寫出去的草稿拿回來。

最壞情況是 App 當掉前最後半秒到兩秒的輸入。

## 6. 第 2 期：監看

### 6.1 PR 2a — daemon

**做法：daemon 每 500 ms 對被訂閱的檔案做 `stat`，不引入 fsnotify。** 這與研究文件的建議不同，理由：

- 監看的對象是「編輯器開著的檔案」，一台主機幾個到幾十個，`stat` 的成本可以忽略。
- 編輯器與 agent 多半用「暫存檔＋改名」寫檔，監看 inode 會跟丟，要改成監看目錄再過濾；macOS 的 kqueue 監看目錄時還會對目錄裡每個檔案各開一個 fd。輪詢沒有這些問題，也不多一個相依。
- 沒有訂閱時，計時器不跑。

```jsonc
POST /api/fs/watch
{ "client": "<視窗的 uuid>", "paths": ["/abs/a.ts", "…"] }      // 整份取代這個 client 的清單；空陣列＝取消
200 { "ttlSeconds": 60, "files": [{ "path", "state": "ok" | "missing" | "error" | "settling", "size", "mtime", "stamp" }] }
```

- 訂閱是 60 秒的租約，用戶端每 30 秒重送一次。視窗關掉、斷線、當掉都不必另外清理。
- 回應帶全部檔案目前的狀態，所以重送同時就是對帳：漏掉的事件最多 30 秒補回來。
- 上限：每個 client 200 條路徑（超過 400 `invalid_request`），全主機 1000 條（超過 429 `watch_full`）。
- 剛訂閱、或正在變動的檔案，POST 的回應給 `settling`，不給戳記；穩定後一定補送一則事件。HTTP 回應與事件因此守同一條規則，續租不會把寫到一半的狀態交出去。
- 變化要**連續兩次 stat 相同**才送出，避免把寫到一半的檔案通知出去；一直在變的檔案最多壓 5 秒。

事件走既有的 `/ws/host-events`，以 `fs=v1` 選擇加入（新的 `FeatureFsV1`），一個週期內的變化合成一則：

```jsonc
{ "type": "fs.changed", "session": "", "value": "{\"files\":[{…同上…}]}" }
```

路徑本身是敏感資訊：**裝置身分的連線帶 `fs=v1` 一律忽略**，`/api/fs/watch` 也不加進 `deviceAllowed`。兩件事都要有測試。

### 6.2 PR 2b — SPA

- 每台主機一份清單：**有窗格開著**的 daemon 檔案，畫面上看得到的排前面，最多取 200 條；排不進去的靠分頁啟用時的檢查。沒有窗格的髒 buffer 不監看：它再被打開時會先對帳，存檔也有前置條件。清單變動、每 30 秒、WS 重新連上時送 `/api/fs/watch`；沒有開檔案就不送。
- 回應與 `fs.changed` 事件都逐檔比對戳記（`settling`、`error` 略過），不同才呼叫 `reconcileWithDisk`。
- 舊 daemon（404）：這台主機不再送，退回「分頁啟用時查一次」。分頁啟用那次檢查不論如何都保留。
- 效果：agent 改了你開著的檔案，沒改過的一秒左右自動換成新內容；改過的跳出橫幅。

## 7. 第 3～5 期：介面契約與分期

只定界線，開工前各自再寫細。

### 7.1 第 3 期 檔案樹

- 端點另立，不沿用絕對路徑的那組：`POST /api/fs/tree/{list,create,rename,delete}`，請求帶 `root: {kind: "session-cwd", session_code}` 與**相對路徑**。root 的解析沿用 `search_handler.go` 的 capability 做法。
- 邊界用 Go 標準庫的 `os.Root`：`..` 與指向外面的符號連結由它擋，不自己寫檢查。
- `list` 回 `{entries: [{name, isDir, isSymlink, size, mtime}], truncated}`，單層上限 5000 項。資料夾在前、自然排序在 SPA 做（`Intl.Collator` 的 `numeric`）。
- `create` 用 `O_EXCL`，`rename` 不覆蓋，都回 409 `exists`。刪除要確認。
- 監看沿用 §6：展開的目錄也是一條路徑，目錄的 mtime 變了就重列那一層。
- SPA 懶載入，一次只列展開的那層；顯示隱藏檔的切換在樹的工具列。
- 裝置身分不開放。

#### 7.1.1 細節（2026-12-26 開工前補）

**現況**（盤點結果）：App 沒有任何檔案樹。唯一接近的 `StoragePane`（pane kind `editor-buffers`）寫死 App 內儲存、一次載完整棵樹、展開狀態放在 `useState`（切走就歸零），不擴充它，只重用零件：`RenamePopover`、`DeleteConfirmDialog`、`fileIconForPath`。daemon 的 `list` 沒有上限、不回 mtime 與符號連結；`showHidden` 參數 daemon 與 `DaemonBackend.list` 都有，但介面上沒有切換。

**放哪裡、怎麼打開**

- 比照變更面板（2026-12-26 lead 定案）：deck／chat 狀態列在變更面板按鈕旁邊多一個「檔案」按鈕（只有圖示＋aria-label），打開窗格內的右側面板（`SessionRightPanel`，面板內容 `{kind: 'files', hostId, sessionCode}`），再按一次關掉。主機沒有能力名 `fs.tree.v1` 時按鈕不出現。
- 終端機 view 沒有狀態列，所以沒有入口（變更面板也一樣，#4118 之後一起解決）。不新增 pane kind。
- 根＝session 建立時的目錄（tmux `#{session_path}`，與 §7.2 搜尋同一個根），**不跟著終端機裡的 `cd` 變**；樹頂端顯示根目錄名稱。
- 與搜尋不同：根是 `$HOME` 也可以開（搜尋擋 `$HOME`、`/Users` 等是怕走訪太大，樹是懶載入，沒有這個問題）。

**使用者看得到的行為**

- 一次只列展開的那一層。資料夾在前，名稱自然排序（`file2` 在 `file10` 前面）。單擊資料夾展開／收合，單擊檔案開編輯器分頁（走既有開檔流程，所以大檔、二進位、圖片、PDF 照第 0 期的規則）。
- 一層超過 5000 項（隱藏檔不顯示時不計入）時只列前 5000 項，最後一列寫「還有更多，沒有列出」。
- 工具列三個圖示：新增檔案、新增資料夾、顯示隱藏檔（切換狀態記在本機，所有樹共用）。外部改動靠監看自動更新，所以沒有重新整理鈕；讀取失敗的那一層在原處顯示錯誤與「重試」。
- 新增：在選取的資料夾（沒選就是根）裡出現一列輸入框，Enter 建立、Esc 取消。名稱已存在時輸入框下方顯示「已經有這個名稱」，不覆蓋。新增的檔案建好就開編輯器。
- 改名：選取後按 F2 或右鍵「改名」（Enter 是開檔），列變成輸入框（行內，不用 popover）。目標已存在一樣回「已經有這個名稱」；目標路徑上有開著的檔案（例如刪掉後還沒存回的那份），不改名並說「已經有開著的同名檔案」，免得蓋掉它的未存內容。改名的檔案若有開著的編輯器分頁，分頁跟著換到新路徑，未存內容保留；資料夾改名時，裡面所有開著的檔案一起換。
- 刪除：右鍵「刪除」或 ⌫，一定先確認。確認框列出要刪的路徑；資料夾寫明「連同裡面的所有內容」。刪掉的東西裡若有開著且有未存內容的檔案，確認框另外點名它們。**刪除後未存內容不丟**：分頁留著，buffer 不動，第 2 期的橫幅顯示「檔案已被刪除」，使用者按「存回」（既有按鈕，以「磁碟上不存在」為前提寫入）就會用 buffer 的內容重新建立檔案（這是 §3 第 3 條「被 App 自己刪除」的例外：刪檔不再等於丟 buffer）。沒有未存內容的分頁不動，橫幅照第 2 期的規則出現。
- 右鍵選單：改名、刪除、複製路徑、複製相對路徑。不做拖放、多選、git 著色、資料夾合併（compact folders）、復原。
- 切走分頁再切回來：面板還開著，展開了哪些資料夾、捲到哪裡、選了哪一列都還在。窗格的對話換了（/clear、接力）或窗格搬到別的分頁時，面板跟變更面板一樣關掉。App 重開後回到只展開根目錄。

**daemon 契約**

所有請求都帶 `root: {kind: "session-cwd", sessionCode}`（命名照 `search_handler.go` 的 camelCase）與相對路徑 `path`（`""` 是根）。daemon 每次請求重新查 session 拿 `session_path`、`os.OpenRoot` 打開、請求結束關掉。

| 端點 | 請求 | 成功 | 失敗 |
|---|---|---|---|
| `tree/list` | `{root, path, showHidden}` | `{root: <根的絕對路徑>, entries: [{name, isDir, isSymlink, size, mtime}], truncated}` | 404 `not_found`；路徑不是資料夾 400 `not_dir` |
| `tree/create` | `{root, path, kind: "file"\|"dir"}` | 201 `{path}` | 409 `exists`；上層不存在 404 |
| `tree/rename` | `{root, from, to}` | 204 | 409 `exists`；`from` 不存在 404；`from` 或 `to` 是根 400 |
| `tree/delete` | `{root, path}` | 204（資料夾整個刪） | 404；`path` 是根 400 |

- 邊界擋的是請求內容（相對路徑、根內的符號連結）；同一台主機上的其他行程在請求進行中把根內資料夾搬出去不在範圍內（同一個使用者、管理權杖本來就能寫任何絕對路徑）。逃逸的錯誤碼由事後診斷決定，不比對錯誤字串。
- 共同失敗：session 不存在或沒有工作目錄 404 `session_not_found`；路徑逃出根（`..`、絕對路徑、指向外面的符號連結）400 `outside_root`；裝置身分 403 `device_forbidden`（不加進 `device_scope.go` 允許清單，handler 也用 `devices.PrincipalFrom` 自己擋）。錯誤形狀沿用 fs 模組既有的 `{error, code}`。
- `list` 的 `root` 回絕對路徑，給 SPA 開檔與監看用（這組端點的管理權杖本來就能用絕對路徑端點讀任何檔，不是新的洩漏）。`isDir` 對符號連結看它指向的東西（在根內才算，指向外面的算檔案且 `isDir: false`）；`size`、`mtime` 用 `Lstat`。
- `create` 檔案用 `O_CREATE|O_EXCL`、資料夾用 `Mkdir`，已存在都回 409。
- `rename` 不覆蓋：上層資料夾經 `os.Root` 打開取得 fd，再用 `renameat` 系列的不覆蓋旗標（darwin `RENAME_EXCL`、linux `RENAME_NOREPLACE`，沿用 `rename.go` 的做法）只對最後一段名稱操作；不用 `Root.Rename`（它會覆蓋）。兩邊的絕對路徑一樣進 `lockPaths`，與編輯器的存檔互斥。
- `delete` 用 `Root.RemoveAll`。

**SPA**

- 監看：展開的資料夾（絕對路徑）加進第 2 期的監看清單，和編輯器的檔案合併成一份送出；編輯器的檔案優先，資料夾排在後面，合計仍受 200 條上限。資料夾的 `fs.changed` 事件只重列那一層。
- 展開狀態、每層的內容、捲動位置、選取放在元件外（以面板的 pane key 為 key 的模組層記憶，與 `panel-memory` 同一把 key），記憶記下它屬於哪個 host＋session，不符就重來；窗格釋放時（`pane-release.ts` 的 `releasePane`）清掉。
- 列數多時用虛擬清單（有現成依賴才用，沒有就先不做，5000 項的上限內直接畫）。

**分期（每張 ≤800 行或 ≤20 檔）**

| PR | 內容 |
|---|---|
| 3a daemon | 四個端點、`os.Root` 邊界、不覆蓋改名、裝置身分被拒；測試含逃逸（`..`、外指符號連結、絕對路徑）、5000 上限與 `truncated`、409、刪根被拒 |
| 3b1 SPA 樹元件 | 懶載入、自然排序、開檔、隱藏檔切換、元件外的狀態（還沒有入口） |
| 3b2 SPA 接進 App | 能力名 `fs.tree.v1`、狀態列按鈕、右側面板 `files`、釋放時清狀態；用真的 `TabContent` 寫切走再切回的回歸測試 |
| 3c1 SPA 新增與改名 | 新增、改名（含開著的分頁換路徑）、右鍵選單 |
| 3c2 SPA 刪除與監看 | 刪除（確認框、未存內容不丟）、展開的資料夾進監看清單 |

#### 7.1.2 寫入帶「呼叫端以為的根目錄」（2026-12-29 補，接 #4304／#4315）

**問題**：寫入只帶 session code 與相對路徑，daemon 在請求當下才解析根。tmux 剛重啟、App 還沒發現之前，或世代未知時開的樹，畫面上是舊根的內容，寫入卻落到新根的同名路徑。SPA 端的世代比對（#4315）擋不住這一段。

**daemon**

- `tree/create`、`tree/rename`、`tree/delete` 的 body 多一個選填的 `expectedRoot`（字串，最上層欄位）：呼叫端畫面上那棵樹的根，值就是 `tree/list` 回的 `root`。
- daemon 把它和**這次請求解析出、接著要打開的**根（`EvalSymlinks` 之後的絕對路徑）做完全相同的字串比對；不同就回 409 `root_changed`，不打開根、不動任何檔案。沒帶或空字串照舊，所以舊 App 不受影響；舊 daemon 忽略這個欄位，新 App 對它等同沒有這層保護，不需要新的能力名。
- 比對放在四個端點共用的 `openTree`；`tree/list` 不需要它，App 不送。
- `expectedRoot` 的值與實際的根都不進 URL、log 與錯誤訊息。裝置身分的 403 仍在最前面。
- 比的是路徑，不是 tmux 世代：比的就是接著要打開的那個路徑，不必多查一次 tmux。根目錄路徑沒變（tmux 重啟後在同一個目錄重建）時寫入照常，因為落點就是畫面上那個目錄。

**SPA**

- 三種寫入都帶上**使用者動手那一刻**樹的根（`rootAbs`）。刪除確認框與右鍵選單屬於**打開時的那棵樹**：樹被換掉就跟著消失，之後就算根又換回原來的也不再出現。新增檔案後自動打開的，是建立當下那個根底下的檔案；等回應時樹已經換根的也照開，換成別的 session 的不開。刪除失敗的訊息同樣只屬於那棵樹。
- **列目錄的 `root` 和記住的不同**：整棵樹丟掉（展開、選取、捲動、打到一半的新增與改名），從新根重新開始，只列根那一層；子層回報不同的根時先重列根層，由根層的結果決定（晚到的子層回應可能是舊的），根沒換就把那個子層補列一次；沿用回應時記住的 session 世代（發請求時可能還不知道世代）。這一條不能省：只換掉 `rootAbs` 的話，舊的列與草稿還在，之後的寫入卻會帶新根、通過 daemon 的比對。
- **收到 409 `root_changed`**：關掉檔案面板（只在面板目前顯示的是檔案時）、丟掉那棵樹，跳 toast「工作目錄已變更，沒有執行。請重新開啟檔案面板。」。樹在等回應時已經換過的，只跳 toast，不動新的樹與面板。
- 409 只有 `exists` 顯示「已經有這個名稱」。

**兩半各擋哪一段**

| 情境 | 誰擋 |
|---|---|
| 樹還沒重列過，直接寫入 | daemon 的 409 |
| 樹先被重列（監看事件、展開、切換隱藏檔、重試）拿到新根，再寫入 | SPA 丟掉整棵樹 |
| 世代未知時開的樹，分頁在背景期間世代先後變成 i、j（#4315 的已知限制） | 切回來仍會先畫出舊樹；第一次重列時丟掉，或第一次寫入時被 409 擋下，不會寫錯目錄 |
| 主機的 daemon 還是舊版 | 沒有 409；只剩 #4315 的世代比對與上面第二列。daemon 更新後才有完整保護 |

已知限制：根在一次寫入的往返期間改走又改回來（例如連續兩次 `tmux attach-session -c`），被拒的寫入仍會關掉面板、丟掉打到一半的名稱；不影響磁碟。

不含編輯器存檔：`POST /api/fs/write` 收絕對路徑，不會因 tmux 重啟寫到別的目錄。

### 7.2 第 4 期 搜尋

- `POST /api/fs/search` 增 `mode: "files"`（整份檔名清單，SPA 端比對）與 `mode: "content"`；既有的 basename 模式不動。兩者都有筆數上限與 `truncated`，沿用現有的取消機制。
- 有 `rg` 就用 `rg`，沒有就用 Go 走訪；回應欄位相同。
- `FileInfo` 增選填 `line`，開檔流程帶到編輯器並捲到該行。git 變更檢視那條線會用到。

### 7.3 第 5 期 補強

Markdown 600 KB 上限、`.mdx`／`.markdown` 與更多語言、PDF 預覽在真 App 驗證後修、Monaco 主題（#362）。未存草稿已提前到 1c。

## 8. 測試要求

- 每條「成立」的路徑先有失敗的測試，再修。PR 說明列出「路徑編號 → 測試名稱」。
- 窗格與分頁的情境（A8、A9、N2～N5、切走再切回）用真的 `TabContent` 與真的 store 寫；只替換 Monaco 元件本身與網路。
- daemon：前置條件的每一列、原子寫入（權限、符號連結、硬連結；暫存檔那條失敗時原檔完好，就地覆寫那條失敗時由備份還原）、改名不覆蓋與只改大小寫、裝置身分被拒、監看的租約到期與「兩次相同才送」。鎖與監看跑 `-race`。
- 0b 另以無頭瀏覽器開打包後的產物，確認 Monaco 載入且沒有對外請求。

## 9. 做完之後使用者會看到的

- 沒有外網也能開編輯器。
- 二進位或非 UTF-8 的檔案不再變成亂碼：顯示檔名、大小，可以唯讀看或下載。
- 關窗格、換版面時，只有真的會丟東西才問；搬動窗格或分頁不再丟、也不再誤問。
- agent 改了你開著的檔案：沒改過的自動更新；改過的在工具列下面出現橫幅，四個選擇。
- 更新或重開 App 之後，沒存的內容還在。
- 失敗訊息是一句話，不是一包 JSON。
