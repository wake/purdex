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
- **送出的 header 與 HTML 完全相同**：同一個 UA、`accept-encoding: identity`，不帶 Referer、cookie、Authorization（請求由 `link-preview-node.ts` 的同一支 `request` 發出，`agent:false`、不經使用者 session）。有測試斷言送出的 header 集合。
- **既有 HTML 測試不得刪改**：`link-preview-fetch.test.ts` 的位址與轉址測試只改回傳形狀（`string` → `{ html, url }`），斷言內容不動；PR 說明逐一列出改了哪些測試與原因。
- 回傳的 `url` 是轉址後的最終網址，用來解析頁面裡的相對網址。

### 2. 取圖片網址（`link-preview-meta.ts`）

- `og:image`（`property`／`name`），沒有再看 `og:image:url`、`twitter:image`。
- favicon：`<link rel=…>` 的 `rel` 以空白切開後含 `icon`（涵蓋 `icon`、`shortcut icon`）或 `apple-touch-icon`；多個時取第一個 `type` 不是 `image/svg+xml`／`image/x-icon`／`image/vnd.microsoft.icon` 的。**不抓預設的 `/favicon.ico`**（lead 同意：ICO 不在白名單）。
- `extractPreview` 回傳多兩個欄位 `imageUrl?`、`iconUrl?`（原始字串，長度上限 2048，沿用同一個線性掃描；`<link` 與 `<meta` 共用 `parseAttrs`）。
- 解析：`new URL(raw, 最終頁面網址)` 再過 `parsePreviewUrl`（http(s)、長度、無帳密）；不過就丟那一欄。`data:` 網址一律不收（不讓頁面直接塞圖）。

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
  - JPEG：從 offset 2 逐段走 marker（`FF xx` ＋ 2 位元組長度），遇到 SOF0–SOF15（排除 C4 DHT、C8 JPG、CC DAC）讀高 `+5..+6`、寬 `+7..+8`；遇到 SOS 或 EOI 還沒看到 SOF → 丟。每段長度 < 2 或超出 buffer → 丟（不會無窮迴圈：每步至少前進 2）。
  - WebP：`VP8 `（lossy）：offset 23–25 必須是 `9D 01 2A`，寬高是 26–27、28–29 的低 14 位元；`VP8L`：offset 20 是 `2F`，接下來 28 位元是 (寬-1)、(高-1) 各 14 位元；`VP8X`：canvas 寬 24–26、高 27–29（24 位元 little-endian，加 1）。
  - 寬或高是 0 也丟。
- 測試用手造的最小 header（每種格式一組合法、一組超過 2048、一組截斷），不放真的圖檔。

### 4. 請求數與時間上限（`link-preview.ts`，lead 第 4 點）

- 並行上限改成算**請求**而不是預覽：一個信號量 `MAX_REQUESTS = 4`，HTML、image、favicon 每個請求都要先拿到一個名額。HTML 拿不到 → 整筆 `null`（照舊，不快取）；圖拿不到 → 只丟那一欄。
- 一個預覽最多 3 個請求：HTML 之後，image 與 favicon **同時**抓，各自 3 秒期限。
- **整體時間上限 8 秒**：HTML 最多 5 秒＋圖最多 3 秒。renderer 只呼叫一次 IPC、拿到的是完整結果，所以卡片最多等 8 秒才有文字。
  - 替代方案（我傾向不做，列給 lead 判斷）：拆成兩次 IPC，文字先回、圖另一次。好處是文字不必等圖；代價是多一個頻道與它的 sender 檢查、renderer 要處理兩段式更新。PR3 的卡片在文字回來前本來就只顯示網址，多等最多 3 秒可以接受。
- 圖失敗不影響文字（lead 第 6 點）：圖的錯誤、逾時、類型不對、尺寸過大都只讓那一欄缺席。
- **刻意的**：圖只因為「拿不到名額或逾時」而缺席時，整筆照樣快取 10 分鐘，不為這種情況另訂較短的期限。理由：多一種期限就多一條快取規則與測試；10 分鐘內同一個連結通常不會再被停留，就算再停留，少一張縮圖也不影響判斷。

### 5. 快取的位元組上限（lead 第 3 點）

- 主行程：除了 200 筆，再加**總位元組上限 32 MB**（以 data URL 字串長度計；文字欄位很小，算進去但可忽略）。寫入後從最舊的刪到總量 ≤ 32 MB。單筆最大約 (512＋32) KB × 4/3 ≈ 725 KB，所以 32 MB 至少放得下約 45 筆完整的預覽。
- renderer：100 筆以外加**總量 16 MB**（約 22 筆最大的），同樣從最舊的刪。
- `clean()`（renderer）多收 `image`、`favicon`，但**只收符合 `^data:image/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$` 而且長度在上限內**的字串（image ≤ 700,000、favicon ≤ 44,000 字元，即 512 KB／32 KB 的 base64 再留一點餘量）；其他一律丟那一欄。renderer 永遠拿不到遠端網址。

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

## 測試（TDD，一個檔一個 commit）

1. `link-preview-image.test.ts`：四種格式各自的合法 header 讀出正確寬高；> 2048 丟；截斷丟；magic bytes 與宣告類型不同時以 magic 為準；SVG（`<svg`）、ICO（`00 00 01 00`）、空 buffer 丟；JPEG 的段長度 0／1／超出 buffer 不會無窮迴圈（時間 < 50 ms）。
2. `link-preview-fetch.test.ts`（擴充）：`fetchPreviewBody` 對圖：類型白名單、512 KB／32 KB 上限（宣告與逐塊）、3 秒期限；回傳最終網址（經過轉址）；HTML 路徑的既有 41 個測試只改回傳形狀照過。`link-preview-node.test.ts`：圖片請求送出的 header 集合與 HTML 相同（UA、`accept-encoding: identity`，沒有 Referer、cookie、Authorization）。
3. `link-preview-meta.test.ts`（擴充）：og:image／twitter:image 的優先順序、`<link rel>` 的各種寫法、跳過 SVG／ICO 類型、`data:` 不收、長度上限。
4. `link-preview.test.ts`（擴充）：相對網址以最終頁面網址解析、解析後過 `parsePreviewUrl`；信號量：4 個請求在飛時圖拿不到名額只丟那一欄；圖失敗不影響文字；32 MB 位元組上限從最舊的刪；整體不超過 8 秒（假時鐘）。
   - **圖片位址防護**（lead 第 1 點；公開頁面叫 App 去打內網的那條路，不能只靠「共用同一支函式」保證）：頁面在公開主機，`og:image` 或 icon 指向 loopback（`127.0.0.1`、`localhost` 解析到 127.0.0.1）、私有網段（10/8、172.16/12、192.168/16）、`169.254.169.254`、100.64/10、`::1`、fc00::/7、IPv4-mapped（`::ffff:10.0.0.1`）；圖片網址轉址到上述位址；scheme 是 `file:`、`data:`、`javascript:`、`blob:`；帶帳密的網址。每一種都斷言：**假 HTTP 對那個主機一次都沒被呼叫**、那一欄缺席、文字照樣回來。
5. `spa` `preview-cache.test.ts`（擴充）：data URL 白名單 regex、長度上限、16 MB 總量。
6. `spa` `LinkHoverCard.test.tsx`（擴充）：縮圖與 favicon 的位置、`onError` 隱藏、只會渲染 data URL（非 data URL 的值不會出現在 `src`）。

全部用注入的假 DNS／HTTP，不對外連線。

## 檔案數與行數估計

新增 2 個檔（`link-preview-image.ts` 與測試），修改約 10 個檔。正式碼約 260 行、測試約 330 行，共約 590 行、12 檔。

## PR 層

- electron：改到的測試檔逐一跑（`pdx test --adhoc -- npx vitest run --root .. electron/<file>.test.ts`）＋`tsc-electron`。
- spa：`spa-related`（改到的檔）＋十個 guard 測試＋eslint（改到的檔）＋`tsc-force`。
- 介面：合併前用隱藏視窗截一張有縮圖的卡片（假資料、假 bridge、頁面的對外請求全擋；App 打包期間不跑）。
- PR 說明列出：`link-preview-fetch.test.ts` 裡改了回傳形狀的既有測試清單與原因（lead 第 3 點）。
