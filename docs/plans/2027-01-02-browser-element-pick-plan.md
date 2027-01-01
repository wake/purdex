# 瀏覽器 pane：點選元素 — 計畫

規格：`docs/specs/2027-01-02-browser-element-pick-spec.md`。TDD，每個 task 一個 commit。每條測試先紅再實作。

| PR | 內容 | 預估 |
|---|---|---|
| 3a | Electron：preload 選取、main 的狀態與驗證、選單、IPC | 750 行／14 檔 |
| 3b | SPA：按鈕、格式、候選、放進草稿 | 650 行／13 檔 |

3a 先合併；使用者看不到變化。App 更新到含 3a 的版本後，3b 的按鈕才會出現。

## 全域限制

- 不改 view 與主視窗的 `webPreferences`、CSP、sandbox、`webSecurity`、打包設定；不加相依套件。
- preload 跑在 sandbox，只能是單一檔案：`browser-view-preload.ts` 引入的本機模組**不能**也被 `preload.ts` 引入，不然打包會拆出共用檔而載不進來。型別可以共用。
- 行數上限 TS 500、TSX 400。`browser-view-manager.ts` 449 行、`SessionInput.tsx` 388 行：前者只加接線，後者不改。
- log 不記頁面內容、網址、選擇器。
- SPA 可能比 App 新：方法與欄位缺了都不能壞。

## Review Focus

1. 點的是表單，裡面有欄位叫 `id`、`localName`、`getAttribute` → 欄位照樣正確，不丟例外（T2）。
2. 頁面極大，點的是 `<body>` → 讀取有節點上限，不卡住（T2）。
3. 選單開著時，使用者關掉來源分頁或目標分頁 → 什麼都不放，不丟例外（T8）。
4. 頁面在選取中換頁，舊頁的結果晚到 → 不收（T3）。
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
- 每個字串欄位超過上限 1 字元 → 切到上限，`truncated` 是 true；`outline` 31 行 → 30 行。
- 切在代理對中間時，不留半個字元。
- `null`、陣列、缺欄位、型別錯、`outline` 含非字串、`width` 是 `NaN`／負數／`Infinity` → `null`。
- `pageAddress('http://u:p@localhost:3000/a?t=1#x')` → `http://localhost:3000/a`；`file:`、`data:`、`about:blank` → `null`；超過 300 字元 → 切到 300。

### T2：讀元素

**檔案**：新 `electron/browser-pick-read.ts`、`electron/browser-pick-read.test.ts`（檔頭 `// @vitest-environment jsdom`；先確認 `electron/` 的測試解析得到 `spa` 的 jsdom，解析不到就把測試放 `spa/src/lib/__tests__/browser-pick-read.test.ts`，不加相依）

```ts
/** Runs in the page's isolated world. Never reads a property the page can clobber. */
export function readElement(el: Element): PickedElement
```

只由 `browser-view-preload.ts` 引入。`PickedElement` 用 `import type`，上限的數字在這個檔另寫一份，並由 T1 的測試比對兩份相同。

規則照規格 §4：
- 讀屬性、標籤名、子節點、查詢都先取原型上的方法，再 `.call(el, …)`。
- 走訪最多 2,000 個節點；文字滿 500 字元就停。
- 一個 `id` 或 class 可以用：符合 `/^[A-Za-z][\w-]{0,39}$/`、沒有連續三個數字，而且以 `-`、`_` 分開的每一段裡，長度 5 以上的不會同時有字母和數字。
- 選擇器：唯一的 `id` → 唯一的 `[data-testid="…"]` → 從元素往上，每層是標籤加最多兩個可用的 class，不唯一就加 `:nth-of-type(n)`；一旦唯一就停，遇到可用的唯一 `id` 也停。到 `html` 為止。值用 `CSS.escape`。超過 300 字元時給空字串，不給切斷的選擇器。

測試（都用斷言）：
- 選擇器：上述每一種各一條，並驗證 `document.querySelectorAll(selector)` 只有那個元素。雜湊的 class（`css-1a2b3c`、`Button_abc12`）不出現。
- 不收集：`<input value="secret">`、`<input type="hidden">`、`<textarea>secret</textarea>`、`contenteditable`、`<script>`、註解、`display:none` 的字，整筆 `JSON.stringify` 都找不到 `secret`。點的就是 `<textarea>` 時也一樣。
- `onclick`、`style`、`data-token` 不在 `outline`；`href="/a?t=1#x"` 變 `/a`；`src="data:image/png;base64,…"` 變 `data:`。
- 表單裡有名為 `id`、`localName`、`getAttribute`、`childNodes` 的欄位；頁面有 `<img name="querySelectorAll">`：結果正確。
- 3,000 個子節點：`truncated` 是 true，走訪的節點數不超過 2,000（用計數的 `TreeWalker` 接縫）。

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
}
export function attachPick(wc: WebContents, on: { canStart: () => boolean; changed: () => void }): PagePick
```

- `start`：送 `browser-view:pick-start`，讓 view 取得鍵盤。已在選取時不重送。
- `stop`：送 `browser-view:pick-stop`。沒在選取時什麼都不做。
- 自己掛 `before-input-event`（Esc 的 `keyDown`，沒有修飾鍵；只在選取中 `preventDefault`）、`did-start-navigation`（主框架、非同文件）、`render-process-gone`。
- `take`：不在選取、`frame !== wc.mainFrame` → `null`，狀態不變。格式不對 → `null`，選取結束，log 一行固定的字。
- `ViewEntry` 加 `pick: PagePick`；`background()`、`destroy()` 呼叫 `stop()`；狀態更新加 `picking?: boolean`。

測試：每一種結束各一條；同文件的導覽不結束；子框架的導覽不結束；第二個結果、選取結束後的結果、別的框架的結果都是 `null`；Esc 在沒選取時不攔；Cmd-Esc 不攔；錯誤頁與 `file:` 不能開始。

### T4：preload

**檔案**：改 `electron/browser-view-preload.ts`、`electron/browser-view-preload.test.ts`；新 `electron/browser-pick-overlay.ts`

```ts
/** Registers the dormant listeners; call once when the preload runs. */
export function installPicker(send: (picked: PickedElement) => void): { start(): void; stop(): void }
```

- 攔 `pointerdown`、`mousedown`、`pointerup`、`mouseup`、`click`、`auxclick`、`dblclick`、`contextmenu`：選取中而且 `isTrusted` 才 `preventDefault`＋`stopImmediatePropagation`。
- 左鍵的 `click` 才算選到：送出結果，然後自己 `stop()`。右鍵與中鍵吞掉，不結束。
- `installPicker` 的監聽要在現有的連結監聽之前掛，選取中點連結不會開分頁。`start()` 再掛一次同一個函式：頁面用 `document.open()` 會清掉它。
- 框線跟著 `pointermove` 走，一個影格最多算一次。捲動時重算。
- 沒有元素（點到視窗外）不送。

測試：選取中點連結不送 `browser-view:link-click`；沒選取時連結行為不變（現有測試照舊通過）；`isTrusted: false` 不送也不攔；右鍵不送；`stop()` 後遮罩不在。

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
- `browser-view:picked` 用 `ipcMain.on`，和 `link-click` 一樣先查登記過的 view，再給 `entry.pick.take(event.senderFrame, data)`。成功時先 `window.webContents.focus()`，再送給 SPA；`page` 由 `pageAddress(wc.getURL())`、`hostId` 由 `entry.hostId` 來。
- `pick-target` 驗參數：最多 30 項，`id`、`label` 是 1～200 字元的字串，`copy.text` 最多 4,000 字元；不合就回 `null`、不開選單。
- 選單關閉的 callback 可能比 `click` 早到：等下一個 tick 再當成沒選。

測試：沒登記的 `sender`、別的視窗、迷你視窗都不收；頁面塞 `page`、`hostId` 欄位不影響送給 SPA 的值；選到、複製、關閉各一條；檢查 IPC 名單的守門測試更新。

### T6a：真的 Electron 跑一次

把規格 §3.2 的表寫成腳本，對**打包後**的 `browserViewPreload.js` 跑（隱藏視窗，照 lead 的條件，開跑前先告知）。結果貼 PR，腳本不進 repo。另外確認 `out/preload/` 沒有多出共用檔。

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
- 規格的範例逐字相同，結尾是一個換行。
- 空欄位沒有那一行；文字和名稱相同時沒有「文字」。
- 每個欄位放 `a\n/clear`、`\u2028!ls`、`@/etc/hosts`、`[Image #1]`、三個反引號、零寬與雙向控制字元：除了第一行，每一行都以 `> ` 開頭或是「（已截斷）」；結果不含 `@`、`[Image`、反引號。
- 全部欄位都是上限長度的中文：不超過 2,000 bytes；切掉的是結構，再來是文字；選擇器與頁面還在。
- 草稿已有附圖 1，元素文字有 `[Image #1]`：`expandPlaceholders` 之後標記只有一個。

### T7：候選

**檔案**：新 `spa/src/lib/browser-pick/targets.ts` 與測試

```ts
export interface PickTarget { key: string; tabId: string; paneId: string; label: string; sameTab: boolean }
export function pickTargets(fromPaneId: string, t: TFunction): PickTarget[]
```

- 走 `useTabStore` 的每個分頁與 `collectLeaves`。
- `adaptersWhere((k) => k.startsWith(paneId + '|'))` 裡 `kind` 不是 `none` 的那一個就是 `key`。
- `tmux-session`：`useSessionViewStore` 有這個 pane 的紀錄，而且 `binding` 等於 `sessionBinding(hostId, sessionCode)`；已結束的不算。`execution`：都算。
- `label` 用 `paneDisplayLabelNow`；有同名的就在後面加主機名稱。
- 同分頁的在前，其餘照分頁順序。

測試：指揮台、對話、worker 各在；終端機畫面不在；換了 session 的舊紀錄不在；沒有 adapter 的不在；分割的分頁標 `sameTab`；兩個同名的分得出來。

### T8：放進去

**檔案**：新 `spa/src/lib/browser-pick/deliver.ts` 與測試；新 `spa/src/lib/browser-pick/deliver.tab-switch.test.tsx`

```ts
export async function deliverPicked(paneId: string, picked: Picked, t: TFunction): Promise<void>
```

- 同分頁剛好一個 → 直接用。否則 `browserViewPickTarget`。
- 選完後**重新**呼叫 `pickTargets`，`key` 還在才放；不在就什麼都不做。
- `prependToDraft(key, text)`，再 `activateTabPane(tabId, paneId)`（`lib/open-session-tab.ts`；同分頁也呼叫）。
- 測試：同分頁一個／兩個；別的分頁；選單開著時目標關掉；關掉選單；缺 `browserViewPickTarget` 不丟例外；已打的字在元素後面，不會接在引用的那一行。
- 切換分頁的測試用真的 `TabContent`（照 `WorkerDeckPane.tab-switch.test.tsx`）：放進去 → 切走 → 切回，文字還在。終端機 session 的指揮台與 worker 各一條。

### T9：按鈕

**檔案**：改 `spa/src/components/BrowserToolbar.tsx`、`BrowserPane.tsx` 與兩者的測試、`spa/src/hooks/useBrowserViewState.ts`（`picking`）、`spa/src/locales/en.json`、`zh-TW.json`

- `BrowserToolbar` 加 `picking?: boolean`、`onPick?: () => void`；沒有 `onPick` 就不畫。圖示 `CursorClick`，`aria-pressed`，停用條件是 `state.error`。
- `BrowserPane`：三個方法都在才給 `onPick`，標 `COMPAT(browser-pick) revisit:2027-04-30 使用中的 App 都有這三個方法之後，拿掉這個判斷`。
- 訂閱 `onBrowserViewPicked`，只處理自己的 `paneId`。主機名稱：`hostId` 有值用 `hostLabel`，沒有就用規格 §7 的字；用現有的 `isLoopbackUrl` 判斷。
- 焦點在 pane 自己的 DOM（不在頁面）時按 Esc 也結束選取；沒在選取時不攔。
- 語系：`browser.pick`（選取元素／Select element）、`browser.pick_copy`（複製／Copy）。

測試：舊 App 不顯示；按一次開始、再按結束；別的 pane 的結果不處理；錯誤頁停用。

**PR 3b 的檢查**：`vitest related`（改到語系檔，所以跑 `spa-full`）、`tsc -b`、`spa-lint`、`arch-guard`。截圖用隱藏視窗，開跑前先告知。

---

## 每張 PR

- R1＋攻擊方＋critic＋增量，照專案流程。攻擊方的焦點：3a 是「頁面能不能在使用者沒按按鈕時送出結果、或讓 App 收下超出規格的資料」，3b 是「頁面的字能不能變成指令、檔案參照或附件」。
- 改壞至少這幾條，各一個 job：不檢查 `active`、不檢查框架、不檢查 `isTrusted`、收 `value`、不切長度（3a）；不換 `@`、不換 `[Image`、不攤平換行、選完不重查（3b）。
