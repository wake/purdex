# 瀏覽器 pane：下載 — 計畫

規格：`docs/specs/2026-12-30-browser-gaps-spec.md` §3.10；IPC 與 log 沿用 §3.3、§3.4。TDD，每個 task 一個 commit。從純搬移的 #4430 之後開始。

| PR | 內容 | 預估 |
|---|---|---|
| 4a | main 端存檔；單獨合併也能用（檔案存進「下載」、Dock 跳一下） | 480 行／11 檔 |
| 4b | 提示列、下載分頁不重複下載 | 330 行／13 檔 |

權限提示列暫緩，不在這份計畫（規格 §3.2）。

## 實測（Electron 41.0.4，隱藏視窗，只連本機假伺服器）

- `will-download` 的第三個參數就是觸發下載的 `webContents`，view 與小視窗都對得回來。`preventDefault()` 直接取消，不跳對話框。
- `setSavePath` 直接寫在目標檔名上，已存在的檔會被覆寫。兩個下載用同一個路徑時，先開始的那個取消，會把後來已完成的檔刪掉。
- 伺服器斷線：Chromium 自動重試約 5 次、3.5 秒內，然後發 `updated`（`interrupted`），**不發 `done`**。在那個事件裡呼叫 `cancel()` 會走到 `done`（`cancelled`），部分檔案消失。
- 下載的檔案沒有 `com.apple.quarantine`。`xattr -w` 補得上；但 `fs.copyFile` 不會帶著它走，所以要在複製之後補。
- `copyFile` 加 `COPYFILE_EXCL`，目標已存在時回 `EEXIST`，原檔不動。
- `getFilename()` 已把 `/`、控制字元換成 `_`，會留下 `_.._.zshrc` 這類名字。
- blob: 與 data: 的下載也走 `will-download`；`new URL()` 的 origin 分別是頁面的 origin 與字串 `null`。
- 沒有使用者手勢也會下載（用位址列直接開下載網址就是），所以上限不看手勢。
- 新 view 直接載入下載網址：`getURL()` 是空字串、沒有 `did-navigate`、沒有 `did-fail-load`，畫面空白；`loadURL` 會 reject `ERR_FAILED`。
- `window.open` 直接開下載網址：小視窗留著、沒有頁面。在 `will-download` 之後用 `setImmediate` 關掉它，下載照樣完成。
- view 或小視窗銷毀後，下載繼續。
- main process 裡沒接住的例外會跳系統錯誤對話框並停住整個 App（在 listener 裡讀已銷毀視窗的 `webContents` 就會）。

## 全域限制

- `browser-view-manager.ts` 現在 481 行，上限 500：只接線，兩張合計約加 14 行。放不下就停下來問 lead，不摺行。
- 不改 view 的 `webPreferences`、CSP、打包設定。不加相依套件。
- `will-download` 的 listener 不可以丟例外；讀 `webContents`、視窗之前先看有沒有銷毀。
- 檔名、路徑、完整網址不進 log。fs 的 error 訊息含路徑，一律經 `logUrlError` 只取錯誤碼。
- 新 channel 一律用 `appIpc`。舊版 App 沒有的欄位與方法，SPA 當作沒有這個功能，不丟例外（#1816）。
- 測試與實測都不寫真的 `~/Downloads`。

---

## PR 4a：main 端存檔

### Task 1：檔名與存檔

**檔案**：新增 `electron/browser-download-file.ts`（與測試）

**介面**：
- `safeFileName(raw: string): string`
- `saveToDownloads(tmp: string, name: string, dir: string): Promise<{ path: string; marked: boolean }>`：最後的路徑，以及隔離標記有沒有補上。

行為：
- `safeFileName`：`/`、`\`、`:` 換成 `_`；去掉 `\p{C}`；去掉開頭的空白、點，以及後面接著點的 `_`；超過 200 bytes 時截主檔名，保留副檔名（副檔名本身超過 20 bytes 就當作沒有），不切斷一個字；空的回 `download`。
- `saveToDownloads`：依序試 `name`、`name (1)`…至多到 `(99)`，用 `copyFile`（`COPYFILE_EXCL | COPYFILE_FICLONE`），只有 `EEXIST` 才試下一個，其他錯誤丟出去。數字加在最後一個副檔名之前。成功後以 `execFile('/usr/bin/xattr', ['-w', 'com.apple.quarantine', '0083;<十六進位秒數>;Purdex;', 路徑])` 補標記：執行檔路徑固定、參數用陣列、不經 shell，檔案路徑只佔一個參數。失敗回 `marked: false` 並只記錯誤碼，不丟例外。最後刪暫存檔；刪不掉不算失敗。

測試（真的暫存資料夾）：檔名每一條規則，含 `_.._.zshrc` → `zshrc`、`_foo.txt` 不變、emoji 剛好在 200 bytes 的邊界、只有點的名字；已存在的檔內容不變、存成 ` (1)`；兩個同名同時存，兩個都在而且內容各自正確；目錄不存在時丟例外；存好的檔讀得到標記（只在 darwin 跑），檔名含空白、引號、`$()` 時也是；補標記失敗時檔案還在、`marked` 是 false；暫存檔刪掉了。

### Task 2：接 `will-download`

**檔案**：新增 `electron/browser-downloads.ts`（與測試）；改 `browser-session.ts`、`browser-popups.ts`、`browser-view-manager.ts`（各與測試）

**介面**：
- `class BrowserDownloads`，建構參數 `{ paneOf(wc): { paneId: string; popup: boolean } | undefined; changed(paneId): void }`。
- `onWillDownload(event, item, wc)`；`rows(paneId): { id: number; name: string; state: 'done' | 'unmarked' | 'failed' }[]`（`unmarked`：存好了但沒有標記）；`forget(paneId)`。
- `ensureBrowserSession(onWillDownload)`：多掛一個 `will-download`，仍然只裝一次。
- `PageWindows` 加 `owns(wc): boolean`。
- `limiter` 從 `browser-popups.ts` 匯出，多一個參數或沿用 `WINDOW_MS`，不另寫一份。

行為：
- `paneOf` 由 manager 給：先用 `getEntryByWebContents`，再找哪個 entry 的 `pageWindows.owns(wc)`。`wc` 是空的、已銷毀或對不到就 `preventDefault()`，不留列。
- 超過同時 3 個或 10 秒 10 個：`preventDefault()`，留一列失敗。
- 其餘 `setSavePath(<本次執行的暫存資料夾>/<uuid>)`。暫存資料夾第一次用到時以 `mkdtempSync(join(app.getPath('temp'), 'purdex-download-'))` 建立；建不起來就 `preventDefault()` 並留一列失敗。這兩步要同步做完，否則 Electron 會跳存檔對話框。暫存資料夾由系統自己清，不另寫清理。
- `updated` 是 `interrupted` → `item.cancel()`。`done` 是 `completed` → `saveToDownloads(…, app.getPath('downloads'))`，成功後 `app.dock?.downloadFinished(路徑)`、留一列完成；其他狀態或存檔丟例外 → 刪暫存檔、留一列失敗、記 origin 與錯誤碼。同時進行的名額在整個流程結束後才還。
- 每個 pane 至多留 3 列，新的擠掉最舊的。列變動就 `changed(paneId)`。`forget` 之後才完成的下載照樣存檔，不留列。
- 小視窗而且 `wc.getURL()` 是空的 → `setImmediate` 後關掉它（先看有沒有銷毀）。
- manager：`destroy` 確認是這個視窗的 pane 之後才 `forget`；`discard` 不動它。

測試（假的 `item`、`wc`）：對得回 view 與小視窗；對不到、空的、已銷毀的 `wc` 都取消而且不丟例外；第 4 個同時的、10 秒內第 11 個被取消並留失敗列；一個完成後名額還回來；斷線走到失敗列；存檔失敗走到失敗列；第 4 列擠掉第 1 列；`forget` 後完成不留列也不通知；空的小視窗關掉、有頁面的不關；頁面給的檔名與網址不出現在 `console.error` 的任何參數裡；blob: 與 data: 不丟例外；別的視窗要求 `destroy` 時列還在；兩次 `open` 只掛一個 listener。

### 4a 的檢查

`tsc-electron`、electron 全部測試、eslint（改到的檔）、`arch-guard`。

真的 Electron（隱藏視窗，`app.setPath('downloads', <暫存>)`）用建置出來的 main 模組跑：點連結、`_blank`、小視窗直接下載、同名兩個同時、斷線、下載中關掉 pane、惡意檔名、已存在的檔。看「下載」裡的檔名、內容與標記，以及沒有任何對話框。`downloadFinished` 換成只記錄的假函式，不讓共用桌面的 Dock 動。

mutation：拿掉 `COPYFILE_EXCL`、`interrupted` 不取消、名額不還、對不到 pane 時放行、`destroy` 不比對視窗。

---

## PR 4b：提示列與下載分頁

### Task 3：main 的狀態與 IPC

**檔案**：改 `browser-downloads.ts`、`browser-view-manager.ts`、`browser-view-ipc.ts`（各與測試）、`preload.ts`、`spa/src/types/electron.d.ts`

**介面**：
- `browser-view:state-update` 多兩欄：`downloads`（`rows(paneId)`）與 `downloadOnly: string | null`。
- `browser-view:download-show`、`browser-view:download-dismiss`（`paneId`、`id`）；preload `browserViewDownloadShow`、`browserViewDownloadDismiss`。
- `browser-view:open` 多第四個參數 `idle?: boolean`。

行為：
- `downloadOnly`：view 還沒有頁面（`getURL()` 是空的）就開始下載時，記下 `entry.from`；`did-navigate` 時清掉。記在 `BrowserDownloads` 裡，丟棄後還在，`forget` 時一起清。在**開始**下載時就記並推送，不等完成：大檔下載到一半 pane 就可能被丟棄。
- `open`：`idle` 是 true，或 `downloadOnly` 等於這次的 `from` → 建 view 但不載入。`reload()` 對沒有頁面的 view 本來就會載入 `entry.url`，位址列與「⋯」選單也都用它，不必另外處理。已存在的 view 照舊只是啟用。
- 兩個新 channel：送件的視窗要是 `entry.window`；`id` 是整數，而且是這個 pane 的列。`show` 只對存好的列（`done`、`unmarked`）呼叫 `shell.showItemInFolder(路徑)`。

測試：別的視窗、別的 pane 的 id、失敗的列、不是整數的 id 都不做事；`idle` 不載入，之後 `reload` 與 `navigate` 會載入；丟棄後重開不載入，`from` 換了就載入；顯示過頁面後再下載不算 `downloadOnly`；狀態帶著兩欄；路徑不在送給頁面的任何資料裡。

### Task 4：SPA

**檔案**：新增 `spa/src/components/BrowserDownloadRows.tsx`（與測試）；改 `BrowserPane.tsx`、`BrowserPane.tab-switch.test.tsx`、`useBrowserViewState.ts`、`stores/useBrowserLastUrlStore.ts`（與測試）、兩個語系檔

- `BrowserDownloadRows`：放在搜尋列與內容區之間，沒有列就不畫；view 的位置由既有的 `ResizeObserver` 同步。每列是圖示、檔名（過長截斷，`title` 放全名）、失敗時的「下載失敗」、`unmarked` 時的「沒有網路來源標記」、「在 Finder 顯示」、關閉。容器一直掛著並設 `aria-live="polite"`。狀態只來自 `state.downloads`，元件不存。
- 新字串 `browser.download.show`（zh-TW「在 Finder 顯示」、en「Show in Finder」）、`browser.download.failed`（「下載失敗」、「Download failed」）、`browser.download.unmarked`（「沒有網路來源標記」、「Not marked as downloaded from the web」）；關閉用既有的 `common.close`。
- `useBrowserLastUrlStore` 的紀錄加 `download?: true`；`record` 多一個選填參數；`merge` 只認 `true`。`state.downloadOnly === url` 時記 `{ from: url, url, download: true }`；之後有頁面載入，既有的 `record` 會把它蓋掉。
- `BrowserPane` 掛載時，紀錄的 `from` 等於目前的內容網址而且有 `download`，就以 `idle` 開。

測試：完成、沒有標記、失敗、多列的畫面與按鈕送出的參數；兩個方法缺一個時不丟例外；沒有 `downloads` 欄位（舊版 App）時沒有列；用真的 `TabContent` 切走再切回，補送狀態後列還在；`downloadOnly` 記下後重掛以 `idle` 開；內容網址換了就不帶 `idle`；之後載入了頁面就不再帶 `idle`；舊格式與亂寫的 `download` 值讀得進來。

### 4b 的檢查

4a 那些，加 `tsc-force`、`spa-full`（動到語系檔）。

真的 Electron：完成與失敗各一列、view 往下讓出位置；切走再切回；`_blank` 下載連結的分頁在丟棄、重啟後都不再下載，按重新載入才下載（看假伺服器收到幾次請求）。前後截圖各一組。`showItemInFolder` 換成只記錄的假函式，不在共用桌面開 Finder。

請人在新版 App 上看一次：第一次下載時 macOS 可能會問「允許取用下載項目」；「在 Finder 顯示」會選到檔案；打開下載來的 App 時會不會跳來源警告（沒有驗證過）。

mutation：`idle` 不看 `from`、`downloadOnly` 等完成才記、不比對視窗、失敗的列也能 `show`。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 次數上限 | `electron/browser-popups.ts:limiter` | 沿用，改成匯出 | 同樣是 10 秒窗 | 讀過 |
| log 只記 origin | `electron/browser-url.ts:logUrlError` | 沿用 | blob:、data: 也能用 | 實測 |
| 送件者檢查 | `electron/app-ipc.ts:appIpc` | 沿用 | §3.3 | 讀過 |
| 狀態推送與補送 | `electron/browser-view-manager.ts:pushStateNow` | 加兩欄 | 切回時已會補送 | 讀過 |
| 這台裝置的 pane 紀錄 | `spa/src/stores/useBrowserLastUrlStore.ts` | 加一欄 | 關閉 pane 與換內容時已會清 | 讀過 |
| 列的外框 | `spa/src/components/FindBarFrame.tsx` | 不沿用，只用同一組樣式 | 它是輸入框的外框 | 讀過 |
| App 的提示 | `spa/src/components/GlobalUndoToast.tsx` | 不用 | 是 DOM，會被網頁的 view 蓋住 | §1.3 |

## 已知限制

規格 §3.10 所列，加上：直接載入下載網址時，log 會多一行 `ERR_FAILED`，分不出是下載還是真的失敗，只有 origin。
