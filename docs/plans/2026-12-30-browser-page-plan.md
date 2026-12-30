# 瀏覽器 pane：頁面本身 — 計畫

規格：`docs/specs/2026-12-30-browser-gaps-spec.md` §3.5～§3.8。TDD，每個 task 一個 commit。

四節合起來要動 29 檔左右，超過 20 檔上限，拆成三張依序做（2b 原本含 §3.8，實作後超過 800 行再拆）：

| PR | 內容 | 預估 |
|---|---|---|
| 2a | 網址正規化（§3.5）、錯誤頁（§3.6） | 430 行／18 檔 |
| 2b | `window.open`（§3.7） | 620 行／13 檔 |
| 2c | 瀏覽器 pane 消失時銷毀 view、重啟後回到最後網址（§3.8） | 500 行／14 檔 |

## 實測（Electron 41.0.4，隱藏視窗，只連本機假頁面）

- 最上層載入失敗的順序：`did-start-loading` → `did-fail-load`（這時 `isLoading()` 還是 true）→ `did-stop-loading`。沒有 `did-navigate`；`getURL()` 變成失敗的網址，上一頁可用。
- 204、按停止：都沒有 `did-fail-load`，也沒有 `did-navigate`，`getURL()` 維持原來那一頁。所以在錯誤頁上重試再按停止，會停在 Chromium 的空白錯誤文件上，錯誤狀態不能在「開始載入」時就清掉。
- 在錯誤頁上 `reload()` 會重試同一個網址，歷史不會多一筆。
- iframe 載入失敗也會發 `did-fail-load`，`isMainFrame` 是 false；404 是成功載入。
- popup 不繼承 preload；`sandbox`、`contextIsolation`、`webSecurity` 都在；和開它的 view 同一個 session。
- 用 `overrideBrowserWindowOptions` 放行時，網頁在 features 寫 `alwaysOnTop=yes` 真的會生效。改用 `createWindow` callback、選項由我們自己組就不會。
- 開它的 view 關閉時，popup 由 Electron 自動關閉（含 `noopener` 的）。

## 全域限制

- `browser-view-manager.ts` 現在 425 行，上限 500；`browser-view-ipc.ts` 與 `mini-browser-window.ts` 只做小改。
- 不改 view 的 `webPreferences`、主視窗、CSP。log 只印 origin 與錯誤碼。
- SPA 可能比 App 新（#1816）：新欄位與新方法缺了都不能壞。

---

## PR 2a

### Task 1：網址正規化

**檔案**：`spa/src/lib/url-utils.ts`、`spa/src/lib/__tests__/url-utils.test.ts`、`spa/src/components/BrowserNewTabSection.tsx`（與測試）、`spa/mini-browser.html`

**介面**：`normalizeUrl(input: string): string | null`，簽名不變，位址列已經在用。

規則，依序：
1. 開頭是 `http:`／`https:`（不分大小寫）→ 照寫的解析。
2. 開頭符合 `^[a-z][a-z0-9+.-]*:` 而且冒號後面有東西、又不是數字 → 是別的協定，回 `null`（`user:password@host` 和 `mailto:a@b` 形狀相同，也在此列；要用就寫出 `https://`）。
3. 其餘先用 `http://` 解析，看解析後的 hostname：是本機位址就用 `http://`，否則從原字串改用 `https://` 重新解析（不能沿用第一次的結果，`:80` 會被吃掉）。

本機位址：`localhost`、`*.localhost`、`[::1]`、`127/8`、`10/8`、`172.16/12`、`192.168/16`、`100.64/10`。IPv4 範圍只比對四段都是數字的 hostname，`10.example.com` 不算。

案例表（`it.each`）：

| 輸入 | 結果 |
|---|---|
| `localhost:3000` | `http://localhost:3000/` |
| `LOCALHOST:3000/a?next=https://x.example` | `http://localhost:3000/a?next=https://x.example` |
| `app.localhost:80` | `http://app.localhost/` |
| `127.0.0.1:8080`、`[::1]:5173`、`10.0.0.5`、`172.16.0.1`、`172.31.255.1`、`192.168.1.2`、`100.64.0.2:7860`、`100.127.0.1` | 補 `http://` |
| `172.15.0.1`、`172.32.0.1`、`100.63.0.1`、`100.128.0.1`、`8.8.8.8`、`10.example.com`、`localhost.example.com` | 補 `https://` |
| `example.com:80` | `https://example.com:80/` |
| `https://localhost:3000` | 照寫的 |
| `mailto:a@b.example`、`javascript:alert(1)`、`file:///etc/passwd`、`about:blank` | `null` |

- New Tab 的 `submit` 改用 `normalizeUrl`，刪掉自己那份；歷史與分頁內容都存正規化後的結果。
- 迷你視窗用同一個函式，不重寫一份：`mini-browser.html` 本來就是 electron-vite 的 renderer 輸入，加一段 `<script type="module">` 匯入 `./src/lib/url-utils` 掛到 `window`（task 3 再加 `browser-load-error`），原本的 inline script 改呼叫它。CSP 不改；要改 CSP 才載得動就停下來問 lead。模組還沒載入完就按 Enter 時不動作。
- 測試：New Tab 輸入 `localhost:3000` 得到 `http://localhost:3000/`；輸入 `mailto:a@b.example` 不開。

### Task 2：main 回報載入失敗

**檔案**：`electron/browser-view-manager.ts`（與測試）

**介面**：`browser-view:state-update` 的 state 多一欄 `error: { code: number; url: string } | null`，**一定會送**（沒有錯誤就是 `null`），SPA 才分得出舊版 App。`pushState` 與 `pushStateNow` 目前各有一份相同的內容，合成一份。

- `did-fail-load`：`isMainFrame` 且 `code !== -3` 才算。記到 `entry.error`、`view.setVisible(false)`、推一次。
- `did-navigate`：清掉 `entry.error`、`setVisible(true)`、推一次。**開始載入時不清**（見實測第二條）。
- 新增的 listener 要一起放進 `cleanupListeners`。
- 失敗的 pane 被丟棄時，`error` 跟著 snapshot 保存與還原：重載若回 204，沒有任何事件會再報一次。這種還沒載入過任何頁面的 view，`reload()` 沒有作用，改成重新載入該網址。

測試（fake `webContents` 改成記得住 listener、可以觸發）：
- 主框架失敗：送出 `error` 且 view 隱藏；`-3` 與 `isMainFrame: false` 都不會。
- 失敗 → 開始載入 → 停止載入（沒有 `did-navigate`）：`error` 還在，view 仍隱藏。
- 失敗 → `did-navigate`：`error` 是 `null`，view 顯示。
- 失敗後 `background()` 再 `open()`、`pushStateNow()`：仍送出同一個 `error`。

### Task 3：錯誤頁

**檔案**：新增 `spa/src/lib/browser-load-error.ts`、`spa/src/components/BrowserLoadError.tsx`；改 `BrowserPane.tsx`（與測試）、`useBrowserViewState.ts`、`electron.d.ts`、兩個語系檔、`mini-browser.html`

**介面**：
- `loadErrorReason(code: number): 'name' | 'refused' | 'offline' | 'timeout' | 'cert' | 'other'`。`-105`、`-137` → name；`-102` → refused；`-106` → offline；`-7`、`-118` → timeout；`-219`～`-200` → cert；其餘 other。
- `BrowserLoadError({ error, onRetry })`。
- `BrowserViewState.error?: { code: number; url: string } | null`（舊版 App 沒有這欄）。

行為：
- `state.error && !state.isLoading` 時，在內容區的 div 裡顯示，沿用同檔「不支援」那一頁的樣式：圖示、原因、網址（可換行，最多三行）、「重試」。工具列照舊。
- 重試走既有的 `browserViewReload`。按下後開始載入，錯誤頁就收起；停止而沒載入成功，錯誤頁會回來。
- 迷你視窗的 `#content` 放同樣的四樣，文字放在該檔既有的 `labels`（它和目前語系都關在 IIFE 裡，要移到外面，狀態更新時才查得到）；網址用 `textContent` 寫入。

| key | zh-TW | en |
|---|---|---|
| `browser.error.name` | 找不到這個網站 | This site can't be found |
| `browser.error.refused` | 網站拒絕連線 | The site refused to connect |
| `browser.error.offline` | 沒有網路連線 | No internet connection |
| `browser.error.timeout` | 網站太久沒有回應 | The site took too long to respond |
| `browser.error.cert` | 網站的憑證有問題，無法安全連線 | The site's certificate isn't valid |
| `browser.error.other` | 無法載入網頁（{{code}}） | Can't load the page ({{code}}) |
| `browser.error.retry` | 重試 | Retry |

測試：`loadErrorReason` 的邊界（`-199`、`-200`、`-219`、`-220`）；有 `error` 時看得到原因、網址與重試，按下呼叫 `browserViewReload`；`isLoading` 時不顯示；沒有 `error` 欄位時不顯示；用真的 `TabContent` 切走再切回：確認 pane 真的卸載過、重掛後又呼叫了一次 `requestBrowserViewState`，補送 `error` 後錯誤頁還在。

### 2a 的檢查

`tsc-electron`、`browser-view-manager` 測試、`tsc-force`、`spa-full`（動到語系檔）、eslint、`arch-guard`。

真的 Electron（隱藏視窗，暫存 userData，條件照 brief）：用真的 renderer 建置結果確認迷你視窗的模組在 `app://` 底下載得到、`localhost:<port>` 補成 http；連不上的埠會出現錯誤頁；本機開起服務後按重試會載入；重試中按停止會回到錯誤頁；自簽憑證的本機 https 被拒絕，顯示憑證錯誤頁；迷你視窗的錯誤文字跟著語系。錯誤頁在主視窗的 pane 與迷你視窗各一組前後截圖（改程式碼之前先取「前」），圖裡不放真的路徑、帳號或 email，檔案位置交給 lead。

mutation：`-3` 不排除、不看 `isMainFrame`、`did-navigate` 不清錯誤、本機位址判斷拿掉「四段數字」。

---

## PR 2b

### Task 4：`window.open`

**檔案**：新增 `electron/browser-popups.ts`（與測試）、`electron/browser-view-preload.test.ts`；改 `browser-view-manager.ts`、`browser-view-ipc.ts`、`mini-browser-window.ts`（各與測試）、`browser-view-preload.ts`

**介面**：
```ts
export interface PageWindows {
  /** 使用者點的連結（link-click）先問它：10 秒內第 31 次起回 false。程式開的另外計數，不在這裡。 */
  allowClick(): boolean
  hasPopup(): boolean
}
export function attachPageWindows(wc: WebContents, openTab: (url: string) => void): PageWindows
```
- `ViewEntry` 多 `pageWindows: PageWindows` 與 `tabWindow: BrowserWindow`。`BrowserViewManager.open(win, url, paneId, tabWindow = win)`；迷你視窗傳它的 `parentWindow`。新方法 `openTab(entry, url)` 把 `browser-view:open-in-tab` 送到 `tabWindow`（已銷毀就不送）。

行為：
- 網址不是 http／https 一律拒絕，只有 `new-window` 另准 `about:blank`。
- 次數限制分成兩條，各自計數（lead 裁定：不能擋到使用者自己的點擊）：
  - 網頁用程式開的（`setWindowOpenHandler`）：10 秒內最多 5 次分頁。
  - 使用者點的（`link-click`，含 Shift 點擊開系統瀏覽器）：preload 只在 `event.isTrusted` 時攔截並送出，除了現有的 Shift 點擊與 `_blank`，也接 Cmd 點擊與中鍵（`auxclick`），否則它們會落到上一條、占掉程式的次數；偽造的點擊不攔、不送，照瀏覽器預設走，需要開新視窗的就會落到上一條。main 另設 10 秒 30 次，人碰不到，只用來擋被攻破的 renderer 直接灌 IPC。
- `foreground-tab`、`background-tab`：沒超過程式那一條的次數就 `openTab`，本身回 `deny`。
- `new-window`：同時最多 3 個，超過就 `deny`。用 `createWindow` callback 自己組選項：只取網頁給的 `width`／`height`（夾在 320～1200 × 240～900，沒給用 500 × 600），`webPreferences` 與 `webContents` 用 Electron 傳進來的，其餘 features 全部不理。
- 其他 `disposition` 拒絕。
- 小視窗：`setWindowOpenHandler` 一律 `deny`；`will-navigate`、`will-redirect` 最上層只准 http／https；標題在 `did-navigate` 時設成 origin（一開始是 `about:blank`），`page-title-updated` 一律 `preventDefault`；`before-input-event` 收到 Cmd-W 就關閉（App 選單的 Cmd-W 是送給 SPA 處理的，小視窗收不到）。
- 實作時讀 Electron 41 的開窗程式碼才知道的四點：
  - 寬高從 `features` 字串讀：`createWindow` 收到的選項預設就是 800×600，分不出網頁有沒有給。
  - 有些開窗 Electron 不給 `webContents`（例如腳本假造的 Shift 點擊）。這時自己指定 `persist:browser`、`sandbox`、`contextIsolation` 並載入網址，否則會落在 App 的預設 session。
  - `features` 含 `webContents` 就拒絕：網頁寫的鍵會蓋掉真的那個。
  - 小視窗攔下 `will-prevent-unload`，否則網頁的 `beforeunload` 會讓它關不掉。
- 開它的 view 銷毀時一起關（Electron 只自動關它給了 `webContents` 的那種，其餘自己關）。閒置、背景數量、記憶體這三種丟棄遇到還有小視窗的 pane 就跳過（閒置的重新計時），否則 OAuth 走到一半會被關掉。背景數量與記憶體兩種要在**挑候選時**就濾掉，不是挑到才放棄，否則最舊的那個有小視窗時，後面的永遠輪不到。
- **順便修兩個既有問題，各自獨立 commit**：迷你視窗裡點 `_blank` 連結現在沒反應，因為訊息送給了迷你視窗自己；網頁可以偽造點擊、無限次開分頁或系統瀏覽器，改法見上面的次數限制。task 5 是第三個，在 2c，也獨立 commit。PR 說明分開列。

測試：每種 `disposition` 的結果；`javascript:`、`file:`、`data:` 拒絕；程式開的第 6 次被擋、10 秒後恢復；連續六次真的點擊都成立，而且不占用程式那一條的次數（反過來也是）；`link-click` 第 31 次被擋；非 `isTrusted` 的點擊不送、也不 `preventDefault`（測試裡 `dispatchEvent` 本來就是非信任的，信任的那一條要用假事件直接呼叫登記的 listener）；第 4 個小視窗被拒，關掉一個後可再開；`alwaysOnTop=yes,frame=no` 不會進到選項；尺寸上下限；小視窗的導覽、再開視窗與標題；三種丟棄都跳過有小視窗的 pane，而且改丟下一個可以丟的；Cmd 點擊與中鍵走 `link-click`；迷你視窗的 `open-in-tab` 送到父視窗。

---

## PR 2c

### Task 5：瀏覽器 pane 消失時銷毀 view

**檔案**：`spa/src/lib/browser-cleanup.ts`（與測試）、`spa/src/lib/tab-lifecycle.ts`、`spa/src/components/BrowserPane.tsx`、`electron/browser-view-manager.ts`、`electron/browser-view-ipc.ts`（各與測試）

現在只有「分頁的第一個 pane 是瀏覽器」時才銷毀。關掉分割畫面裡的 pane、拆成獨立分頁（`detachPane`）、套用版面、把 pane 換成別的內容，view 都只是移到背景，小視窗會跟著留下來。入口太多，不逐一補呼叫，改成訂閱分頁 store：

- `browser-cleanup.ts` 訂閱 `useTabStore`：之前有、現在沒有的瀏覽器 pane（含內容換成別種的）就呼叫 `destroyBrowserView?.()`。`BrowserPane` 匯入它（沒有掛載過 `BrowserPane` 就沒有 view）。`destroyBrowserViewIfNeeded` 與它在 `removeTab` 的呼叫刪掉。HMR 清理照 `useSessionViewStore`。
- `worldId` 有變（切換 Profile）時不銷毀：切回來要還在原來那一頁，照舊由閒置計時回收。
- main 的 `browser-view:destroy` 只銷毀屬於送件視窗的 view：整個工作區移到別的視窗時是先送出、再從原視窗移除，pane id 相同，不能關掉新視窗剛開的那個。
- 視窗關閉時，屬於它的 snapshot 一起刪。
- `destroy()` 也刪掉已丟棄 pane 的 snapshot，否則之後同一個 pane id 會先採用舊 snapshot，`getMetrics` 也一直列著它。

測試：關閉含兩個瀏覽器 pane 的分頁會銷毀兩個；關閉其中一個 pane、拆成獨立分頁、套用版面、換成 New Tab 各只銷毀被拿掉的；未存檔確認按取消時一個都不銷毀；改變分割比例、切換分頁、`worldId` 改變都不銷毀；別的視窗送的 `destroy` 不動作；先丟棄再 `destroy`，snapshot 與 metrics 都消失。

### Task 6：重啟後回到最後網址

**檔案**：新增 `spa/src/stores/useBrowserLastUrlStore.ts`（與測試）；改 `electron/browser-view-manager.ts`（與測試）、`useBrowserViewState.ts`、`electron.d.ts`、`spa/src/lib/storage/keys.ts`、`BrowserPane.tsx`（與測試）

**介面**：
- `browser-view:state-update` 加 `loaded: { url, from } | null`：最上層最後一次成功載入的網址，以及當時的分頁內容網址。只由 `did-navigate` 與主框架的 `did-navigate-in-page` 更新，歸屬只在 `did-navigate` 時換成新內容；例外是新內容和目前頁面只差 `#` 後面（同一份文件，不會有 `did-navigate`），在 `navigate` 當下就換。還沒載入過是 `null`；204、按停止、失敗都不會動到它。
- `browser-view:open` 與 `navigate` 多一個可省略的 `from`（分頁內容的網址）；使用者在位址列輸入時不帶，仍屬於原來的內容。`open` 發現留著的 view 或快照屬於別的 `from`，就改載入新的。
- `STORAGE_KEYS.BROWSER_LAST_URL = 'purdex-browser-last-url'`，註解寫明只存這台裝置、不進 Profile Sync。
- store：`{ byPane: Record<paneId, { from: string; url: string }>, record(paneId, from, url) }`；`lastUrlFor(paneId: string, from: string): string`，`from` 相符回最後網址，否則回 `from`。
- 載入、`merge` 型別檢查、`syncManager` 註冊、分頁世界變動時清掉不存在的 pane、HMR 清理，全部照 `useSessionViewStore` 的寫法。

行為：
- `BrowserPane` 掛載時 `openBrowserView(lastUrlFor(paneId, url), paneId, url)`；還沒收到 state 之前，位址列也顯示這個網址。
- 只在 `state.loaded.from` 等於目前的 `url` prop 時記。舊版 App 沒有這一欄，不記。
- 分頁內容從 A 換成 B 時，畫面上暫時還是 A 的頁面，不能記成 `{ from: B, url: A }`。由 main 標明每次載入屬於哪個內容，SPA 不用網址字串推斷。
- 網址超過 8192 字不記，並刪掉該 pane 的舊紀錄：localStorage 總共約 5 MB，一個超長網址會害其他設定寫不進去。

測試：`loaded` 在首次載入前與首次就失敗時是 `null`，成功後再失敗維持成功的那個，子框架的 `did-navigate-in-page` 不動它；記錄後重新載入 store 仍在；`from` 不同時不採用；失敗、204、首次就按停止、沒有 `loaded` 欄位都不記；掛載中與沒掛載時把內容換成 B，收到 A 的舊狀態都不記，B 載入後才記，B 失敗就沒有紀錄；`did-navigate-in-page` 造成的網址變化會記；超長的不記且清掉舊的；關閉分頁、關閉 pane 後紀錄消失；壞掉的儲存內容不會丟例外；分頁內容沒有被改寫。

### 2b、2c 的檢查

`tsc-electron`、`browser-popups`、`browser-view-preload`、`browser-view-manager`、`browser-view-ipc`、`mini-browser-window` 測試、`tsc-force`、`spa-full`（動到 `keys.ts`）、eslint、`arch-guard`。

真的 Electron：帶尺寸的 `window.open` 開出小視窗、`opener` 可用、沒有 preload、`postMessage` 回得去；不帶尺寸的變成 App 分頁；網頁用程式連開 10 個只有 5 個成立，`a.click()` 也算在內；用 `webContents.sendInputEvent` 送六次真的點擊，六個分頁都開；關閉 pane、拆成獨立分頁時小視窗都消失；小視窗的 session 是 `persist:browser`，從它送 App 的 IPC 被拒；`sendInputEvent` 送 Cmd-W 會關掉小視窗，並空出一個名額；迷你視窗的 `_blank` 連結開到主視窗。

mutation：程式那條的次數拿掉、`allowClick` 永遠 true、preload 不看 `isTrusted`、小視窗上限拿掉、小視窗不擋 `window.open`、`from` 不比對、換內容時不略過舊頁面、`destroy` 不看視窗。

---

## 已知限制

- 表單以 POST 送到新分頁時，新分頁會用 GET 開同一個網址，送出的內容不會帶過去。
- `blob:`、`data:` 的 `window.open` 不開。
- 從迷你視窗點連結時，分頁開在主視窗，但不把主視窗叫到前面（網頁自己就能觸發，不讓它搶焦點）。
- Cmd 點擊與中鍵開的分頁也會切過去，不留在背景：現有的訊息只帶網址。
- `tel:123` 這種「協定後面接數字」的寫法和 `主機:埠` 分不出來，當成主機處理，會看到載入失敗。
- 切換 Profile 會換掉整組分頁，之前那組的最後網址紀錄也會清掉，重啟後從分頁原本的網址開始。
