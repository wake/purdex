# 瀏覽器 pane：下載 — 計畫

規格：`docs/specs/2026-12-30-browser-gaps-spec.md` §3.10；IPC 與 log 沿用 §3.3、§3.4。TDD，每個 task 一個 commit。從純搬移的 #4430 之後開始。

| PR | 內容 | 預估 |
|---|---|---|
| 4a | main 端存檔；單獨合併也能用（檔案存進「下載」、Dock 跳一下） | 480 行／11 檔 |
| 4b | 提示列、下載分頁換回新分頁頁面 | 300 行／14 檔 |

權限提示列暫緩，不在這份計畫（規格 §3.2）。

## 實測（Electron 41.0.4，隱藏視窗，只連本機假伺服器）

- `will-download` 的第三個參數就是觸發下載的 `webContents`，view 與小視窗都對得回來。`preventDefault()` 直接取消，不跳對話框。
- `setSavePath` 直接寫在目標檔名上，已存在的檔會被覆寫。兩個下載用同一個路徑時，先開始的那個取消，會把後來已完成的檔刪掉。
- 伺服器斷線：Chromium 自動重試約 5 次、3.5 秒內，然後發 `updated`（`interrupted`），**不發 `done`**。在那個事件裡呼叫 `cancel()` 會走到 `done`（`cancelled`），部分檔案消失。
- 下載的檔案沒有 `com.apple.quarantine`。`xattr -w` 補得上；但 `fs.copyFile` 不會帶著它走，要補在複製出來的檔上；`fs.link` 會帶著走。
- `fs.link` 的目標已存在時回 `EEXIST`，原檔不動。
- `getFilename()` 已把 `/`、控制字元換成 `_`，會留下 `_.._.zshrc` 這類名字。
- blob: 與 data: 的下載也走 `will-download`；`new URL()` 的 origin 分別是頁面的 origin 與字串 `null`。
- 沒有使用者手勢也會下載（用位址列直接開下載網址就是），所以上限不看手勢。
- 新 view 直接載入下載網址：`getURL()` 是空字串、沒有 `did-navigate`、沒有 `did-fail-load`，畫面空白；`loadURL` 會 reject `ERR_FAILED`。
- `window.open` 直接開下載網址：小視窗留著、沒有頁面。在 `will-download` 之後用 `setImmediate` 關掉它，下載照樣完成。
- view 或小視窗銷毀後，下載繼續。
- main process 裡沒接住的例外會跳系統錯誤對話框並停住整個 App（在 listener 裡讀已銷毀視窗的 `webContents` 就會）。這是由行程停住、CPU 0% 與修正後就正常推得的，沒有看到對話框。

腳本與輸出：`~/.local/share/purdex-lead/browser-gaps/p4/probe-download{,-2,-3}.{cjs,log}`。測的是 Electron 的行為，不是產品的 main；產品路徑由各 PR 的真 Electron 檢查涵蓋。

## 全域限制

- `browser-view-manager.ts` 現在 481 行，上限 500：只接線，兩張合計約加 12 行。放不下就停下來問 lead，不摺行。
- 不改 view 的 `webPreferences`、CSP、打包設定。不加相依套件。
- 下載的每個 callback（`will-download`、`updated`、`done`、`setImmediate`、非同步存檔）都不可以丟例外；讀 `webContents`、視窗之前先看有沒有銷毀。
- 檔名、路徑、完整網址不進 log。fs 的 error 訊息含路徑，一律以 `logUrlError(…, item.getURL(), err)` 印 origin 與錯誤碼；網址先過 `URL.canParse`，解析不了就給 `about:blank`。
- 新 channel 一律用 `appIpc`。舊版 App 沒有的欄位與方法，SPA 當作沒有這個功能，不丟例外（#1816）。
- 測試與實測都不寫真的 `~/Downloads`。

---

## PR 4a：main 端存檔

### Task 1：檔名與存檔

**檔案**：新增 `electron/browser-download-file.ts`（與測試）

**介面**：
- `safeFileName(raw: string, n = 0): string`：`n` 是序號，0 不加。
- `saveToDownloads(tmp: string, name: string, dir: string): Promise<{ path: string; markError?: unknown }>`：最後的路徑；標記補不上時帶著錯誤，由呼叫端記。

行為：
- `safeFileName`：`/`、`\`、`:` 換成 `_`；去掉 `\p{C}`；去掉開頭的空白、點，以及後面接著點的 `_`；連同序號超過 200 bytes 時截主檔名，保留副檔名（副檔名本身超過 20 bytes 就當作沒有），不切斷一個字；空的回 `download`。
- `saveToDownloads` 依序：
  1. `copyFile(tmp, <dir>/.purdex-<uuid>, COPYFILE_EXCL | COPYFILE_FICLONE)`。
  2. 對隱藏檔補標記：`execFile('/usr/bin/xattr', ['-w', 'com.apple.quarantine', '0083;<十六進位秒數>;Purdex;', 路徑])`。執行檔路徑固定、參數用陣列、不經 shell，檔案路徑只佔一個參數。失敗不丟例外。
  3. `link(隱藏檔, <dir>/<safeFileName(name, n)>)`，`n` 從 0 到 99，只有 `EEXIST` 才試下一個，其他錯誤丟出去。
  4. `finally` 刪隱藏檔與暫存檔；刪不掉不算失敗。

測試（真的暫存資料夾）：檔名每一條規則，含 `_.._.zshrc` → `zshrc`、`_foo.txt` 不變、emoji 剛好在 200 bytes 的邊界、只有點的名字；已存在的檔內容不變、存成 ` (1)`；兩個同名同時存，兩個都在而且內容各自正確；目錄不存在時丟例外；存好的檔讀得到標記（只在 darwin 跑），檔名含空白、引號、`$()` 時也是；補標記失敗時檔案還在、帶回錯誤；定名之前「下載」裡只有隱藏檔；複製或定名失敗時不留隱藏檔；200 bytes 的名字撞名時加了序號仍不超過；100 個名字都有了就丟例外並清乾淨；暫存檔刪掉了。

### Task 2：接 `will-download`

**檔案**：新增 `electron/browser-downloads.ts`（與測試）；改 `browser-session.ts`、`browser-popups.ts`、`browser-view-manager.ts`（各與測試）

**介面**：
- `class BrowserDownloads`，建構參數 `{ paneOf(wc): { paneId: string; popup?: BrowserWindow } | undefined; changed(paneId): void }`。
- `onWillDownload(event, item, wc)`；`rows(paneId): { id: number; name: string; state: 'done' | 'unmarked' | 'failed' }[]`（`unmarked`：存好了但沒有標記）；`forget(paneId)`。
- `ensureBrowserSession(onWillDownload)`：多掛一個 `will-download`，仍然只裝一次。
- `PageWindows` 加 `popupOf(wc): BrowserWindow | undefined`，略過已銷毀的視窗。
- `limiter` 從 `browser-popups.ts` 匯出。每個 paneId 一個，和進行中的數目一起放在 `BrowserDownloads`，丟棄重建後延續。

行為：
- `paneOf` 由 manager 給：先用 `getEntryByWebContents`，再找哪個 entry 的 `pageWindows.popupOf(wc)`。`wc` 是空的、已銷毀或對不到就 `preventDefault()`，不留列。
- 超過同時 3 個或 10 秒 10 個：`preventDefault()`，留一列失敗。
- 其餘 `setSavePath(<本次執行的暫存資料夾>/<uuid>)`。暫存資料夾第一次用到時以 `mkdtempSync(join(app.getPath('temp'), 'purdex-download-'))` 建立；建不起來就 `preventDefault()` 並留一列失敗。這兩步要同步做完，否則 Electron 會跳存檔對話框。暫存資料夾由系統自己清，不另寫清理。
- 保留 1 GiB 磁碟空間（不是大小上限）：已知總大小、而還沒收到的部分放不下，或進行中可用空間低於 1 GiB（每筆每秒最多查一次，查 `deps.freeSpace`，預設 `statfs`）→ `item.cancel()`，錯誤碼 `ENOSPC`；查不到只記 log；下載結束後才查回來的不理。
- `updated` 是 `interrupted` → `item.cancel()`。`done` 是 `completed` → `saveToDownloads(…, app.getPath('downloads'))`，成功後 `app.dock?.downloadFinished(路徑)`、留一列完成；其他狀態或存檔丟例外 → 刪暫存檔、留一列失敗、記 origin 與錯誤碼。收尾只做一次：名額在取得之後，不管同步設定失敗、`cancel()` 立刻觸發 `done`、存檔或清理失敗，都剛好還一次。Dock 通知自己包起來，失敗不改變「已存好」。
- 每個 pane 至多留 3 列，新的擠掉最舊的。列變動就 `changed(paneId)`。`forget` 丟掉那一組列，但不動名額與次數；下載開始時就抓住當時那一組列，之後同一個 paneId 重建了，舊下載完成也不會寫進新的。`forget` 過而且沒有進行中下載的 pane，把整筆紀錄刪掉。
- 小視窗、還沒有頁面，而且 `item.getURLChain()[0]` 就是它一開始要開的網址 → `setImmediate` 後關掉它；關之前重看一次沒有銷毀、`getURL()` 仍是空的。一開始的網址由 `attachPageWindows` 記。
- manager：`destroy` 確認是這個視窗的 pane 之後才 `forget`；`discard` 不動它。

測試（假的 `item`、`wc`）：對得回 view 與小視窗；對不到、空的、已銷毀的 `wc` 都取消而且不丟例外；第 4 個同時的、10 秒內第 11 個被取消並留失敗列；一個完成後名額還回來；斷線走到失敗列；存檔失敗走到失敗列；第 4 列擠掉第 1 列；`forget` 後完成不留列也不通知；空的小視窗關掉，有頁面的、在 `setImmediate` 之前載入了頁面的、空白期間下載別的網址的都不關；頁面給的檔名與網址不出現在 `console.error` 的任何參數裡；blob: 與 data: 不丟例外；別的視窗要求 `destroy` 時列還在；兩次 `open` 只掛一個 listener，掛在 `persist:browser`，兩個權限 handler 都還在；同步設定失敗、清理失敗、Dock 失敗、`cancel()` 立刻觸發 `done` 時名額都剛好還一次；`forget` 後以同一個 paneId 重建，舊下載不寫進新列但仍占名額；丟棄重建後次數延續；view 與小視窗共用名額，不同 pane 各算各的。空間：放不下與低於 1 GiB 才取消（剛好的邊界不取消）、大小未知不取消、節流與查詢未回時不重查、查詢失敗照常完成、結束後才回來的結果不動它。

### 4a 的檢查

`tsc-electron`、electron 全部測試、eslint（改到的檔）、`arch-guard`。

真的 Electron（隱藏視窗，`app.setPath('downloads', <暫存>)`）用建置出來的 main 模組跑：點連結、`_blank`、小視窗直接下載、同名兩個同時、斷線、下載中關掉 pane、惡意檔名、已存在的檔。看「下載」裡的檔名、內容與標記，以及沒有任何對話框。`downloadFinished` 換成只記錄的假函式，不讓共用桌面的 Dock 動。

mutation：遇到 `EEXIST` 就覆寫、`interrupted` 不取消、名額不還、對不到 pane 時放行、`destroy` 不比對視窗。

---

## PR 4b：提示列與下載分頁

### Task 3：main 的狀態、IPC 與下載分頁

**檔案**：改 `browser-downloads.ts`、`browser-view-manager.ts`、`browser-view-ipc.ts`（各與測試）、`preload.ts`、`spa/src/types/electron.d.ts`

**介面**：
- `rows(paneId)` 的 `state` 多一個 `active`。對外只有 `id`、`name`、`state`；`item` 與存好的路徑留在 main。
- `browser-view:state-update` 多一欄 `downloads`（`rows(paneId)`）。
- `browser-view:download-show`、`browser-view:download-dismiss`（`paneId`、`id`）；preload `browserViewDownloadShow`、`browserViewDownloadDismiss`。
- `browser-view:state-update` 再多一欄 `downloadOnly`（pane 的內容網址，平常沒有）。放在狀態裡而不是單次通知：App 頁面剛好在重新載入時，掛載後補送狀態還收得到。

行為：
- 不是小視窗也不是迷你視窗、view 還沒有頁面（`loaded` 是 `null` 且 `getURL()` 是空的），而且 `item.getURLChain()[0]` 等於 `new URL(entry.from).href` → 下載設定好之後把 `entry.downloadOnly` 設成 `entry.from` 並 `changed`；`navigate` 清掉它。位址列改開別的網址、小視窗的下載都不符合，不設。
- 取得名額時就加一列 `active`（檔名是 `safeFileName(raw)`），並 `changed`。結束時改同一列：`id` 不變，`state` 換成 `done`、`unmarked` 或 `failed`，存好時檔名換成最後的檔名。因為上限被拒的沒有進行中，直接留一列失敗。
- 每個 pane 至多留 3 列已結束的，新的擠掉最舊的；`active` 不計入，也不會被擠掉。取代 Task 2「至多留 3 列」。
- 對 `active` 的列 `dismiss`：先拿掉列並 `changed`，再 `item.cancel()`。`cancel()` 會同步觸發 `done`，收尾仍走既有的那一條（刪暫存檔、還名額一次），但列已經不在，所以不再留列。已經 `done` 而正在存檔時不呼叫 `cancel()`，檔案照存，也不再留列。
- 列在 pane 被丟棄後還在；重建的 view 一開始載入就會推送狀態，不必另外補。
- 兩個新 channel：`isPaneId`；送件的視窗要是 `entry.window`；`id` 是整數，而且是這個 pane 的列。`show` 只對存好的列（`done`、`unmarked`）呼叫 `shell.showItemInFolder(路徑)`；`dismiss` 每一種列都可以。

測試：一開始就有 `active` 的列，結束後 `id` 不變、只有一列；3 個進行中再加 4 個失敗，進行中的都還在、失敗的留最近 3 列；取消進行中的列之後暫存檔不在、名額還回來一次、列消失、沒有失敗列；正在存檔時關閉，檔案存好、不呼叫 `cancel()`、不留列；`forget` 之後結束的不寫進新的列；別的視窗或別的 pane 的 id 不能取消；別的視窗、別的 pane 的 id、不是整數的 id、不合格的 paneId 對兩個 channel 都不做事，guest 與小視窗送的在 `appIpc` 就被擋；失敗的列不能 `show`、可以 `dismiss`；`downloadOnly` 只在上面的條件全部成立時設、每次推送都帶著、改開別的網址就沒有（各缺一個條件都測，含轉址後才是下載）；丟棄重建後狀態帶著列；路徑不在送給頁面的任何資料裡。

### Task 4：SPA

**檔案**：新增 `spa/src/components/BrowserDownloadRows.tsx`（與測試）；改 `BrowserPane.tsx`、`BrowserPane.tab-switch.test.tsx`、`useBrowserViewState.ts`、`hooks/useElectronIpc.ts`（與測試）、兩個語系檔

- `BrowserDownloadRows`：放在搜尋列與內容區之間，沒有列時容器是空的、不占高度；至多占 pane 的一半高，超過就捲動，矮的分割窗格也按得到取消；view 的位置由既有的 `ResizeObserver` 同步。`active` 的列只有轉圈的圖示（沿用 `spa/src` 既有的轉圈寫法）、檔名、關閉。其他每列是圖示、檔名（過長截斷，`title` 放全名）、失敗時的「下載失敗」、`unmarked` 時的「沒有網路來源標記」、「在 Finder 顯示」、關閉。容器一直掛著並設 `aria-live="polite"`。狀態只來自 `state.downloads`，元件不存。
- 新字串 `browser.download.show`（zh-TW「在 Finder 顯示」、en「Show in Finder」）、`browser.download.failed`（「下載失敗」、「Download failed」）、`browser.download.unmarked`（「沒有網路來源標記」、「Not marked as downloaded from the web」）；關閉用既有的 `common.close`。
- `useElectronIpc` 在既有的 `onBrowserViewOpenInTab` 旁邊訂閱 `onBrowserViewStateUpdate`，狀態有 `downloadOnly`（以下的 `from`）時：找到那個 pane，內容仍是 `browser` 而且 `url === from`，就 `setPaneContent(tabId, paneId, { kind: 'new-tab' })`；否則不動。放在這裡是因為 pane 可能已經切走、沒有掛載。`BrowserPane` 的「回到新分頁」是同一個動作，抽成共用函式。

測試：進行中（沒有「在 Finder 顯示」、沒有多的文字，關閉送出 `dismiss`）、同一個 `id` 由進行中換成完成時還是同一列、完成、沒有標記、失敗、多列的畫面與按鈕送出的參數；兩個方法缺一個時不丟例外；沒有 `downloads` 欄位（舊版 App）時沒有列；用真的 `TabContent` 切走再切回，補送狀態後列還在；收到 `downloadOnly` 時 pane 換成新分頁、分割畫面的其他 pane 不動、沒有掛載也有效、內容已經換掉就不動、舊版 App 沒有這個方法時不丟例外。

### 4b 的檢查

4a 那些，加 `tsc-force`、`spa-full`（動到語系檔）。

真的 Electron：下載中有一列轉圈，按關閉後列消失、「下載」與暫存資料夾都沒有檔案；完成與失敗各一列、view 往下讓出位置；切走再切回；丟棄重建後列還在；`_blank` 下載連結的分頁換成新分頁頁面，檔案照樣存好，切走再切回、重新載入 App 頁面後假伺服器都沒有收到第二次請求。前後截圖各一組。`showItemInFolder` 換成只記錄的假函式，不在共用桌面開 Finder。

請人在新版 App 上看一次：第一次下載時 macOS 可能會問「允許取用下載項目」；「在 Finder 顯示」會選到檔案；打開下載來的 App 時會不會跳來源警告（沒有驗證過）。

mutation：`downloadOnly` 不比對網址、SPA 不比對 `from`、不比對視窗、失敗的列也能 `show`、取消時不呼叫 `cancel()`、進行中的列也會被擠掉。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 次數上限 | `electron/browser-popups.ts:limiter` | 沿用，改成匯出 | 同樣是 10 秒窗 | 讀過 |
| log 只記 origin | `electron/browser-url.ts:logUrlError` | 沿用 | blob:、data: 也能用 | 實測 |
| 送件者檢查 | `electron/app-ipc.ts:appIpc` | 沿用 | §3.3 | 讀過 |
| 狀態推送與補送 | `electron/browser-view-manager.ts:pushStateNow` | 加一欄 | 切回時已會補送；重建的 view 靠載入事件推送 | 讀過 |
| 換回新分頁頁面 | `spa/src/components/BrowserPane.tsx:handleBackToNewTab` | 抽出來共用 | 同一個動作 | 讀過 |
| 檔名清理、存檔、下載紀錄 | 沒有 | 新增 | `rg 'safeFileName\|sanitizeFileName\|COPYFILE_EXCL\|will-download' electron spa/src` 沒有可用的 | 查過 |
| 列的外框 | `spa/src/components/FindBarFrame.tsx` | 不沿用，只用同一組樣式 | 它是輸入框的外框 | 讀過 |
| App 的提示 | `spa/src/components/GlobalUndoToast.tsx` | 不用 | 是 DOM，會被網頁的 view 蓋住 | §1.3 |

## 已知限制

規格 §3.10 所列，加上：直接載入下載網址時，log 會多一行 `ERR_FAILED`，分不出是下載還是真的失敗，只有 origin。

## 計畫審查

codex `task-mya2m33u-h73b9r`，15 條（important 11、minor 4）。1～3、5、9～15 已改進上文。第 4、6、7、8 條都出在原本「記住下載分頁、重開時不載入」的做法，改成把 pane 換回新分頁頁面，那一套整個拿掉。第 4 條剩下的部分（pane 搬視窗時 view 的交接）是既有行為，只影響提示列，列為已知限制。改完的版本沒有再審。
