# App 專用 IPC 的送件者檢查 — 計畫

規格：`docs/specs/2026-12-30-browser-gaps-spec.md` §3.3、§5。只在入口加檢查：不通過時 `handle` 回 `undefined`、`on` 直接忽略。handler 本體、參數、合法呼叫的回傳值與例外都不變。

## 做法

新檔 `electron/app-ipc.ts`：

- `isAppSender`：從 `browser-view-ipc.ts` 搬來，判斷條件不變，另外整段包 `try`、先看 `sender.isDestroyed()`，讀取已銷毀的物件丟例外時回 `false`（作法同 `isSpaMainFrame`）。`on` 的例外沒有人接，會變成 main process 的錯誤對話框。
- `appIpc`：和 `ipcMain` 同形狀的 `{ handle, on }`，先過 `isAppSender` 才呼叫 listener。

各檔把 `ipcMain.handle`／`ipcMain.on` 換成 `appIpc.handle`／`appIpc.on`，其餘不動：

| 檔案 | channel 數 |
|---|---|
| `fs-ipc.ts` | 7 |
| `tray-ipc.ts` | 2 |
| `avatar-ipc.ts` | 1 |
| `badge-ipc.ts` | 1 |
| `main.ts` | 22（其中 11 個只在 dev 模式註冊） |
| `presence/ipc.ts`（檔案不動） | 4，由 `main.ts` 把 `appIpc` 注入 `startPresence` |
| `browser-view-ipc.ts` | 14，原有的私有包裝 `handle` 改成直接用 `appIpc.handle` |

`presence/` 刻意不 import electron、`ipcMain` 由外面注入，所以改注入的那一行，不改那兩個檔。

不改的：`browser-view:link-click`（guest 送的，信任方向相反）、`link-preview:fetch`（`isSpaMainFrame` 比 `isAppSender` 嚴，換掉會放寬）、`window-manager.ts` 的兩個一次性 `spa:ready`（`main.ts` 那個全域的要改；這兩個已比對送件者就是那個視窗，且要用 `removeListener`）。

預估約 250 行、9 檔（正式碼約 90 行）。

## Tasks

1. **`app-ipc.ts`**：搬 `isAppSender`，加 `appIpc`；`browser-view-ipc.ts` 改用它。測試：合法送件者時參數、回傳值、rejection 原樣通過；不合法時 `handle` 回 `undefined`、`on` 不呼叫 listener，兩者都不丟例外；`sender` 已銷毀、或讀 `session`／`mainFrame` 會丟例外的假物件也一樣。既有 `browser-view-ipc.test.ts` 除了假 sender 補 `isDestroyed`，其餘不改要照樣全過。
2. **其餘各檔換成 `appIpc`，加守門測試 `app-ipc.guard.test.ts`**，掃 `electron/` 下所有非測試的 `.ts`：
   - 只有 `app-ipc.ts`、`browser-view-ipc.ts`、`link-preview-ipc.ts`、`window-manager.ts` 可以從 `electron` import `ipcMain`；`import * as`、`require('electron')`、動態 `import('electron')` 一律不准。
   - 這四個檔裡 `ipcMain` 出現的次數與用法寫死，多一處就紅，取別名或交給別的函式也算一處：`app-ipc.ts` 的 `handle`、`on` 各一；`browser-view-ipc.ts` 只有 `browser-view:link-click`；`link-preview-ipc.ts` 只有 `link-preview:fetch`；`window-manager.ts` 只有 `spa:ready` 的 `on` 與 `removeListener`。每項附理由。
   - `presence/ipc.ts` 不 import electron，用的是注入的物件，列為例外並寫明理由；另有一條測試比對 `main.ts` 的 `startPresence` 拿到的是 `ipcMain: appIpc`，換成別的就紅（lead 的條件）。
   - `main.ts` 經 `appIpc` 註冊的 channel 等於寫死的 22 個，其中 dev 區塊那 11 個另外列出。`main.ts` 頂層有副作用、不能在 vitest 載入，所以用原始碼比對，真的執行留給 task 3。
   - 反例：新增 import、取別名、例外檔多註冊一個 channel、`app-ipc.ts` 多一處未包裝的註冊，假的檔案內容都要被抓到。
   - 這是防疏忽，不是防刻意繞過，不追蹤跨模組的資料流。
3. **真 Electron 驗證**（不進 repo，條件照 brief）：把真的 `main.ts`、`preload.ts`、`browser-view-preload.ts` 編到自己的暫存目錄，放一份最小的 `renderer/index.html` 與真的 `spa/mini-browser.html`，不用工作區既有的 `out/`。
   - **載入 `main.ts` 之前**就要做好：userData 與 `HOME` 指到自己建的暫存目錄（single-instance lock 在模組頂層取得，共用 userData 會通知到使用者正在跑的 App；`fs:*` 只准家目錄以下）。
   - 其他安全接縫，跑之前逐項確認：`updater` 與 `local-daemon` 換成只回標記的假模組（真的 `main.ts` 啟動時會呼叫 `ensureRunning`）；`shell.openExternal`、`webContents.print`、`setAsDefaultProtocolClient`、`setBadgeCount`、Tray、Notification 換成只記錄的假物件；所有視窗 `show: false` 且 `show()`／`focus()` 不作用；對外連線全擋。
   - 合法路徑：主視窗、`window:tear-off` 拆出的第二個視窗、迷你視窗，各自從自己的頁面經 preload 呼叫，每個檔至少一個 channel。
   - 開發伺服器路徑：編包時把 `window-manager.ts` 的固定位址換成自己起的本機頁面，走一次 `spa:force-load('dev')`，在那一頁再打一次。
   - dev 模式 11 個都呼叫，`dev:stream-check-stop` 要先讓假的 `streamCheck` 停在進行中，再看它的 `AbortSignal`。另跑一次 `PDX_DEV_MODE=0`，確認這 11 個都沒有註冊；`spa:force-load` 在 main 是無條件註冊，不算在內。
   - 拒絕路徑：用同一份、剛才在合法頁面看到效果的 payload。guest 用真的跨行程 IPC：測試自己開兩個帶 App preload 的 view，一個在 `persist:browser`、一個在預設 session。子 frame 沒有 preload，用真的 frame 組事件直接呼叫 listener，回報時註明這是人工事件。
   - 重新載入與關窗：送出 `badge:set` 後立刻重新載入、立刻關窗，main 都沒有例外、舊報告不會留在總數裡；重新載入之後 `spa:ready` 與檔案讀取照常。

## 檢查

已併入最新 main 的 head：`tsc-electron`；`app-ipc`、`app-ipc.guard`、`browser-view-ipc`、`app-window-guard`、`mini-browser-window`、`window-manager`、`badge`、`devmode`、`presence/ipc`、`presence/start` 的測試；`arch-guard`。

mutation 一次一條，全在假的 `ipcMain` 或唯讀的原始碼掃描下跑：`appIpc.handle` 不檢查、`appIpc.on` 不檢查、`main.ts` 一個 dev channel 改回 `ipcMain`、`fs-ipc.ts` 改回 `ipcMain`。

## 風險

- 判斷過嚴時，檔案、視窗、通知都會沒反應。task 3 就是為了這點。
- 頁面卸載當下送出的訊息，`senderFrame` 可能已是 `null` 而被忽略。查過 SPA：`beforeunload`／`pagehide` 的處理都不經過 electron IPC。
