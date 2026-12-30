# 瀏覽器 pane 第二期：開發站連線 — 計畫

規格：`docs/specs/2026-12-30-browser-dev-sites-spec.md`（下面的 § 都指它）。TDD，每個 task 一個 commit。實作派 Sonnet subagent，一個 task 一個；lead 已同意（2026-12-30，看的是 `f605d7d3a`），附的條件寫在「全域限制」。

| PR | Task | 內容 | 預估 | codex |
|---|---|---|---|---|
| 1a | 1 | daemon 通道的模組本體與測試，還沒註冊 | 3 檔、717 行（實際） | R1＋R2 |
| 1b | 1 | 註冊、能力名稱、走真外層的測試、監聽守門 | 6 檔、303 行（實際） | R1＋R2 |
| 2a | 2 | 放行規則 | 4 檔、350 行 | R1＋R2 |
| 2b | 3–5 | 撥號、代理、主機 session | 12 檔、750 行 | R1＋R2 |
| 3a | 6 | 純搬移 | 3 檔 | 不派 |
| 3b | 7–9 | `hostId`、同步身分、view 接線、錯誤原因 | 20 檔、780 行 | R1＋R2 |
| 4 | 10–12 | SPA 入口、選主機、徽章 | 18 檔、600 行 | R1＋R2 |

依序合併、同一版出。2b、3b、4 都貼著上限：開 PR 前先量，**接近 750 行或 20 檔就照 task 拆**，不要等超過。

**出版順序**：1、2a、2b、3a 可以隨其他版本先出。3b 與 4 必須同一版：3b 合併後接著做 4，中間不插別的事，lead 在兩者之間不切版。3b 合併前要等 lead 回「手機確認過」（她要確認手機 App 不檢查 `tabs` 序號），報 ready 時提醒她。

## 全域限制

- 權杖只在 main：不經 IPC 回傳、不進 log、錯誤訊息、網址、argv、測試快照。代理密碼同樣處理。log 只記 origin、port、結果碼。
- `electron/presence/start.ts` 只加一個讀取函式，presence 既有行為不變；`electron/main.ts` 只加接線。這兩個檔的 diff 報 ready 時單獨列給 lead。
- 主視窗的 `webPreferences`、CSP、sandbox、打包設定不改；瀏覽器 view 只准改 `partition`。不加相依套件。
- `spa/mini-browser.html` 不改；真的需要改，先問 lead。
- `setProxy` 只能出現在 `electron/browser-host-session.ts`。
- 新的 IPC 一律用 `appIpc`，驗證每個參數；`hostId` 要符合 `/^[A-Za-z0-9_-]{1,128}$/`，與 presence 收名單時的規則相同（`electron/presence/ipc.ts:15`），放在 `loopback-url.ts` 的 `isHostId`。查過：本機 id 的四條建立路徑（預設主機、`addHost`、`registerLocalHost`、主機匯入）都用 `generateId()`，是 6 碼小寫英數，一定符合；復原刪除沿用原 id。對不上時改檢查，不改 id。
  - IPC 收的必須是本機 id。帶冒號的「名稱:碼」是 `daemonId`，過不了這個檢查；但 wire id 是 `d1_…`，**過得了**，所以格式擋不住誤傳的 wire id。擋它的是 `hostAccess`：名單以本機 id 為 key，查不到就是 `host-missing`，不會連錯台。
- 舊 preload 沒有的方法，SPA 當作沒有這個功能，不丟例外（#1816）。
- 行數上限 Go 800、TS 500、TSX 400（baseline 已列的照那一行）；放不下就搬一塊完整的東西出去，不摺行。
- 測試不用 `time.Sleep`，等條件成立。假的 loopback 服務在測試行程內起、只綁 127.0.0.1；獨立行程的只 kill 自己記下的 pid。
- 隱藏視窗 Electron：**每次跑之前先送 lead 一行**（跑什麼、多久）；打包或部署時她會叫停，「打包中」不跑。
- 真的 vite 只准用在 2b 的真 Electron 測試，是「不起 dev server」的例外：暫存目錄裡的小 fixture（不是 `spa/`，不用它的設定）、只綁 `127.0.0.1` 的隨機 port、絕不碰 5174、跟那次隱藏視窗一起在 90 秒內結束、只 kill 自己記下的 pid、一次一個。超過約 300 MB 就停下來告訴 lead。
- 報 ready 附 codex job 編號、head、落後 main 的數目。

## 共用介面

```ts
// electron/loopback-url.ts，與 spa/src/lib/loopback-url.ts 內容相同（parity 測試，做法同 photo-allowlist）
isLoopbackHost(hostname: string): boolean        // localhost、*.localhost、127.0.0.1、[::1]；大小寫不分，可有結尾的點
isLoopbackUrl(url: string): boolean              // http 或 https，而且 isLoopbackHost
isHostId(value: unknown): value is string        // /^[A-Za-z0-9_-]{1,128}$/
hostFor(url: string, hostId?: string): string | undefined  // §3.2 唯一的規則：是 loopback 才回 hostId

// 錯誤原因（electron 與 spa 各有型別，字串相同）
type HostErrorReason = 'port-closed' | 'host-offline' | 'unauthorized' | 'unsupported' | 'host-missing' | 'https-loopback'
```

`https` 的 loopback 網址也帶 `hostId`：否則 H 終端機裡的 `https://localhost:8443` 會變成一般 pane 而連到 Mac。它在主機 pane 裡直接顯示 `https-loopback`，不發任何要求。

---

## PR 1：daemon

### Task 1：`internal/module/loopback`

**檔案**：新增 `internal/module/loopback/{module,tunnel}.go` 與測試；改 `cmd/pdx/main.go`（`registerServeModules` 註冊）、`internal/core/info_handler.go`（靜態清單加 `loopback.tunnel.v1`）與它的測試、`cmd/pdx/device_scope_test.go`（forbidden 清單）；新增 `cmd/pdx/loopback_register_test.go`、`cmd/pdx/tcp_listener_guard_test.go`。

路由 `GET /api/loopback/{port}`，判斷順序與回應（一律 `httpx.WriteError`）：

先由既有的外層擋掉一批，到不了這個 handler：沒帶權杖、權杖錯、peer 權杖、ticket（它只認 WebSocket 握手）是 401；已配對裝置是 403 `device_forbidden`；IP 不在允許清單是 403 純文字。到了 handler 之後：

| 順序 | 條件 | 回應 |
|---|---|---|
| 1 | 不是管理權杖（判斷同 `internal/module/jobs/control.go` 的 `adminOnly`） | 403 `admin_only` |
| 2 | 沒有 `Connection: Upgrade` 加 `Upgrade: pdx-loopback` | 426 `upgrade_required` |
| 3 | port 不是 1–65535 的十進位整數（`+80`、`080` 也不收） | 400 `invalid_port` |
| 4 | port 等於 `http.LocalAddrContextKey` 的 port；取不到位址也拒絕 | 403 `own_port` |
| 5 | 已有 128 條，或正在停止 | 503 `tunnel_busy` |
| 6 | 撥 `127.0.0.1:port`，被拒再撥 `[::1]:port`，合計 5 秒 | 502 `port_closed` |
| 7 | hijack 失敗 | 500 `hijack_failed` |
| 8 | hijack 成功 | 寫 `101 Switching Protocols`，開始對拷 |

- `Upgrade` 標頭必須恰好一個值。同時帶 `websocket` 與 `pdx-loopback` 時，外層會把一次性 ticket 當成 WebSocket 握手放行，而管理者的 ticket 帶管理者身分；所以這種要求到 handler 一律 426，ticket 開不了通道。
- 撥號中遇到停止或 client 已離開，回 503 `tunnel_busy`，不回 502。
- 撥號用 `net.Dialer` 加 `tcp4`／`tcp6` 與字面位址。名額在第 5 步先占住並登記（帶可取消的 context），任何一條離開的路都要還，剛好一次。撥號用這個 context；撥通後、hijack 後各在鎖內再看一次是不是停止中，是就關掉兩端。這樣 `Stop` 也收得掉還在撥號、還沒對拷的那幾條（關閉順序是先 `StopModules` 再 `http.Server.Shutdown`，這段期間真的會有新要求進來）。
- hijack 後立刻 `conn.SetDeadline(time.Time{})`。client 送得早的位元組在 `rw.Reader` 的緩衝裡，對拷要從它讀。
- 任一方向 EOF 或出錯：該方向已讀到的先寫完，再關兩端。
- `Stop`：設成停止中、關掉每一條、等對拷的 goroutine 結束，受 ctx 限制。登記連線與「停止中」用同一把鎖，避免停止當下漏掉一條。
- port 合法之後的每個要求記一行：port 與結果碼。

**測試**（用 `httptest.NewServer(newOuterHandler(…))` 走真的 middleware，recorder 不能 hijack）：
- 外層的每一種拒絕各一條，斷言上面寫的狀態碼。`admin_only` 直接測 handler（context 裡沒有管理者身分）。上表其餘每一列。
- `own_port` 用真的 listener、動態 port；context 裡沒有位址時也拒絕。
- 雙向各 1 MiB，雜湊相符；101 之前就送出的位元組不遺失；服務端先關、client 先關，另一端都收到 EOF。
- 只綁 `::1` 的服務連得到；兩個位址都有服務時連到 `127.0.0.1`。
- 第 129 條回 503，關掉一條後又能連；撥號失敗 200 次之後，仍能同時開 128 條，第 129 條才回 503。
- `Stop` 後既有通道全部斷、新的回 503、goroutine 都結束。`Stop` 發生在撥號中、撥通但還沒 hijack、寫 101 失敗時，各一條：兩端都關、名額還一次、之後沒有通道完成。用可注入的撥號函式卡住，不靠時間。
- server 設了很短的 `ReadTimeout` 時，通道過了那段時間仍能傳（證明 deadline 清掉了）。
- log 與回應裡沒有權杖。
- 真模組註冊後 `/api/info` 有 `loopback.tunnel.v1`（範例 `cmd/pdx/sessions_launches_register_test.go`）。
- 守門：掃 `cmd/pdx` 與 `internal` 的非測試檔（除了 `internal/wwd`），用 AST 找 `net.Listen`、`net.ListenTCP`、`ListenConfig.Listen`、`http.ListenAndServe*`，第一個字串參數是 `unix` 的不算；TCP 的只能有 `cmd/pdx/listener.go` 那一處，而且 `listenWithReuseAddr` 只有一個呼叫點。

**PR 層**：`pdx test go-race`（該套件）、`go-pkg` `./cmd/pdx ./internal/core`、`lint`、`arch-guard`。

---

## PR 2a：放行規則

### Task 2：`electron/browser-tunnel-guard.ts`、`electron/loopback-url.ts`

```ts
type Verdict = { allow: true } | { allow: false; why: 'target' | 'upgrade' | 'no-origin' | 'external' }
judgeHttp(method: string, url: string, headers: NodeJS.Dict<string[]>): Verdict  // headersDistinct
judgeWebSocket(target: string, firstBytes: string): Verdict   // CONNECT 之後第一段的標頭
```

純函式，不碰網路。規則逐字照 §3.6 的表，寫法是「列出放行，其餘拒絕」。基準是 `p5-probe/main-3.cjs` 第 105–160 行，但有三處要更嚴：三個標頭都沒有就拒絕、主框架要同時有 `navigate`、帶 `Upgrade` 就拒絕。

- `Origin: null` 不算 loopback，也不算外部；只剩 `Sec-Fetch-Site` 能放行它。`Referer` 解析不了算外部。
- 參數用 `req.headersDistinct`，不用 `headers`：`Host`、`Origin`、`Referer`、`Sec-Fetch-*` 任何一個出現兩次就拒絕。`Host` 要等於目的地網址的 host；CONNECT 裡則是握手的 `Host` 要等於 CONNECT 的目的地。上游只用判斷過的那個網址物件去連。
- 目的地只收 `http:` 加 `isLoopbackHost`，拒絕帶帳密的網址。
- WebSocket：CONNECT 的目的地也要是 loopback；第一段要是 `GET … HTTP/1.1`、有 `Upgrade: websocket`、剛好一個 `Origin` 而且是 loopback。TLS（第一個 byte 0x16）拒絕。

**測試**：表格測試，§3.6 每一列至少一個放行、一個只差一個條件的拒絕；加上 `localhost.evil.com`、`127.0.0.1.evil.com`、`evil.com#localhost`、`169.254.169.254`、`127.0.0.2`、`0.0.0.0`、每種重複的標頭、`Host` 與目的地不同、大小寫混用的標頭名。
**mutation**：每一列的每個條件各改壞一次，都要紅。

---

## PR 2b：通道、代理、session

### Task 3：讀位址與權杖、撥號

**`electron/presence/start.ts`**：`PresenceHandle` 加
```ts
/** main 內部用：undefined = 還沒收到過名單；null = 名單裡沒有這一台。 */
hostAccess(hostId: string): { origin: string; token: string | null } | null | undefined
```
做法：傳給 `registerPresenceIpc` 的 `reporter.setHosts` 包一層，原樣轉呼叫、原樣回傳，回傳 `'applied'` 時留下那份名單。`hosts.ts`、`reporter.ts`、`ipc.ts` 不改。名單與 reporter 用的是同一份，同一個 rev 也以最後到的為準。`null` 只代表「交給 main 的名單沒有它」：SPA 會略過位址不合格或第 65 台以後的主機，所以畫面文字由 SPA 依自己的清單決定（Task 9）。測試：`ignored` 的名單不採用；兩個視窗送同一個 rev、內容不同時用後到的；換權杖後讀到新的；移除後是 `null`；既有 presence 測試一條都不改就通過。

**`electron/browser-tunnel.ts`**：
```ts
type DialResult = { ok: true; socket: Socket } | { ok: false; reason: HostErrorReason | 'other' }
dialTunnel(access: { origin: string; token: string | null }, port: number): Promise<DialResult>
```
用 `http`／`https` 的 `request`（依 origin）送 Upgrade，不經 agent，逾時 10 秒。`upgrade` 事件帶的 `head` 要 `unshift` 回 socket，並開 TCP keepalive。對應：沒有權杖或 401 或 403 `admin_only` → `unauthorized`；其他 403（例如 IP 不在允許清單）→ `other`；404 → `unsupported`；502 `port_closed` → `port-closed`；連線錯誤、逾時 → `host-offline`；其他 → `other`。錯誤物件不往外帶（可能含標頭）。測試用真的本機 HTTP server，每一種對應一條，另加 `head` 不遺失、逾時會收掉 socket。

### Task 4：`electron/browser-host-proxy.ts`

```ts
startHostProxy(deps: {
  access: () => { origin: string; token: string | null } | null | undefined
  dial: typeof dialTunnel
}): Promise<HostProxy>
interface HostProxy {
  port: number; username: string; password: string
  reasonOf(httpStatusText: string): HostErrorReason | undefined
  close(): Promise<void>
}
```

- 綁 `127.0.0.1:0`；密碼是 `randomBytes(32)`，比對用 `timingSafeEqual`。在看目的地之前驗證：沒帶回 407；**帶錯回 403，不再要求認證**，所以帳密錯不會無限重試（實測只問一次）。
- 一般要求：驗證 → `judgeHttp` → 拿掉 `Proxy-*`、`Connection`、`Keep-Alive` → 經通道轉送。`http.Agent({ keepAlive: true, timeout: 30_000 })` 的 `createConnection` 走 `dial`，每個 port 分開重用。每個要求（不是每次撥號）都先看一次 `access()`：是 `null` 就立刻失敗；位址或權杖與這個 agent 建立時不同，就換一個新的 agent 並收掉舊的閒置連線，否則會送到舊的那台。30 秒只收閒置的：Node 對使用中的連線只發 `timeout` 事件，不會關。標頭、狀態碼、body 都串流，不緩衝整份；client 中斷時上游一起中斷。
- 重試一次的條件全部要成立：`req.reusedSocket`、還沒收到回應的任何部分、沒有 body 的 GET／HEAD。
- CONNECT：驗證 → 回 200 → 等第一段標頭（上限 16 KiB、10 秒）→ `judgeWebSocket` → 開通道 → 對拷。
- `pdx-check.localhost`：驗證過就回 204，不連 H。
- 規則拒絕回 403，body 是固定的一行 `Purdex blocked this request.`。
- 因通道而失敗時回 502。主框架導向（`Sec-Fetch-Dest: document`）的那一種，把原因放在**狀態文字**：`502 pdx-<每個代理一組的亂數>-<原因>`。Electron 的 `did-navigate` 會把狀態文字原樣交給 main，`reasonOf` 比對亂數後取出原因。原因跟著那一次導向走，兩個 pane 同開一個網址、快速重試、redirect 之後才失敗都不會認錯，也不必另外記帳。其他要求的 502 不帶亂數，頁面讀不到它。實測見 `p5-probe/main-4.cjs`。
- 主機被移除：有連線時每 5 秒看一次 `access()`，是 `null` 就切斷全部連線（`start.ts` 只給讀取函式，沒有通知）。計時器 `unref`，沒有連線就停。
- `close()` 自己切斷每一條，包含 WebSocket（`closeAllConnections` 切不掉）。

**測試**（真的本機 server，`dial` 用假的）：沒帶／帶錯帳密；轉送後沒有 `Proxy-Authorization`；同一站 20 個要求重用連線；串流（回應還沒結束就收得到前段）；WebSocket 來回；被拒的要求 `dial` 一次都沒被呼叫；換權杖、換位址後下一個要求不用舊的閒置連線；移除主機後下一個要求立刻失敗、WebSocket 斷；慢速串流超過閒置時間不被切斷（時間可注入）；重試的三個條件各差一個就不重試，回應已開始才斷線也不重試；`reasonOf`：`https-loopback` 以外的五種原因、開發站自己回的 502、猜錯的亂數；子資源的 502 沒有亂數；握手標頭分成好幾段到、超過 16 KiB、逾時；`close()` 後 port 連不上。

### Task 5：主機 session

**`electron/browser-session.ts`**：`ensureBrowserSession(partition, onWillDownload): Session`，把單一 `installed` 改成每個 partition 一次。一般 pane 傳 `BROWSER_PARTITION`，行為不變；`browser-view-manager.ts` 唯一的呼叫點在這張 PR 一起改（只改那一行），否則型別檢查不過。

**`electron/browser-host-session.ts`**：
```ts
hostPartition(hostId: string): string     // 'persist:browser-host-' + sha256(hostId) 前 16 碼
class BrowserHostSessions {
  constructor(deps: { access: PresenceHandle['hostAccess']; onWillDownload })
  prepare(hostId: string): Promise<{ ok: true } | { ok: false; reason: HostErrorReason | 'other' }>
  reasonOf(hostId: string, httpStatusText: string): HostErrorReason | undefined
  onLogin(event, wc, details, authInfo, callback): void   // 由 main.ts 掛到 app 的 'login'
  closeAll(): Promise<void>
}
```

- `prepare`：`access` 是 `undefined`（App 剛啟動、名單還沒到）時最多等 10 秒，之後算 `host-missing`；`null` 立刻 `host-missing`。接著 §3.6 的固定順序：裝規則 → 啟動代理 → `ses.clearAuthCache()` → `setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:<port>', proxyBypassRules: '*;<-loopback>' })` → 預熱。同一台同時呼叫共用一個 Promise；失敗不快取；成功後再呼叫仍重看 `access`，移除了就回 `host-missing`。
- 預熱：`net.request({ session, url: 'http://pdx-check.localhost/' })`，用它自己的 `login` 給帳密，只給一次；不是 204 就關掉代理、回 `other`。
- `onLogin`：`isProxy`、host `127.0.0.1`、port 對得到某台代理、`wc` 存在且 `wc.session` 就是那台的 session，全部成立才 `preventDefault` 並給帳密。每一次詢問都回答，不去重：同一頁並行的要求可能各問一次；不會無限重試是靠代理對錯的帳密回 403。

**`electron/main.ts`**：建立 `BrowserHostSessions`（`access` 延遲讀 `presence`）、掛 `login`、`before-quit` 時 `closeAll`。這張 PR 還沒有人呼叫 `prepare`。

**測試**：兩個 partition 各裝一次規則、重複呼叫不重裝；只差大小寫的 hostId 得到不同 partition；`setProxy` 只在主機 partition 被呼叫，`defaultSession` 與 `persist:browser` 都沒有；原始碼守門：electron 非測試檔裡 `setProxy(` 只在這一個檔；順序；同時兩次只起一個代理；`onLogin` 每個條件各差一項時都沒有呼叫 `preventDefault` 與 callback；等待名單的三種結果。

**真 Electron**（隱藏視窗、暫存 userData、假 daemon）：用正式模組重跑 `p5-probe/run-3.sh` 的攻擊與正常情境，沒過的只能是 §6 列的那 4 項；外部網站的主框架 GET 導向仍會送到 H，這是 §6 接受的，不算擋住。Next 與 webpack-dev-server 不加相依套件，用假站仿它們的 HMR 握手路徑與 `Origin` 檢查，真的在人工驗收看。另補：清掉認證快取後同一頁並行 20 個要求全部成功；帳密錯只問一次；`https-loopback` 以外的五種原因從狀態文字取得，含 redirect 之後失敗、兩個視窗同一網址各得各的；`https` loopback 從頁面內連結、redirect、彈出視窗、上一頁進入，`dial` 都沒有被呼叫；用 repo 內的 vite 起真的開發站（條件見全域限制），改檔後 HMR 真的套用，含自訂 `hmr.port`、關掉再開後重連，並核對開發站收到的 `Host` 與 `Origin`；表單 POST 帶 `Origin: null` 加 `same-origin`；https 外部網站的 fetch、圖片、iframe、表單、WebSocket 打 H 的 loopback（自簽憑證只在測試的 session 放行）；一般 pane 的 localhost 仍直連、沒有經過代理。

---

## PR 3a：純搬移

### Task 6：`electron/browser-view-memory.ts`

把 `browser-view-manager.ts` 的記憶體上限與 metrics（409–459 行）搬成函式，manager 傳入 `views`、`snapshots` 與 `discard`、`backgroundOldestFirst`。不改行為。逐宣告位元組比對；搬移必要的改動（`this.` → 參數）逐行列在 PR 內文。既有測試不改就通過。manager 要降到 450 行以下。

---

## PR 3b：`hostId` 接到 view

### Task 7：型別與同步身分

- `spa/src/types/tab.ts`：`{ kind: 'browser'; url: string; hostId?: string }`。
- `spa/src/lib/profile/host-identity.ts` 的 `mapContent` 加 `browser`，寫法同 `tmux-session`；沒有 `hostId` 或沒變時回原物件。
- `spa/src/lib/profile/projections.ts`：`tabs` 序號 5 → 6，`WIRE_MARKERS.tabs` 加 `@wire:browser-host=1`。理由同序號 2：不認得這個欄位的舊版會把 wire id 原樣留在本機，更新後就對不到主機。序號 5 的內容沒有這個欄位，不必轉換。
- 誰在讀寫 `tabs.*`（在這個 repo 內查過）：

  | 誰 | 怎麼用 | 5 → 6 的影響 |
  |---|---|---|
  | Mac App 的 SPA（`lib/profile/executor.ts`、`profile-state.ts`） | 讀寫。`compareShape` 看到 SOT 比自己新就鎖住 | 還沒更新的 App **整份 profile** 停止同步（分頁、工作區、設定都停），不只分頁；資料不遺失，更新後恢復 |
  | daemon（`internal/module/profiles`） | 存放，不解讀分頁內容；`PutSection` 只比對指紋與序號，序號不會倒退 | 不必改 |
  | 已配對的手機（`cmd/pdx/device_scope.go:68-71` 開放 GET 與 PUT，寫入受 `device_append.go` 限制） | 讀整份；只能在尾端加分頁，指紋與序號要照存著的那份原樣送回，既有分頁一個欄位都不能變 | daemon 端不受影響：送回 6 就通過，帶 `hostId` 的既有分頁照原樣送回也通過。手機 App 自己有沒有另外檢查序號，這個 repo 看不出來；序號 4 → 5 時的 CHANGELOG 記的是「iOS 不受影響」 |

  Go 測試補一條：存著的分頁帶 `hostId`、序號 6 時，手機照規矩加一個分頁會通過，拿掉那個 `hostId` 會被拒。
- **CHANGELOG（3b 那一版的 bump PR 要寫，3b 的 PR 內文先附好這段）**：「⚠️ 資料形狀升級：tabs 序號 5 → 6。舊版 App 更新前會停止同步分頁，而且整份 profile（含設定與工作區）都會停，資料不會遺失，更新後恢復。」
- 測試：本機 id 與 wire id 來回；移除主機時改寫；沒有 `hostId` 的 pane 內容雜湊不變（section 的指紋仍會因標記改變）；序號與標記的既有守門測試更新。

### Task 8：main 端

- `ViewEntry`、`Snapshot`、`MiniWindowEntry` 加 `hostId?`。`manager.open(win, url, paneId, tabWindow, from, hostId)`；`miniWindows.open(parent, url, hostId)`。
- partition：有 `hostId` 用 `hostPartition`，沒有用 `BROWSER_PARTITION`。`attachPageWindows(wc, openTab, partition)`，沒有 guest 的彈出視窗用它。
- **同一個 paneId 換了主機**（回到新分頁後再選）：`open` 發現既有 view 或 snapshot 的 `hostId` 不同，就銷毀重建，不能沿用另一個 partition 的 view。
- 載入統一走一個方法。沒有 `hostId`：與現在完全相同。有 `hostId`：entry 記一個 `pending: { url } | null`，等 `prepare`，完成時 `entry.pending` 還是**同一個物件**才載入或設錯誤。等待中 `isLoading` 是 true。
  - 換成新的 `pending`：開啟、`navigate`、`reload`。
  - 清成 null：`stop`；真的能走的 `goBack`、`goForward`；銷毀；丟棄（快照存的是 pending 的網址）。目標是 https loopback 時不載入，直接設 `https-loopback`。
- 三個呼叫點都要改到：開啟、`navigate`、`reload`（還沒有頁面時）。主機 pane 的 `reload`：有 `pending` 就重新等同一個網址；`entry.error` 有 `reason` 就對 `error.url` 重新走一次 `prepare` 加載入，不呼叫 Chromium 的 `reload()`，因為那時 view 裡可能還是前一頁；其他照舊。
- 「這個 pane 現在要的網址」放在一個函式：`pending.url`，再來是帶 `reason` 的 `error.url`，最後才是現在的 `getURL() || entry.url`。丟棄的快照、選單、移到迷你視窗、移回分頁都用它，等待中的新目標才不會被換回舊網址。一般 pane 的結果與現在相同。
- `entry.error` 加選填 `reason`。`code` 給舊畫面與迷你視窗用：`port-closed` 是 -102，其餘 -2。這樣 `mini-browser.html` 不必改，只是文字較籠統。
- `did-navigate`：主機 pane、`reasonOf(httpStatusText)` 有值時，設 `error`、藏起 view，不記 `loaded`。主機 pane 的 `did-fail-load` 網址是 https loopback 時改成 `https-loopback`；頁面內連結、redirect、上一頁進到 https loopback 都走這條，代理在開通道之前就拒絕了。彈出視窗沒有錯誤畫面，只會是空白。
- IPC：`browser-view:open` 多收第四個參數 `hostId`，不合格就整個拒絕，不能當成沒帶。preload 新增 `openHostBrowserView(url, paneId, from, hostId)`，`openBrowserView` 不變。
- `browser-view:open-in-tab` 送 `(url, hostId?)`。點連結與 `window.open`：`hostFor(url, entry.hostId)`；從迷你視窗移回：原本的 `hostId`，不重新判斷。`popOut` 傳原 pane 的 `hostId`。
- 選單的「在系統瀏覽器開啟」：主機 pane 而且目前頁面是 loopback 時 `enabled: false`；click 時再檢查一次。
- `cleanupForWindow` 不關代理，別的視窗可能在用。

**測試**：以上每一點；另外：等待中「停止再導覽」「停止再重新整理」「有舊頁面時按上一頁」「丟棄後同一個 paneId 還原」，都只有最後的意圖能載入或設錯誤；`prepare` 失敗而 view 裡還有前一頁時，「重試」載入的是失敗的那個網址；移到迷你視窗與移回時帶的是等待中的網址；等待期間 pane 關閉不載入、連改兩次網址只載入最後一個、換主機後舊 view 已關閉、一般 pane 從頭到尾沒有呼叫 `prepare`、不合格的 `hostId` 不會開出連 Mac 的 view、丟棄再還原仍是同一台、下載在主機 pane 照樣運作。

### Task 9：SPA 的 pane

- `BrowserPane` 收 `hostId`，有值時呼叫 `openHostBrowserView`；preload 沒有這個方法就顯示既有的「不支援」，**不能退回 `openBrowserView`**。`register-modules/index.tsx` 傳入，並以 `hostId` 當 React key 的一部分。
- `useElectronIpc.ts`：`open-in-tab` 的 `hostId` 照收到的用。`openBrowserTab(url, hostId?)` 不自己判斷。
- `BrowserLoadError` 有 `reason` 時顯示 §3.7 的文字，帶主機名稱與 port；主機已不在清單時不顯示名稱。`host-missing` 但主機還在 SPA 的清單裡（剛新增、名單還沒送到，或被略過），顯示「連不到 {主機}」。中英文各六條。
- `useBrowserLastUrlStore`：記錄多一個選填的 `hostId`，`lastUrlFor(paneId, from, hostId)` 要兩者都相同才採用。同一個 pane、同一個起始網址換了主機時（例如從別台裝置同步過來），不能在新主機打開舊主機的最後路徑。舊紀錄沒有 `hostId`，一般 pane 照用。
- 測試：用正式的建立路徑（預設主機、`addHost`、`registerLocalHost`、主機匯入）產生的 id 都通過 `isHostId`；帶冒號的 `daemonId` 不通過；content 裡對不到本機主機的 `d1_…` 得到 `host-missing`；六種文字、不支援、一般 pane 呼叫的參數與現在相同。

**真 Electron**：假 daemon 加兩台假主機、同一個 port：內容與 cookie 各自分開；HMR 的 WebSocket；重開還原；五種錯誤與「重試」成功；迷你視窗來回；彈出視窗。

---

## PR 4：SPA 入口

### Task 10：從連結開

- `openLinkByClick(url, e, deps, hostId?)`：有 `hostId` 時先把 `http://0.0.0.0` 換成 `http://localhost`（port、路徑保留），再 `deps.openBrowserTab(url, hostFor(url, hostId))`。Shift／⌘ 照舊開原網址。
- preload 沒有 `openHostBrowserView` 時不帶 `hostId`，行為與現在相同（§3.8）。這個判斷只放在 `openLinkByClick` 與 Task 11 共用的一個函式裡。
- `terminal-link/openers/url.ts` 傳 `ctx.hostId`；`RoomProse.tsx` 用 `ConversationHostContext`。`DeckPane.tsx` 把 Provider 移到包住 `SessionPanelSplit` 的位置，右側面板才拿得到。execution 與 worker 的對話要確認各自有 Provider，沒有就補。
- `ReviewLine.tsx` 只放行 https，不改。
- 測試：終端機、deck 內文、deck 右側面板、room、worker 各一條，用真的上層元件而不是自己包 Provider；GitHub 連結不帶 `hostId`；`0.0.0.0`。

### Task 11：新分頁選主機

- 新元件 `components/LoopbackTargets.tsx`：輸入是 loopback 網址而且有主機時，列出「這台 Mac」與各主機，每列是徽章加網址。網址記錄的下拉目前是關著的（`SHOW_URL_HISTORY_DROPDOWN = false`），維持關著；這份清單不受那個開關控制。
- 上下鍵、Enter、Esc、點外面關閉，與既有下拉相同。輸入是 loopback 時，鍵盤只作用在這份清單，不能送出看不見的網址記錄。
- 預設：`const DEFAULT_LOOPBACK_TARGET: 'mac' = 'mac'`，只在這個檔。
- 用鍵盤與報讀工具可操作（`listbox`／`option`、`aria-activedescendant`）。
- 測試：直接 Enter 不帶 `hostId`；選第二台帶那台；打 `github.com` 沒有這份清單；沒有主機、舊 preload 時也沒有；新增與移除主機時清單跟著變。

### Task 12：徽章

- `BrowserToolbar` 網址列左側，主機 pane 顯示既有的 `HostBadge`（`useHostLook`＋`resolveHostBadge`），主機名稱給報讀工具與 tooltip。一般 pane 不多任何元素。主機已移除時不顯示徽章，錯誤畫面會說明。
- 切走分頁再切回：網址列、徽章、頁面都在（`TabContent` 的切換測試）。

**人工驗收**（使用者或 lead 看）：在 mlab 起一個只綁 loopback 的 vite，從 Mac 的 App 點終端機裡的連結；改檔後 HMR 生效；關掉 vite 看到「沒有服務」，重開後「重試」成功。主機上有 Next 或 webpack 的專案時，各看一次 HMR。

---

## 每張 PR 的檢查

- Electron 測試：在 `spa/` 跑 `pdx test --adhoc -- npx vitest run --root .. electron/<檔>.test.ts`；PR 層跑 electron 全部（分兩半）、`tsc-electron`。
- SPA：`spa-related`、`tsc-force`；改到 `types/tab.ts` 與語系檔的 3b、4 跑 `spa-full`。eslint 不涵蓋 `electron/`（#4436），報 ready 時註明。
- 每張：併入最新 main 後在 head 上跑 `arch-guard`；mutation 只針對新測試，一次一條，前後 `git status` 為空。
- 合併等 lead 點名。

## 與規格不同或補充的地方

這幾點寫計畫時才確定，已同步改進規格：
1. `https` 的 loopback 網址也帶 `hostId`（共用介面一節）。
2. 新分頁的下拉現在是關著的，改做一份獨立的清單。
3. `tabs` 同步序號加一，舊版 App 會先停止同步整份 profile（不只分頁），直到更新。
4. 移除主機後，既有連線最慢 5 秒內切斷。

## codex 審查（`task-mya6wbmm-i1age2`，審 `58562b3a5`，15 條）

採用並已改進上面各節：1、2、3、4、5、7、8、9、10、13、14、15。
部分採用：
- 6（移到迷你視窗會重開頁面、丟掉歷史）：現況就是如此，第一期也是，不在這一期改；規格 §3.2 的措辭改掉。採用的是「等待中的新目標不能換回舊網址」。
- 11：採用重複標頭、`Host` 一致、分段到達。不採用「上游回 101 才切換成雙向」：CONNECT 之後寫入的是 Chromium，不是頁面；上游沒回 101，Chromium 自己就會關掉，頁面沒有機會送任意位元組。
- 12：採用真的 vite。Next、webpack 不為了測試加相依套件，用仿的握手加人工驗收。
