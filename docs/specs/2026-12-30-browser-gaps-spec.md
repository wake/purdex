# 瀏覽器 pane 第一期：基本瀏覽補洞 — 規格

- 日期：2026-12-30；程式基準：main@`1dc01bb5a`
- 來源：`docs/research/2026-12-21-orca-study/28-built-in-browser.md`（下稱「研究」）§5 的九條與 §7.2 (B) 的第 1 期
- 做法：在 Purdex 的架構內重寫，不搬 orca 的程式碼

名詞：**guest** 是瀏覽器 pane 裡的網頁（`WebContentsView`）；**App 頁面**是主視窗與迷你視窗自己的 SPA／HTML。

## 1. 根據

### 1.1 實驗

2026-12-30 以 Electron 41.0.4、隱藏視窗、獨立 userData、只連本機假頁面量得：

| 問題 | 結果 |
|---|---|
| 沒設 `partition` 的 view 用哪個 session | 就是 `session.defaultSession`；同一 origin 下讀得到 App 頁面寫的 cookie 與 localStorage。設了 partition 就讀不到 |
| 沒設 handler 時的權限 | 攝影機、麥克風、定位、通知、剪貼簿讀取、MIDI 查詢都是 `granted`；實際請求 MIDI sysex 直接通過。攝影機等只查狀態，沒有真的請求 |
| request 與 check 兩個 handler 都拒絕 | 上面六項全部變 `denied`，MIDI 請求被拒 |
| `BrowserWindow.fromWebContents(guest)` | 回**主視窗**，不是 null。所以它不能用來判斷送件者是不是我們自己的頁面 |
| `window.open` 的 `disposition` | 沒給尺寸是 `foreground-tab`；給了 `width`／`height` 是 `new-window` |
| 放行的 popup | 沿用開它的那個 session，`sandbox`、`contextIsolation`、`webSecurity` 都在，`window.opener` 有值 |
| 連不上的網址 | `did-fail-load`（`-102`、`isMainFrame: true`），沒有 `did-navigate`；`getURL()` 是失敗的那個網址 |

共用 session 的實際後果：App 從開發伺服器載入時，在瀏覽器 pane 開同一個位址，那一頁讀得到 App 的 localStorage。

### 1.2 研究文件要更正的地方

- 問題 4「開到系統瀏覽器的路徑不一致」已由 `6e41c21e4` 修好：SPA 一律走 `openExternalUrl`。剩下的是送件者驗證與 log（§3.3、§3.4）。
- 「下載沒有任何 UI」：依 Electron 文件，沒設存檔路徑時會跳系統的存檔對話框。沒有實測。

### 1.3 讀程式碼另外看到的

- pane 的內容是 `{ kind: 'browser', url }`，沒有主機；分頁內容會經 profile sync 同步到別台 Mac。
- `WebContentsView` 疊在 DOM 上面。工具列的「⋯」選單（`BrowserToolbarMenu`）往下展開，照版面會被網頁蓋住。已確認，見 §3.9。
- `openAllowedExternalUrl` 失敗時把整個 error 印進 log，`loadURL()` 的 rejection 沒有人接；兩者的訊息都可能含完整網址。

## 2. 分期

依序做：

| PR | 內容 | 預估 |
|---|---|---|
| 1 | Electron 的底：獨立 partition、權限預設拒絕、送件者與參數驗證、log 只記 origin、清掉死程式碼 | 420 行／6 檔 |
| 2a | 頁面本身：網址正規化、錯誤頁 | 430 行／18 檔 |
| 2b | 頁面本身：`window.open` | 620 行／13 檔 |
| 2c | 頁面本身：pane 消失時銷毀 view、重啟後回到最後網址 | 500 行／14 檔 |
| 3a | 工具列：「⋯」選單改用原生選單、DevTools | 350 行／14 檔 |
| 3b | 工具列：頁內搜尋 | 460 行／19 檔 |
| 4a | 下載：main 端存檔 | 480 行／11 檔 |
| 4b | 下載：完成提示列、下載分頁換回新分頁頁面 | 300 行／14 檔 |
| 暫緩 | 權限提示列（逐站台記住）；理由見 §3.2 | — |

PR 1 之後另有一張獨立的小 PR，替其他只該由 App 頁面呼叫的 IPC 補上送件者檢查（§5）。

## 3. 行為

### 3.1 儲存空間（PR 1）

- 所有瀏覽器 pane 與迷你視窗共用一個 partition：`persist:browser`，與 App 自己的 session 分開。
- 不分主機。這推翻 brief 定案 4 的「每台主機一個」（lead 2026-12-30 裁定）：第一期沒有改寫網址或轉發，同一個網址從哪台主機點開都是同一個站，分開只會讓同一個站要登入兩次。
- 使用者看得到的變化：所有既有登入清掉一次。CHANGELOG 要寫明。
- 預設 session 裡舊的 cookie 不清：App 自己的資料也在那裡，誤刪的代價比留著大。

### 3.2 權限（PR 1 全部拒絕；提示列暫緩）

- `persist:browser` 設 `setPermissionRequestHandler` 與 `setPermissionCheckHandler`，預設拒絕。App 自己的 session 不動。
- 不問就放行的只有兩項：`fullscreen`（影片全螢幕）與 `clipboard-sanitized-write`（網頁的「複製」按鈕）。現在就能用，拒絕會讓一般網頁壞掉，而且都讀不到使用者的資料。
- 提示列暫緩（lead 2026-12-30 裁定），現在一律照第一條拒絕。之後要做時，攝影機、麥克風、定位、通知四項會在工具列下方出現一列提示（拒絕／允許）；其餘照舊直接拒絕。
  - 只受理最上層頁面的請求；iframe 一律拒絕。
  - 允許後記在 main process 的 userData，鍵是 origin＋權限；SPA 不存，也不能指定 origin。拒絕只在那一頁有效，重新載入可以再問。
  - 有允許過的站台，「⋯」選單多一項「重設這個網站的權限」。
  - 導覽到別頁、關閉或丟棄 pane 時，還沒回答的請求當作拒絕。切走分頁再切回來，提示還在。
- 藍牙裝置選擇不經過這兩個 handler：Electron 41 沒有 `select-bluetooth-device` listener 時全部取消，所以不另外接。之後若有人接了，一定要 `preventDefault`，否則會自動選第一個裝置。
- 暫緩的理由（2026-12-30 查 `dist/` 裡的 App 設定與 Apple、Electron 文件，沒有實際請求）：
  - 攝影機、麥克風：App 開了 hardened runtime，entitlements 沒有 `device.camera`、`device.audio-input`，允許了也拿不到。
  - 定位：Info.plist 沒有用途說明，Electron 還需要 Google API 金鑰，拿不到。
  - 通知：不需要 entitlement，但 App 是 ad-hoc 簽章，文件沒寫這樣算不算有簽章，結果未定。只剩這一項，不值得做提示列。
  - 要不要改打包的權限由使用者決定；改了再回來做這一節。

### 3.3 IPC 的信任邊界（PR 1，之後每張 PR 沿用）

App 頁面呼叫的每個 `browser-view:*` 與 `shell:open-external` handler 都要通過同一個檢查，三項都成立才受理：

1. `BrowserWindow.fromWebContents(sender)?.webContents === sender`（排除 guest view）；
2. `sender.session === session.defaultSession`（排除 PR 2b 放行的 popup，它自己就是一個 BrowserWindow）；
3. 送件的是最上層 frame。

不成立就不做事，回 `undefined`。參數檢查型別與長度：`paneId` 1～128 字、網址至多 2 MiB（Chromium 自己的上限，載得動的網址不會被擋）且是 http／https、bounds 是有限數字。

唯一由 guest 送的 `browser-view:link-click` 反過來：送件者必須是登記中的 view，內容當成不受信任的資料檢查。

### 3.4 log（PR 1）

只印 origin 與錯誤碼。網址、標題、error 物件都不印。`loadURL()` 的 rejection 要接住。Electron 自己在載入失敗時會往 stderr 印含網址的警告，我們關不掉，列為已知限制。

### 3.5 網址（PR 2a）

位址列、New Tab、迷你視窗用同一套規則：

- 沒寫協定時，`localhost`、`*.localhost`、`127.0.0.0/8`、`[::1]`、`10/8`、`172.16/12`、`192.168/16`、`100.64/10`（Tailnet）補 `http://`，其餘補 `https://`。
- `localhost:3000` 要當成主機加埠，不是協定。
- 有寫協定的照寫的；http／https 以外不開。
- 只有協定名、冒號後面沒有東西的輸入（`example.com:`、`about:`）當成主機名稱，照第一條補協定。

迷你視窗是獨立的 HTML，但和 SPA 由同一次建置產出，直接匯入同一個函式。

### 3.6 載入失敗（PR 2a）

- 最上層頁面載入失敗時，內容區改成錯誤頁：圖示、原因、網址、重試。`-3`（使用者停止或被新導覽取代）不算失敗。
- view 藏起來，錯誤頁是 SPA 的 DOM，迷你視窗在自己的 HTML 裡放同樣的內容。重試或任何新導覽開始就收起；沒有載入成功（例如按了停止）就回到錯誤頁。
- 憑證錯誤照 Electron 預設拒絕，顯示同一個錯誤頁，不提供「仍要繼續」。

### 3.7 `window.open`（PR 2b）

- `foreground-tab`／`background-tab`：在 App 裡開新分頁。
- `new-window`：開一個真的小視窗，保留 `window.opener`，OAuth 才走得完。它沿用同一個 partition、不帶 preload、只能導覽到 http／https（另准 `about:blank` 起始）、自己不能再開視窗，也不能用 `beforeunload` 擋下關閉；視窗標題固定顯示目前的 origin。
- 網頁用程式開的：每個 pane 同時最多 3 個小視窗，10 秒內最多 5 個分頁，超過就忽略。
- 使用者自己點的連結不受上一條限制，兩邊分開計數。guest 的 preload 只送真的點擊（`isTrusted`；`_blank`、Shift、Cmd、中鍵），偽造的當成網頁用程式開的；main 對這條另設 10 秒 30 次，只用來擋被攻破的 renderer。
- 小視窗只採用網頁給的寬高（有上下限），置頂、無邊框等其他要求不理。
- 原 pane 關閉、拆成獨立分頁或換成別的內容時，小視窗一起關（分割畫面裡的 pane、拆成獨立分頁與換內容由 2c 補上）；還有小視窗開著的 pane 不會因為閒置被丟棄。
- 迷你視窗裡的網頁要開分頁時，開在它的主視窗；主視窗已經關掉時，直接在迷你視窗裡開。
- 已知限制：放在 closed shadow root 裡的連結，preload 看不到，真的點擊也會算進網頁用程式開的次數。

### 3.8 重啟後回到最後網址（PR 2c）

- 每個 pane 的最後網址存在**這台裝置**，不寫回分頁內容：分頁內容會同步，寫回去會讓別台 Mac 上的同一個分頁跟著跳頁。
- 存 `{ from: 分頁內容的網址, url: 最後網址 }`。`from` 和目前的分頁內容不同時不採用。
- 只記成功載入的頁面（main 回報的 `loaded`，附當時的分頁內容網址，不是當下的網址）；分頁關閉或換成別種內容時刪掉。

### 3.9 「⋯」選單與 DevTools（PR 3a）

- 現況已確認（Electron 41.0.4，隱藏視窗）：選單在 y 34～128，網頁的 view 從 y 35 開始，而且疊在頁面上面，所以選單幾乎整個被蓋住。這是由座標與疊放順序得到的，隱藏視窗拍不到合成後的畫面。迷你視窗的選單排法相同。
- 兩種視窗的「⋯」都改由 main 用原生選單彈出，位置在按鈕下方。項目固定：

| 分頁裡的 pane | 迷你視窗 |
|---|---|
| 在瀏覽器中開啟 | 在瀏覽器中開啟 |
| 複製網址 | 複製網址 |
| 在 Mini Browser 開啟 | 在主視窗重新開啟此網址 |
| （分隔線）開發者工具 | （分隔線）開發者工具 |

- 動作與網址都由 main 決定，網址取自 view 本身。頁面只送 pane、座標與各項目的顯示文字；main 沒有語系資料，使用者又能匯入自訂語系，所以文字由頁面給，但它只影響顯示。
- DevTools 以獨立視窗開；已經開著就帶到前面。pane 關閉或閒置被丟棄時一起關掉。
- 舊版 App 沒有這個方法時不顯示「⋯」：它的選單本來就被蓋住。

### 3.9.1 頁內搜尋（PR 3b）

- Cmd-F：焦點在網頁裡時由 `before-input-event` 接並攔下，焦點在 pane 的 DOM 上時由 SPA 接。不加全域快捷鍵，否則會搶走對話與變更面板既有的 Cmd-F。
- 搜尋列在工具列下方，和對話的 `FindBar` 同一個外觀：輸入框、第幾個／共幾個、上一個、下一個、關閉。Enter 下一個、Shift-Enter 上一個、Esc 關閉。
- Cmd-G 下一個、Shift-Cmd-G 上一個（#222）：焦點在尋找列、工具列或網頁裡都可以。沒有在搜尋時留給網頁。
- 關閉後網頁停在目前的符合處，鍵盤焦點回到網頁。
- 開關狀態與文字放在元件外，切走分頁再切回還在；數字由 main 記著，跟著 view 的狀態一起補送。
- 網頁換頁後搜尋繼續有效，數字由 Chromium 自己更新。
- view 因為閒置被丟棄後，文字還在、數字清空，按 Enter 從頭找。
- 迷你視窗沒有頁內搜尋，網頁自己的 Cmd-F 不攔。

### 3.10 下載（PR 4a、4b）

存檔（4a）：

- 存進系統的「下載」資料夾，不跳對話框；頁面決定不了位置。
- 下載中的內容先寫在系統暫存資料夾，檔名由 main 產生。完成後複製成「下載」裡的一個隱藏檔、補好標記，再以不覆寫的方式定名。所以看得到的檔一定完整；同名的下載也不會互相覆寫或刪掉。
- 檔名：路徑分隔字元換成 `_`，去掉控制字元與隱形字元、開頭的點與空白，以及 `_.._` 這類由路徑留下的開頭；連同序號至多 200 bytes，保留副檔名（超過 20 bytes 的不當副檔名）；空的用 `download`；已存在就加 ` (1)`，到 ` (99)` 都有了就當作失敗。
- 下載的檔案本來沒有 macOS 的隔離標記（實測），定名之前由 main 補上 `com.apple.quarantine`。補不上時檔案照留、仍算完成，但提示列要寫明「沒有網路來源標記」。
- 每個 pane 同時最多 3 個、10 秒內最多 10 個，超過的取消，當作失敗；pane 被丟棄再重建不會重算；使用者關掉的 pane 才重算，頁面自己做不到。小視窗裡的下載算在開它的 pane。找不到 pane 的下載一律取消。
- 斷線時 Chromium 會自己重試，放棄之後當作失敗，不留半個檔。
- 這是保護，不是大小上限：暫存檔所在磁碟要留 1 GiB。開始時已知總大小、而還沒收到的部分放不下，或下載中可用空間低於 1 GiB（每筆每秒最多查一次），就取消，當作失敗，log 的錯誤碼是 `ENOSPC`。查不到可用空間時不取消。
- pane 被丟棄或關閉、小視窗關掉，進行中的下載都繼續。
- 小視窗開的網址本身就是下載、一直沒有頁面時，把空的小視窗關掉。
- 完成時讓 Dock 的「下載」跳一下（`app.dock.downloadFinished`），不搶焦點。
- log 只記來源的 origin 與錯誤碼；檔名與路徑不進 log。

提示列（4b）：

- 下載一開始就在工具列下方出現一列：轉圈的圖示、檔名、關閉；沒有文字標籤，也沒有百分比。
- 完成或失敗時，同一列換成：檔名、「在 Finder 顯示」、關閉；失敗的那一列沒有「在 Finder 顯示」。不自動開啟檔案。
- 對進行中的列按關閉就是取消：列消失，不留失敗列，也不留半個檔。內容已經收完、正在存檔時才按，只拿掉那一列，檔案照存。
- 每個 pane 最多留最近 3 列已結束的；進行中的另計，不會被擠掉（同時最多 3 個），所以隨時都能取消。列至多占 pane 的一半高，超過就捲動。
- 列由 main 記著，切走分頁或 pane 被丟棄後再回來都還在；App 重啟後不留。
- 「在 Finder 顯示」與關閉只收 pane 與下載編號，路徑由 main 查，只有正在顯示那個 pane 的視窗能要求。
- pane 的內容網址本身就是下載、從來沒有顯示過頁面時（例如點 `target=_blank` 的下載連結），下載照常，pane 換回新分頁頁面。留著空白分頁的話，pane 被丟棄或 App 重啟後會自動再下載一次。

已知限制：

- 換回新分頁頁面的 pane 與迷你視窗，下載中沒有列，也不能取消；磁碟由保留的 1 GiB 兜底。
- App 結束時，進行中的下載直接放棄。
- 不限制單筆下載的大小，跟一般瀏覽器一樣；只在磁碟快滿時取消（見上）。複製到「下載」時空間不足，當作失敗。
- 迷你視窗沒有提示列，只有 Dock 的動作；失敗，或標記補不上時沒有提示。
- 補了標記之後，macOS 會不會真的在打開時跳來源警告，沒有驗證，列入人工驗收。
- 換回新分頁頁面的 pane 沒有提示列：成功時只有 Dock 跳一下，失敗，或標記補不上時沒有提示。不為它另外做通知。
- 下載分頁換回新分頁頁面的那一瞬間（幾毫秒），剛好在位址列送出新網址，新網址會一起被換掉，要重打一次。
- App 頁面重新載入時漏掉換頁、之後又沒切回那個分頁就被丟棄，切回時會再下載一次。
- pane 搬到另一個視窗時，提示列可能消失；檔案不受影響。
- 在定名前 App 剛好結束，「下載」裡可能留下一個隱藏的 `.purdex-…` 檔。
- 「下載」所在的磁碟不支援 hard link（例如 exFAT）時存不進去，當作失敗。

### 3.11 設定覆寫與死程式碼（PR 1）

- `DEFAULTS` 旁「可由 SPA 設定覆寫」的註解刪掉，不做設定。沒有人要求調這三個數字；要做時再加。
- `activate()` 的快照分支刪掉。實際的還原在 `open()`，行為不變。

## 4. 不做

| 項目 | 原因 |
|---|---|
| 開發站連線、點選元素 | 第二、三期另派 |
| 遠端 agent 操作 pane、密碼管理、擴充功能、cookie 匯入、passkey、串畫面到手機 | brief 定案不做 |
| 每台主機一個儲存空間 | 第二期（開發站連線）pane 會知道主機，到時真有衝突再分；共用的那一個留作預設，既有登入不會再被清 |
| 縮放、靜音 | 不在 brief 的第一期清單 |
| 迷你視窗的頁內搜尋 | 它是另一份獨立的 HTML，要再做一份搜尋列；需要時可以「在主視窗重新開啟此網址」 |
| 下載清單、進度百分比、暫停續傳 | 有進行中的列與取消就夠用；有需要再加 |
| 迷你視窗的下載提示列 | 它是另一份獨立的 HTML；檔案照存，需要時可以「在主視窗重新開啟此網址」 |
| 閒置時間、記憶體上限、背景數量的設定 | 見 §3.11 |
| 清掉預設 session 裡的舊 cookie | 見 §3.1 |

## 5. 範圍外但要處理的風險

- `fs:read`、`fs:write`、`fs:delete` 等 37 個只該由 App 頁面呼叫的 channel 沒有檢查送件者。guest 的一般網頁腳本碰不到 `ipcRenderer`，但 guest 的 renderer 若被攻破，就能讀寫整個家目錄，或觸發 `dev:local-daemon-install` 這類動作。lead 裁定另開一張 PR，排在 PR 1 之後：只在入口加 §3.3 的檢查，不通過時 `handle` 回 `undefined`、`on` 直接忽略，handler 本體不變；並以守門測試擋住之後新增卻沒檢查的 channel。清單與做法見 `docs/plans/2026-12-30-app-ipc-sender-plan.md`。
- 目前 view 的 `webPreferences` 實測值：`contextIsolation`、`sandbox`、`webSecurity` 開，`nodeIntegration` 關。沒有要改的。
