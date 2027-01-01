# 瀏覽器 pane：點選元素 — 計畫

規格：`docs/specs/2027-01-02-browser-element-pick-spec.md`。TDD，每個 task 一個 commit。每條測試先紅再實作。

| PR | 內容 | 預估 |
|---|---|---|
| 3a | Electron：preload 選取、main 的狀態與驗證、選單、IPC | 800 行／15 檔 |
| 3b | SPA：按鈕、格式、候選、放進草稿 | 700 行／16 檔 |

3a 先合併；使用者看不到變化。App 更新到含 3a 的版本後，3b 的按鈕才會出現。

## 全域限制

- 不改 view 與主視窗的 `webPreferences`、CSP、sandbox、`webSecurity`、打包設定；不加相依套件。
- preload 跑在 sandbox，只能是單一檔案：`browser-view-preload.ts` 引入的本機模組**不能**也被 `preload.ts` 引入，不然打包會拆出共用檔而載不進來。型別可以共用。
- 行數上限 TS 500、TSX 400。`browser-view-manager.ts` 449 行、`SessionInput.tsx` 388 行：前者只加接線，後者只加一個 hook 呼叫。
- log 不記頁面內容、網址、選擇器。
- SPA 可能比 App 新：方法與欄位缺了都不能壞。

## Review Focus

1. 點的是表單，裡面有欄位叫 `id`、`localName`、`getAttribute` → 欄位照樣正確，不丟例外（T2）。
2. 頁面極大，點的是 `<body>` → 讀取有節點上限，不卡住（T2）。
3. 選單開著時，使用者關掉來源分頁或目標分頁、切換世界 → 什麼都不放，不丟例外（T8）。
4. 取消後馬上重新開始，上一輪的結果才到 → 不收，這一輪繼續（T3）。
5. 輸入框已有附圖 `[Image #1]`，頁面文字也有 `[Image #1]` → 送出時圖只出現一次（T6）。

---

## PR 3a

### T1：型別與驗證

**檔案**：新 `electron/browser-pick-result.ts`、`electron/browser-pick-result.test.ts`

```ts
export interface PickedElement {
  tag: string; selector: string; name: string; text: string
  width: number; height: number; outline: string[]; truncated: boolean
}
export const PICK_LIMITS = { tag: 40, selector: 300, name: 120, text: 500, outlineLines: 30, outlineLine: 160, page: 300 }
/** Null for anything that is not shaped like a result. Cuts to the limits; extra fields are dropped. */
export function readPicked(data: unknown): PickedElement | null
/** origin + path, no credentials, query or fragment. Null unless http(s). */
export function pageAddress(url: string): string | null
```

測試：
- 正確的一筆原樣通過；多的欄位不在結果裡。
- 每個字串欄位超過上限 1 字元 → 切到上限，`truncated` 是 true；`selector` 例外，超過就變空字串；`outline` 31 行 → 30 行。
- 切在代理對中間時，不留半個字元。
- `null`、陣列、缺欄位、型別錯、`outline` 含非字串、`width` 是 `NaN`／負數／`Infinity`／`10.5` → `null`。
- `pageAddress('http://u:p@localhost:3000/a?t=1#x')` → `http://localhost:3000/a`；`file:`、`data:`、`about:blank` → `null`；超過 300 字元 → 切到 300。

### T2：讀元素

**檔案**：新 `electron/browser-pick-read.ts`、`spa/src/lib/__tests__/browser-pick-read.test.ts`

測試放 SPA，因為只有那邊有 jsdom。jsdom 沒有 `checkVisibility`，也沒有排版：測試自己補一個只看 `display`、`visibility`、`opacity` 的；真的可見性與尺寸在 T6a 驗。

```ts
/** Runs in the page's isolated world. Never reads a property the page can clobber. */
export function readElement(el: Element): PickedElement
```

只由 `browser-view-preload.ts` 引入。`PickedElement` 用 `import type`，上限的數字在這個檔另寫一份，並由 T1 的測試比對兩份相同。

規則照規格 §4：
- 讀屬性、標籤名、子節點、查詢都先取原型上的方法，再 `.call(el, …)`。
- 走訪最多 2,000 個節點；文字滿 500 字元就停。
- 選擇器最多往上 12 層、每層最多數 200 個兄弟、`querySelectorAll` 最多 24 次；用完就給空字串，`truncated` 是 true。
- 可見性：`checkVisibility({ opacityProperty: true, visibilityProperty: true })`。
- 元素自己或任何祖先可編輯（`isContentEditable`）：不收文字，`outline` 只有標籤。
- `href`、`src`：`new URL(值, document.baseURI)`，照規格 §4；解析不了就不寫。
- 一個 `id` 或 class 可以用：符合 `/^[A-Za-z][\w-]{0,39}$/`、沒有連續三個數字，而且以 `-`、`_` 分開的每一段裡，長度 5 以上的不會同時有字母和數字。
- 選擇器：唯一的 `id` → 唯一的 `[data-testid="…"]` → 從元素往上，每層是標籤加最多兩個可用的 class，不唯一就加 `:nth-of-type(n)`；一旦唯一就停，遇到可用的唯一 `id` 也停。值用 `CSS.escape`。超過 300 字元時給空字串。

測試（都用斷言）：
- 選擇器：上述每一種各一條，並驗證 `document.querySelectorAll(selector)` 只有那個元素。雜湊的 class（`css-1a2b3c`、`Button_abc12`）不出現。
- 不收集：`<input value="secret">`、`<input type="hidden">`、`<textarea>secret</textarea>`、`contenteditable`、`<script>`、註解、`display:none` 的字，`visibility:hidden`、`opacity:0` 的字，整筆 `JSON.stringify` 都找不到 `secret`。點的就是 `<textarea>`、或 `contenteditable` 裡的 `<b>` 時也一樣。
- `onclick`、`style`、`data-token` 不在 `outline`；`href="/a?t=1#x"` 變 `/a`；`https://u:p@other.test/b?t=1` 變 `https://other.test/b`；`mailto:a@b.c` 變 `mailto:`；`src="data:image/png;base64,…"` 變 `data:`。
- 表單裡有名為 `id`、`localName`、`getAttribute`、`childNodes` 的欄位；頁面有 `<img name="querySelectorAll">`：結果正確。
- 3,000 個子節點：`truncated` 是 true，走訪的節點數不超過 2,000（用計數的 `TreeWalker` 接縫）。
- 40 層深、每層 300 個相同的兄弟：`querySelectorAll` 的次數不超過 24。

### T3：main 的選取狀態

**檔案**：新 `electron/browser-pick.ts`、`electron/browser-pick.test.ts`；改 `electron/browser-view-manager.ts`

```ts
export interface PagePick {
  readonly active: boolean
  /** False when the page cannot be picked from. */
  start(): boolean
  stop(): void
  /** The page's answer; only the first one of a pick under way counts. */
  take(frame: WebFrameMain | null, data: unknown): PickedElement | null
  /** Ends the pick when the page can no longer be picked from. */
  recheck(): void
}
export function attachPick(wc: WebContents, on: { canStart: () => boolean; changed: () => void }): PagePick
```

- `start`：編號加一，送 `browser-view:pick-start`（帶編號），讓 view 取得鍵盤。已在選取時不重送。
- `stop`：送 `browser-view:pick-stop`。沒在選取時什麼都不做。
- 自己掛 `before-input-event`（Esc 的 `keyDown`，沒有修飾鍵；只在選取中 `preventDefault`）、`did-start-navigation`（主框架、非同文件）、`render-process-gone`。
- 結果的形狀是 `{ id, picked }`，`picked` 是 `null` 代表頁面那邊結束了。
- `take`：不在選取、編號不同、`frame !== wc.mainFrame` → `null`，狀態不變。`picked` 是 `null` → 結束。格式不對 → `null`，結束，log 一行固定的字。
- `canStart`：view 在 `active`、沒有 `error`、沒有 `pending`、網址是 `http(s)`。`recheck` 在它變成否時 `stop()`；manager 在推送狀態前呼叫，所以主機準備失敗也會結束。
- `ViewEntry` 加 `pick: PagePick`；`background()`、`destroy()` 呼叫 `stop()`；狀態更新加 `picking?: boolean`。

測試：每一種結束各一條，含主機準備失敗（沒有經過 `loadURL`）；取消 → 同一頁重新開始 → 舊編號的結果不收，這一輪還在；同文件的導覽不結束；子框架的導覽不結束；第二個結果、選取結束後的結果、別的框架的結果都是 `null`；Esc 在沒選取時不攔；Cmd-Esc 不攔；錯誤頁與 `file:` 不能開始。

### T4：preload

**檔案**：改 `electron/browser-view-preload.ts`、`electron/browser-view-preload.test.ts`；新 `electron/browser-pick-overlay.ts`、`spa/src/lib/__tests__/browser-pick-overlay.test.ts`（行為在 jsdom 測；`electron/` 的測試只驗 IPC 接線，要補 `window` 與 `ipcRenderer.on` 的 stub）

```ts
/** Registers the dormant listeners; call once when the preload runs. */
export function installPicker(send: (id: number, picked: PickedElement | null) => void): { start(id: number): void; stop(): void }
```

- 攔 `pointerdown`、`mousedown`、`pointerup`、`mouseup`、`click`、`auxclick`、`dblclick`、`contextmenu`：選取中而且 `isTrusted` 才 `preventDefault`＋`stopImmediatePropagation`。
- 選到的條件：這一輪裡先有可信的 `pointerdown`（`isPrimary`、左鍵），接著的 `click` 是左鍵而且 `detail > 0`。送出結果，然後自己 `stop()`。右鍵、中鍵、鍵盤產生的 `click` 吞掉，不結束。
- 選取中每 200 毫秒看一次遮罩還在不在，不在就 `stop()` 並送 `null`。
- `installPicker` 的監聽要在現有的連結監聽之前掛，選取中點連結不會開分頁。`start()` 再掛一次同一個函式：頁面用 `document.open()` 會清掉它。
- 框線跟著 `pointermove` 走，一個影格最多算一次。捲動時重算。
- 沒有元素（點到視窗外）不送。

測試：選取中點連結不送 `browser-view:link-click`；沒選取時連結行為不變（現有測試照舊通過）；`isTrusted: false` 不送也不攔；右鍵不送；沒有 `pointerdown` 的 `click`、`detail` 是 0 的 `click` 不送但有攔；遮罩被移除後送一次 `null`，之後的點擊不攔；`stop()` 後遮罩不在、計時器清掉。

### T5：選單、IPC、preload API

**檔案**：新 `electron/browser-pick-menu.ts` 與測試；改 `electron/browser-view-ipc.ts`、`electron/browser-view-ipc.test.ts`、`electron/preload.ts`、`electron/preload.test.ts`、`spa/src/types/electron.d.ts`

```ts
// preload API（SPA 都用 ?. 呼叫）
browserViewPick(paneId: string, on: boolean): Promise<void>
onBrowserViewPicked(cb: (paneId: string, picked: { page: string; hostId?: string; element: PickedElement }) => void): () => void
/** The chosen id; null when the menu was closed or "copy" was chosen (main copies `copyText` itself). */
browserViewPickTarget(paneId: string, targets: { id: string; label: string }[], copy: { label: string; text: string }): Promise<string | null>
```

- `browser-view:pick` 與 `browser-view:pick-target` 走 `appIpc`，只限顯示這個 pane 的視窗，而且是分頁的 pane（沿用 `handleFind` 的條件）。
- `browser-view:picked` 用 `ipcMain.on`，和 `link-click` 一樣先查登記過的 view，再給 `entry.pick.take(event.senderFrame, data)`。`entry.state` 不是 `active` 時不收。成功時先 `window.webContents.focus()`，再送給 SPA；`page` 由 `pageAddress(wc.getURL())`、`hostId` 由 `entry.hostId` 來。
- `pick-target` 驗參數：最多 30 項，`id`、`label` 是 1～200 字元的字串，`copy.text` 最多 4,000 字元；不合就回 `null`、不開選單。
- 選單關閉的 callback 可能比 `click` 早到：等下一個 tick 再當成沒選。

測試：沒登記的 `sender`、別的視窗、迷你視窗都不收；頁面塞 `page`、`hostId` 欄位不影響送給 SPA 的值；選到、複製、關閉各一條；檢查 IPC 名單的守門測試更新。

### T6a：真的 Electron 跑一次

把規格 §3.2 的表寫成腳本，對**打包後**的 `browserViewPreload.js` 跑（隱藏視窗，照 lead 的條件，開跑前先告知）。結果貼 PR，腳本不進 repo。再加這幾項：
- 焦點在頁面按鈕上按 Enter：不算選到，頁面也沒收到。
- 開始前、開始後各一次 `document.open()`：前者選得到，後者結束選取。
- `visibility:hidden`、`opacity:0`、`display:none` 的字不在結果；尺寸正確。
- 主機 pane 的 partition（假的代理）也選得到。
- 產物斷言：`out/preload/index.js` 與 `browserViewPreload.js` 裡的 `require(` 只有 `electron`；`index.js` 載入後三個新方法都在。

**PR 3a 的檢查**：受影響的 electron 測試、`tsc-electron`、`arch-guard`，以及改 `electron.d.ts` 後的 SPA `tsc -b`。

---

## PR 3b

### T6：格式

**檔案**：新 `spa/src/lib/browser-pick/element-message.ts` 與測試

```ts
export interface Picked { page: string; hostId?: string; element: PickedElement }
/** `loopbackOf`: whose localhost the page is; undefined when the page is not on a loopback address. */
export function elementMessage(p: Picked, loopbackOf: string | undefined): string
```

照規格 §5.1、§5.2。測試：
- 規格的範例逐字相同。
- 空欄位沒有那一行；文字和名稱相同時沒有「文字」。
- 每個欄位放 `a\n/clear`、`\u2028!ls`、`@/etc/hosts`、`[Image #1]`、三個反引號、零寬與雙向控制字元：除了第一行，每一行都以 `> ` 開頭或是「（已截斷）」；結果不含 `@`、`[Image`、反引號；結尾是兩個換行。
- 每個欄位都是上限長度的中文：不超過 2,000 bytes，切的順序照規格 §5.1，每一步各一條；結尾的空行與「（已截斷）」還在。
- 接上使用者的字，經過 `expandPlaceholders` 與 `planSend`：可以送，使用者的字前面有空行。
- 草稿已有附圖 1，元素文字有 `[Image #1]`：`expandPlaceholders` 之後標記只有一個。

### T7：輸入框的登記與候選

**檔案**：新 `spa/src/lib/conversations/pane-composer.ts` 與測試、`spa/src/lib/browser-pick/targets.ts` 與測試；改 `spa/src/components/deck/SessionInput.tsx`（兩行）、`spa/src/lib/conversations/pane-release.ts`

```ts
// pane-composer.ts
/** The mounted input of a pane says which draft is its own. Gone again when it unmounts or its key changes. */
export function usePaneComposer(paneId: string, key: string): void
export const composerOf = (paneId: string): string | undefined
/** Into the pane's input now, or as soon as it registers; dropped after 30 s and when the pane is released. */
export function insertIntoPane(paneId: string, text: string): void
```

- `insertIntoPane`：已登記就 `prependToDraft(key, text)`，不然先記著，登記時寫入。同一個 pane 記著的可以有好幾段，依序放。
- 測試（假時鐘）：已登記直接寫；登記前放、登記後才寫進**新的**鍵；31 秒後登記不寫；pane 釋放後不寫；StrictMode 重複掛載只寫一次；`/clear` 換鍵後寫進新鍵。

```ts
export interface PickTarget { tabId: string; paneId: string; label: string; sameTab: boolean; ready: boolean }
export function pickTargets(fromPaneId: string, t: TFunction): PickTarget[]
```

- 走 `useTabStore` 的每個分頁與 `collectLeaves`。
- `ready` 是 `composerOf(paneId) !== undefined`。不從 adapter 推：`/clear` 之後舊的 adapter 還在，已結束的 worker 也有。
- `tmux-session`：`useSessionViewStore` 有這個 pane 的紀錄，而且 `binding` 等於 `sessionBinding(hostId, sessionCode)`；已結束的不算。`execution`：`readWorkerSummary` 有資料而且是已結束的不算。兩種都要 `isRefShownNow(hostId)`。
- `label` 用 `paneDisplayLabelNow`；有同名的就在後面加主機名稱；還是同名的由選單把每一列加上列號（`browser-pick-menu.ts`，照 macOS 畫出來的樣子比）。
- 同分頁的在前，其餘照 `tabOrder`。最多 30 個。

測試：指揮台、對話、worker 各在；終端機畫面不在；換了 session 的舊紀錄不在；已結束的 worker、隱藏的主機、被關閉的 session 不在；31 個只給 30 個；分割的分頁標 `sameTab`；同主機兩個同名的分得出來。

### T8：放進去

**檔案**：新 `spa/src/lib/browser-pick/deliver.ts` 與測試；新 `spa/src/lib/browser-pick/deliver.tab-switch.test.tsx`

```ts
export async function deliverPicked(paneId: string, picked: Picked, t: TFunction): Promise<void>
```

- 同分頁剛好一個，而且 `ready` → 直接用。否則 `browserViewPickTarget`，`id` 是 `paneId`。
- 選完後**重新**檢查：來源 pane 還在，而且還是同一個 `hostId` 的瀏覽器；目標還在 `pickTargets` 裡。不成立就什麼都不做。
- `insertIntoPane(paneId, text)`，再 `activateTabPane(tabId, paneId)`（`lib/open-session-tab.ts`；同分頁也呼叫）。
- 測試：同分頁一個／兩個；別的分頁；選單開著時目標關掉、來源關掉、來源換主機、換了世界；目標分頁沒掛載，切過去後才寫入；關掉選單；缺 `browserViewPickTarget` 不丟例外；已打的字在元素後面，中間有空行；輸入框已有字、游標在中間時，放完游標在最後。
- 切換分頁的測試用真的 `TabContent`（照 `WorkerDeckPane.tab-switch.test.tsx`）：放進去 → 切走 → 切回，文字還在。終端機 session 的指揮台與 worker 各一條。

### T9：按鈕

**檔案**：改 `spa/src/components/BrowserToolbar.tsx`、`BrowserPane.tsx` 與兩者的測試、`spa/src/hooks/useBrowserViewState.ts`（`picking`）、`spa/src/locales/en.json`、`zh-TW.json`

- `BrowserToolbar` 加 `picking?: boolean`、`onPick?: () => void`；沒有 `onPick` 就不畫。圖示 `CursorClick`，`aria-pressed`。有 `state.error` 而且不在選取中才停用。
- 分頁切走就結束選取：`lib/register-modules/index.tsx` 把 `isActive` 傳給 `BrowserPane`，變成否時呼叫 `browserViewPick(paneId, false)`。保留掛載的分頁不會卸載，不能靠 `closeBrowserView`。
- `BrowserPane`：三個方法都在才給 `onPick`，標 `COMPAT(browser-pick) revisit:2027-04-30 使用中的 App 都有這三個方法之後，拿掉這個判斷`。
- 訂閱 `onBrowserViewPicked`，只處理自己的 `paneId`。主機名稱：`hostId` 有值用 `hostLabel`，沒有就用規格 §7 的字；用現有的 `isLoopbackUrl` 判斷。
- 焦點在 pane 自己的 DOM（不在頁面）時按 Esc 也結束選取；沒在選取時不攔。
- 語系：`browser.pick`（選取元素／Select element）、`browser.pick_copy`（複製／Copy）。

測試：舊 App 不顯示；按一次開始、再按結束；別的 pane 的結果不處理；錯誤頁停用；釘選的分頁切走時送出結束（用真的 `TabContent`）。

**PR 3b 的檢查**：`vitest related`（改到語系檔，所以跑 `spa-full`）、`tsc -b`、`spa-lint`、`arch-guard`。截圖用隱藏視窗，開跑前先告知。

---

## 每張 PR

- R1＋攻擊方＋critic＋增量，照專案流程。攻擊方的焦點：3a 是「頁面能不能在使用者沒按按鈕時送出結果、或讓 App 收下超出規格的資料」，3b 是「頁面的字能不能變成指令、檔案參照或附件」。
- 改壞至少這幾條，各一個 job：不檢查 `active`、不檢查框架、不檢查編號、不檢查 `isTrusted`、收 `value`、不切長度（3a）；不換 `@`、不換 `[Image`、不攤平換行、選完不重查、不等登記就寫（3b）。
