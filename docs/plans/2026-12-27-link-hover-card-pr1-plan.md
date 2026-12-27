# 連結停留預覽 PR1：hover 接線＋網址卡（計畫）

spec：`docs/specs/2026-12-27-link-hover-preview-spec.md`。只動 `spa/`。

## 現況

- `spa/src/lib/terminal-link/xterm-provider.ts:32-40`：`ILink` 只帶 `range`、`text`、`activate`。
- `registry.ts`：有 `dispatch`，沒有 hover。
- 掛載點：`spa/src/hooks/useTerminal.ts:95-97`。
- 既有浮層：`HoverTooltip.tsx` 是 portal＋fixed＋`z-50`，但內容 `pointer-events-none`，游標進不去；`FloatingPanel.tsx` 是可拖曳的視窗。兩個都不適合直接用，卡片沿用 HoverTooltip 的 portal 寫法與它的色彩 token，另寫一個元件。

## 設計

1. **`lib/terminal-link/link-hover.ts`**：模組層的狀態機，對外只用 `useSyncExternalStore` 訂閱。
   - `hoverLink(url, anchor)`：`anchor` 是連結在視窗裡的矩形 `{ left, top, bottom }`。啟動 500 ms 計時，到時把狀態設為 `{ url, anchor }`。
   - `leaveLink()`：啟動 120 ms 關閉計時。
   - `enterCard()`：取消關閉計時。`leaveCard()`：啟動 120 ms 關閉計時。
   - `dismissLink()`：立刻關閉，清掉所有計時。
   - 換到另一個連結：重新開始 500 ms 計時，舊卡片先關閉。
   - 測試用 `resetLinkHover()`。
2. **registry**：`TerminalLinkRegistry` 加兩個方法 `hover(token, ctx, anchor)`、`leave()`，轉給 link-hover。只有 `token.type === 'url'` 的 token 會轉，而且設定開關要開著。
3. **xterm-provider**：
   - `ILink` 加 `hover: (event, text) => registry.hover(token, ctx, anchorOf(range))` 與 `leave: () => registry.leave()`。
   - `anchorOf` 從 `term.element` 的 `.xterm-screen` 矩形，加上 `range` 的列與欄位、`buffer.active.viewportY`、每列高度（screen 高度除以 `term.rows`）、每欄寬度（screen 寬度除以 `term.cols`），算出連結在視窗裡的 left、top、bottom。
   - **邊角重設**：在 provider 裡對 `term` 註冊 `onScroll`、`onResize`、`onRender`，`onRender` 的範圍蓋到目前 hover 的那一列時呼叫 `dismissLink()`。provider 建立時回傳的 disposable 一併釋放。
4. **useTerminal**：
   - 終端機 dispose 時，以及分頁切走、這個 pane 不再 active 時，呼叫 `dismissLink()`。
   - `window` 的 `blur` 呼叫 `dismissLink()`，在 card 元件裡註冊。
5. **卡片元件 `components/LinkHoverCard.tsx`**：App 根部掛一次，以 portal 渲染。
   - 寬 `24rem`、`max-w-[calc(100vw-16px)]`，`position: fixed`。
   - 預設放在 `anchor.top` 上方 4px；若上方空間不足卡片高度，改放在 `anchor.bottom` 下方 4px。水平方向靠 `anchor.left`，並夾在視窗內。
   - `onMouseEnter` 呼叫 `enterCard`，`onMouseLeave` 呼叫 `leaveCard`。
   - 內容只有完整網址，`break-all`、可以選取文字，沒有標籤。
   - 色彩與圓角沿用 HoverTooltip 的 token。
6. **設定**：
   - `useUISettingsStore` 加 `linkHoverPreview: boolean`（預設 true）與 setter。
   - `LinkDetectionSection.tsx` 加一個開關，語系 key 只有標籤一個，en 與 zh-TW 各加一條。
   - 動到語系檔，PR 層要跑 spa-full，送之前先通知 lead。

## 測試

- **`link-hover.test.ts`**（fake timers）：
  - 499 ms 還沒出現，500 ms 出現；
  - leave 後 119 ms 仍在，120 ms 關閉；
  - leave 之後 enterCard，就保持開啟；leaveCard 之後 120 ms 關閉；
  - 換到另一個連結時，舊卡片關閉，重新計時；
  - `dismissLink` 立刻關閉，pending 的計時不會再讓卡片出現。
- **`xterm-provider.test.ts`**：
  - `ILink.hover`／`leave` 有呼叫 registry；
  - 非 url 的 token 不轉；
  - 設定關閉時不轉；
  - `onScroll`、`onResize`、蓋到該列的 `onRender` 都會 dismiss，沒蓋到該列的 `onRender` 不會；
  - 用既有的假 term 寫法，沒有就寫最小的假物件。
- **`LinkHoverCard.test.tsx`**：
  - 狀態有 url 時，顯示完整網址；
  - 上方空間不夠時，放到下方；
  - 滑鼠移進卡片後再移出的時序；
  - window `blur` 時關閉；
  - 卡片裡沒有「預覽」「連結」這類標籤文字。
- **useTerminal**：unmount 或不再 active 時 dismiss。
- **設定**：預設 true；在 `LinkDetectionSection` 切換開關會寫入 store。

每條新測試各做一次突變：拿掉 500 ms 計時、拿掉 enterCard 取消關閉、拿掉 type 判斷、拿掉 onScroll／onRender dismiss、拿掉 blur、上下翻轉的條件寫反。

## 截圖

做完後，subagent 用隱藏視窗 Electron 取一張卡片的實際畫面，貼在 PR 說明，不 commit。條件照 brief：`show:false`、`dock.hide()`、獨立 userData、90 秒內結束、只 kill 自己的 pid、假資料。

## codex 審閱（task-my5zwypx-zubva5）之後的修訂：以本節為準，取代上面設計的第 1、3、4 點

**擁有者**（codex 4，critical）
- 每個 provider 建立時拿一個唯一的 `owner` id；同一個 terminal 對應一個 id。
- 狀態是 `{ owner, url, anchor }`。`leaveLink(owner)` 與 `dismissLink(owner)` 只在 owner 和目前狀態相同時才有作用，不論是等待出現中，還是已經顯示。
- 另一個 owner 的 `hoverLink` 會取代目前的狀態，舊卡片立刻關閉，重新計時 500 ms。

**跟著 xterm 自己的 leave／hover 走，不另外監聽重畫**（codex 1、3）
- xterm 的 `Linkifier` 在離開連結、resize、那一列重畫時會呼叫 `leave`；重畫之後，會用最後一個滑鼠事件重新查一次，命中就再呼叫 `hover`。
- 所以拿掉原本的 `onScroll`、`onResize`、`onRender` 監聽，改成以下規則：
  - 同一個 owner、同一個 url 的 `hoverLink`：卡片已經顯示時，取消關閉計時、更新 anchor；還在等待出現時，沿用原本的 500 ms 計時，不重新開始。
  - 連結被重畫時，xterm 會依序呼叫 `leave`、`hover`；`leave` 後的 120 ms 寬限期足以吸收這一來一回，卡片不會閃，tmux 持續重畫時卡片也照樣出得來。
  - 捲動之後，滑鼠底下已經不是那個連結：xterm 只呼叫 `leave`，120 ms 後卡片關閉。

**外部生命週期**（xterm 不管的部分，用 `dismissLink(owner)` 處理）
- terminal dispose；
- pane 不再 active（分頁切走）；
- terminal 元素上的 `mousedown`（codex 2：開始選取或拖曳時）；
- `window` 的 `blur`：關閉任何 owner 的卡片，用 `dismissAllLinks()`；
- `hover` 事件的 `event.buttons !== 0`（按鍵還壓著，正在拖曳）：不開始計時。

**anchor**（codex 5、6）
- `row = range.start.y - buffer.active.viewportY - 1`。`row` 不在 `[0, term.rows)` 時不建立 anchor，這次 hover 就忽略。
- `left = screenRect.left + (range.start.x - 1) * cellW`，`top = screenRect.top + row * cellH`，`bottom = top + cellH`。
- `cellW = screenRect.width / term.cols`，`cellH = screenRect.height / term.rows`。
- 找不到 `.xterm-screen` 或矩形是 0 時，不建立 anchor（被 keep-alive 隱藏的 pane）。
- 連結跨行時，只取起點那一列。

**測試補充**（codex 9、10）
- 多個 owner：
  - A 顯示中，B 的 `leave`／`dismiss` 不影響 A；
  - A 延遲送來的 `leave` 不會關掉後來的 B；
  - B 的 hover 會取代 A。
- 同一個 owner、同一個 url：
  - `leave` 後 50 ms 再 `hover`，卡片不關也不閃；
  - 等待出現時再 `hover`，計時不重新開始；
  - 模擬 tmux 每 30 ms 一次 `leave`＋`hover`，持續 1 秒，卡片仍在 500 ms 時出現。
- anchor：
  - `viewportY` 不為 0 時算出正確的列；
  - 非整數的 cell 尺寸；
  - 連結已經捲出 viewport 時忽略；
  - screen 尺寸為 0 時忽略。
- `mousedown` 與 `buttons !== 0` 都不會出現卡片。
- 突變補充：
  - 拿掉 owner 比對，多個 owner 的測試會紅；
  - 同一個 url 重新計時，tmux 那條會紅；
  - row 不減 `viewportY`，anchor 那條會紅；
  - 拿掉 `buttons` 判斷，拖曳那條會紅。

## 實作時的變更

設定開關、`useUISettingsStore`、profile 同步、語系檔都移到 PR1b（`502ee1053`）。理由是開關要照同區的連結偵測開關一起同步，會連帶改到 ordinal、snapshot 和守門測試，PR1 會超過 20 檔。所以 PR1 不動語系檔，PR 層跑 spa-related，不必跑 spa-full。
