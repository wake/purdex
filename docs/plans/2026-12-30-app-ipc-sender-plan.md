# App 專用 IPC 的送件者檢查 — 計畫

規格：`docs/specs/2026-12-30-browser-gaps-spec.md` §3.3、§5。只在入口加檢查：不通過時 `handle` 回 `undefined`、`on` 直接忽略。handler 本體、參數、合法呼叫的回傳值與例外都不變。

## 做法

新檔 `electron/app-ipc.ts`：

- `isAppSender`：從 `browser-view-ipc.ts` 原樣搬來。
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

不改的：`link-click`（guest 送的，信任方向相反）、`link-preview:fetch`（`isSpaMainFrame` 比 `isAppSender` 嚴，換掉會放寬）、`window-manager.ts` 的 `spa:ready`（已比對送件者就是那個視窗，且要用 `removeListener`）。

預估約 250 行、9 檔（正式碼約 90 行）。

## Tasks

1. **`app-ipc.ts`**：搬 `isAppSender`，加 `appIpc`；`browser-view-ipc.ts` 改用它。測試：合法送件者時參數、回傳值、rejection 原樣通過；不合法時 `handle` 回 `undefined`、`on` 不呼叫 listener，兩者都不丟例外。既有 `browser-view-ipc.test.ts` 一行不改要照樣全過。
2. **其餘各檔換成 `appIpc`，加守門測試 `app-ipc.guard.test.ts`**，掃 `electron/` 下所有非測試的 `.ts`：
   - 只有 `app-ipc.ts`、`browser-view-ipc.ts`、`link-preview-ipc.ts`、`window-manager.ts` 可以從 `electron` import `ipcMain`，後三者各附理由。以 import 為準，取別名或解構也擋得住；`import * as`、`require('electron')`、動態 `import('electron')` 一律不准。
   - 三個例外檔裡直接用 `ipcMain` 註冊的 channel 必須正好是 `link-click`、`link-preview:fetch`、`spa:ready`（兩處）。
   - `main.ts` 經 `appIpc` 註冊的 channel 等於寫死的 22 個，其中 dev 區塊那 11 個另外列出；`startPresence` 拿到的是 `appIpc`。`main.ts` 頂層有副作用、不能在 vitest 載入，所以用原始碼比對，真的執行留給 task 3。
   - 掃描函式本身要有反例：新增一個 import `ipcMain` 的假檔案內容要被抓到。
3. **真 Electron 驗證**（不進 repo，條件照 brief）：把真的 `main.ts` 與 preload 編成一包，在隱藏視窗跑。
   - 安全接縫，跑之前逐項確認：`updater` 與 `local-daemon` 換成只回標記的假模組（真的 `main.ts` 啟動時會呼叫 `ensureRunning`）；`setAsDefaultProtocolClient`、`setBadgeCount`、Tray、Notification 換成假的；所有視窗 `show: false` 且 `show()`／`focus()` 不作用；`HOME` 與 userData 都指到自己建的暫存目錄（`fs:*` 只准家目錄以下）；對外連線全擋。
   - 主視窗、`window:tear-off` 拆出的第二個視窗、迷你視窗，各自從自己的頁面經 preload 呼叫，每個檔至少一個 channel；dev 模式 11 個都打到假模組。
   - guest view 與子 frame 送同樣的 channel 一律沒有作用。guest 沒有 App 的 preload，用真的 webContents 組出事件直接呼叫已註冊的 listener。
   - 主視窗重新載入之後再打一次，確認 `spa:ready` 與檔案讀取照常。

## 檢查

已併入最新 main 的 head：`tsc-electron`；`app-ipc`、`app-ipc.guard`、`browser-view-ipc`、`app-window-guard`、`mini-browser-window`、`window-manager`、`badge`、`devmode`、`presence/ipc`、`presence/start` 的測試；`arch-guard`。

mutation 一次一條，全在假的 `ipcMain` 或唯讀的原始碼掃描下跑：`appIpc.handle` 不檢查、`appIpc.on` 不檢查、`main.ts` 一個 dev channel 改回 `ipcMain`、`fs-ipc.ts` 改回 `ipcMain`。

## 風險

- 判斷過嚴時，檔案、視窗、通知都會沒反應。task 3 就是為了這點。
- 頁面卸載當下送出的訊息，`senderFrame` 可能已是 `null` 而被忽略。查過 SPA：`beforeunload`／`pagehide` 的處理都不經過 electron IPC。
