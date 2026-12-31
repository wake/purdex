# 瀏覽器 pane 第二期：開發站連線 — 規格

- 日期：2026-12-30；程式基準：main@`69e2f395c`
- 來源：`docs/research/2026-12-21-orca-study/28-built-in-browser.md` §2.9、§7.4；第一期規格 `docs/specs/2026-12-30-browser-gaps-spec.md` §3.1、§4
- 做法：在 Purdex 的架構內重寫，不搬 orca 的程式碼

名詞：
- **H**：跑開發站的那台主機。**Mac**：跑 App 的這台。
- **loopback 網址**：主機名是 `localhost`、`*.localhost`、`127.0.0.1` 或 `[::1]` 的 http 網址。
- **主機 pane**：content 帶 `hostId` 的瀏覽器 pane。**一般 pane**：沒有 `hostId` 的，也就是第一期的樣子。
- `https` 的 loopback 網址也照 §3.2 帶 `hostId`，但只會看到 §3.7 的說明，不會連線；否則它會變成一般 pane 而連到 Mac。

## 1. 結論

在 H 的終端機或對話裡點 `http://localhost:3000`，開出來的 pane 網址列就是 `http://localhost:3000/`，連的是 H 的 3000。頁面不知道自己被轉送，所以 HMR、cookie、service worker、登入導回都照本機開發時的樣子運作。

做法：主機 pane 用 H 專屬的儲存空間；只有 loopback 流量經 App 的本機代理送到 H 的 daemon，由 daemon 接到自己的 loopback。其他網址照舊由 Mac 直連。

## 2. 現況

### 2.1 程式

- pane 不知道主機：content 只有 `{ kind: 'browser'; url }`（`spa/src/types/tab.ts:132`）。
- 終端機連結拿得到主機，但開啟時丟掉（`lib/terminal-link/openers/url.ts:12`）。對話裡的連結沒有把主機傳到 `components/room/RoomProse.tsx:28`。
- daemon 沒有可沿用的轉發。terminal 的 WebSocket 會攔截 resize 訊息，wwd 是一問一答的 HTTP，peer 訊息是有大小上限的 JSON，都不能雙向傳任意位元組。
- `hostFetch` 只打 daemon 自己的 API。
- Electron main 已經拿得到每台主機的位址與權杖：SPA 交給 presence（`hooks/usePresenceHostsHandover.ts` → `electron/presence/ipc.ts`），只放在記憶體。

### 2.2 直接開 Tailnet 位址

| H 上的服務 | 從 Mac 開 `http://100.64.x.x:3000` |
|---|---|
| 只綁 `127.0.0.1` | 連不到（實測 `ECONNREFUSED`） |
| 綁 `0.0.0.0` | 連得到，現在就能用，不必改程式 |

vite 預設只綁 `localhost`，所以第一列才是常態。

### 2.3 實驗（Electron 41.0.4，隱藏視窗、假伺服器）

腳本與 log 在 `~/.local/share/purdex-lead/browser-gaps/p5-probe/`。

| 問題 | 結果 |
|---|---|
| localhost 能不能走代理 | 能。設定要用 `fixed_servers` 加 `proxyBypassRules: '*;<-loopback>'`，順序不能反。PAC 不行：Chromium 不把 localhost 交給它 |
| 非 loopback 網址 | 不經代理，照舊直連 |
| WebSocket、service worker | 可以。代理要認證時，main 得先用 `net.request({ session })` 預熱，否則這兩種收不到 `login` 事件而直接失敗 |
| `isSecureContext`、`location.origin` | 與本機開 `localhost` 相同 |
| 兩台主機同開 `localhost:3000` | 內容各自正確，cookie 與 localStorage 互不相見 |
| HTTP Upgrade 當原始通道 | 可以。50 個檔只用 5 條通道，10 MiB 與雙向 1 MiB 雜湊相符，一端關閉另一端跟著關 |
| 外部網站能不能碰 H 的 loopback | **不擋就能**：fetch、圖片、iframe、表單、WebSocket 全部送得到，Chromium 自己沒有擋 |
| §3.6 的擋法（與認證、通道一起跑） | 外部網站只剩主框架 GET 導向到得了 H。正常情境 63 項過 57 項；沒過的 6 項裡，2 項由下面表單那一列的後半條修正（還沒實測），4 項列在 §6 |

## 3. 行為

### 3.1 三種走法與建議

| | A. 改寫成 Tailnet 位址 | **B. 經 daemon 轉送（建議）** | C. 在 Mac 開對應的本機 port |
|---|---|---|---|
| 只綁 loopback 的站 | 不行 | 可以 | 可以 |
| 頁面的 origin | 變成 `100.64.x.x`，不是 secure context；寫死 `localhost` 的 API、HMR、登入導回會壞 | 不變 | port 被占用時會變 |
| 兩台主機同一個 port | 可以 | 可以 | 衝突 |
| Mac 上其他程式 | 不受影響 | 沒有代理的帳密就連不到 | 任何程式都連得到 |
| 代價 | 小 | 一條 daemon 路由、一個本機代理 | 與 B 差不多 |

建議直接做 B。A 只在使用者已經把服務綁到 `0.0.0.0` 時有用，而那種情況現在直接輸入 Tailnet 位址就行，不值得做成功能。

### 3.2 pane 是哪一台主機的

content 加一個選填欄位：`{ kind: 'browser'; url; hostId? }`。

**唯一的規則：開啟當下知道來源主機，而且網址是 loopback，才帶 `hostId`。** 其他網址一律是一般 pane，所以從 H 的終端機點 GitHub 連結，仍然用原本的登入狀態。`hostId` 在 pane 的一生中不變；不論 H 是遠端還是 Mac 自己，都走同一條路，不判斷「是不是本機」。

| 從哪裡開 | 主機 |
|---|---|
| 終端機、對話（deck、room、execution）裡的連結 | 該 pane 的主機 |
| 新分頁輸入 loopback 網址 | 使用者選，見 §3.3 |
| 主機 pane 裡的連結、`window.open` 開成新分頁 | 來源 pane 的主機，套用同一條規則 |
| 主機 pane 開出的彈出視窗 | 與來源同一個儲存空間 |
| 移到迷你視窗、從迷你視窗移回 | 原 pane 的主機，不重新判斷。頁面會重新載入、上一頁的紀錄不保留，與現在的迷你視窗相同 |
| 重開 App 還原 | content 裡存的那一台 |
| 其他裝置同步到這個分頁 | 同一台主機；`hostId` 照 `tmux-session` 的做法轉換身分（`lib/profile/host-identity.ts`） |

`http://0.0.0.0:3000` 是開發伺服器常印的網址，瀏覽器不該直接連它。有來源主機時改成 `http://localhost:3000` 再套規則；沒有來源主機時不動。

主機從 App 移除後，它的主機 pane 顯示「找不到這台主機」。**任何情況都不退回去連 Mac 的 localhost**，否則使用者會以為自己看的是 H。

### 3.3 網址列與新分頁

- 網址列照實顯示 `http://localhost:3000/`，不改寫。
- 主機 pane 的網址列左側顯示該主機既有的主機徽章（圖示、顏色、名稱）。一般 pane 不顯示任何東西。
- 主機 pane 的網址列輸入 loopback 網址，連的是同一台 H；輸入其他網址照常開，由 Mac 直連，仍在 H 的儲存空間裡，這樣開發站導去外部登入頁再導回來才會成功。
- 一般 pane 的網址列輸入 loopback 網址，連的是 Mac，與現在相同。
- 新分頁輸入 loopback 網址時，網址框下方列出「這台 Mac」與各主機，每列是主機徽章加網址（網址記錄的下拉目前是關著的，維持關著）。直接按 Enter 的預設見 §7。
- 「在系統瀏覽器開啟」：主機 pane 目前頁面是 loopback 時停用，因為系統瀏覽器會連到 Mac。

### 3.4 cookie 與登入狀態

- 主機 pane 的 partition 是 `persist:browser-host-<hostId 的 SHA-256 前 16 碼>`。用雜湊是因為 macOS 的檔案系統不分大小寫，兩個只差大小寫的 id 不能共用目錄。
- 一般 pane 維持 `persist:browser`，既有登入不受影響。
- 第一期的權限、下載與空間保護規則，對每個 partition 都要裝上。
- 同一台主機的不同 port 共用 cookie，這是瀏覽器本來的規則，與本機開發相同。
- 這就是第一期留下來的「每台主機一個儲存空間」：只給主機 pane 用，不是所有 pane 都分。

### 3.5 daemon 的通道

路由：`GET /api/loopback/{port}`，帶 `Connection: Upgrade`、`Upgrade: pdx-loopback`。成功回 101，之後雙向都是原始 TCP 位元組。能力名稱 `loopback.tunnel.v1`。

不用 WebSocket：兩端都是自己的程式，原始通道少一層框架，背壓由 TCP 處理，也不加套件。另一個好處是瀏覽器頁面送不出這種要求，一次性 ticket 也不適用（ticket 只認 WebSocket 握手）。

**誰可以要求連哪裡：**

| 問題 | 答案 | 理由 |
|---|---|---|
| 誰 | 只有管理權杖的 Bearer（`devices.IsAdmin`）。已配對裝置、peer 權杖、ticket 都拒絕（多半在外層就擋下） | 裝置本來就是預設拒絕，不加進允許清單。這一期沒有手機 |
| 目的地 | 只有 daemon 自己的 loopback。要求裡只有 port，沒有主機名欄位 | 沒有欄位就不可能被拿來當任意代理 |
| 位址 | 只撥字面位址：先 `127.0.0.1`，拒絕連線再試 `::1`。不解析任何名稱 | Node 的 `localhost` 可能只綁 `::1`；不經 DNS 與 hosts 檔，就不會被指到別處 |
| port | 1–65535，但不能是這個 daemon 行程監聽的任何 TCP port | 管理權杖本來就能開終端機，限制 port 擋不了什麼，只會擋到正常的站。擋自己的 port 是因為經 loopback 進來會繞過 IP 允許清單。查過：這個行程只有一個 TCP listener（`cmd/pdx/main.go:404`），pprof、nex、hook 都掛在它上面；其他是 unix socket，wwd 是另一個行程。所以比對的是「這個要求實際進來的 port」（`http.LocalAddrContextKey`），不是設定檔的值。另有一條守門測試：daemon 行程多出第二個 TCP listener 就紅，提醒把它也排除 |
| 誰發起 | App 的本機代理，頁面有要求時才開 | |
| 怎麼結束 | 任一端關閉就關另一端；daemon 停止時由模組的 `Stop` 全部關掉，之後進來的要求回 503（`http.Server.Shutdown` 不管 hijack 過的連線）；App 結束或斷線由 TCP keepalive 收掉 | |
| 閒置 | daemon 不設閒置逾時；本機代理的閒置 http 通道 30 秒收掉 | HMR 的 WebSocket 可以好幾個小時沒有資料，照時間收會讓它斷線 |
| 同時幾條 | 每個 daemon 128 條，超過回 503；連目的地逾時 5 秒 | 一個站約用 6 條，Chromium 對單一代理最多約 32 條 |

回應：101 接通；400 port 不合法；401 沒有有效的權杖；403 不是管理權杖或目的地是自己；426 沒有帶 Upgrade；502 目的地沒有服務；503 滿了或正在停止。

log 只記 port 與結果碼，每條通道最多一行；不記路徑、標頭與內容。

### 3.6 Mac 端的本機代理

- 每台用到的主機一個，只綁 `127.0.0.1` 的隨機 port。第一次開該主機的 pane 時啟動，App 結束時關閉並切斷所有連線；主機移除後，既有連線立刻切斷，另有 5 秒一次的檢查當保險；移除前發出、還沒完成的撥號一律作廢，就算同一個 hostId 已經加回來；新的連線立刻失敗。已知限制：主機沒有移除、只換位址或權杖時，既有的 WebSocket 不會切斷，新的連線用新設定。「移除」以主程序收到的名單為準：位址或權杖不合規則、超出名單上限而沒有交給主程序的主機，也算移除，會立刻切斷。
- **`setProxy` 只設在主機 pane 的 partition。** 預設 session（主視窗、迷你視窗的外殼）與 `persist:browser` 永遠不設，要有測試。
- 要求認證：每次啟動產生 32 bytes 的亂數密碼，只在記憶體。App 的 `login` 事件同時符合下列兩項才給帳密，任何一項不符就完全不處理（不呼叫 `preventDefault`），別人的認證要求照原本的方式走：
  - `isProxy` 是 true，host 是 `127.0.0.1`，port 是某台主機代理的 port；
  - 有 `webContents`，而且它的 session 就是那台主機的 partition。
- 不必防重複詢問：代理對錯的帳密回 403 而不是 407，所以不會無限重試（實測只問一次）。
- service worker 發的 `login` 沒有 `webContents`，核對不了 session，所以不處理；它靠預熱留在 session 裡的認證快取通過（已實測）。預熱的 `net.request` 用它自己的 `login` 事件給帳密，不經 App 的 handler。
- 順序固定為：啟動代理 → `setProxy` → 預熱 → 載入頁面。等待期間使用者改了網址就載入最新的那個；pane 關了就不載入。
- 預熱用保留主機名 `pdx-check.localhost`，由代理自己回應，不連 H。
- 每個要求都看 H 當下的位址與權杖，換了就不再用舊的閒置通道，不必重開 pane。權杖只放在 `Authorization` 標頭，不進網址、log、錯誤訊息、argv，也不交給頁面。
- http 通道重用。轉送前拿掉 `Proxy-Authorization` 與 `Proxy-Connection`。
- 不屬於 loopback 網址的目的地一律拒絕（例如 `169.254.x.x` 也會進到代理）。

**擋外部網站。** 主機 pane 可以瀏覽外部網站，那些網站不能藉此碰到 H 的 loopback 服務。所有 loopback 流量都經過代理，所以檢查只放在代理一處。`Origin`、`Referer`、`Sec-Fetch-*` 都由 Chromium 填寫，頁面偽造不了。

**預設拒絕**：下表是全部的放行條件，沒有列到的一律拒絕，由代理回 403。

| 要求 | 放行條件 |
|---|---|
| 主框架導向（`Sec-Fetch-Dest: document` 而且 `Sec-Fetch-Mode: navigate`），GET／HEAD | 一律放行，登入導回需要它 |
| 主框架導向，其他方法（表單 POST） | `Origin` 是 loopback，或 `Sec-Fetch-Site` 是 `same-origin`／`same-site`（頁面設了 `no-referrer` 時 `Origin` 會是 `null`） |
| 其他 http 要求（子資源、fetch、iframe、service worker） | `Origin` 與 `Referer` 沒有任何一個是外部的，而且至少有一個是 loopback，或 `Sec-Fetch-Site` 是 `same-origin`／`same-site`／`none` |
| WebSocket（CONNECT） | 通道第一段是 WebSocket 握手，而且 `Origin` 是 loopback |
| `Origin`、`Referer`、`Sec-Fetch-Site` 三個都沒有 | 拒絕（主框架導向也一樣） |
| `Host`、`Origin`、`Referer`、`Sec-Fetch-*` 有重複，或 `Host` 與目的地不同 | 拒絕 |
| 不是 CONNECT 卻帶 `Upgrade` | 拒絕 |
| 其他 CONNECT，包含 TLS | 拒絕 |

每一列都要有測試，把該列的條件改壞，測試要紅。

不放在 `webRequest`：實測它看不到 service worker 與 SharedWorker 發出的 WebSocket。

最後一列表示這一版不支援 `https://localhost`：代理看不到加密內容就無法判斷來源；而且這類站多半用自簽憑證，現在的瀏覽器 pane 本來就打不開。

### 3.7 連不上時

沿用第一期的錯誤畫面與「重試」，新增這些原因：

| 原因 | 顯示 |
|---|---|
| H 的那個 port 沒有服務 | 「{主機} 的 port {port} 沒有服務在執行」 |
| 連不到 H 的 daemon | 「連不到 {主機}」 |
| 權杖無效 | 「{主機} 需要重新配對」 |
| daemon 沒有這個能力 | 「請先更新 {主機} 的 Purdex」 |
| 主機已移除 | 「找不到這台主機」。主機還在清單、只是 main 還沒拿到它時，顯示「連不到 {主機}」 |
| `https` 的 loopback 網址 | 「不支援 https 的 localhost，請改用 http」 |

代理回 502 時，頁面收到的是一次成功的導向（`did-navigate` 帶 502），不會觸發 `did-fail-load`。所以代理把原因連同一組亂數放在這次 502 的狀態文字裡，main 從 `did-navigate` 讀到、亂數對得上才換成錯誤畫面（實測狀態文字會原樣送到，redirect 之後也是）；開發站自己回的 502 照原樣顯示。

### 3.8 新舊版混用

- 新 App、舊 daemon：路由回 404，顯示「請先更新」。
- 舊 App、新 daemon：沒有變化。
- 新 SPA、舊 Electron：`browser-view:open` 沒有主機參數，會連到 Mac 的 localhost。SPA 用新的 preload 方法存在與否判斷，沒有就不帶 `hostId`，行為與現在相同；已經帶 `hostId` 的分頁顯示既有的「不支援」畫面。
- 分頁同步的序號加一（5 → 6）：舊 App 會停止同步整份 profile（分頁、工作區、設定），直到更新，不會把帶 `hostId` 的分頁開成自己的 localhost。這是既有的版本保護，與加入 `tmux-session` 的主機身分時相同。例外：舊 App 的分頁若已有未解決的同步衝突，要到處理那個衝突時才會發現並停止，在那之前設定與工作區照常同步（每次升序號都有的既有缺口，#4469）。

## 4. 分 PR

| PR | 內容 | 估計 |
|---|---|---|
| 1 | daemon：路由、管理權杖檢查、上限、停止時收線、能力名稱 | 8 檔、450 行 |
| 2a | Electron：放行規則 `browser-tunnel-guard.ts`，純函式加表格測試 | 2 檔、300 行 |
| 2b | Electron：通道、代理、每台主機的 session、`login`；還沒有人呼叫 | 9 檔、600 行 |
| 3a | 從 `browser-view-manager.ts` 搬出一塊，純搬移，逐宣告位元組比對，不派 codex | 3 檔 |
| 3b | content 的 `hostId`、身分轉換、IPC 帶主機、view／迷你視窗／彈出視窗接上、錯誤原因 | 18 檔、700 行 |
| 4 | SPA 入口：終端機、對話、新分頁選主機、網址列徽章、移除主機 | 16 檔、550 行 |

- 依序合併，同一版出。PR 1、2a、2b 可以先出，沒有人用也無害。
- PR 2b 改兩個不在這條線原本允許清單內的檔案（lead 已同意）：`electron/presence/start.ts` 只加一個「依 hostId 讀位址與權杖」的讀取函式，presence 既有行為不動，對 renderer 照舊只給 id；`electron/main.ts` 只加接線。權杖只在 main 裡，不經 IPC、不進 log。

驗證：
- PR 1：Go 測試用假的 loopback 服務，涵蓋非管理權杖、自己的 port、上限、兩端關閉、停止。
- PR 2a：§3.6 的每一列都有測試。
- PR 2b：用真 Electron 重跑 `p5-probe` 的攻擊與正常情境，另外補上還沒測過的 https 外部網站與 `Origin: null` 的表單。
- PR 3b、4：隱藏視窗，假 daemon 加假開發站，走完點連結、HMR 的 WebSocket、兩台主機同 port、重開還原、五種錯誤。
- 人工驗收：真的在 mlab 起一個只綁 loopback 的 vite，從 Mac 的 App 點終端機裡的連結。

## 5. 不做

| 項目 | 原因 |
|---|---|
| 把 localhost 改寫成 Tailnet 位址 | §3.1 |
| 自動偵測 H 上有哪些 port、Ports 清單 | 網址就在終端機裡，點得到。需要時再加 |
| 所有流量都從 H 出去 | 太重；開發站以外的網址由 Mac 連沒有問題 |
| 轉到 H 的區網或其他位址 | 變成任意代理 |
| `https://localhost`、其他 `127.x` 位址 | §3.6；其他 `127.x` 很少用 |
| 讓系統瀏覽器或其他程式使用通道 | 那要開沒有認證的本機 port |
| 手機 App、已配對裝置 | 不在這一期 |
| 已開的 pane 換主機 | 重開一個即可 |

## 6. 已知限制

- 主機 pane 裡的外部網站由 Mac 直連，不看 macOS 的系統代理設定。Chromium 的這種設定沒有「其餘照系統」的寫法。
- 外部網站仍能把整個 pane 導向 H 的 loopback 網址（GET）。一般瀏覽器也是如此，擋掉會讓登入導回失效。
- 外部登入頁用表單 POST 導回 `localhost` 的登入方式會被擋（OAuth 的 `form_post`）。常見的 GET 導回不受影響。
- loopback 頁面裡沒有 `allow-same-origin` 的 sandbox iframe，不能再對 loopback 發要求；設了 `no-referrer` 的頁面，不能載入另一個主機名的 loopback 資源（例如 `localhost` 頁面載入 `127.0.0.1` 的圖片）。代理分不出這兩種與外部網站的差別。
- 主機 pane 裡的 loopback 頁面可以對 H 的其他 loopback port 發要求，與在 H 上開瀏覽器相同。H 上信任 loopback、不驗證身分的服務，因此會被這些頁面碰到。
- 終端機裡如果又 ssh 到第三台，那裡印出的 `localhost` 會被當成 H 的。
- 同一個 port 在 `127.0.0.1` 與 `::1` 各有一個服務時，一律連到前者。
- 通道與現有的 daemon 連線一樣是 http，加密由 Tailnet 提供。
- 開發站自己的 service worker 轉送頁面導向、而 H 的那個 port 沒有服務時，會停在空白的 502 頁，沒有 §3.7 的說明：App 這時拿不到失敗原因。服務恢復後重新整理就正常。
- 開發站接受連線後遲遲不回應時，頁面會一直等，沒有時限。直連也是如此（實測 75 秒後才回應，兩邊都照常載入）。
- 開發站一個位元組都沒回就關閉連線時，代理通常也直接關閉瀏覽器那一側，不回 502，讓 Chromium 照直連的方式處理：新連線的 GET／HEAD 顯示錯誤畫面，保留連線自動重送（包含 POST）。例外是下一條。代理自己只重送一次沒有 body 的 GET／HEAD，而且一律用新連線。已經回了一部分才斷的，仍是 502 或截斷的回應。
- 代理到開發站是新連線時，GET／HEAD 以外的要求（例如 POST）碰上開發站不回應就關閉，代理回 502，畫面是空白頁，直連則是 Chromium 的錯誤畫面。這時不能直接關閉瀏覽器那一側：那一側若是保留連線，Chromium 會重送，開發站就收到 2 次，直連是 1 次。這樣 POST 收到的次數與直連相同。GET 仍可能多一次，因為代理自己會重送。
- 移除主機後，它的儲存空間留在磁碟上。
- 按 Shift 或 ⌘ 點終端機的 localhost 連結，或按 Shift 點主機 pane 頁面裡的，會開系統瀏覽器，連到的是 Mac。與現在相同。
- 主機 pane 的頁面自己在原地導向 `http://0.0.0.0:<port>` 時不改寫，連到的是 Mac。網址列輸入與開成新分頁的會改寫（§3.2）。

## 7. 需要決定的事

**（使用者）新分頁輸入 `localhost:3000` 直接按 Enter，要連哪一台？** 先做成「這台 Mac」：與現在相同，也與其他瀏覽器一致；要連別台時從下拉清單選。另一種是連上次選的那一台，少按一次，但同一個動作每次結果可能不同。預設值只放在一個地方，之後改只動一行。
