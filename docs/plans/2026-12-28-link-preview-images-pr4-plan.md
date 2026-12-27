# 連結停留預覽 PR4：縮圖與 favicon（計畫）

spec：`docs/specs/2026-12-27-link-hover-preview-spec.md`（IPC 契約的 `image?`／`favicon?`、欄位上限）。動 `electron/`（link-preview 相關檔）與 `spa/`（卡片、renderer 快取、型別）。lead 12-28 要求先看 plan 再動工，下面「lead 要交代的六點」逐條對應；lead 看過草稿後補的七點（12-28）也已併入，見文末第二張表。決定：**一次 IPC**（文字最多多等 3 秒，lead 同意）。

## 現況

- `electron/link-preview-fetch.ts:56` `fetchPreviewHtml(url, deps)`：網址規則、位址防護、DNS 釘選、3 次轉址、5 秒總期限、identity 編碼、`text/html`、1 MB。回傳只有 HTML 字串，**不含轉址後的最終網址**。
- `electron/link-preview-meta.ts`：只取 title／description／siteName；不看 `<link>`。
- `electron/link-preview.ts`：快取 200 筆（不限位元組）、同時最多 4 個「預覽」。
- renderer：`spa/src/lib/link-preview/preview-cache.ts` 100 筆（不限位元組），`clean()` 只收三個字串欄位。
- **CSP：repo 裡沒有任何 CSP**（`spa/index.html`、electron 的 `onHeadersReceived`、daemon 都沒有；`grep -rn "Content-Security-Policy\|img-src"` 無結果），所以 `data:` 圖片不會被擋；persona 頁的 `fetchAvatar` 已經在顯示 data URL。這張不加、不改 CSP。

## 設計

### 1. 抓取共用一套（`link-preview-fetch.ts`）

把 `fetchPreviewHtml` 的主體抽成 `fetchPreviewBody(url, deps, accept)`：

```ts
interface Accept { types: readonly string[]; maxBytes: number; timeoutMs: number }
export async function fetchPreviewBody(url: URL, deps: PreviewFetchDeps, accept: Accept): Promise<{ bytes: Uint8Array; type: string; url: URL } | null>
export async function fetchPreviewHtml(url, deps): Promise<{ html: string; url: URL } | null>  // 回傳加上最終網址
```

- 網址規則、位址防護、DNS 釘選、轉址、identity 編碼、宣告長度與逐塊累計的上限全部不變，只把「收哪些 content-type、多大、多久」變成參數。HTML：`text/html`、1 MB、5 秒（照舊）。
- 圖：`image/png`、`image/jpeg`、`image/gif`、`image/webp`；**image 512 KB**（lead：256 KB 會擋掉不少常見 100～500 KB 的 JPEG og:image）、favicon 32 KB；**每張圖 3 秒**（見 §4）。
- **送出的 header 與 HTML 相同，只有 `accept` 依種類不同**：同一個 UA、`accept-encoding: identity`，不帶 Referer、cookie、Authorization（請求由 `link-preview-node.ts` 的同一支 `request` 發出，`agent:false`、不經使用者 session）。`accept`：HTML 照舊 `text/html`，圖改送 `image/png,image/jpeg,image/gif,image/webp`（codex plan review #1：寫死 `text/html` 會讓做內容協商的伺服器回 HTML 或 406）。`accept` 由 `Accept.types` 組出來傳給 `request`（`link-preview-node.ts:47` 現在寫死）。測試斷言兩種請求的 header 集合（鍵與值），差別只有 `accept`。
- **DNS 釘選**：圖片請求走同一支 `fetchPreviewBody`，所以同樣是「解析 → 全部公開才放行 → 用第一個位址連線、request 的 `lookup` 只回那個位址」（`link-preview-fetch.ts:69`、`link-preview-node.ts:40`）。這要有圖片自己的測試（見測試第 4 項），不能只靠共用函式。
- **既有 HTML 測試不得刪改**：`link-preview-fetch.test.ts` 的位址與轉址測試只改回傳形狀（`string` → `{ html, url }`），斷言內容不動；PR 說明逐一列出改了哪些測試與原因。
- 回傳的 `url` 是轉址後的最終網址（每一次 `Location` 以前一跳網址為基準解析，最後那一個），用來解析頁面裡的相對網址。

### 2. 取圖片網址（`link-preview-meta.ts`）

- `og:image`（`property`／`name`），沒有再看 `og:image:url`、`twitter:image`。
- favicon：`<link rel=…>` 的 `rel` 以空白切開後含 `icon`（涵蓋 `icon`、`shortcut icon`）或 `apple-touch-icon`；多個時取第一個 `type` 不是 `image/svg+xml`／`image/x-icon`／`image/vnd.microsoft.icon` 的。**不抓預設的 `/favicon.ico`**（lead 同意：ICO 不在白名單）。
- `extractPreview` 回傳多兩個欄位 `imageUrl?`、`iconUrl?`（屬性值先經同檔的 `decodeEntities`（`link-preview-meta.ts:80`）解碼，`&amp;` → `&`，再去前後空白；長度上限 2048；沿用同一個線性掃描；`<link` 與 `<meta` 共用 `parseAttrs`）。
- 解析：`new URL(raw, 最終頁面網址)` 再過 `parsePreviewUrl`（http(s)、長度、無帳密）；不過就丟那一欄。`data:` 網址一律不收（不讓頁面直接塞圖）。
- **沒有任何文字欄位時整筆是 `null`，也不抓圖**（照舊 `link-preview.ts:27` 的規則）：卡片只顯示網址，與「抓不到資料」相同；圖只在已經有標題、站名或描述時才去抓，省下兩個請求。spec「卡片內容」的縮圖是「有才顯示」，不單獨成卡。

### 3. 檔頭判斷：MIME 與像素尺寸（新檔 `link-preview-image.ts`）

**主行程不解碼圖片**：只用下面手寫的檔頭判讀；不對不受信任的位元組呼叫 `nativeImage`、`sharp` 或任何解碼函式。解碼只發生在 renderer（SPA 視窗是 sandbox＋contextIsolation）。

```ts
export const MAX_IMAGE_PIXELS_SIDE = 2048
export function sniffImage(bytes: Uint8Array): { mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; width: number; height: number } | null
export function toDataUrl(bytes: Uint8Array, mime: string): string
```

- **MIME 用 magic bytes 判出來的那個**，不用回應標頭（lead 第 2 點）：PNG `89 50 4E 47 0D 0A 1A 0A`、JPEG `FF D8 FF`、GIF `GIF87a`／`GIF89a`、WebP `RIFF????WEBP`。標頭只用來在讀 body 之前先擋明顯不是圖的回應（§1 的 `types`）；兩者不一致時以 magic bytes 為準，判不出來就丟。
- **寬高從檔頭讀**（lead 第 1 點），讀不出來或任一邊 > 2048 就丟那一欄：
  - PNG：IHDR 必須緊接在簽章後（offset 12 是 `IHDR`），寬 16–19、高 20–23（big-endian）。
  - GIF：logical screen，寬 6–7、高 8–9（little-endian）。
  - JPEG：從 offset 2 逐段走 marker。先跳過連續的 `FF` 填充位元組；`01`（TEM）與 `D0`–`D7`（RST）是沒有長度的獨立 marker，只前進 2；`D8`（SOI 重現）→ 丟；其餘讀 2 位元組長度，遇到 SOF0–SOF15（排除 C4 DHT、C8 JPG、CC DAC）讀高 `+5..+6`、寬 `+7..+8`（SOF 段長度至少 8）；遇到 SOS（`DA`）或 EOI（`D9`）還沒看到 SOF → 丟。marker 不是以 `FF` 開頭、段長度 < 2、或任何讀取超出 buffer → 丟。每一步至少前進 1 個位元組，所以一定結束。
  - WebP：先驗容器：`RIFF` 的 size（offset 4–7，LE）要 ≥ 12 而且 `size + 8 ≤ 實際長度`；第一個 chunk 的宣告長度（offset 16–19）要 ≤ 剩下的位元組，且至少：`VP8 ` 10、`VP8L` 5、`VP8X` 10。然後：`VP8 `（lossy）：offset 20 的最低位元必須是 0（key frame），offset 23–25 必須是 `9D 01 2A`，寬高是 26–27、28–29 的低 14 位元；`VP8L`：offset 20 是 `2F`，接下來 28 位元是 (寬-1)、(高-1) 各 14 位元；`VP8X`：canvas 寬 24–26、高 27–29（24 位元 little-endian，加 1）。
  - 寬或高是 0 也丟。
- 測試用手造的最小 header（每種格式一組合法、一組超過 2048、一組截斷），不放真的圖檔。

### 4. 請求數與時間上限（`link-preview.ts`，lead 第 4 點）

- 並行上限改成算**請求**而不是預覽：一個計數器 `MAX_REQUESTS = 4`，HTML、image、favicon 每個請求都要先拿到一個名額。**拿名額是 `tryAcquire`，不排隊**：拿不到就立刻放棄。HTML 拿不到 → 整筆 `null`（照舊，不快取）；圖拿不到 → 只丟那一欄。
- 名額在 `fetchPreviewBody` 外面拿、在 `finally` 還：DNS、request、讀 body、轉址、逾時、throw 每一條結束路徑都經過同一個 `finally`；一個請求的轉址在同一個名額裡跑，不另拿。既有的 `inFlight`（同 URL 併請求）保留：同一個網址同時被要兩次只跑一組 HTML＋圖。
- 一個預覽最多 3 個請求：HTML 之後，image 與 favicon **同時**抓，各自 3 秒期限。
- **整體時間上限 8 秒**：HTML 最多 5 秒＋圖最多 3 秒。renderer 只呼叫一次 IPC、拿到的是完整結果，所以卡片最多等 8 秒才有文字。
  - 替代方案（我傾向不做，列給 lead 判斷）：拆成兩次 IPC，文字先回、圖另一次。好處是文字不必等圖；代價是多一個頻道與它的 sender 檢查、renderer 要處理兩段式更新。PR3 的卡片在文字回來前本來就只顯示網址，多等最多 3 秒可以接受。
- 圖失敗不影響文字（lead 第 6 點）：圖的錯誤、逾時、類型不對、尺寸過大都只讓那一欄缺席。
- **刻意的**：圖只因為「拿不到名額或逾時」而缺席時，整筆照樣快取 10 分鐘，不為這種情況另訂較短的期限。理由：多一種期限就多一條快取規則與測試；10 分鐘內同一個連結通常不會再被停留，就算再停留，少一張縮圖也不影響判斷。

### 5. 快取的位元組上限（lead 第 3 點）

- **計量單位**：data URL 只含 ASCII，字串長度＝它的位元組數；文字欄位用字串長度（JS 的 UTF-16 單位）近似，最多 600 個 code point，相對圖片可忽略。
- **每一條刪除路徑都扣回總量**：覆寫同一個網址、筆數上限淘汰、位元組上限淘汰、到期時刪除、renderer 的 reset（總量歸零）。實作上用一組 `put`／`drop` 包住 Map，刪除只經過 `drop`。
- 主行程：除了 200 筆，再加**總位元組上限 32 MB**。寫入後從最舊的刪到總量 ≤ 32 MB。單筆最大約 (512＋32) KB × 4/3 ≈ 725 KB，所以 32 MB 至少放得下約 45 筆完整的預覽。
- renderer：100 筆以外加**總量 16 MB**（約 22 筆最大的），同樣從最舊的刪。
- `clean()`（renderer）多收 `image`、`favicon`，但**只收符合 `^data:image/(png|jpeg|gif|webp);base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$`、base64 部分不是空的，而且長度在上限內**的字串（image ≤ 700,000、favicon ≤ 44,000 字元，即 512 KB／32 KB 的 base64 再留一點餘量）；其他一律丟那一欄。renderer 永遠拿不到遠端網址。

### 6. 卡片（`spa/src/components/LinkHoverCard.tsx`）

- 由上到下：縮圖（有才顯示，寬度撐滿卡片、`max-h-40`、`object-cover`、圓角）、標題、站名（favicon 在站名前面，16×16）、描述。
- `<img src={dataUrl} alt="">`：只會是 data URL；`alt=""`（裝飾用，標題已經是文字）；`draggable={false}`、`referrerPolicy` 不需要（不是遠端）。
- 圖載入失敗（`onError`）就隱藏那張圖。
- 有圖時高度變了：沿用 PR3 的量高度重算位置。

### 7. 型別

- `electron/link-preview-meta.ts` 的 `LinkPreview` 加 `image?`、`favicon?`；`spa/src/types/electron.d.ts` 的 `ElectronLinkPreview` 同步加。

## lead 要交代的六點對照

| lead 的點 | 本 plan |
|---|---|
| 1 像素尺寸上限，主行程從檔頭讀寬高 | §3，2048×2048，讀不出來就丟 |
| 2 MIME 用 magic bytes | §3 |
| 3 快取位元組上限，兩層 | §5：主行程 32 MB、renderer 16 MB |
| 4 每個預覽最多多兩個請求、算進同一個並行上限、整體時間上限 | §4：信號量 4 個請求、HTML 5 秒＋圖 3 秒＝8 秒 |
| 5 CSP 不含 data: 就停下回報 | 現況：沒有 CSP，不擋 data:；不改 |
| 6 圖抓不到不影響文字；不收 SVG、ICO；不抓 /favicon.ico | §2、§4 |

### lead 補的七點（看過草稿後）

| # | 內容 | 本 plan |
|---|---|---|
| 1 | 圖片這條路的位址防護要有自己的測試 | 測試第 4 項的「圖片位址防護」整組 |
| 2 | 圖片請求 header 與 HTML 一樣精簡，測試斷言 header 集合 | §1、測試第 2 項 |
| 3 | 抽 `fetchPreviewBody` 時 HTML 既有測試只改回傳形狀，PR 說明列出 | §1、PR 層 |
| 4 | 主行程不解碼圖片 | §3 開頭 |
| 5 | image 上限 512 KB，連帶 renderer 長度與快取估算 | §1、§5 |
| 6 | 圖因名額或逾時缺席時整筆照樣快取 10 分鐘，寫明刻意 | §4 |
| 7 | 截圖：假資料、假 bridge、不對外連線 | PR 層 |

### codex plan review（`task-my67kuhh-8oscpt`）的十條

| # | 內容 | 處理 |
|---|---|---|
| 1 | 圖片請求仍送 `accept: text/html` | §1：`accept` 依種類，其餘 header 相同 |
| 2 | 只有圖沒有文字的結果 | §2：整筆 `null`、不抓圖 |
| 3 | WebP 沒驗容器與 chunk 長度、key frame | §3 WebP、測試 1 |
| 4 | JPEG 填充位元組與獨立 marker | §3 JPEG、測試 1 |
| 5 | 圖片網址沒解 HTML entity | §2：先 `decodeEntities` |
| 6 | 名額的取得、釋放、與 inFlight 的關係 | §4、測試 4 |
| 7 | 「位元組」的定義與每條刪除路徑的扣回 | §5、測試 4／5 |
| 8 | 圖片請求的 DNS 釘選沒有自己的測試 | §1、測試 4 |
| 9 | data URL regex 不是嚴格的 base64 | §5、測試 5 |
| 10 | 最終網址的解析案例不足 | §1、測試 2／4 |

## 測試（TDD，一個檔一個 commit）

1. `link-preview-image.test.ts`：四種格式各自的合法 header 讀出正確寬高；> 2048 丟；寬或高是 0 丟；截斷丟；magic bytes 與宣告類型不同時以 magic 為準；SVG（`<svg`）、ICO（`00 00 01 00`）、空 buffer 丟。
   - JPEG：SOF 前有 APP0／APP1、DQT 段；連續 `FF` 填充；TEM 與 RST 獨立 marker；SOF 前遇到 SOS 或 EOI 丟；SOI 重現丟；尾端只剩一個 `FF` 丟；段長度 0／1／超出 buffer 丟；全部在 50 ms 內結束。
   - WebP：RIFF size 太小或大於實際長度丟；chunk 宣告長度大於剩下的、或小於該格式的最小值丟；VP8 非 key frame 丟；VP8 起始碼錯丟；VP8L 簽章錯丟。
2. `link-preview-fetch.test.ts`（擴充）：`fetchPreviewBody` 對圖：類型白名單、512 KB／32 KB 上限（宣告與逐塊）、3 秒期限；回傳最終網址：經過轉址、`Location` 是相對路徑、跨 origin 的轉址；HTML 路徑的既有 41 個測試只改回傳形狀照過。`link-preview-node.test.ts`：圖片請求送出的 header 集合與 HTML 相同（UA、`accept-encoding: identity`，沒有 Referer、cookie、Authorization）。
3. `link-preview-meta.test.ts`（擴充）：og:image／twitter:image 的優先順序、`<link rel>` 的各種寫法、跳過 SVG／ICO 類型、`data:` 不收、長度上限。
4. `link-preview.test.ts`（擴充）：相對網址以最終頁面網址解析（`a.png`、`/a.png`、`../a.png`、`?v=2`、`//cdn.example/a.png`；最終網址有沒有目錄尾斜線兩種），解析後過 `parsePreviewUrl`；只有圖沒有文字的頁面 → `null` 而且圖一次都沒抓；圖失敗不影響文字；整體不超過 8 秒（假時鐘）。
   - 名額：4 個請求在飛時圖拿不到名額只丟那一欄；第 5 個預覽的 HTML 拿不到名額 → `null` 且不快取；image 與 favicon 同時各占一格；請求失敗、逾時、throw 之後名額都回來（之後能再拿滿 4 個）；轉址不多占名額；同一個網址同時要兩次只有一組 HTML＋圖的請求。
   - 位元組上限：32 MB 從最舊的刪；覆寫同一個網址、到期刪除之後總量正確（之後再寫入不會提早淘汰）。
   - **圖片的 DNS 釘選**：image 與 favicon 各自：主機解析出多個全公開位址時，假 request 收到的 `lookup` 回的是第一個位址，而且 request 期間不再呼叫 DNS。
   - **圖片位址防護**（lead 第 1 點；公開頁面叫 App 去打內網的那條路，不能只靠「共用同一支函式」保證）：頁面在公開主機，`og:image` 或 icon 指向 loopback（`127.0.0.1`、`localhost` 解析到 127.0.0.1）、私有網段（10/8、172.16/12、192.168/16）、`169.254.169.254`、100.64/10、`::1`、fc00::/7、IPv4-mapped（`::ffff:10.0.0.1`）；圖片網址轉址到上述位址；scheme 是 `file:`、`data:`、`javascript:`、`blob:`；帶帳密的網址。每一種都斷言：**假 HTTP 對那個主機一次都沒被呼叫**、那一欄缺席、文字照樣回來。
5. `spa` `preview-cache.test.ts`（擴充）：data URL 白名單（拒絕：遠端網址、`image/svg+xml`、padding 過多、長度模 4 不對、base64 部分空的、超過長度上限）；16 MB 總量；覆寫、到期、reset 之後的總量正確。
6. `spa` `LinkHoverCard.test.tsx`（擴充）：縮圖與 favicon 的位置、`onError` 隱藏、只會渲染 data URL（非 data URL 的值不會出現在 `src`）。

全部用注入的假 DNS／HTTP，不對外連線。

## 檔案數與行數估計

新增 2 個檔（`link-preview-image.ts` 與測試），修改約 10 個檔。正式碼約 260 行、測試約 330 行，共約 590 行、12 檔。

## PR 層

- electron：改到的測試檔逐一跑（`pdx test --adhoc -- npx vitest run --root .. electron/<file>.test.ts`）＋`tsc-electron`。
- spa：`spa-related`（改到的檔）＋十個 guard 測試＋eslint（改到的檔）＋`tsc-force`。
- 介面：合併前用隱藏視窗截一張有縮圖的卡片（假資料、假 bridge、頁面的對外請求全擋；App 打包期間不跑）。
- PR 說明列出：`link-preview-fetch.test.ts` 裡改了回傳形狀的既有測試清單與原因（lead 第 3 點）。
