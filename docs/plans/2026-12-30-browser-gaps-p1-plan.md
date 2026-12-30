# 瀏覽器 pane 補洞 PR 1：獨立儲存空間、權限預設拒絕、IPC 驗證 — 計畫

規格：`docs/specs/2026-12-30-browser-gaps-spec.md` §3.1～§3.4、§3.11。每個 task 先寫會紅的測試、確認紅的原因正確，再實作，各一個 commit。

## 檔案與預估

正式碼約 130 行、測試約 340 行，合計約 470 行、6 檔。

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
- 兩處 `loadURL()` 都接住 rejection，只印固定前綴、origin、錯誤碼三個欄位；`ERR_ABORTED`（-3，被新導覽取代）不印。錯誤碼取 `err.code`，不是字串或數字就印 `unknown`，絕不改印 `message`。這個印法寫成一個匯出的函式，task 3 共用。
- 刪掉 `activate()` 的快照分支與 `DEFAULTS` 旁不實的註解。
- 測試：`webPreferences` 除了 `partition` 之外和現在逐項相同；handler 在 view 建立前就裝好；丟棄後再開會載入快照網址（證明刪掉的分支沒有作用）；`loadURL` 失敗不會產生 unhandled rejection，而且 `console.error` 的完整引數等於預期的三個欄位（網址帶路徑、query、fragment，error 的 `message` 也含網址）。

### 3. `browser-view-ipc.ts`

- `isAppSender(event)`：規格 §3.3 的三項。要匯出，下一張 PR 的其他 IPC 會用。`event.senderFrame` 在 handler 入口同步讀一次，要求它不是 `null` 且等於 `sender.mainFrame`；`null`（導覽或銷毀後）一律拒絕。拒絕時回 `undefined`，不丟例外。
- 以一個小包裝註冊所有由 App 頁面呼叫的 handler，讓新加的 handler 不會漏掉檢查；每個 handler 再檢查自己的參數。
- `resize` 的引數維持 preload 現在送的 JSON 字串。`JSON.parse` 之後、取整與下限之前，四個欄位都要是有限數字；數字字串、`null`、缺欄位都不受理。
- `link-click`（唯一的 `ipcMain.on`，信任方向相反）：先確認送件者是登記中的 view，再確認 payload 是非 `null` 的物件，才讀欄位。`url` 是字串、不超過長度、http／https；`shiftKey` 要是 boolean。
- `openAllowedExternalUrl` 失敗時用 task 2 的函式印。`app-window-guard.ts` 也呼叫它，介面不變。
- 測試：
  - `handle` 的 channel：逐一用下列送件者呼叫，只有主視窗與迷你視窗的最上層頁面會動作。被拒的有：用 `persist:browser` 的 guest view、**用預設 session 的 guest view**（單獨驗第 1 項）、guest 開的視窗（第 2 項）、App 頁面的子 frame、`senderFrame` 為 `null`（第 3 項）。
  - 已註冊的 channel 從假的 `ipcMain` 取，並與寫死的預期清單比對，漏註冊與新增都會紅。
  - `link-click` 另外測：登記中的 guest 的 Shift-click 與 `_blank` 會動作；未登記的送件者、主視窗、`null` payload 不動作也不丟例外。
  - 每種參數的錯誤型別、過長、`file:`／`javascript:`。`resize` 另有一筆走現有字串格式的成功案例。
  - log：斷言 `console.error` 的完整引數，作法同 task 2，含沒有 `code` 的一般 `Error`。

### 4. 真 Electron 驗證（不進 repo）

隱藏視窗載入編好的 `browser-view-manager`，條件照 brief。確認：

- App 頁面與 pane 互相讀不到 cookie、兩個 pane 之間讀得到；重開同一個 userData 後 cookie 還在。
- 六種權限查詢都是 `denied`。查詢全部通過後才做實際請求：`getUserMedia`、`getDisplayMedia`、MIDI sysex，都帶使用者手勢，用 Chromium 的假裝置。腳本在外面包一層記錄 request handler 收到的權限名稱與回覆；要看到「收到且拒絕」才算過，頁面丟錯本身不算，因為 API 不可用也會丟錯。handler 沒收到的項目如實記成沒驗到。
- 全螢幕能進也能退。這一項由腳本自己開一個用同一個 session、加 `disableHtmlFullscreenWindowResize` 的 view 來驗，避免隱藏視窗在共用桌面上變成全螢幕；正式碼不加這個選項。
- `clipboard-sanitized-write` 的查詢是 `granted`。**不真的寫剪貼簿**：mlab 桌面多個 session 共用，會蓋掉別人的內容；實際按「複製」留給出版後的真機驗收。
- 主視窗與迷你視窗的頁面各自送出 `request-state` 與 `resize` 都會動作。迷你視窗要由它自己的 HTML 送，從主視窗開迷你視窗只驗得到主視窗。

HID、Serial、USB、藍牙不另外驗：Electron 41 各有自己的裝置授權或選擇流程，沒有接線就不會放行，我們沒有接（藍牙：沒有 `select-bluetooth-device` 監聽器時 Electron 自己取消，41.0.4 `lib/browser/api/web-contents.ts:774-779`）。之後不要啟用 `useSystemPicker`，它會繞過畫面來源的選擇。

## 檢查

都在已併入最新 main 的 head 上跑：

- 開發中：`pdx test --adhoc -- npx vitest run --root .. electron/<檔>.test.ts`（在 `spa/`）
- `tsc-electron`
- 新增的三個 electron 測試檔，加上 `app-window-guard`、`mini-browser-window`、`window-manager` 三個（都引用改到的檔）
- `arch-guard`

沒有對應的 e2e。沒有畫面變化，不附截圖。

mutation 一次一條：拿掉 `isAppSender` 的三項各一次、拿掉 `senderFrame` 的 `null` 判斷、把權限預設改成允許、拿掉 `partition`。

## 風險

- 既有登入會清掉一次，CHANGELOG 由 bump PR 寫。
- 依賴定位或通知的網頁，在 PR 4 之前沒有辦法允許。
- `isAppSender` 若判斷過嚴，整個瀏覽器 pane 會沒反應；task 4 以真的主視窗與迷你視窗各送一次 IPC。
