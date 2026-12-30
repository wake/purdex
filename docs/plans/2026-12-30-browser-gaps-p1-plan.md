# 瀏覽器 pane 補洞 PR 1：獨立儲存空間、權限預設拒絕、IPC 驗證 — 計畫

規格：`docs/specs/2026-12-30-browser-gaps-spec.md` §3.1～§3.4、§3.11。每個 task 先寫會紅的測試、確認紅的原因正確，再實作，各一個 commit。

## 檔案與預估

正式碼約 130 行、測試約 290 行，合計約 420 行、6 檔。

| 檔案 | 動作 |
|---|---|
| `electron/browser-session.ts` | 新增：partition 與權限 handler |
| `electron/browser-view-manager.ts` | 用這個 partition；接住 `loadURL`；刪死程式碼 |
| `electron/browser-view-ipc.ts` | 送件者與參數驗證；log 只記 origin |
| `electron/browser-session.test.ts`、`browser-view-manager.test.ts`、`browser-view-ipc.test.ts` | 新增 |

新檔的理由：`browser-view-manager.ts` 已有 419 行，上限 500，後面的 PR 還要加東西。迷你視窗經同一個 manager 開 view，不必另改；`preload.ts` 與 SPA 都不動。

## Tasks

### 1. `browser-session.ts`

- 常數 `BROWSER_PARTITION = 'persist:browser'`。
- `ensureBrowserSession()`：`session.fromPartition(BROWSER_PARTITION)`，第一次呼叫時裝上兩個權限 handler，之後不重裝。
- 放行清單只有 `fullscreen`、`clipboard-sanitized-write`；request 與 check 用同一個判斷。
- 測試：清單外的權限在兩個 handler 都被拒，未知的名稱也是；清單內的兩項放行；handler 只裝一次；從不碰 `session.defaultSession`。

### 2. `browser-view-manager.ts`

- `open()` 建 view 前先呼叫 `ensureBrowserSession()`，`webPreferences` 只多 `partition`。簽名不變。
- 兩處 `loadURL()` 都接住 rejection，不印內容。
- 刪掉 `activate()` 的快照分支與 `DEFAULTS` 旁不實的註解。
- 測試：`webPreferences` 除了 `partition` 之外和現在逐項相同；handler 在 view 建立前就裝好；丟棄後再開會載入快照網址（證明刪掉的分支沒有作用）；`loadURL` 失敗不會產生 unhandled rejection。

### 3. `browser-view-ipc.ts`

- `isAppSender(event)`：規格 §3.3 的三項。要匯出，下一張 PR 的其他 IPC 會用。
- 以一個小包裝註冊所有由 App 頁面呼叫的 handler，讓新加的 handler 不會漏掉檢查；每個 handler 再檢查自己的參數。
- `link-click`：送件者必須是登記中的 view；`url` 是字串、不超過長度、http／https；`shiftKey` 要是 boolean。
- `openAllowedExternalUrl` 失敗時只印 origin 與錯誤碼。`app-window-guard.ts` 也呼叫它，介面不變。
- 測試：列出**全部**已註冊的 channel，逐一用四種送件者呼叫（主視窗、guest view、guest 開的視窗、App 頁面的子 frame），只有第一種會動作；channel 清單從假的 `ipcMain` 取，新增 channel 時自動納入。每種參數的錯誤型別、過長、`file:`／`javascript:`。log 測試用帶 `?token=` 的網址，斷言輸出不含它。

### 4. 真 Electron 驗證（不進 repo）

隱藏視窗載入編好的 `browser-view-manager`，條件照 brief。確認：App 頁面與 pane 互相讀不到 cookie、兩個 pane 之間讀得到；六種權限查詢都是 `denied`；`navigator.clipboard.writeText` 的權限查詢仍是 `granted`（不真的寫剪貼簿）；重開同一個 userData 後 cookie 還在。

## 檢查

都在已併入最新 main 的 head 上跑：

- 開發中：`pdx test --adhoc -- npx vitest run --root .. electron/<檔>.test.ts`（在 `spa/`）
- `tsc-electron`
- 新增的三個 electron 測試檔，加上 `app-window-guard`、`mini-browser-window`、`window-manager` 三個（都引用改到的檔）
- `arch-guard`

沒有對應的 e2e。沒有畫面變化，不附截圖。

mutation 一次一條：拿掉 `isAppSender` 的三項各一次、把權限預設改成允許、拿掉 `partition`。

## 風險

- 既有登入會清掉一次，CHANGELOG 由 bump PR 寫。
- 依賴定位或通知的網頁，在 PR 4 之前沒有辦法允許。
- `isAppSender` 若判斷過嚴，整個瀏覽器 pane 會沒反應；task 4 以真的主視窗與迷你視窗各走一次開啟流程。
