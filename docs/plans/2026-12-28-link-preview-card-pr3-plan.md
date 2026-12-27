# 連結停留預覽 PR3：卡片內容＋RoomProse 共用（計畫）

spec：`docs/specs/2026-12-27-link-hover-preview-spec.md`。只動 `spa/`。縮圖與 favicon 拆到 PR4（lead 12-28 同意），這張只有文字欄位。

**這張合併後 App 才真的對外抓網頁。** 使用者對「預設開／只抓沒有參數的網址」還沒回覆，照原定預設開；「這個網址要不要抓」收在單一函式 `shouldFetchLinkPreview`（下面 §1），之後改預設或加條件只動那裡。

## 現況

- `components/LinkHoverCard.tsx`：App 根部掛一次（`App.tsx:324`），訂閱 `lib/terminal-link/link-hover.ts` 的狀態，只顯示網址。
- `link-hover.ts`：500 ms 後才把狀態設成 `{ url, anchor }`，所以卡片元件拿到非 null 狀態的時候就是「卡片真的要出現」。
- 開關：`registry.ts:37-39` 在 `linkHoverPreview === false` 或 token 不是 url 時不轉；卡片元件在開關關掉時 `dismissAllLinks()`（`LinkHoverCard.tsx:20`）。
- bridge：`window.electronAPI?.fetchLinkPreview`（PR2b，選用；比 SPA 舊的 App 沒有）。
- `RoomProse.tsx:23-31`：`<a>` 自己 `preventDefault` 後走 `openLinkByClick`。deck（`DeckItem.tsx:30`）與聊天（`ChatBubbles.tsx:57`）都用它。

### Electron 現在怎麼處理 `<a>` 的點擊（寫進 PR 說明）

1. `RoomProse` 的 `<a>`：`onClick` 與中鍵 `onAuxClick` 都 `preventDefault`，再交給 `openLinkByClick`（單擊開相鄰分頁，Shift／⌘ 開系統瀏覽器，非 http(s) 什麼都不做）。
2. 就算有漏網的導覽，SPA 視窗也有 `guardAppWindow`（`electron/app-window-guard.ts:21-34`，`window-manager.ts:39` 掛上）：`will-navigate` 到非 App 自己的頁面一律擋；`window.open` 一律 deny，http(s) 改交系統瀏覽器；主框架的 302 也擋。

這張不改點擊行為。

## 設計

### 1. 要不要抓：`lib/link-preview/should-fetch.ts`

```ts
/** The one place that decides whether the App asks the main process to fetch a page for its preview. */
export function shouldFetchLinkPreview(url: string): boolean
```

- `useUISettingsStore.getState().linkHoverPreview === false` → false。
- 不是 `http:`／`https:` 開頭 → false（與 `link-open.ts:12` 同一條規則）。
- 其他 → true。目前不看 query；之後要「只抓沒有參數的網址」就在這裡加。

### 2. renderer 快取：`lib/link-preview/preview-cache.ts`

```ts
export function peekLinkPreview(url: string): ElectronLinkPreview | null | undefined  // undefined = 不知道
export function loadLinkPreview(url: string): Promise<ElectronLinkPreview | null>
export function resetLinkPreviewCache(): void  // 測試用
```

- 只在記憶體（模組層 `Map`），**不寫 localStorage**、不進 profile 同步。
- 成功保留 10 分鐘、`null` 保留 1 分鐘；最多 100 筆，滿了刪最舊的（同鍵重寫時先刪再放，移到最後）。
- 同一網址進行中時回同一個 promise。
- `loadLinkPreview` 開頭先過 `shouldFetchLinkPreview`，不通過回 `null`、**不快取**（開關打開後應該能重新抓）。
- bridge 不存在 → `null`，不快取（同上，理由一樣，而且成本為零）。
- bridge 丟例外或回傳的不是物件 → `null`（快取 1 分鐘）。回傳物件只取 `title`、`description`、`siteName` 三個字串欄位，其他鍵丟掉；全空視為 `null`。

### 3. 卡片：`components/LinkHoverCard.tsx`

- 狀態變成非 null（＝已停留 500 ms）時：先 `peekLinkPreview(url)`，有結果就直接畫；沒有就畫網址，同時 `loadLinkPreview(url)`，回來時**網址還是同一個**才更新（換了就丟掉）。不在 hover 的當下就問。
- 內容由上到下：標題（`font-medium`，最多兩行）、站名（`text-text-muted`，一行截斷）、描述（`text-text-secondary`，`line-clamp-2`）。不加任何標籤或說明文字。
- 三個欄位都沒有（`null`、還沒回來、bridge 不存在、開關關掉）→ 只顯示網址，和 PR1 一樣。不顯示錯誤、不顯示載入中。
- **一律當文字節點**：`{title}` 這種 JSX 插值，不用 `dangerouslySetInnerHTML`、不當 markdown 解析。測試斷言 `<b>` 這種字串原樣顯示成文字、DOM 裡沒有多出元素。
- 有內容時卡片高度變了：沿用 `useLayoutEffect` 量 `scrollHeight` 的做法，把依賴從 `[state]` 改成 `[state, preview]`，讓位置重算（上方放不下就到下方）。
- 寬度、z-index、`overflow-y-auto` 照 PR1。

### 4. RoomProse 的 `<a>` 共用同一張卡片

- `COMPONENTS.a` 改成一個小元件 `ProseLink`（同檔），自己持有一個 owner（`useState(newLinkOwner)`）：
  - `onMouseEnter`：`hoverLink(owner, href, anchorOf(e.currentTarget))`，`anchorOf` 取 `getBoundingClientRect()` 的 `left`、`top`、`bottom`。
  - `onMouseLeave`：`leaveLink(owner)`。
  - `onClick`／`onAuxClick`：先 `dismissLink(owner)`，其餘照舊（`preventDefault`＋`openLinkByClick`）。
  - unmount（分頁切走、訊息重畫）時 `dismissLink(owner)`：只關自己開的卡片，不影響別的連結。
- 進入條件與終端機一樣：只對 http(s) 網址、開關開著。把 `registry.ts:38` 那一行抽成 `link-hover.ts` 的 `hoverUrl(owner, url, anchor)`（內含「是 http(s)」與「開關開著」兩個判斷），registry 與 `ProseLink` 都呼叫它；registry 原本的 `token.type !== 'url'` 判斷留在 registry。
- **捲動時關掉**：transcript 捲動後 anchor 就不對了。卡片元件在 `window` 上註冊 capture 階段的 `scroll` 監聽，事件目標不在卡片裡面時 `dismissAllLinks()`（卡片自己內部捲動長網址不算）。終端機的捲動 PR1 已經由 xterm 的 `onScroll` 處理，這條對它也無害。
- `RoomProse` 的搜尋文字（`markdown-text.ts` 的對等測試）：`ProseLink` 不加任何文字或元素，只加事件處理，對等不受影響；照跑 `markdown-text.test.tsx`。
- `cachedMarkdown` 保留的 React 樹裡含 `ProseLink`：它是普通元件，hook 照常運作；owner 在 remount 時重新配，沒有要保留的狀態（「Tab-hosted 元件檢查清單」：這張沒有需要跨分頁存活的 state）。

## 測試（TDD，一個檔一個 commit）

1. `lib/link-preview/should-fetch.test.ts`：開關 false／true／undefined（rehydrate 前）、http／https／大寫 HTTPS／javascript:／data:／file:。
2. `lib/link-preview/preview-cache.test.ts`：
   - 成功 10 分鐘內不再問 bridge、過了再問；`null` 1 分鐘；第 101 筆擠掉第 1 筆。
   - 同網址同時兩次只問一次。
   - 開關關掉、非 http(s)、bridge 不存在：回 `null`、**沒有呼叫 bridge**、而且不快取（打開開關／裝上 bridge 後會去問）。
   - bridge 丟例外、回字串、回陣列、回 `{ title: 1 }`：`null`。多餘的鍵被丟掉。
   - 沒有寫 localStorage（`Storage.prototype.setItem` spy 沒被呼叫）。
3. `components/LinkHoverCard.test.tsx`（擴充 PR1 的）：
   - 停留未滿 500 ms 不呼叫 bridge；滿了才呼叫一次。
   - 有資料時顯示標題、站名、描述，沒有網址；沒資料時只有網址。
   - 回來時已經換到另一個網址：不顯示舊的結果。
   - `title: '<b>x</b>'` 顯示成文字、卡片裡沒有 `b` 元素。
   - 開關關掉時 hover 不呼叫 bridge。
   - capture 階段的 scroll（目標在卡片外）關掉卡片；卡片內部的 scroll 不關。
   - 有內容後高度改變會重新決定上下位置（沿用 PR1 的 scrollHeight 測法）。
4. `components/room/RoomProse.test.tsx`（擴充）：
   - 滑進 http(s) 連結 500 ms 後卡片出現、離開 120 ms 後消失；`mailto:` 與相對連結不出現。
   - 點擊後卡片關掉，而且 `openLinkByClick` 照舊被呼叫（單擊／Shift／⌘ 的分流已有測試，不重測）。
   - 開著卡片時 unmount `RoomProse`，卡片關掉。
   - 兩個連結：滑進 A 再滑進 B，卡片換成 B；unmount 一個不含 hover 中連結的 `RoomProse` 不關 B 的卡片。
5. `lib/terminal-link/link-hover.test.ts`（擴充）：`hoverUrl` 的兩個判斷。registry 的既有測試照跑。

所有 bridge 都是測試裡的 `vi.fn()`；**不對外連線**。

## 檔案數與行數估計

新增 4 個檔（2 個正式檔、2 個測試檔）、修改 7 個檔（`LinkHoverCard.tsx`、`RoomProse.tsx`、`link-hover.ts`、`registry.ts`，以及它們的三個既有測試檔）。正式碼約 150 行、測試約 280 行，共約 430 行、11 檔。

## PR 層

- `npx vitest related --run` 改到的檔案（`pdx test spa-related --detach`），外加 `lib/nex/markdown-text.test.tsx`（RoomProse 的文字對等）與十個 guard 測試。
- `tsc-force`（改到 spa 的型別使用）。
- 介面：合併前用隱藏視窗截一張卡片的圖（假資料、本機假 bridge，不對外連線；條件照 brief，App 打包期間不跑、事先問 lead 時段），只給 lead 看，不 commit。

## 不做

- 縮圖、favicon（PR4）。
- 點擊行為。
- 檔案路徑連結的卡片（spec：只對網址）。
