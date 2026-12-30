# 瀏覽器 pane 補洞 PR 1：獨立儲存空間、權限預設拒絕、IPC 驗證 — 計畫

規格：`docs/specs/2026-12-30-browser-gaps-spec.md` §3.1～§3.4、§3.11。每個 task 先寫會紅的測試、確認紅的原因正確，再實作，各一個 commit。

## 檔案與預估

正式碼約 200 行、測試約 350 行，合計約 550 行、10 檔。

| 檔案 | 動作 |
|---|---|
| `electron/browser-session.ts` | 新增：partition 名稱、權限 handler |
| `electron/browser-view-manager.ts` | `open()` 收 `hostId`；接住 `loadURL`；刪死程式碼 |
| `electron/browser-view-ipc.ts` | 送件者與參數驗證；log 只記 origin |
| `electron/mini-browser-window.ts` | 迷你視窗沿用主機 |
| `electron/preload.ts` | `openBrowserView`、`browserViewOpenMiniWindow` 多一個選填的 `hostId`；`onBrowserViewOpenInTab` 多傳 `hostId` |
| `spa/src/types/electron.d.ts` | 上面三個的型別 |
| `electron/browser-session.test.ts`、`browser-view-manager.test.ts`、`browser-view-ipc.test.ts` | 新增 |
| `electron/mini-browser-window.test.ts` | 改 |

新檔放 `browser-session.ts` 的理由：`browser-view-manager.ts` 已有 419 行，上限 500，後面三張 PR 還要加東西。

這張 PR 之後 SPA 還沒傳 `hostId`，所有 pane 都用 `persist:browser`。所以 PR 1 與 PR 2 要在同一版出。

## Tasks

### 1. `browser-session.ts`

- `browserPartition(hostId?: string): string`：沒有就 `persist:browser`，有就 `persist:browser-<sha256 前 16 碼>`。
- `browserSession(hostId?)`：`session.fromPartition(...)`；第一次拿到某個 partition 時裝上兩個權限 handler，之後不重裝。
- 放行清單只有 `fullscreen`、`clipboard-sanitized-write`；request 與 check 用同一個判斷。
- 測試：同一個 hostId 結果相同、不同的不同；含 `/`、`..`、冒號、大寫的 hostId 都產生合格的名稱；清單外的權限在兩個 handler 都被拒，未知的名稱也是；handler 只裝一次；**從不碰 `session.defaultSession`**。

### 2. `browser-view-manager.ts`

- `open(win, url, paneId, hostId?)`：建 view 前先呼叫 `browserSession(hostId)`，`webPreferences` 只多 `partition`。`ViewEntry` 記 `hostId`。
- 已存在的 pane 再 `open()`，不管 `hostId` 有沒有變都沿用原 view。
- 快照還原的 view 用這次傳入的 `hostId`。
- 兩處 `loadURL()` 都接住 rejection，不印內容。
- 刪掉 `activate()` 的快照分支與 `DEFAULTS` 旁不實的註解。
- 測試：`webPreferences` 除了 `partition` 之外和現在逐項相同；handler 在 view 建立前就裝好；丟棄後再開會載入快照網址（證明刪掉的分支沒有作用）；`loadURL` 失敗不會產生 unhandled rejection。

### 3. `browser-view-ipc.ts`

- `isAppSender(event)`：規格 §3.3 的三項。
- 以一個小包裝註冊所有由 App 頁面呼叫的 handler，讓新加的 handler 不會漏掉檢查；每個 handler 再檢查自己的參數。
- `link-click`：送件者必須是登記中的 view；`url` 是字串、不超過長度、http／https；`shiftKey` 要是 boolean。轉給 SPA 時附上 pane 的 `hostId`。
- `openAllowedExternalUrl` 失敗時只印 origin 與錯誤碼。`app-window-guard.ts` 也呼叫它，介面不變。
- 測試：列出**全部**已註冊的 channel，逐一用四種送件者呼叫（主視窗、guest view、guest 開的視窗、App 頁面的子 frame），只有第一種會動作；channel 清單從假的 `ipcMain` 取，新增 channel 時自動納入。每種參數的錯誤型別、過長、`file:`／`javascript:`。log 測試用帶 `?token=` 的網址，斷言輸出不含它。

### 4. `mini-browser-window.ts` 與 `preload.ts`

- `open(parent, url, hostId?)` 往下傳；`moveToTab` 送出 `(url, hostId)`。
- `preload.ts` 三個橋接加選填參數。舊的 SPA 不傳，結果是共用空間；新的 SPA 配舊的 preload，多出來的參數被忽略。
- 測試：主機會跟著進迷你視窗、跟著移回分頁；沒有主機時照舊。

### 5. 真 Electron 驗證（不進 repo）

隱藏視窗載入編好的 `browser-view-manager`，條件照 brief。確認：兩個主機互相讀不到 cookie、App 頁面讀不到、同主機的兩個 pane 讀得到；六種權限查詢都是 `denied`；`navigator.clipboard.writeText` 的權限查詢仍是 `granted`（不真的寫剪貼簿）；重開同一個 userData 後 cookie 還在。

## 檢查

都在已併入最新 main 的 head 上跑：

- 開發中：`pdx test --adhoc -- npx vitest run --root .. electron/<檔>.test.ts`（在 `spa/`）
- `tsc-electron`
- 改到的四個 electron 測試檔，加上 `app-window-guard.test.ts` 與 `window-manager.test.ts`（兩者引用改到的檔）
- `spa-related`、`tsc-force`、eslint（因為改了 `electron.d.ts`）
- `arch-guard`

沒有對應的 e2e。沒有畫面變化，不附截圖。

mutation 一次一條：拿掉 `isAppSender` 的三項各一次、把權限預設改成允許、拿掉 `partition`。

## 風險

- 既有登入會清掉一次，CHANGELOG 由 bump PR 寫。
- 依賴定位或通知的網頁，在 PR 5 之前沒有辦法允許。
- `isAppSender` 若判斷過嚴，整個瀏覽器 pane 會沒反應；task 5 以真的主視窗與迷你視窗各走一次開啟流程。
