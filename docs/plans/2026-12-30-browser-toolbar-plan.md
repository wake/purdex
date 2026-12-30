# 瀏覽器 pane：工具列 — 計畫

規格：`docs/specs/2026-12-30-browser-gaps-spec.md` §3.9、§3.9.1；IPC 與 log 沿用 §3.3、§3.4。TDD，每個 task 一個 commit。

原本一張的工具列要動 23 檔，超過 20 檔上限，拆成兩張。3a 先做：現在的「⋯」選單被網頁蓋住，等於不能用。

| PR | 內容 | 預估 |
|---|---|---|
| 3a | 原生「⋯」選單、DevTools | 350 行／14 檔 |
| 3b | 頁內搜尋 | 460 行／19 檔 |

## 實測（Electron 41.0.4，隱藏視窗，只連本機假頁面）

- 「⋯」選單 `{x:1000, y:34, w:192, h:94}`，網頁 view `{x:0, y:35, w:1200, h:765}`，view 是視窗 `contentView` 的子 view，疊在頁面上面。
- `findInPage` 的 `findNext: true` 是「開始新的搜尋」，`false` 是「在同一次搜尋裡移動」。文字換了卻用 `false`，會繼續找舊的文字。
- 找不到時照樣發 `found-in-page`，`matches: 0`、`activeMatchOrdinal: 0`。空字串會丟例外。
- 搜尋中換頁，Chromium 自己重算，並用同一個 `requestId` 再發事件（中間會經過 0）。
- 到最後一個再下一個會繞回第一個；iframe 裡的也算。
- 切走分頁再切回，搜尋與位置都還在。
- `stopFindInPage('keepSelection')` 之後目前的符合處維持選取；之後的頁內導覽不再發事件。
- 停止之後用 `findNext: false` 沒有任何回應。
- `sendInputEvent` 送的 Cmd-F 會進 `before-input-event`；`preventDefault` 後網頁收不到。

## 全域限制

- `browser-view-manager.ts` 現在 490 行，上限 500。新邏輯都放新檔，manager 只接線，兩張合計約加 10 行。放不下就停下來，把 `isAllowedUrl`、`logUrlError` 搬到獨立的檔，不摺行。
- 不改 view 的 `webPreferences`、主視窗、CSP。log 只印 origin 與錯誤碼；搜尋文字與網址不進 log。
- 新 channel 一律用 `appIpc`。
- SPA 可能比 App 新（#1816）：新方法缺了就不提供那個功能，不丟例外。

---

## PR 3a

### Task 1：main 的選單

**檔案**：新增 `electron/browser-view-menu.ts`（與測試）；改 `browser-view-manager.ts`、`browser-view-ipc.ts`（與測試）、`preload.ts`、`spa/src/types/electron.d.ts`

**介面**：
- `browser-view:menu`（`paneId`、`{ x, y }`、`labels`）；preload `browserViewMenu(paneId, at, labels)`。
- `labels: { openExternal, copyUrl, popOut, moveToTab, devTools }`，每個可省略；不是 1～200 字的字串就用英文預設。
- `showBrowserMenu(entry, win, at, labels, miniWindows)`：組出選單並 `popup({ window: win, x, y })`。
- manager 加 `getEntry(paneId)`；`getCurrentState` 的網址改成 `getURL() || entry.url`，否則迷你視窗的第一頁還沒載入時「移到主視窗」沒有反應。只有 `moveToTab` 用它。

行為：
- 座標要是有限數字，取整數，再夾在送件視窗的內容範圍內（`getContentBounds()` 的寬高）。`entry.window` 不是送件的視窗就不做事。
- `entry.tabWindow !== entry.window` 就是迷你視窗，第三項換成「移到主視窗」。
- 網址只用 main 自己記的，不收頁面傳來的，在**點下去的當下**取：`webContents.getURL() || entry.url`；webContents 已銷毀就不做事。「在瀏覽器中開啟」一律走 `openAllowedExternalUrl`；「複製網址」用 `clipboard.writeText`；「在 Mini Browser 開啟」與「移到主視窗」走 `MiniWindowManager` 既有的方法。開啟與彈出之前再過一次 `isAllowedUrl`。
- DevTools：`openDevTools({ mode: 'detach' })`。已經開著時再叫一次：依 Electron 的實作會把同一個視窗帶到前面，沒有實測，列入人工檢查。
- `openAllowedExternalUrl` 現在在 ipc 檔，選單檔要用它；由 ipc 當參數傳入，避免循環匯入。

測試（假的 `Menu`、`clipboard`）：兩種視窗各自的項目與順序；每一項觸發正確的動作與當下的網址（開選單後網址變了，用新的）；文字缺少、過長、不是字串時用預設；別的視窗的 pane、未知的 pane、不是有限數字的座標都不彈；負的與超出視窗的座標夾回範圍內；view 已銷毀時點下去不丟例外；第一頁還沒載入時「移到主視窗」仍以要求的網址開分頁。

### Task 2：SPA 與迷你視窗改用它

**檔案**：`BrowserToolbar.tsx`（與測試）、`BrowserPane.tsx`（與測試）、刪 `BrowserToolbarMenu.tsx`、兩個語系檔、`mini-browser.html`

- `BrowserToolbar` 拿掉 `onOpenExternal`、`onCopyUrl`、`onPopOut`，改成一個 `onMenu?: (at: { x: number; y: number }) => void`；沒有就不畫「⋯」。座標是按鈕左下角。
- `BrowserPane`：`browserViewMenu` 存在才傳 `onMenu`；文字用既有的 `browser.open_external`、`copy_url`、`pop_out`，新增 `browser.dev_tools`（zh-TW「開發者工具」、en「Developer Tools」）。`move_to_tab` 不必傳。
- `mini-browser.html`：刪掉 `#menu` 的 DOM、CSS 與四段處理，按鈕改呼叫 `browserViewMenu`，文字由該檔的 `labels` 取，並在裡面補一筆 `dev_tools`（迷你視窗讀不到 SPA 的語系檔）。沒有這個方法時隱藏按鈕。這個檔只准做這幾件事，CSP 不動；要動先問 lead。

測試：按「⋯」以 pane id、座標與目前語系的文字呼叫；方法不存在時沒有「⋯」，也不丟例外。

### 3a 的檢查

`tsc-electron`、`browser-view-menu`／`browser-view-ipc`／`browser-view-manager`／`mini-browser-window`／`app-ipc.guard` 測試、`tsc-force`、`spa-full`（動到語系檔）、eslint、`arch-guard`。

真的 Electron（隱藏視窗）：`Menu` 與 `openDevTools` 換成只記錄的假物件，**不真的彈出，也不真的開 DevTools**：它們會出現在共用的桌面上並搶焦點。確認主視窗與迷你視窗按「⋯」時 main 收到正確的 pane、座標與文字，觸發每一項的結果正確。沒有自動驗證的部分 ready 時寫明，請人在新版 App 上看一次：
1. 兩種視窗的選單位置與文字；
2. DevTools 開成獨立視窗，切到別的視窗後再點一次會回到前面；
3. 關閉分頁後 DevTools 視窗跟著消失（閒置丟棄走同一個 `webContents.close()`）。

mutation：不比對視窗、迷你視窗的判斷反過來、網址改成開選單時就取。

---

## PR 3b

### Task 3：main 的搜尋

**檔案**：新增 `electron/browser-find.ts`（與測試）；改 `browser-view-manager.ts`、`browser-view-ipc.ts`（各與測試）、`preload.ts`、`electron.d.ts`

**介面**：
- `attachFind(wc, { changed, requested }): PageFind`；`PageFind = { result: { active: number; matches: number } | null; find(text, forward): void; close(): void }`。結果一變就呼叫 `changed`。
- `browser-view:find`（`paneId`、`text`、`forward`）、`browser-view:find-close`（`paneId`）；preload `browserViewFind`、`browserViewFindClose`。
- `browser-view:find-requested`（main → 頁面，`paneId`）；preload `onBrowserViewFindRequested(cb)`，回取消訂閱的函式。
- `browser-view:state-update` 多一欄 `find: { active, matches } | null`。

行為：
- `find`：`text` 是空字串就 `stopFindInPage('clearSelection')`，並清掉結果、目前的文字與 request id，立刻回報；否則 `findInPage(text, { forward, findNext: text !== 目前的文字 })`。由 main 比對文字，丟棄後重建的 view 才會自動開始新的搜尋。
- `found-in-page` 的 `requestId` 不是最後一次的就忽略；搜尋已關閉也忽略。
- `close`：`stopFindInPage('keepSelection')`，其餘同上。之後把焦點還給網頁，條件是全部成立：view 還是 `active`（不是切走後才收到）、沒有錯誤頁、視窗與 view 都沒銷毀、視窗目前有焦點。
- `before-input-event`：`keyDown`、`meta`、沒有 `control`／`alt`／`shift`，`key` 是 `f` 或 `code` 是 `KeyF` → `preventDefault`，把鍵盤焦點交給視窗的頁面，送 `find-requested`。迷你視窗不攔。
- 兩個 channel 都要求送件的視窗就是 `entry.window`，而且不是迷你視窗。
- 參數：`text` 是至多 1000 字的字串，`forward` 是 boolean。
- 兩個 listener 都是只掛在這個 `webContents` 上，跟著它銷毀。

測試：第一次與換文字用 `findNext: true`，同文字用 `false`；空字串不呼叫 `findInPage`；過期的 `requestId` 不動結果；同一個 `requestId` 再次回報會更新；關閉後的事件忽略；關閉後、清空後再找同一個文字都重新開始；清空後才到的結果忽略；別的視窗的 pane 與迷你視窗的 pane 呼叫兩個 channel 都不做事；切到背景後才收到的關閉不動焦點；Cmd-F 的修飾鍵組合（含非拉丁鍵盤的 `code`）；迷你視窗不攔；視窗沒有焦點時不搶；狀態帶著 `find`。

### Task 4：搜尋列

**檔案**：新增 `spa/src/components/FindBarFrame.tsx`、`spa/src/components/BrowserFindBar.tsx`（與測試）；改 `deck/FindBar.tsx`、`BrowserPane.tsx`、`BrowserPane.tab-switch.test.tsx`、`useBrowserViewState.ts`、`lib/browser-cleanup.ts`（與測試）、兩個語系檔

- `FindBarFrame`：從 `FindBar` 抽出外框、輸入框、數字、三個按鈕與 Enter／Esc（含輸入法組字）的處理；`FindBar` 改用它，行為與 `data-testid` 不變，既有測試不改就要全過。
- 狀態沿用 `lib/conversations/find-memory.ts`，鍵是 `findKey(paneId, 'browser')`，只用 `open`、`query`、`focus`。`browser-cleanup.ts` 銷毀 view 的同一處呼叫 `closeFind(findKey(paneId, 'browser'))`。不用 `forgetFindOfPane`：pane 可能只是換成別的內容，它會連對話的搜尋一起清掉。
- `BrowserFindBar`：輸入時送 `browserViewFind(paneId, text, true)`；Enter／按鈕送同一個文字與方向；關閉時 `closeFind` 加 `browserViewFindClose`。數字取自 `state.find`，文字是空的或 `find` 是 `null` 時不顯示。
- `BrowserPane`：根節點的 `onKeyDown` 用 `isFindShortcut`；訂閱 `onBrowserViewFindRequested`，只理自己的 `paneId`。`browserViewFind`、`browserViewFindClose`、`onBrowserViewFindRequested` 三個方法缺一個，就整個不提供搜尋。
- 搜尋列放在工具列與內容區之間，內容區縮小後 view 的位置由既有的 `ResizeObserver` 同步。
- 新字串 `browser.find_placeholder`（zh-TW「在網頁中尋找」、en「Find in page」）；其他沿用 `room.search.*`。

測試：Cmd-F 開列並取得焦點，再按一次重新選取；別的 pane 的請求不理；輸入、Enter、Shift-Enter、按鈕、Esc 各自的呼叫；組字中的 Enter 與 Esc 不作用；數字三種情況；用真的 `TabContent` 切走再切回，文字與開關還在，補送狀態後數字也在，而且沒有重送搜尋；重掛後狀態沒有 `find` 時文字還在、不顯示數字、不自動送搜尋；關閉 pane、換成別的內容後記錄消失，同一個 pane 的其他搜尋鍵還在；三個方法各缺一個時按 Cmd-F 都沒有反應、不丟例外。

### 3b 的檢查

3a 那些（`browser-view-menu` 換成 `browser-find`）加 `deck/FindBar` 的測試。

真的 Electron：對網頁送 Cmd-F 會開列；輸入、上一個、下一個的數字；找不到顯示「沒有結果」；換頁後數字更新；切走再切回；關閉後選取還在；丟棄重建後，文字還在、數字是空的，按 Enter 才從頭找；搜尋列開著時 view 往下讓出位置。前後截圖各一組。

mutation：`findNext` 永遠 `true`／永遠 `false`、不比對 `requestId`、不檢查 `shift`、迷你視窗也攔、`find-requested` 不比對 pane。

## 已知限制

- 選單與 DevTools 的實際畫面沒有自動測試（理由見 3a 的檢查）。
- 閒置丟棄會關掉 DevTools。

## 計畫審查

codex `task-my9z3zel-96wlpy`，10 條。1～9 成立，已改進上文。第 10 條（迷你視窗自己的 `loadURL()` 沒有接 rejection）不改：載入的是 `app://` 頁面，query 只有 pane id，沒有使用者瀏覽的網址，不在 §3.4 的範圍。
