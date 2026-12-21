# 28 內建瀏覽器：orca 做到多深，Purdex 該補到哪

orca@193a79ad（v1.4.316，2026-12-20）｜Purdex main@fded08d32（alpha.789）

取樣說明：orca 副本是 depth 1 淺複製，沒有 git 歷史，也沒有 release notes 檔，所以「修補頻率」這個成熟度依據讀不到；下面的成熟度判斷只靠程式量、測試檔數、文件與程式內註解。

## 1. 結論

- orca 的瀏覽器不是一個「嵌入網頁」的功能，而是一整個子系統：`src/main/browser` 加 `browser-passwords`、`runtime/browser`、renderer 的 `browser-pane`、`shared/browser`、`mobile/src/browser`，非測試的 TS 合計約 20.7 萬行，測試檔 224 個。實作程度是「完整」，且大半的量花在 Purdex 不需要的地方（擴充功能、密碼、cookie 匯入、SSH／WSL 網路路由、多 profile）。
- Purdex 現在的瀏覽器 pane 是「可用的最小版」：`electron/browser-view-manager.ts` 419 行加 `mini-browser-window.ts` 79 行，只有導覽、閒置回收、迷你視窗。沒有隔離、沒有權限處理、沒有下載、沒有頁內搜尋、沒有 DevTools。
- 不建議搬 orca 程式碼（路徑 A）：它的瀏覽器模組耦合在 orca 的 runtime、RPC、partition 註冊、workspace 概念上，搬得動的最小單位只有幾支純函式與一支注入腳本。
- 建議走 B（照做法重寫）並分四期：(1) 補基本瀏覽的洞（隔離 session、權限、下載、DevTools、頁內搜尋、popup 處理），S 到 M；(2) 開發站連線（遠端主機 localhost 的存取），M；(3) 元素擷取（Design Mode 的最小版，送進輸入框當附件），M；(4) 讓遠端 agent 操作 Mac 上的瀏覽器 pane，L，**先不做**。
- 密碼管理、擴充功能、cookie 匯入、passkey 一律不做（第 9 節說明）。
- 對使用者最有價值的順序：開發站連得到 > 把畫面上的元素指給 agent > 基本瀏覽補洞 > agent 操作 pane。最後一項現況有替代品（各主機用 `playwright cli`），投資報酬最低。

## 2. orca 的功能面

### 2.1 子目錄清單（`src/main/browser`，1066 個檔案；括號為檔案數／其中測試／非測試 TS 行數）

| 子目錄 | 做什麼 |
|---|---|
| `guest-lifecycle`（146／34／1.6 萬） | 每個頁面（guest）的生命週期：載入、導覽狀態、彈窗、對話框（JS dialog、HTTP auth、檔案選擇、列印）、DevTools dock、Memory Saver 閒置回收、可見性 |
| `extensions`（224／34／2.6 萬） | Chrome 擴充功能：安裝（CRX、Web Store）、manifest、權限、側邊欄、native messaging、declarativeNetRequest。體量最大，實驗性 |
| `cdp`（103／20／1.2 萬） | 用 Electron debugger 對頁面送 CDP：截圖（含整頁拼接）、PDF、輸入注入、snapshot、screencast 取框 |
| `cookies`（112／19／1.2 萬） | cookie 匯入（Chrome 系、Firefox、Safari）、清除、staging、Google cookie 專案 |
| `agent-browser`（70／9／0.8 萬） | 把 npm 套件 `agent-browser`（package.json 釘 0.45.0）當 helper 行程，經橋接讓 agent 指令作用在內建頁面 |
| `network`（76／13／0.8 萬） | 頁面流量走遠端主機：SOCKS 伺服器加 tunnel，SSH、WSL、paired runtime 三種路由；WebRTC 外洩防護 |
| `routing`（59／10／0.5 萬） | partition 與 guest 授權：頁面屬於哪個 worktree、哪個 profile、哪個執行主機 |
| `client-hosts`、`client-pages`（92／13／1.0 萬） | 「頁面在本機渲染、網路走遠端」的 client-hosted 模式與下載／上傳檔案中繼 |
| `element-grab`（58／20／0.4 萬） | Design Mode：注入腳本選元素、截圖、組 payload |
| `sessions`（25／5／0.3 萬） | profile 註冊、partition 政策、代理設定、請求閘 |
| `site-settings`（12／1／0.1 萬） | 站台權限記憶、顯示（縮放、Fit to Width） |
| `identity`（10／1／0.1 萬） | UA 模式（Native／Cleaned）、站台例外 |
| `document-preview`（17／2／0.2 萬）、`webauthn`（7）、`certificate-trust`（5）、`downloads`（6）、`import`（7）、`backends`（8，離螢幕後端）、`desktop-browser-bridge`（8）、`hub`、`dictation`、`electron-fixtures` | 其餘：HTML／Markdown 文件預覽、USB passkey、憑證信任對話、下載架、離螢幕後端（headless serve 用）等 |

另有 `src/main/browser-passwords`（20 個檔，約 2900 行）與 `src/main/runtime/browser`（命令、tab 目錄、screencast、headless）。

### 2.2 基本瀏覽（依 `docs/site/content/docs/browser/overview.mdx` 與程式核對）

- 每個 worktree 有自己的瀏覽器分頁集合，切 worktree 會還原該 worktree 的分頁與捲動位置。
- 位址列有歷史與模糊補全；非網址文字走預設搜尋引擎（Google／DuckDuckGo／Bing／Kagi），`?` 前綴強制搜尋。`shared/browser/navigation/browser-url.ts` 對 `localhost`、`127.x`、私有位址、單一標籤內網主機（`go/design`）有專門判斷，預設用 http。
- 上一頁／下一頁／重新整理／停止；右鍵重新整理有 Hard Reload。`Cmd-F` 頁內搜尋、縮放、Fit to Width（每站每 profile 記住）、分頁靜音、連結懸停顯示目標網址、視窗大小模擬（CDP device emulation）、下載架（取消／開啟／顯示於資料夾）。
- 連結路由：設定可選 http(s) 連結從終端機、markdown、編輯器開到 orca 瀏覽器或系統瀏覽器；split 模式會重用同 workspace、同主機、同 profile 且網址相同的頁面，否則開在已顯示瀏覽器的 pane。Shift＋Cmd 點擊反轉預設。
- 彈窗：`window.open` 與 `target=_blank` 比照 Chrome 路由，開成 orca 新分頁（沿用 opener 的 profile）；具名或 OAuth 類彈窗仍可開獨立視窗（`routing/guest-authority/browser-route-guest-popup-window-options.ts` 為彈窗視窗設 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`、`webviewTag: false`）。
- 權限提示、JS dialog、HTTP 基本驗證、檔案選擇、列印、外部 App 開啟，都有各自的 prompt viewer（`guest-lifecycle/prompts/`）。
- Memory Saver：預設隱藏四小時後釋放頁面，保留標題、歷史、cookie；有未存編輯的頁面不釋放。
- 其他：HTML 預覽與網址就地互轉、「Share as artifact」（需 orca 帳號，10 MiB 上限）。

### 2.3 DevTools

可 dock 在 pane 側邊、可調大小、可彈出。實作註解很誠實：Electron 43 的 `<webview>` 無法承載 DevTools 前端（「never connects」），所以 `guest-lifecycle/devtools/browser-guest-devtools-dock.ts` 用一個 `WebContentsView` 蓋在 pane 的 DevTools 插槽上，由 renderer 決定版面（`renderer/src/components/browser-pane/devtools-dock/`）。

### 2.4 Design Mode 與元素擷取

文件宣稱：點元素後擷取 HTML、computed CSS、裁切截圖、dev-mode source map 的檔案行號，整包當一個附件送進作用中的 agent 終端機。程式核對如下。

- 注入腳本：`main/browser/element-grab/grab-guest-*.ts`（共約 1800 行，拆成 foundation、overlay、pick-control、element-context、react、dom-nav、selection-tracking 幾支，以字串形式注入頁面）。
- 擷取內容型別（`shared/browser/element-grab/browser-grab-types.ts`）：頁面資訊（淨化後網址、標題、viewport、捲動、DPR、時間）；目標元素（tagName、selector、elementPath、fullPath、cssClasses、附近元素、選取文字、`reactComponents`、`sourceFile`、textSnippet、htmlSnippet、attributes、無障礙資訊、viewport 與頁面座標矩形）；computed styles 只取 16 個屬性的子集（display、position、尺寸、margin、padding、color、背景、border、字型、行高、z-index 等），不是全部。
- selector 產生避開雜湊 class（`css-xxxx`、看起來像雜湊的字串），過濾含密鑰樣態的 id／class（`containsSecret`），必要時加 `nth-of-type`，並驗證唯一性。
- React 資訊：沿 `__reactFiber$` 向上最多 35 層找元件名與 `_debugSource` 類來源檔案。這是 dev build 才有的資料。
- 組 prompt：`shared/browser/annotations/browser-annotation-output.ts`，每個標註一段文字（頁面路徑、元素標籤如 `button "Save"`、React 元件名、使用者備註），文字行內化並截長（上限 2048 字）；預設是每筆標註的短摘要，勾選「Include page details」才附完整頁面細節。
- 標註托盤：可累積多筆備註、編輯、貼圖，未送出的文字備註重開 App 還在；送出後移除已送的；桌面 agent 可用 `orca tab annotations` 先讀。
- 畫在截圖上：`renderer/src/components/browser-pane/annotate/`（`MarkupOverlay.tsx`、`drawing/`、`markup-tools/`、`capture/`）。我只確認了目錄結構，沒有逐檔讀繪圖實作。
- 快速鍵 A（標註）、G（抓元素）、D（畫圖），Esc 結束。

### 2.5 Profile 與登入狀態（只寫機制）

- 每個 profile 是獨立的 Electron session partition（cookie、localStorage、cache 分開）。profile 有範圍（scope：isolated 等）、可指定為預設、可綁到專案設定。
- UA：app 全域的選擇，Native（預設，保留 Electron 身分去掉 orca 標記）或 Cleaned（去掉 Electron 標記）；少數站台有硬編碼例外（`identity/browser-site-user-agent.ts`）。
- cookie 匯入：讀來源瀏覽器的 SQLite cookie 檔，Chromium 系（Chrome、Edge、Arc、Brave、Vivaldi、Comet 等，`cookies/sources/browser-cookie-source-profiles.ts` 列出各自在鑰匙圈裡的「Safe Storage」項目名稱）用該瀏覽器存在作業系統鑰匙圈的對稱金鑰，以 `aes-128-cbc` 解密 cookie 值（`cookies/chromium/scan-source-rows.ts`、`cookies/sources/chromium-encryption-key-contract.ts`）；Linux 走 D-Bus／KWallet 取金鑰。另有 Firefox、Safari 的匯入器，以及從檔案匯入。匯入只覆蓋匯入範圍內的網域；部分綁裝置的 Google cookie 刻意排除。匯入的是同一個伺服器端 session，所以在來源瀏覽器登出可能讓 orca 內的 session 一起失效（文件有明說）。
- passkey：Windows 用 Windows Hello；macOS 與 Linux 的系統 passkey（Touch ID、iCloud 鑰匙圈）在內建瀏覽器**不可用**，只有外接 USB FIDO 金鑰可用，遇到會顯示橫幅讓使用者改走別的登入方式。
- 密碼管理：預設關閉，每個 profile 一個保險庫；索引（網站與帳號）封成一包，每個密碼與備註各自封存，封存透過宿主的 SecretStore（作業系統安全儲存，`shared/secure-storage/secret-store`）；安全儲存不可用時保險庫就不可用。支援從 Chrome 等與 CSV 匯入。串流的 paired-server 頁面沒有保險庫。
- 擴充功能：Settings → Experimental 開啟後重啟生效，Web Store 內 Add to Orca；SSH、This device 等模式有各自的限制（文件逐條列出）。

### 2.6 讓 agent 操作瀏覽器

`docs/site/content/docs/cli/reference.mdx` 的「Built-in browser」一節：

- 指令：`orca goto|snapshot|click|fill|wait|screenshot|full-screenshot|pdf|console|network|capture start`、`orca tab list|create|switch|profile …|annotations`、`orca set device`，以及 `orca exec --command "<agent-browser command>"` 兜底。
- 工作方式：snapshot → act → snapshot。snapshot 產生 `@e3` 這類元素參考，頁面變了就要重新 snapshot；`--interactive`、`--delta`、`--selector`、`--depth` 縮小輸出；`--expect-url` 是動作前的網址前置條件。
- 底層：`main/browser/agent-browser/` 把 agent-browser 這個 npm 套件的原生執行檔當 helper 行程，每個頁面一個具名 session，橋接層（`agent-browser-bridge.ts` 的 `enqueueTargetedCommand`）把指令排進佇列送給它；另一條是 orca 自己的 CDP（`main/browser/cdp/`，經 Electron debugger 對 guest 送命令，輸入、截圖、PDF 都是自己做的）。兩條並存：helper 負責 agent 慣用的 snapshot／ref 語意，CDP 負責截圖與輸入。
- 隔離：指令預設作用在「呼叫者所屬 workspace」的瀏覽器，也可用 `--worktree`、`--page` 指定；橋接有每頁佇列與頁面讀取通道（`command-queue/`）；agent 呼叫者的 cookie 存取與剪貼簿讀取在團隊政策與遠端驅動時受限（`browser-team-policy.ts`、`deniesRemoteDrivenClipboardRead`）。agent 操作時頁面上顯示 agent 游標與活動徽章。
- skill：`skills/orca-cli/SKILL.md` 教 agent 使用上述流程。

### 2.7 畫面串到手機

`runtime/browser/screencast/`（約 4900 行）與 `cdp/screencast/`：CDP screencast 取框，JPEG／PNG，每個訂閱者有幀預算、ack 流量控制（`frameAck`）、二進位控制通道（`binaryControl`：Ack 與 UpdateViewport）、幀去重與節奏器；viewer 可選擇接收游標、頁面 prompt、檔案選擇器、右鍵選單、agent 游標、下載、列印、剪貼簿寫入等事件。手機端 `mobile/src/browser/` 有 Web／Mobile 切換（Mobile 會要求桌面把頁面改成手機尺寸）、觸控轉指標事件、慣性滑動、滾輪批次、即時打字。

### 2.8 安全

- 內嵌方式是 `<webview>`（guest 的 `getType() === 'webview'`），由主視窗 `will-attach-webview` 把關：partition 必須在註冊表內，plugin 與瀏覽器 guest 分流，瀏覽器 hub 尚未載入就一律 `preventDefault`（`main/window/security/main-window-webview-security.ts`）。
- 隔離：每 profile 一個 partition；檔案協定另有守衛（`sessions/partition-policies/browser-session-file-protocol-guard.ts`：擋本機 HTML 預覽用 fetch／XHR 讀 `file://`）；剪貼簿讀取與 File System Access 在遠端驅動的頁面關閉；WebRTC 外洩有專門政策（`network/egress/`）。
- 本機位址：使用者導覽到 localhost 與私網是正常用途（位址列特別優化）；網路路由層另外處理「遠端頁面要求 0.0.0.0／[::]」會被導到該遠端主機自己的開發伺服器（`sessions/requests/browser-session-request-gate.ts`）。
- 權限：`site-settings/permissions/` 有逐站台記憶與提示，部分權限自動允許。
- 允許的協定：位址列處理 http(s)、`file://`、空白頁；其餘走搜尋或拒絕。我沒有完整列舉 allowlist。

### 2.9 port forwarding（對 Purdex 最有參考價值）

兩個層次，不要混在一起：

1. **瀏覽器流量走遠端主機**：`network/` 把頁面的 http／WebSocket／DNS 經 SOCKS 伺服器（`tunnels/remote-browser-socks-server.ts`）與 tunnel 協定（frame、心跳、連線額度、記憶體預算）送到遠端主機再出去，所以頁面看到的 `localhost:3000` 就是遠端主機的 3000。路由實作有 SSH、WSL、paired runtime 三種。這是「頁面在本機渲染、網路在遠端」的 client-hosted 模式。
2. **Ports 分頁**：右側欄偵測遠端主機上正在監聽的 port，一鍵轉發到本機，可手動新增、儲存、特權 port 自動重映射（80 → 10080）（`docs/site/content/docs/ssh.mdx` 的 Port forwarding 一節；CLI 在 `src/cli/workspace-ports/`）。

## 3. orca 的介面面

- 瀏覽器是 worktree 內的一種 pane／分頁：頂列有位址列（含歷史、模糊補全、搜尋）、導覽按鈕、重新整理（長按有 Hard Reload）、Annotate 與其箭頭選單（Grab page element、Draw on screenshot）、`⋯` 選單（縮放、Fit to Width、視窗大小、profile、擴充功能、DevTools）。分頁列上有靜音圖示。
- 下載架在工具列下方，活動中或剛完成時才出現。
- 標註托盤浮在頁面上；浮動調色盤切換工具。游標變成選取器，懸停高亮。
- agent 操作時頁面上有 agent 游標與活動徽章，聊天裡的瀏覽器連結可跳到該頁。
- 元件路徑：`renderer/src/components/browser-pane/` 下 `navigate/`、`new-tab/`、`history/`、`annotate/`、`devtools-dock/`、`agent-cursor/`、`page-prompts/`、`passwords/`、`import/`、`remote-host-control/`、`stream-remote/`、`workspace-doc/`、`extension-side-panel/`。
- 手機：`mobile/src/browser/MobileBrowserPane.tsx` 與 `pane-view/`、`page-interaction/`。

## 4. orca 的程式面

- 分層：renderer 的 `<webview>`（guest）→ 主行程 `guest-lifecycle` 管生命週期與政策 → `routing` 管授權 → `cdp` 與 `agent-browser` 提供操作 → `runtime/browser` 把這些包成 RPC 命令（桌面 UI、CLI、手機、headless serve 共用）→ `src/cli/browser` 是 CLI 端。`shared/browser` 放跨行程型別與純函式（網址正規化、annotation 輸出、screencast 協定）。
- 行程邊界：guest 是獨立渲染行程；注入腳本在 guest 內；操作經 Electron debugger（CDP）與 agent-browser helper 行程。
- 關鍵協定：tunnel frame 協定（`shared/browser/network/tunnels/browser-network-tunnel-protocol`）、screencast 二進位控制（`shared/browser/screencast/browser-screencast-protocol`）、grab 執行協定（`shared/browser/element-grab/grab-execution-protocol.ts`）。
- 第三方：`agent-browser@0.45.0`、Electron 內建 debugger、系統鑰匙圈。
- 測試：browser 相關 224 個測試檔，其中不少是用假 Electron 物件；專案的 `config/reliability-gates.jsonc` 顯示曾大量「刪減過度 mock 的測試」，且多處註明「沒有真實瀏覽器 e2e」。換句話說測試量大，但真機行為（原生渲染、輸入）的覆蓋有限，這是程式內自己承認的。
- 耦合度：幾乎每個檔案都 import `shared/` 與 orca 的 runtime 型別、RPC caller 身分、partition 註冊表。可獨立搬的只有：`browser-url.ts` 的網址正規化、`browser-annotation-output.ts` 的輸出格式、`grab-guest-*.ts` 注入腳本與型別（依賴 `shared/browser/element-grab` 的少數檔）。

## 5. Purdex 現況

### 功能逐項

| 項目 | 狀態 | 證據 |
|---|---|---|
| 嵌入方式 | `WebContentsView`，`contextIsolation: true`、`sandbox: true`，掛在主視窗 `contentView` 上；SPA 用 ResizeObserver 回報 bounds | `electron/browser-view-manager.ts` |
| 位址列、上下頁、重新整理、停止、列印 | 有 | `spa/src/components/BrowserToolbar.tsx`、`electron/browser-view-ipc.ts` |
| 協定限制 | 只允許 http／https（導覽與 will-navigate 都擋） | `isAllowedUrl` |
| 新分頁 | 輸入網址，沒有 `://` 就補 `https://`；URL 歷史下拉被 `SHOW_URL_HISTORY_DROPDOWN = false` 關掉但邏輯保留；歷史 store 上限 100 筆 | `spa/src/components/BrowserNewTabSection.tsx`、`spa/src/stores/useBrowserHistoryStore.ts` |
| 連結開進瀏覽器 | 終端機連結點擊開 app 內瀏覽器分頁，Shift 點擊開系統瀏覽器；頁內 `target=_blank` 與 Shift 點擊由 preload 轉成 IPC，開成新分頁或系統瀏覽器 | `spa/src/lib/terminal-link/openers/url.ts`、`electron/browser-view-preload.ts`、`spa/src/lib/open-browser-tab.ts` |
| 迷你視窗 | 彈出成獨立 BrowserWindow，可「移回分頁」 | `electron/mini-browser-window.ts` |
| 資源管理 | 切走時移到螢幕外並降 throttle；背景 5 分鐘後丟棄（只存網址快照）；最多 3 個背景；總記憶體超過 512 MB 丟最舊的背景頁；提供 metrics | `browser-view-manager.ts` |
| 快速鍵 | go-back、go-forward、reload、focus-url、print | `spa/src/lib/browser-shortcuts.ts` |
| 設定頁的瀏覽器區段 | 沒找到專屬區段（只在模組開關等處出現） | 沒讀到 |
| 與 daemon 的關係 | daemon 端（Go）沒有任何瀏覽器控制介面；`rg` internal 只在 agent 事件、watch、wwd 等處提到 browser 字樣，與 pane 無關 | `internal/` |

### 讀程式碼看得出的問題

1. **沒有 partition**：`new WebContentsView({ webPreferences })` 沒有 `partition`，用的是預設 session，與 App 自己的 renderer 共用 session（Electron 的行為；我沒有執行驗證）。意思是所有瀏覽器 pane 共用 cookie 與儲存，也和 App 本身同一個儲存空間，沒有 per-pane 或 per-host 隔離。
2. **沒看到權限處理**：整個 `electron/` 沒有 `setPermissionRequestHandler`、`will-download`、憑證錯誤處理。Electron 在沒設 handler 時對權限請求的預設是允許，因此頁面要攝影機、通知等不會有提示（依 Electron 文件推斷，未實測）。下載沒有任何 UI。
3. **彈窗全被吞掉**：`setWindowOpenHandler(() => ({ action: 'deny' }))`。`target=_blank` 靠 preload 轉成 IPC 才有反應；腳本呼叫 `window.open()`（OAuth 彈窗、部分網站的「開新視窗」按鈕）完全沒反應。
4. **`handleOpenExternal` 用 `window.open(currentUrl, '_blank')`**（`BrowserPane.tsx`）：這是 SPA 端呼叫，要靠主視窗的 open handler 才會開系統瀏覽器；`electron/browser-view-ipc.ts` 另有 `shell:open-external` IPC 卻沒被這處使用。我沒有核對主視窗的 handler，所以只標「路徑不一致，需確認」。
5. **設定覆寫的註解沒有落地**：`DEFAULTS` 旁註「can be overridden via IPC from SPA settings」，但 `browser-view-ipc.ts` 沒有對應 handler，閒置時間、記憶體上限、背景數量實際上寫死。
6. **`activate()` 裡有死程式碼**：「Restore from snapshot」分支取到快照後直接 return，什麼都沒做；實際的還原是靠再次 `open()` 讀快照網址。
7. **快照只在記憶體**：丟棄後重啟 App 會回到分頁記錄的初始網址，不是最後瀏覽的網址（分頁 store 是否另存目前網址，我沒有核對）。
8. **無頁內搜尋、縮放、DevTools、靜音、錯誤頁**：載入失敗時沒有自訂錯誤頁（沒看到 `did-fail-load` 處理）。
9. **只有網址正規化的最低限度**：新分頁輸入 `localhost:3000` 會被補成 `https://localhost:3000`，開發站幾乎都是 http，會直接連線失敗；`://` 判斷也讓 `localhost:3000` 這種輸入不被當網址。

## 6. 落差對照表

| 項目 | orca | Purdex | 落差 |
|---|---|---|---|
| 嵌入 | `<webview>`＋`will-attach-webview` 把關 | `WebContentsView`，無 partition | 方式不同；Purdex 的做法在 Electron 官方方向上較新，缺的是隔離，不是嵌入方式本身 |
| 隔離 | per-profile partition | 共用預設 session | 大：至少要 per-host 或 per-pane partition |
| 分頁範圍 | per-worktree | 跟 Purdex 的分頁／workspace 模型走 | 概念不同，不必照搬 |
| 位址列 | 歷史、模糊、搜尋、本機位址智慧判斷 | 純網址，補 https | 中：本機位址預設 http 是最痛的 |
| 頁內搜尋、縮放、靜音 | 有 | 無 | S 級可補（`webContents.findInPage`、`setZoomFactor`、`setAudioMuted`） |
| DevTools | dock／彈出 | 無 | S：先做彈出（`openDevTools({mode:'detach'})`） |
| 下載 | 下載架 | 無 | M |
| 權限提示 | 逐站記憶＋提示 | 預設行為，無提示 | M，且有安全意義 |
| 彈窗 | Chrome 式路由 | 全部拒絕，靠 preload 補 `_blank` | S～M |
| 錯誤頁、憑證 | 有 | 無 | S |
| Design Mode | 有，完整 | 無 | 見第 7、8 節 |
| agent 操作 | CLI＋CDP＋helper | 無 | L，見第 7 節 |
| 串到手機 | screencast | 無（iOS 瀏覽器端不確定，原始碼不在這台） | 不建議做 |
| 遠端主機網路 | SOCKS＋tunnel；Ports 分頁 | 無；靠使用者自己用 Tailnet 位址 | 見第 7 節 |
| profile／cookie 匯入／密碼／擴充／passkey | 有 | 無 | 刻意不做 |
| 成熟度 | 完整（程式量、測試、文件齊） | 最小可用版 | |

## 7. 移植路徑

### 7.1 成熟度判斷（orca 每一塊）

| 塊 | 判斷 | 依據 |
|---|---|---|
| 基本瀏覽、彈窗、prompt、下載 | 完整 | 子目錄多、測試多、文件逐項列出邊界情況 |
| DevTools dock | 完整但取巧 | 因 `<webview>` 限制改用蓋在上面的 `WebContentsView`，程式有針對頁面崩潰與 bounds 競態的處理 |
| Design Mode／元素擷取 | 完整 | 58 檔、20 個測試、含 redaction、多元素標註、托盤、重開還原 |
| 標註畫圖 | 可用（未逐檔讀） | 只確認目錄結構 |
| profile、cookie 匯入 | 完整但範圍大 | 112 檔、19 個測試、多來源 |
| 密碼管理 | 可用 | 20 檔，預設關閉，有 CSV／Chromium 匯入，單元測試為主 |
| 擴充功能 | 實驗性（文件與設定都標示） | 224 檔、體量最大、需重啟、各模式限制多 |
| agent 操作 | 完整 | 指令齊、有佇列、有隔離、有 skill；底層依賴第三方 helper |
| 手機 screencast | 完整 | 約 4900 行，流量控制成熟 |
| 網路路由 | 完整但專用 | 針對 orca 自己的 SSH／WSL／paired 架構 |

### 7.2 三條路

**(A) 直接搬 orca 程式碼（MIT，帶出處）**

- 搬得動的最小單位：`browser-url.ts` 一類的網址正規化純函式、`browser-annotation-output.ts`、`grab-guest-*.ts` 注入腳本加 `browser-grab-types.ts`。其餘（guest-lifecycle、routing、runtime、cdp）依賴 orca 的 partition 註冊、RPC caller 身分、workspace 概念，等於整個搬。
- 要動：`electron/`（注入腳本與 IPC）、SPA（托盤與送出）。daemon 不用動。新增相依：無（agent-browser 不搬）。
- 工作量：只搬元素擷取這一塊是 M；搬整個瀏覽器是 XL 且不建議。
- 風險：把 orca 的 `<webview>` 假設帶進 Purdex 的 `WebContentsView`；注入腳本以字串形式拼接，維護成本高；授權註記。

**(B) 照做法在 Purdex 架構內重寫（建議）**

- 動：`electron/browser-view-manager.ts`、`browser-view-ipc.ts`、`browser-view-preload.ts`、`preload.ts`；SPA 的 `BrowserPane`、`BrowserToolbar`、新增標註托盤；元素擷取要把結果送進 agent 輸入框（既有的輸入附件機制，見 `spa/src/components/deck/SessionInput.attach.test.tsx` 可推知有附件概念，我沒有深讀）。daemon 只在第 4 期才需要動。iOS 不動。
- 新增相依：無（用 Electron 內建 API；注入腳本自寫，可參考 orca 的 selector 與 redaction 規則）。
- 工作量：第 1 期 M、第 2 期 M、第 3 期 M、第 4 期 L。
- 風險：把基本瀏覽的洞補完會碰到安全預設（權限、session），需要使用者決定行為；元素擷取的注入腳本要處理 iframe、shadow DOM（orca 有 `browser-composed-tree-script.ts` 與 `browser-picker-frame-dom.ts` 專門處理，Purdex 最小版可以先不支援）。

**(C) 不做或只做一小部分**

- 只做第 1 期的安全與隔離修補（partition、權限預設拒絕、下載、本機位址預設 http），其餘維持現狀，用 `playwright cli` 與外部瀏覽器。工作量 S～M。風險：開發站與標註的痛點沒解。

### 7.3 要不要讓遠端 agent 操作 Mac 上的瀏覽器 pane

**事實**

- agent 在遠端主機（或本機）的 tmux 裡跑；瀏覽器 pane 的 `WebContentsView` 在使用者 Mac 的 Electron 主行程。兩邊之間今天**沒有反向呼叫的路**：daemon 沒有任何瀏覽器指令；`pdx` CLI 與 daemon 的方向是 SPA／CLI 呼叫 daemon，而不是 daemon 呼叫 Electron。要做就得新建一條：agent → `pdx browser …`（CLI）→ daemon → 經 SPA 與 daemon 之間既有的連線（SPA 主動連 daemon）推到對應的 SPA 實例 → Electron IPC → 主行程對 `WebContentsView` 操作。也就是 daemon 必須能「指名某個 Mac 上的某個 pane」，並處理 Mac 不在線、多個視窗、多個 App 連同一台 daemon 的路由。
- orca 的做法是這條路徑全在同一個 runtime 內（CLI 呼叫本機或配對的 runtime，runtime 持有頁面），所以不必跨機器反向呼叫；它的「client-hosted」模式為了讓頁面在使用者機器渲染，才需要上面那些 tunnel 與檔案中繼，量體是萬行級。
- 使用者現在的做法：各主機上用 `playwright cli` 開無畫面瀏覽器，agent 自己看得到、操作得動、不依賴使用者的 Mac 是否在線，且多 agent 以 session 名隔離。

**判斷**

- 值得做的場景只有一種：agent 需要操作**使用者正在看的那一頁**（例如已登入的狀態，或使用者指著畫面說「這個」）。這個場景用 Design Mode 的「把元素選出來送給 agent」即可涵蓋 80%，不需要 agent 反向操作。
- 另一種「讓使用者看到 agent 在做什麼」的需求，用 `playwright cli` 加截圖或 screencast 串到 pane 才是更直接的路，但那是另一個功能，不在本文範圍。
- 因此建議：第 4 期（反向操作 pane）**不排進近期**，等第 3 期用過、確定有需求再評估；真要做，先做唯讀（取目前 URL、截圖、DOM 摘要），再做互動。

### 7.4 開發站連線（遠端主機的 localhost 或 Tailnet 位址）

- 現況：終端機輸出裡的 `http://localhost:3000` 是**遠端主機的** localhost，點下去在使用者 Mac 的瀏覽器 pane 開，會連到 Mac 自己的 3000，連不到或連到別的東西。Tailnet 位址（`100.64.x.x:port`、`*.mlab.day`）可以直接連。
- orca 的兩層做法（第 2.9 節）對應 Purdex：
  1. **最小版（建議第 2 期）**：在連結開啟時，若網址的主機是 `localhost`／`127.x`／`0.0.0.0`，且該連結來自主機 H 的終端機，就**改寫成 H 的 Tailnet 位址**（daemon 已知每台主機的位址）。前提是開發站有綁到非 loopback 的位址；只綁 127.0.0.1 的站連不到，這時要提示使用者。此法不新增任何通道，工作量 S～M。
  2. **進階版**：daemon 提供 port 轉發（Mac 上開本機 port，經 Tailnet 轉到遠端 loopback），類似 orca 的 Ports 分頁。需要新的 daemon 端點與 Electron 或 SPA 的監聽，M～L。orca 的 SOCKS 全流量代理做法（讓頁面看到的就是遠端網路）對 Purdex 太重，不建議。
- 不論哪種，位址列對 `localhost:3000` 要預設 http（第 5 節問題 9）。

### 7.5 Design Mode 對 Purdex 的價值與最小可行版本

- 價值：使用者最常見的需求是「把畫面上的問題指給 agent」。目前只能自己截圖或描述。擷取元素能讓 agent 直接拿到 selector、文字、樣式、（dev build 的）React 元件與檔案，是整個瀏覽器功能裡對 agent 協作最有槓桿的一塊，而且**不需要**反向操作通道：資料從 Mac 的 pane 流向既有的輸入附件即可，agent 是被動接收。
- 最小可行版本（M）：
  1. 工具列一個「選取」切換；開啟後對頁面注入腳本，懸停高亮、點擊擷取。
  2. 擷取內容只含：淨化後網址與標題、selector、htmlSnippet（截長）、文字、16 個 computed style、無障礙名稱、矩形、React 元件名與來源檔案（有就附）、裁切截圖（`capturePage`）。
  3. 送出：組成一段文字加一張圖，放進作用中對話的輸入框附件，由使用者補一句話再送。不做多筆標註托盤、不做畫圖。
  4. 隱私：沿用 orca 的 redaction 想法（濾掉看起來像密鑰的 id、class，password 欄位內容不擷取，網址的查詢字串淨化）。
- 之後再加：多筆標註、畫在截圖上、iframe 與 shadow DOM。

## 8. 介面建議

- 瀏覽器 pane 工具列沿用現有結構（上一頁、下一頁、重新整理、位址列、更多選單，見 `BrowserToolbar.tsx`、`BrowserToolbarMenu.tsx`），新增的東西放進既有的更多選單，不另開面板：頁內搜尋（Cmd-F）、縮放、靜音、DevTools、下載。能用位置與圖示交代的就不加說明文字。
- 「選取元素」是工具列上一個單獨的切換按鈕（圖示即可，開啟時按鈕呈按下狀態、游標變選取器，Esc 離開）；選取後直接把附件放進目前對話的輸入框，不彈出另一個確認視窗。
- 下載：先用最小的方式，下載完成時用既有的通知機制提示並可在 Finder 顯示，不做常駐下載架。
- 權限提示：頁面請求權限時在 pane 頂部出現一列內嵌提示（允許／拒絕），不用系統對話框；預設拒絕，記憶逐站台。
- 本機位址連結改寫成 Tailnet 位址時，位址列直接顯示改寫後的網址，不另加標籤；只在無法連線時顯示一行失敗原因（錯誤頁）。
- 錯誤頁：載入失敗時 pane 內顯示一個簡單頁（錯誤碼、網址、重試），取代空白。

## 9. 風險與未決問題

需要使用者決定：

1. **瀏覽器 pane 要不要有獨立的儲存空間？** 現在與 App 共用預設 session。建議：每台主機一個 partition（同一台主機的開發站共享登入，不同主機互不干擾），且與 App 本身分開。代價是既有登入會被清掉一次。
2. **權限預設值**：建議預設拒絕，使用者在提示列允許後逐站台記憶。現在是（推斷）預設允許。
3. **本機位址連結怎麼處理**：建議第 2 期的改寫成 Tailnet 位址；要不要同時做真正的 port 轉發（orca 式）？建議先不做，等使用者碰到「站只綁 127.0.0.1」的實際案例再做。
4. **Design Mode 的資料要不要附 React 元件與檔案路徑？** 這能讓 agent 少找一輪，但會把頁面內的來源路徑送進對話。建議附，且只在 dev build 有資料時才附。
5. **要不要做遠端 agent 操作 Mac 上 pane？** 建議現在不做（理由見 7.3）。

不該做的功能與理由：

- **密碼管理**：要自建保險庫、處理重新驗證、匯入與備份，安全面大；使用者已有系統鑰匙圈與瀏覽器自己的管理器；orca 的版本也要靠作業系統安全儲存，安全儲存不可用就整個停用。Purdex 的瀏覽器 pane 是看開發站與連結的工具，不是日常瀏覽器。
- **擴充功能**：orca 自己標為實驗性，224 個檔，涵蓋 manifest、權限、native messaging、declarativeNetRequest，且 Electron 對擴充 API 支援不全；維護成本與風險遠超過價值。
- **cookie 匯入**：要讀其他瀏覽器的 cookie 檔並用鑰匙圈金鑰解密，等於授權一個 App 取得使用者所有網站的登入，且匯入的是同一個伺服器端 session，使用者在 Chrome 登出會連帶失效；對「看開發站」幾乎沒有價值。若真需要登入狀態，讓使用者直接在 pane 內登入一次即可（有 partition 後會保留）。
- **passkey**：orca 自己在 macOS 都做不到系統 passkey，只能轉去其他登入方式。
- **手機 screencast**：iOS App 的瀏覽器端原始碼不在這台，且 orca 的版本是約 4900 行加完整的流量控制；沒有明確需求前不做。

我沒查到或不確定：

- 設定頁有沒有專屬的瀏覽器區段（沒找到）。
- 主視窗對 `window.open` 的處理（第 5 節問題 4）。
- orca 標註「畫在截圖上」的繪圖實作細節。
- orca 的修補頻率（淺複製沒有歷史）。
- 預設 session 與權限預設行為是依 Electron 文件推斷，未實測。
- iOS 端是否已有任何瀏覽器功能。

## 10. 證據索引

### orca（根目錄 `/private/tmp/claude-501/s/327911659175/scratchpad/orca-src/`）

- `docs/site/content/docs/browser/overview.mdx`、`design-mode.mdx`、`profiles.mdx`：功能宣稱與邊界。
- `docs/site/content/docs/cli/reference.mdx`（Built-in browser 一節，約 347–392 行）：agent 指令。
- `docs/site/content/docs/ssh.mdx`（Port forwarding 一節）、`mobile.mdx`（Browser view on mobile）。
- `skills/orca-cli/SKILL.md`：給 agent 的操作說明。
- `src/main/window/security/main-window-webview-security.ts`：`will-attach-webview` 把關。
- `src/main/browser/routing/guest-authority/browser-route-guest-guard.ts`、`browser-route-guest-popup-window-options.ts`：guest 驗證與彈窗視窗的 webPreferences。
- `src/main/browser/guest-lifecycle/devtools/browser-guest-devtools-dock.ts`：DevTools dock。
- `src/main/browser/element-grab/grab-guest-*.ts`、`shared/browser/element-grab/browser-grab-types.ts`、`shared/browser/annotations/browser-annotation-output.ts`：元素擷取與 prompt 組成。
- `src/renderer/src/components/browser-pane/annotate/`：標註與畫圖介面。
- `src/main/browser/cookies/sources/browser-cookie-source-profiles.ts`、`cookies/chromium/scan-source-rows.ts`、`chromium-encryption-key-contract.ts`：cookie 匯入機制。
- `src/main/browser-passwords/browser-password-vault-file.ts`：保險庫格式。
- `src/main/browser/agent-browser/agent-browser-bridge.ts`、`helper-process/agent-browser-binary.ts`、`package.json`（agent-browser 0.45.0）：agent 橋接。
- `src/main/browser/cdp/`：CDP 操作；`cdp/screencast/` 與 `src/main/runtime/browser/screencast/browser-screencast-contracts.ts`、`browser-screencast-binary-control.ts`：screencast。
- `mobile/src/browser/`：手機端。
- `src/main/browser/network/tunnels/remote-browser-socks-server.ts`、`execution-routes/ssh-browser-network-route-base.ts`、`sessions/requests/browser-session-request-gate.ts`：網路路由與 0.0.0.0 處理。
- `src/main/browser/sessions/partition-policies/browser-session-file-protocol-guard.ts`、`site-settings/permissions/browser-session-permission-handlers.ts`：file 協定守衛與權限。
- `src/shared/browser/navigation/browser-url.ts`：位址列與本機位址判斷。
- `config/reliability-gates.jsonc`：自述的測試覆蓋限制。

### Purdex（根目錄 `/Users/wake/Workspace/wake/purdex/`）

- `electron/browser-view-manager.ts`：`WebContentsView` 管理、閒置回收、記憶體限制、`isAllowedUrl`。
- `electron/browser-view-ipc.ts`：IPC 與 `shell:open-external`、link-click。
- `electron/browser-view-preload.ts`：頁內連結攔截。
- `electron/mini-browser-window.ts`：迷你視窗與移回分頁。
- `spa/src/components/BrowserPane.tsx`、`BrowserToolbar.tsx`、`BrowserToolbarMenu.tsx`、`BrowserNewTabSection.tsx`：介面。
- `spa/src/stores/useBrowserHistoryStore.ts`：URL 歷史。
- `spa/src/lib/open-browser-tab.ts`、`spa/src/lib/terminal-link/openers/url.ts`、`spa/src/lib/browser-shortcuts.ts`、`spa/src/lib/browser-cleanup.ts`：連結開啟、快速鍵、清理。
