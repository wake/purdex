# 連結停留預覽 PR2：electron 主行程的 link-preview 抓取（計畫）

spec：`docs/specs/2026-12-27-link-hover-preview-spec.md`（「切分」的 PR2 列、「IPC 契約」整節）。安全條件以 lead 的 brief `brief-link-preview.md` §2 第 2 點為準，ready 時逐條對到 file:line。

這張沒有 UI。只有主行程的抓取、IPC 頻道、preload 一個方法、renderer 的型別。`webPreferences`、CSP、sandbox、`webSecurity` 都不動。

## 現況

- 最接近的先例是 `electron/avatar-fetch.ts`＋`avatar-ipc.ts`（#3443），做法是依賴注入 `fetch`、逐跳檢查轉址、串流讀並設上限、IPC 參數不信任。
- 但它用 Electron 的 `net.fetch`，檔頭的 RESIDUAL RISK 寫明了它**沒辦法釘住連線的位址**。avatar 能接受，是因為它只連三個固定的公開主機；link-preview 要抓任意網址，brief 規定「連線要連到剛剛檢查過的那個 IP」。所以這張**不用 `net.fetch`**，改用 Node 的 `http`／`https.request`，自己提供 `lookup`。
- 這樣也順帶符合「不帶 cookie、不用使用者的 session」：Node 的請求本來就沒有 Electron 的 session、cookie jar 與系統 proxy。
- 視窗：`WindowManager`（`electron/window-manager.ts`）的 `getAllWindows()` 回傳它管理、尚未銷毀的 SPA 視窗。mini window 由 `MiniBrowserWindowManager` 管，不在這份清單裡。
- 測試：electron 的 vitest 一次一個檔，`cd spa && npx vitest run --root .. electron/<檔>.test.ts`（#3443 的跑法），經 `pdx test --adhoc`。
- 型別檢查：`tsc-force` 不涵蓋 `electron/`，`--adhoc` 只在 mlab 本機跑，`electron:build`（esbuild）也不做型別檢查。也就是 `electron/` 目前從來沒有被型別檢查過。lead 的決定見「型別檢查」一節。

## 設計

新增五個檔（各自有測試檔），每個檔只做一件事：

| 檔 | 職責 |
|---|---|
| `electron/link-preview-address.ts` | 網址驗證與位址分類，都是純函式 |
| `electron/link-preview-fetch.ts` | 解析 DNS、逐跳抓取、釘住 IP、逾時、本體上限、只收 HTML |
| `electron/link-preview-meta.ts` | 從 HTML 取出 title／description／siteName，純函式 |
| `electron/link-preview.ts` | 快取、同一網址併成一個請求、IPC handler（含 sender 判斷）、失敗一律 null |
| `electron/link-preview-ipc.ts` | 接上 `ipcMain`、Node 的 `dns`／`https`、`BrowserWindow`、`WindowManager` |

另外修改：`electron/main.ts`（呼叫 `registerLinkPreviewIpc(windowManager)`）、`electron/preload.ts`（`fetchLinkPreview`）、`spa/src/types/electron.d.ts`（`LinkPreview` 型別與選用的 `fetchLinkPreview?`）。

### 1. 網址（`link-preview-address.ts`）

`parsePreviewUrl(raw: unknown): URL | null`：
- 不是字串，或長度超過 2048 → null。
- `new URL()` 失敗 → null。
- `protocol` 不是 `http:`／`https:` → null。
- `username` 或 `password` 不是空字串（`user:pass@`、`user@`）→ null。
- 主機名用 WHATWG URL 正規化之後的值。`http://2130706433/`、`http://0x7f.1/`、`http://017700000001/` 會被 URL 解析成 `127.0.0.1`，於是在下一步被位址防護擋掉。十進位、八進位、十六進位的 IP 寫法不必另外處理，但每一種都要有測試。

### 2. 位址分類（`link-preview-address.ts`）

`isPublicAddress(ip: string): boolean`：只有公開的單播位址回 true，其餘一律 false，無法解析的字串也是 false。用 Node 的 `net.isIPv4`／`isIPv6` 判斷類型，自己把位址轉成數字做前綴比對，不用 `BlockList`（它對 IPv4-mapped 的行為沒有保證，自己寫也比較好測）。

- **IPv4 擋掉**：`0.0.0.0/8`、`10/8`、`100.64/10`（CGNAT，tailnet 在這裡）、`127/8`、`169.254/16`、`172.16/12`、`192.0.0/24`、`192.0.2/24`、`192.168/16`、`198.18/15`、`198.51.100/24`、`203.0.113/24`、`224/4`（多播）、`240/4`（含 `255.255.255.255`）。
- **IPv6**：先展開成 8 組 16 位元（支援 `::` 與尾端的點分 IPv4）。
  - `::ffff:0:0/96`（IPv4-mapped）→ 取出內嵌的 IPv4，照 IPv4 的規則判斷。
  - 其餘只放行 `2000::/3`（全球單播），再擋掉 `2001::/32`（Teredo）、`2001:db8::/32`（文件用）、`2002::/16`（6to4，可能內嵌私有 IPv4）。
  - 所以 `::`、`::1`、`fe80::/10`、`fc00::/7`、`ff00::/8`、`64:ff9b::/96`（NAT64）都在 `2000::/3` 之外，一律擋。代價：只有 NAT64 的 IPv6 網路上看不到預覽，只顯示網址，這和「抓不到資料」的表現相同。
- 帶 zone 的 IPv6（`fe80::1%en0`）→ false。

### 3. 抓取（`link-preview-fetch.ts`）

```ts
export interface ResolvedAddress { address: string; family: 4 | 6 }
export interface PreviewFetchDeps {
  /** 解析主機名的所有位址。App 裡是 dns.promises.lookup(host, { all: true, verbatim: true })。 */
  resolve: (hostname: string) => Promise<ResolvedAddress[]>
  /** 對已檢查過的位址發一個 GET。App 裡是 Node 的 http/https.request，測試裡是假的。 */
  request: (url: URL, pinned: ResolvedAddress, signal: AbortSignal) => Promise<PreviewResponse>
}
export interface PreviewResponse { status: number; headers: Record<string, string | undefined>; body: AsyncIterable<Uint8Array>; destroy(): void }
export async function fetchPreviewHtml(url: URL, deps: PreviewFetchDeps): Promise<string | null>
```

- **整體逾時 5 秒**：一個 `AbortSignal.timeout(5000)` 涵蓋 DNS、所有轉址、讀完本體。DNS 用 `Promise.race` 搭配 signal，逾時就回 null。
- **每一跳**（含第一跳）：
  1. 主機名是 IP 字面值（URL 會把 IPv6 包成 `[...]`，去掉中括號再判斷）時，直接分類，不查 DNS。Node 的 `net.connect` 遇到 IP 字面值本來就不會呼叫 `lookup`，所以這一步一定要自己做。
  2. 否則 `deps.resolve(hostname)`。結果是空的，或**任何一個**位址不是公開位址 → null。
  3. 用第一個位址呼叫 `deps.request(url, pinned, signal)`。
- **轉址**：301／302／303／307／308 → 先 `destroy()` 這個回應；`Location` 以目前網址為基準解析，再整個重跑 `parsePreviewUrl`（protocol、帳密、長度），然後回到步驟 1 重做位址檢查。最多跟 3 次，第 4 次轉址 → null。沒有 `Location` → null。
- **狀態不是 200** → `destroy()`，null。
- **Content-Type** 的 media type 不是 `text/html` → `destroy()`，null。
- **本體上限 1 MB**：`Content-Length` 宣告超過就直接 `destroy()`；串流讀的時候累計位元組，一超過就 `destroy()` 回 null，不是讀完才量。
- **字元編碼**：依序看 Content-Type 的 `charset`、前 1024 位元組裡的 `<meta charset>`／`http-equiv`，都沒有就用 UTF-8。`TextDecoder` 不認得那個 label 時也退回 UTF-8。
- 任何 throw（DNS 失敗、連線錯誤、TLS 錯誤、abort）→ null。不記 log。

**App 裡的 `request`**（放在 `link-preview-ipc.ts`，因為它要用 Node 模組）：
- `(url.protocol === 'https:' ? https : http).request(url, { method: 'GET', agent: false, signal, lookup, headers, servername })`。
- `lookup` 一律回傳 `pinned`，不再查一次 DNS。Node 24 的 `autoSelectFamily` 預設開，會用 `{ all: true }` 呼叫 lookup、期待拿到陣列，所以兩種呼叫法都要接：`opts.all ? cb(null, [pinned]) : cb(null, pinned.address, pinned.family)`。
- `servername` 是原本的主機名：TLS 的 SNI 與憑證驗證照主機名做，不是照 IP。
- `agent: false`：每次都開新連線，不重用連線池裡可能連到別處的 socket。
- headers：`User-Agent: Mozilla/5.0 (compatible; LinkPreview/1.0)`（通用字串，不帶使用者名稱、主機名、專案名）、`Accept: text/html`、`Accept-Encoding: identity`（不處理壓縮）。不帶 Cookie、Authorization、Referer。

### 4. 取欄位（`link-preview-meta.ts`）

`extractPreview(html: string): LinkPreview`：
- 只看 `</head>` 之前；沒有 `</head>` 就看前 256 KB。
- 用正規表示式抓 `<meta ...>` 標籤，自己解析屬性（雙引號、單引號、無引號），只認 `property`／`name` 與 `content`。
- title：`og:title`，沒有就用 `<title>` 的文字。description：`og:description`，沒有就用 `name=description`。siteName：`og:site_name`。
- 解碼常見的 HTML 實體（`&amp; &lt; &gt; &quot; &#39; &apos; &nbsp;`、`&#NN;`、`&#xNN;`），合併空白、去頭尾空白。
- 截斷：title 200、description 300、siteName 100 字元，用 code point 計，不切斷 surrogate pair。空字串的欄位不放進結果。
- 回傳的是純文字，不留下任何 HTML。renderer 只會把它當文字顯示（PR3）。

### 5. 快取、併請求、handler（`link-preview.ts`）

```ts
export type LinkPreview = { title?: string; description?: string; siteName?: string }
export function createLinkPreviewService(deps: PreviewFetchDeps & { now: () => number }): {
  get(raw: unknown): Promise<LinkPreview | null>
}
export function isSpaMainFrame(event: SenderLike, spaWindows: readonly unknown[], windowOf: (wc: unknown) => unknown): boolean
```

- 快取的鍵是 `parsePreviewUrl(raw).href`（正規化之後的網址）。
- 成功（且至少有一個欄位）存 10 分鐘；`null`，或三個欄位全空，存 1 分鐘。讀取時過期就刪掉。
- 上限 200 筆，用 `Map` 的插入順序，超過就刪最舊的。
- **同一網址同時只有一個請求**：`inFlight: Map<href, Promise>`。第二個呼叫拿同一個 promise，結束後從 map 移除。
- **全域同時請求上限 4**（比照 avatar 的 `MAX_CONCURRENT`）：超過就直接回 null、不快取，避免異常的 renderer 一次塞爆。
- `isSpaMainFrame`：`event.sender` 已銷毀 → false；`event.senderFrame` 為 null 或不等於 `event.sender.mainFrame` → false；`windowOf(event.sender)` 不在 `spaWindows` 裡 → false。
- handler：sender 不對 → null；`get()` 外面包 try/catch → null。不回錯誤細節，不記 log。

### 6. 接線（`link-preview-ipc.ts`、`main.ts`、`preload.ts`、`electron.d.ts`）

```ts
export function registerLinkPreviewIpc(windowManager: WindowManager): void {
  const service = createLinkPreviewService({ resolve, request, now: Date.now })
  ipcMain.handle('link-preview:fetch', (event, url: unknown) =>
    isSpaMainFrame(event, windowManager.getAllWindows(), (wc) => BrowserWindow.fromWebContents(wc as WebContents))
      ? service.get(url) : null)
}
```

- `main.ts` 在 `registerAvatarIpc()` 旁邊呼叫。
- preload：`fetchLinkPreview: (url: string) => ipcRenderer.invoke('link-preview:fetch', url)`。
- `electron.d.ts`：`export interface LinkPreview { title?: string; description?: string; siteName?: string }`，並加上 `fetchLinkPreview?: (url: string) => Promise<LinkPreview | null>`。設成選用的理由和 `fetchAvatar?` 一樣：比 SPA 舊的 App 沒有這個 bridge。

## 測試（TDD，一個檔一個 commit）

全部用注入的假 DNS 與假 HTTP，**不對外連線**。`link-preview-ipc.ts` 只有接線，不寫單元測試（比照 `avatar-ipc.ts`），但 `request` 裡的 lookup 釘選要抽成一個小函式 `pinnedLookup(pinned)` 放進 `link-preview-fetch.ts` 並測它（`all: true` 與否兩種呼叫法）。

1. `link-preview-address.test.ts`
   - 網址：非字串、超長、非 http(s)（`file:`、`javascript:`、`data:`、`ftp:`）、`user:pass@`、`user@` 都回 null；合法的回 URL。
   - 十進位、八進位、十六進位、縮寫的 IPv4 寫法經 URL 正規化之後是 `127.0.0.1`。
   - 位址：brief 列的每一個範圍至少各一個例子，加上範圍邊界兩側各一個（例如 `100.63.255.255` 是公開位址、`100.64.0.0` 不是）；`::1`、`::`、`fe80::1`、`fc00::1`、`fd12::1`、`ff02::1`、`::ffff:127.0.0.1`、`::ffff:7f00:1`、`::ffff:10.0.0.1`、`64:ff9b::a00:1`、`2002:a00:1::`、`2001:db8::1`、帶 zone 的位址都擋；`8.8.8.8`、`2606:4700::1111`、`::ffff:8.8.8.8` 放行；垃圾字串擋。
2. `link-preview-fetch.test.ts`
   - 任何一個解析結果是私有位址 → null，而且沒有呼叫 `request`。
   - IP 字面值主機（`http://127.0.0.1/`、`http://[::1]/`）不呼叫 `resolve` 就被擋。
   - `request` 收到的 `pinned` 就是檢查過的那個位址（DNS rebinding：`resolve` 第二次呼叫會回私有位址，但不應該有第二次呼叫）。
   - 轉址：每一跳都重新 resolve；轉到私有位址、`file:`、帶帳密的網址 → null；跟 3 次成功，第 4 次 → null；沒有 `Location` → null；相對路徑的 `Location`。
   - 被拒的回應都有 `destroy()`。
   - 非 200、非 `text/html` → null。
   - 本體：宣告超過 1 MB → null，而且沒有讀；串流超過 1 MB → null，並在超過的那一塊就停（之後的 chunk 沒被讀）。
   - 逾時：`resolve` 或 `request` 一直不回 → 5 秒後 null（fake timers）；慢慢送的本體，總時間超過 5 秒 → null。
   - 編碼：Content-Type 的 charset、`<meta charset>`、未知 label 退回 UTF-8（用 Big5 的位元組測）。
   - `pinnedLookup`：`all: true` 回陣列，沒有 `all` 回 `(address, family)`。
3. `link-preview-meta.test.ts`：og 優先、退回 `<title>`／`name=description`；單引號、無引號、屬性順序顛倒；實體解碼；截斷 200／300／100 而且不切斷 emoji；`<head>` 之外的 meta 不算；`<script>` 裡的假 meta 不算（只看 head 之前，而 script 在 head 裡時也要能排除：先移除 `<script>…</script>` 與 `<!-- -->`）；結果沒有 `<`、`>`。
4. `link-preview.test.ts`
   - 快取：成功 10 分鐘內不再抓，10 分鐘後再抓；null 1 分鐘（fake `now`）；第 201 筆把最舊的擠掉。
   - 同一網址同時兩個呼叫只抓一次，兩邊拿到同一個結果；不同網址各抓一次。
   - 同時上限 4：第 5 個回 null 而且不快取。
   - sender：子框架被拒、非 WindowManager 的視窗被拒、兩個不同的合法 SPA 視窗的主框架都接受、sender 已銷毀被拒、`senderFrame` 為 null 被拒。
   - handler：參數不是字串回 null；`deps` 丟例外回 null。

## 檔案數與行數估計

新增 9 個檔（5 個正式檔、4 個測試檔）、修改 3 個檔，加上這份 plan，共 13 檔。正式碼約 350 行、測試約 450 行。如果超過 800 行，就把 `link-preview-meta.ts` 與它的測試拆到 PR2b，先回報。

## PR 層

- electron 的 vitest：5 個測試檔各跑一次（`pdx test --adhoc`）。
- `spa/src/types/electron.d.ts` 有改：`spa-related` 對它跑一次、`tsc-force`。
- eslint：改到的 spa 檔（electron/ 不在 spa 的 eslint 範圍內）。
- electron 的型別檢查：見下一節。
- 出版檢查期間（lead 通知「已部署」之前）不送重工作，只跑單一測試檔。

## 型別檢查（lead 12-28 決定）

不放進這張。814 部署完、lead 通知可以送重工作之後，另開一個小 worktree，在 `.wwd/tasks.toml` 加 `tsc-electron`（labels 照 `tsc-force`、`cwd = "electron"`、`--noEmit`），從那裡先送一次量測：
- 綠 → 開一張只有 `tasks.toml` 的小 PR，合併後這張的 PR 層加跑它。
- 紅 → 不開 PR，把錯誤數與分布的檔回報 lead，開 issue（chore＋electron，Backlog）記「electron/ 沒有任何型別檢查」；這張照 #3443 的先例只跑 electron 的 vitest。
- 跑不起來（worker 上沒有 electron 的相依）→ 回報 lead，不改 worker 或共用設定。

## 未決

無。
