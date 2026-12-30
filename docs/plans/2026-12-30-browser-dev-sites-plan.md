# 瀏覽器 pane 第二期：開發站連線 — 計畫

規格：`docs/specs/2026-12-30-browser-dev-sites-spec.md`（下面的 § 都指它）。TDD，每個 task 一個 commit。實作派 Sonnet subagent，一個 task 一個；lead 同意這份計畫後才開工。

| PR | Task | 內容 | 預估 | codex |
|---|---|---|---|---|
| 1 | 1 | daemon 通道 | 8 檔、450 行 | R1＋R2 |
| 2a | 2 | 放行規則 | 4 檔、350 行 | R1＋R2 |
| 2b | 3–5 | 撥號、代理、主機 session | 11 檔、700 行 | R1＋R2 |
| 3a | 6 | 純搬移 | 3 檔 | 不派 |
| 3b | 7–9 | `hostId`、同步身分、view 接線、錯誤原因 | 19 檔、700 行 | R1＋R2 |
| 4 | 10–12 | SPA 入口、選主機、徽章 | 18 檔、600 行 | R1＋R2 |

依序合併、同一版出。2b、3b、4 都貼著上限：開 PR 前先量，超過 800 行或 20 檔就照 task 再拆。

## 全域限制

- 權杖只在 main：不經 IPC 回傳、不進 log、錯誤訊息、網址、argv、測試快照。代理密碼同樣處理。log 只記 origin、port、結果碼。
- `electron/presence/start.ts` 只加一個讀取函式，presence 既有行為不變；`electron/main.ts` 只加接線。這兩個檔的 diff 報 ready 時單獨列給 lead。
- 主視窗的 `webPreferences`、CSP、sandbox、打包設定不改；瀏覽器 view 只准改 `partition`。不加相依套件。
- `spa/mini-browser.html` 不改；真的需要改，先問 lead。
- `setProxy` 只能出現在 `electron/browser-host-session.ts`。
- 新的 IPC 一律用 `appIpc`，驗證每個參數；`hostId` 要符合 `/^[A-Za-z0-9_-]{1,128}$/`。
- 舊 preload 沒有的方法，SPA 當作沒有這個功能，不丟例外（#1816）。
- 行數上限 Go 800、TS 500、TSX 400（baseline 已列的照那一行）；放不下就搬一塊完整的東西出去，不摺行。
- 測試不用 `time.Sleep`，等條件成立。假的 loopback 服務在測試行程內起、只綁 127.0.0.1；獨立行程的只 kill 自己記下的 pid。
- 「打包中」不跑隱藏視窗 Electron。

## 共用介面

```ts
// electron/loopback-url.ts，與 spa/src/lib/loopback-url.ts 內容相同（parity 測試，做法同 photo-allowlist）
isLoopbackHost(hostname: string): boolean        // localhost、*.localhost、127.0.0.1、[::1]；大小寫不分，可有結尾的點
isLoopbackUrl(url: string): boolean              // http 或 https，而且 isLoopbackHost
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

| 順序 | 條件 | 回應 |
|---|---|---|
| 1 | 不是管理權杖（判斷同 `internal/module/jobs/control.go` 的 `adminOnly`） | 403 `admin_only` |
| 2 | 沒有 `Connection: Upgrade` 加 `Upgrade: pdx-loopback` | 426 `upgrade_required` |
| 3 | port 不是 1–65535 的十進位整數（`+80`、`080` 也不收） | 400 `invalid_port` |
| 4 | port 等於 `http.LocalAddrContextKey` 的 port；取不到位址也拒絕 | 403 `own_port` |
| 5 | 已有 128 條，或正在停止 | 503 `tunnel_busy` |
| 6 | 撥 `127.0.0.1:port`，被拒再撥 `[::1]:port`，合計 5 秒 | 502 `port_closed` |
| 7 | hijack 成功 | 寫 `101 Switching Protocols`，開始對拷 |

- 撥號用 `net.Dialer` 加 `tcp4`／`tcp6` 與字面位址。名額在第 5 步先占住，任何一條離開的路都要還，剛好一次。
- hijack 後立刻 `conn.SetDeadline(time.Time{})`。client 送得早的位元組在 `rw.Reader` 的緩衝裡，對拷要從它讀。
- 任一方向 EOF 或出錯：該方向已讀到的先寫完，再關兩端。
- `Stop`：設成停止中、關掉每一條、等對拷的 goroutine 結束，受 ctx 限制。登記連線與「停止中」用同一把鎖，避免停止當下漏掉一條。
- 每條通道結束時記一行：port 與結果碼。

**測試**（用 `httptest.NewServer(newOuterHandler(…))` 走真的 middleware，recorder 不能 hijack）：
- 上表每一列。非管理權杖含：已配對裝置、peer 權杖、ticket、沒帶。
- 雙向各 1 MiB，雜湊相符；101 之前就送出的位元組不遺失；服務端先關、client 先關，另一端都收到 EOF。
- 只綁 `::1` 的服務連得到；兩個位址都有服務時連到 `127.0.0.1`。
- 第 129 條回 503，關掉一條後又能連；撥號失敗 200 次後名額仍是滿的。
- `Stop` 後既有通道全部斷、新的回 503、goroutine 都結束。
- server 設了很短的 `ReadTimeout` 時，通道過了那段時間仍能傳（證明 deadline 清掉了）。
- log 與回應裡沒有權杖。
- 真模組註冊後 `/api/info` 有 `loopback.tunnel.v1`（範例 `cmd/pdx/sessions_launches_register_test.go`）。
- 守門：掃 `cmd/pdx` 與 `internal` 的非測試檔（除了 `internal/wwd`），建立 TCP listener 的只有 `cmd/pdx/listener.go`。

**PR 層**：`pdx test go-race`（該套件）、`go-pkg` `./cmd/pdx ./internal/core`、`lint`、`arch-guard`。

---

## PR 2a：放行規則

### Task 2：`electron/browser-tunnel-guard.ts`、`electron/loopback-url.ts`

```ts
type Verdict = { allow: true } | { allow: false; why: 'target' | 'upgrade' | 'no-origin' | 'external' }
judgeHttp(method: string, url: string, headers: IncomingHttpHeaders): Verdict
judgeWebSocket(target: string, firstBytes: string): Verdict   // CONNECT 之後第一段的標頭
```

純函式，不碰網路。規則逐字照 §3.6 的表，寫法是「列出放行，其餘拒絕」。基準是 `p5-probe/main-3.cjs` 第 105–160 行，但有三處要更嚴：三個標頭都沒有就拒絕、主框架要同時有 `navigate`、帶 `Upgrade` 就拒絕。

- `Origin: null` 不算 loopback，也不算外部；只剩 `Sec-Fetch-Site` 能放行它。`Referer` 解析不了算外部。
- 目的地只收 `http:` 加 `isLoopbackHost`，拒絕帶帳密的網址。
- WebSocket：CONNECT 的目的地也要是 loopback；第一段要是 `GET … HTTP/1.1`、有 `Upgrade: websocket`、剛好一個 `Origin` 而且是 loopback。TLS（第一個 byte 0x16）拒絕。

**測試**：表格測試，§3.6 每一列至少一個放行、一個只差一個條件的拒絕；加上 `localhost.evil.com`、`127.0.0.1.evil.com`、`evil.com#localhost`、`169.254.169.254`、`127.0.0.2`、`0.0.0.0`、重複的 `Origin`、大小寫混用的標頭名。
**mutation**：每一列的每個條件各改壞一次，都要紅。

---

## PR 2b：通道、代理、session

### Task 3：讀位址與權杖、撥號

**`electron/presence/start.ts`**：`PresenceHandle` 加
```ts
/** main 內部用：undefined = 還沒收到過名單；null = 名單裡沒有這一台。 */
hostAccess(hostId: string): { origin: string; token: string | null } | null | undefined
```
做法：傳給 `registerPresenceIpc` 的 `reporter.setHosts` 包一層，原樣轉呼叫、原樣回傳，回傳 `'applied'` 時留下那份名單。`hosts.ts`、`reporter.ts`、`ipc.ts` 不改。測試：`ignored` 的名單不採用；換權杖後讀到新的；移除後是 `null`；既有 presence 測試一條都不改就通過。

**`electron/browser-tunnel.ts`**：
```ts
type DialResult = { ok: true; socket: Socket } | { ok: false; reason: HostErrorReason | 'other' }
dialTunnel(access: { origin: string; token: string | null }, port: number): Promise<DialResult>
```
用 `http`／`https` 的 `request`（依 origin）送 Upgrade，不經 agent，逾時 10 秒。`upgrade` 事件帶的 `head` 要 `unshift` 回 socket。對應：沒有權杖或 401 或 403 `admin_only` → `unauthorized`；404 → `unsupported`；502 `port_closed` → `port-closed`；連線錯誤、逾時 → `host-offline`；其他 → `other`。錯誤物件不往外帶（可能含標頭）。測試用真的本機 HTTP server，每一種對應一條，另加 `head` 不遺失、逾時會收掉 socket。

### Task 4：`electron/browser-host-proxy.ts`

```ts
startHostProxy(deps: {
  access: () => { origin: string; token: string | null } | null | undefined
  dial: typeof dialTunnel
}): Promise<HostProxy>
interface HostProxy {
  port: number; username: string; password: string
  failureOf(url: string): HostErrorReason | undefined
  close(): Promise<void>
}
```

- 綁 `127.0.0.1:0`；密碼是 `randomBytes(32)`，比對用 `timingSafeEqual`。沒帶或帶錯回 407，在看目的地之前。
- 一般要求：驗證 → `judgeHttp` → 拿掉 `Proxy-*` → 經通道轉送。`http.Agent({ keepAlive: true, timeout: 30_000 })` 的 `createConnection` 走 `dial`，每個 port 分開重用。標頭、狀態碼、body 都串流，不緩衝整份；client 中斷時上游一起中斷。
- 重用的閒置連線剛好被對方關掉時，只有沒有 body 的 GET／HEAD 重試一次。
- CONNECT：驗證 → 回 200 → 等第一段標頭（上限 16 KiB、10 秒）→ `judgeWebSocket` → 開通道 → 對拷。
- `pdx-check.localhost`：驗證過就回 204，不連 H。
- 規則拒絕回 403，body 是固定的一行 `Purdex blocked this request.`。
- `failureOf`：只記主框架導向（`Sec-Fetch-Dest: document`）因通道而失敗的，key 是去掉 `#` 的網址；同一個網址之後有任何真的回應就刪掉；最多 100 筆，超過丟最舊的。只在記憶體。
- 主機被移除：有連線時每 5 秒看一次 `access()`，是 `null` 就切斷全部連線（`start.ts` 只給讀取函式，沒有通知）。計時器 `unref`，沒有連線就停。
- `close()` 自己切斷每一條，包含 WebSocket（`closeAllConnections` 切不掉）。

**測試**（真的本機 server，`dial` 用假的）：沒帶／帶錯帳密；轉送後沒有 `Proxy-Authorization`；同一站 20 個要求重用連線；串流（回應還沒結束就收得到前段）；WebSocket 來回；被拒的要求 `dial` 一次都沒被呼叫；換權杖後下一條用新的；移除主機後 WebSocket 斷；`failureOf` 的記錄、刪除、開發站自己回的 502 不算；`close()` 後 port 連不上。

### Task 5：主機 session

**`electron/browser-session.ts`**：`ensureBrowserSession(partition, onWillDownload): Session`，把單一 `installed` 改成每個 partition 一次。一般 pane 傳 `BROWSER_PARTITION`，行為不變。

**`electron/browser-host-session.ts`**：
```ts
hostPartition(hostId: string): string     // 'persist:browser-host-' + sha256(hostId) 前 16 碼
class BrowserHostSessions {
  constructor(deps: { access: PresenceHandle['hostAccess']; onWillDownload })
  prepare(hostId: string): Promise<{ ok: true } | { ok: false; reason: HostErrorReason | 'other' }>
  failureOf(hostId: string, url: string): HostErrorReason | undefined
  onLogin(event, wc, details, authInfo, callback): void   // 由 main.ts 掛到 app 的 'login'
  closeAll(): Promise<void>
}
```

- `prepare`：`access` 是 `undefined`（App 剛啟動、名單還沒到）時最多等 10 秒，之後算 `host-missing`；`null` 立刻 `host-missing`。接著 §3.6 的固定順序：裝規則 → 啟動代理 → `setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:<port>', proxyBypassRules: '*;<-loopback>' })` → 預熱。同一台同時呼叫共用一個 Promise；失敗不快取；成功後再呼叫仍重看 `access`，移除了就回 `host-missing`。
- 預熱：`net.request({ session, url: 'http://pdx-check.localhost/' })`，用它自己的 `login` 給帳密，只給一次；不是 204 就關掉代理、回 `other`。
- `onLogin`：`isProxy`、host `127.0.0.1`、port 對得到某台代理、`wc` 存在且 `wc.session` 就是那台的 session，全部成立才 `preventDefault` 並給帳密。同一個 `wc` 對同一個網址 2 秒內再問，不處理。

**`electron/main.ts`**：建立 `BrowserHostSessions`（`access` 延遲讀 `presence`）、掛 `login`、`before-quit` 時 `closeAll`。這張 PR 還沒有人呼叫 `prepare`。

**測試**：兩個 partition 各裝一次規則、重複呼叫不重裝；只差大小寫的 hostId 得到不同 partition；`setProxy` 只在主機 partition 被呼叫，`defaultSession` 與 `persist:browser` 都沒有；原始碼守門：electron 非測試檔裡 `setProxy(` 只在這一個檔；順序；同時兩次只起一個代理；`onLogin` 每個條件各差一項時都沒有呼叫 `preventDefault` 與 callback；等待名單的三種結果。

**真 Electron**（隱藏視窗、暫存 userData、假 daemon）：用正式模組重跑 `p5-probe/run-3.sh` 的攻擊與正常情境，沒過的只能是 §6 列的那 4 項。另補：表單 POST 帶 `Origin: null` 加 `same-origin`；https 外部網站的 fetch、圖片、iframe、表單、WebSocket 打 H 的 loopback（自簽憑證只在測試的 session 放行）；一般 pane 的 localhost 仍直連、沒有經過代理。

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
- 測試：本機 id 與 wire id 來回；移除主機時改寫；沒有 `hostId` 的 pane 內容與指紋計算不變；序號與標記的既有守門測試更新。

### Task 8：main 端

- `ViewEntry`、`Snapshot`、`MiniWindowEntry` 加 `hostId?`。`manager.open(win, url, paneId, tabWindow, from, hostId)`；`miniWindows.open(parent, url, hostId)`。
- partition：有 `hostId` 用 `hostPartition`，沒有用 `BROWSER_PARTITION`。`attachPageWindows(wc, openTab, partition)`，沒有 guest 的彈出視窗用它。
- **同一個 paneId 換了主機**（回到新分頁後再選）：`open` 發現既有 view 或 snapshot 的 `hostId` 不同，就銷毀重建，不能沿用另一個 partition 的 view。
- 載入統一走一個方法。沒有 `hostId`：與現在完全相同。有 `hostId`：記下最新要載入的網址，等 `prepare`，完成後 entry 還在才載入最新的那個；等待中 `isLoading` 是 true，按停止就取消這次載入。目標是 https loopback 時不載入，直接設 `https-loopback`。
- 三個呼叫點都要改到：開啟、`navigate`、`reload`（還沒有頁面時）。`reload` 在 `prepare` 失敗過的 view 上要重新 `prepare`，否則「重試」沒有作用。
- `entry.error` 加選填 `reason`。`code` 給舊畫面與迷你視窗用：`port-closed` 是 -102，其餘 -2。這樣 `mini-browser.html` 不必改，只是文字較籠統。
- `did-navigate`：主機 pane、狀態碼 502、`failureOf` 查得到時，設 `error`、藏起 view，不記 `loaded`。`did-fail-load` 的網址是 https loopback 時改成 `https-loopback`。
- IPC：`browser-view:open` 多收第四個參數 `hostId`，不合格就整個拒絕，不能當成沒帶。preload 新增 `openHostBrowserView(url, paneId, from, hostId)`，`openBrowserView` 不變。
- `browser-view:open-in-tab` 送 `(url, hostId?)`。點連結與 `window.open`：`hostFor(url, entry.hostId)`；從迷你視窗移回：原本的 `hostId`，不重新判斷。`popOut` 傳原 pane 的 `hostId`。
- 選單的「在系統瀏覽器開啟」：主機 pane 而且目前頁面是 loopback 時 `enabled: false`；click 時再檢查一次。
- `cleanupForWindow` 不關代理，別的視窗可能在用。

**測試**：以上每一點；另外：等待期間 pane 關閉不載入、連改兩次網址只載入最後一個、換主機後舊 view 已關閉、一般 pane 從頭到尾沒有呼叫 `prepare`、不合格的 `hostId` 不會開出連 Mac 的 view、丟棄再還原仍是同一台、下載在主機 pane 照樣運作。

### Task 9：SPA 的 pane

- `BrowserPane` 收 `hostId`，有值時呼叫 `openHostBrowserView`；preload 沒有這個方法就顯示既有的「不支援」，**不能退回 `openBrowserView`**。`register-modules/index.tsx` 傳入，並以 `hostId` 當 React key 的一部分。
- `useElectronIpc.ts`：`open-in-tab` 的 `hostId` 照收到的用。`openBrowserTab(url, hostId?)` 不自己判斷。
- `BrowserLoadError` 有 `reason` 時顯示 §3.7 的文字，帶主機名稱與 port；主機已不在清單時不顯示名稱。中英文各六條。
- 測試：六種文字、不支援、一般 pane 呼叫的參數與現在相同。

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

**人工驗收**（使用者或 lead 看）：在 mlab 起一個只綁 loopback 的 vite，從 Mac 的 App 點終端機裡的連結；改檔後 HMR 生效；關掉 vite 看到「沒有服務」，重開後「重試」成功。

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
