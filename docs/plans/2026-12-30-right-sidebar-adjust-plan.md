# 右側欄三項調整：計畫

規格：`docs/specs/2026-12-30-right-sidebar-adjust-spec.md`。兩張 PR，A 先做。路徑以 `spa/src/` 為根。每個 task 先寫會紅的測試、再實作，各一個 commit。

## PR A：往上延伸＋拖曳寬度

### A1 寬度存進 `useLayoutStore`

- 新欄位 `sessionSidebarWidth`（預設 280，常數 `SESSION_SIDEBAR_DEFAULT`）與 `setSessionSidebarWidth`，夾在 `MIN_WIDTH`～`MAX_WIDTH`（用現有的 `clampWidth`），加進 `partialize`。
- `onRehydrateStorage`：不是有限數字就回預設，超出範圍就夾住。persist 的版本不變（只加欄位）。
- 測試：預設值、夾上下限、寫入儲存後重新載入還在、壞值回預設、舊資料沒有這個欄位時是 280。確認 `lib/profile/projections.ts` 沒有把它投影出去。

### A2 內容區可以拖曳（`components/deck/SessionSidebar.tsx`）

- 純函式放 `components/deck/split-layout.ts`：`sidebarWidth(saved, paneW)`＝`paneW` 還沒量到時回 `saved`；否則 `min(saved, max(280, paneW - RAIL_W - CHAT_MIN_W))`。`RAIL_W` 一起搬過去。
- `narrow` 改用畫出來的寬度判斷。沒拖過時，臨界點仍是 668。
- 左緣放 `RegionResize resizeEdge="left"`，取代內容區的 `border-l`（它自己就是 1 px 的線）。拖曳規則：
  - 從**畫出來的寬度**開始加，夾在 `MIN_WIDTH` 與「這個窗格現在畫得出來的上限」之間（`sidebarWidth(MAX_WIDTH, paneW)`），存在元件的 draft；`onResizeEnd`（放開，或視窗失去焦點）才寫 store。
  - 放開時畫出來的寬度和開始時一樣就**不寫**：記住 600、窄窗格只畫得出 280 時，往外拖不會把 600 改掉。
  - 拖曳中另一個視窗改了 store：這邊照 draft 畫，放開時以這邊為準；沒有寬度變化而不寫時，回到 store 的新值。
  - 寬度的總和（線＋內容＋圖示列）不可以比現在多出 1 px：線算在內容寬度裡。
- 測試：拖曳中 store 不變、放開才變；夾上下限；拖到一半卸載不寫；668 寬、記住 600 時往外拖不寫；拖曳中 store 被別的視窗改掉的兩種結果；`sidebarWidth` 的表格測試（280 在任何窗格寬都和現在一樣、600 在窄窗格縮、120 照 120）。
- Esc 收合：焦點原本在內容區裡時，移到圖示列上那個分頁的按鈕。測試含「焦點不在內容區時不搶」。

### A3 外殼插槽（新檔 `components/TabArea.tsx`，`App.tsx` 改用它）

- `<TabArea bar={分頁列或 null}>{內容}</TabArea>`，格線：
  - 欄 `minmax(0,1fr) minmax(0,auto)`（視窗比側欄還窄時也不撐寬內容），列 `auto minmax(0,1fr)`；容器 `flex-1 min-h-0`。
  - 分頁列：第 1 欄第 1 列，外包 `min-w-0`。
  - 內容：跨兩欄、第 2 列，保留現在的 `flex overflow-hidden relative`，加 `min-w-0 min-h-0`。`TeamPanelArea` 照舊在裡面。
  - 插槽：第 2 欄、跨兩列，`relative z-0 min-h-0 flex`（靠 DOM 順序蓋過內容，窗格裡 `z-10` 的浮層照樣在它上面），沒有內容時寬 0。
- 插槽元素放進 `SidebarSlotContext`（預設 null），用 state 持有，掛上後會重畫一次。
- **分頁列要不要出現的條件原樣留在 `App.tsx`**：`tabPosition !== 'left'` 或在 watch area，連同 `fixed`、`onLeave`。`TabArea` 不看 `tabPosition`。
- `App.tsx` 只換這一段；`StatusBar` 位置不變。`ActivityBar`、狀態列、浮層都不動。
- 測試：有分頁列與沒有分頁列兩種結構、分頁在左側時一般工作區沒有頂列而 watch area 有頂列與離開按鈕（`App` 層）、插槽元素交給子孫、`App.test.tsx` 既有的案例照過。

### A4 側欄畫進插槽（`SessionSidebar.tsx`）

- 新 prop `visible`（必填）：`DeckPane` 傳 `isActive`，`ChatView` 傳它自己的 `visible`。
- 判斷：
  - `slot` 是 null、或不在單一窗格的分頁裡 → 照現在畫在窗格裡。「單一窗格」由 `PaneIdentityContext` 的 `tabId` 查 `useTabStore` 的 layout 是不是 leaf；查不到分頁算不是。
  - 否則是插槽模式：窗格裡留一塊同寬的空白（`aria-hidden`、不可聚焦）；`visible` 時才 `createPortal` 內容區與圖示列。
- 插槽裡的外包帶 `bg-surface-primary` 與高度 100%，並套上 `useDeckTypeStyle`（只有側欄真的用到那些變數才套，先查）。
- **捲動還原跟著捲動盒子的掛載走**：把內容區（捲動盒子＋還原 effect）拆成自己的元件，每次掛載都還原。保留的分頁切走時 `SessionSidebar` 沒有卸載，現在的 effect 依賴不變，不會再跑。搜尋與「我的發言」都一樣。
- **焦點與選取的清理**：插槽外包卸載前（layout effect 的 cleanup，這時 DOM 還在）用和 `TabSlot` 同一個 `letGoOfFocusWithin`（從 `TabContent.tsx` 搬到自己的檔、兩處共用），只清插槽裡的，不碰別的浮層。
- 列出 `DeckPane`、`ChatPane`、`focus-input.ts`、`usePaneFileDrop`、`FindBar`、`SessionPaneContent.tsx:171` 之中靠 `contains`／`closest`／原生事件找到側欄的地方，逐一寫在 PR 說明：搬走後還成不成立。
- 檔案接近上限就把圖示列拆成自己的元件，不摺行。

### A5 外殼層測試（新檔 `components/TabArea.sidebar.test.tsx`，用真的 `TabContent`、`DeckPane`、`useTabStore`）

1. 單一窗格：側欄在插槽裡，窗格裡是同寬的空白；拖曳時兩邊一起變。
2. 隱藏、內容區收起、terminal 模式、沒有對話：插槽分別是空的、只有圖示列、空的、空的。
3. 左右分割：插槽是空的，兩個窗格各有自己的側欄。單一變分割、再變回來：窗格本來就會重新掛載（`PaneLayoutRenderer` 的 leaf 與 split 是不同的子樹），所以驗的是側欄的分頁、清單與捲動位置還原。對話 DOM 是同一個節點，只驗「窗格樹沒變」的切換：插槽從 null 變成可用、開關側欄、收合內容區。
4. A、B 兩個分頁都有側欄，來回切：插槽裡永遠只有前面那個。`keepAliveCount` 0 與 2 都測，搜尋與「我的發言」都捲到非零位置，切回來要還在。
5. 焦點在側欄時切走：焦點不在已卸載的節點上，打字不落到 A。切回 A：焦點在 A 的輸入框（沒有輸入框就在窗格外框），⌘F 打開搜尋列，在側欄裡按 Esc 收合。側欄裡選取的文字切走後清掉，別的浮層裡的選取不動。
6. 開關側欄、拖曳寬度：假的 fit／resize 沒有被叫。（jsdom 沒有版面，真的尺寸在截圖工具裡量，見下。）
7. 點插槽裡的側欄：`usePaneFocusStore` 記到這個窗格；右鍵選單仍屬於這個窗格。

### A 的截圖（隱藏視窗，main 與 PR 各一組，同樣的視窗大小與假資料）

1. 單一窗格、側欄展開；2. 只剩圖示列；3. 側欄隱藏；4. 左右分割（要和前面一樣）；5. 分頁在左側的版面（一般工作區，以及側欄打開的 watch area）；6. 團隊面板浮層開著；7. 拖寬之後。
同時量：分頁列右緣等於側欄左緣；沒有側欄時插槽寬 0；**terminal 被觀察的那個容器**（`useTerminal` 的 `ResizeObserver` 對象）的寬高，在 1、2、3、7 與拖曳過程中都相同，前面 deck 底下的、背景保留分頁的都量，並記下送出的 resize 次數是 0；main 與 PR 的數字也相同。切回 terminal 時原有的 refit 分開記，不算在內。另外點一次團隊面板與對話框，確認沒有被插槽蓋住。

## PR B：「我的發言」反向＋紫色

### B1 `usePagedList` 可以從頂端載入

- 新參數 `end: 'top' | 'bottom'`，預設 `'bottom'`。只改「接近末端」的判斷：`'top'` 是 `scrollTop <= NEAR_END`。搜尋不傳。
- 測試：兩端各自觸發、內容太短時自動再拿。搜尋的既有測試不改就要過。

### B2 位置由一個地方管（新檔 `components/deck/use-newest-last.ts`，`PromptsTab` 使用）

這個 hook 是「我的發言」捲動盒子唯一的管理者：初次定位、補位、寫回記憶、准不准載入更早的一批。A 裡那個通用的還原與 `onScroll` 寫回只留給搜尋。

- 記憶：`sidebar-memory` 的 `scroll.prompts` 沒有值代表「在最底」，有值是 `scrollTop`。離底 8 px 以內算在最底。
- **定位好了才開始**（`placed`）：盒子掛上、而且目前這份清單（`rev`）已經畫出來，才做初次定位（沒有記憶就到最底）。在那之前：不寫回記憶、不載入更早的一批。第一批不用等盒子。清單被清空重讀（`rev` 變了）時，清掉記憶、`placed` 重來。
- 定位在 layout effect 做，一定早於 `usePagedList` 判斷「接近頂端」的 effect，所以不必另外傳「定位好了沒」的參數。
- 補位照 `hooks/useOlderTurns.ts` 的做法：render 時（DOM 還是舊的）記下第一個看得到的列與它離盒子頂端的距離，更新後量同一列，補上差值。這樣頂端提示換行高度改變、上下同時增加都不會跳。那一列已經不在時不補。
- 在最底：清單變動後捲到最底。內容或外框大小改變（拖曳寬度、「這段內容已不在」那一行）也一樣，用 `ResizeObserver`。
- 程式自己捲動之後才到的 `scroll` 事件不寫回（位置等於自己最後放的就略過）：拖曳寬度時，事件到的時候文字可能又換過行，離底的距離會被誤認成使用者往上捲。
- 盒子設 `overflow-anchor: none`。
- 測試：第一次打開在最底；有快取時重新掛載，不因為還沒定位的 0 去拿更早的一批；清空重讀後在最底而且只拿第一批；延遲到的 scroll 事件不改壞記憶；分兩批載入同一列位置不變；最後一批換掉頂端提示；上下同時增加；錨點那一列消失；新發言在最底跟著、離底不動。

### B3 畫法與顏色（`PromptsTab.tsx`、`UserBlock.tsx`）

- 畫的時候反過來，存放順序不變；載入提示放在清單上面。
- `UserBlock` 的 `TONE.you` 拆出 `OWN_TINT = 'bg-[#8b5cf6]/20'`、`OWN_RING = 'ring-1 ring-purple-500'` 共用，對話的樣子不變。
- 分隔線 `border-purple-500/30`。滑過與鍵盤焦點：`OWN_TINT`；最後點過的：`OWN_TINT` 加 `OWN_RING`（`ring-inset`，不被捲動盒子切掉）與 `aria-current`。
- 時間：次要文字色與 `purple-500` 各半，有底色的列改用 `text-text-primary`。對背景的對比（WCAG 相對亮度，混色在 sRGB 上算；數字是隱藏視窗裡實際畫出來的顏色，Tailwind 4 的 `purple-500` 約 `#ad46ff`）：

| 主題 | 背景 | 混色後對比 | 不混時 |
|---|---|---|---|
| dark | `#0a0a1a` | 5.73 | 7.72 |
| light | `#f5f5f5` | 5.67 | 7.97 |
| nord | `#2e3440` | 5.20 | 9.25 |
| dracula | `#282a36` | 4.97 | 7.74 |

  紫再多一點，dracula 就離 4.5 太近，所以取一半。
- 「最後點過」：`sidebar-memory` 加 `marked?: string`，`jumpTo` 回 `ok` 時寫入，`rebindSidebar` 清掉。寫入用 `setSidebarList` 那種「現存狀態的 binding 不符就不寫」的函式，不能用一般的 `put`（它會用舊的 binding 蓋掉現在的）。分頁已經切走但還是同一段對話時照寫，只是不收合。
- 要不要收合改用當下的 `narrow`（ref），不用按下時的：跳轉期間寬度可能被拖過。
- 測試：順序、提示在最上面、標記在切走再切回後還在、換對話清掉、跳轉失敗不標；跳轉期間換了對話不寫、也不影響新對話的狀態；跳轉期間窗格由寬變窄與由窄變寬。

### B4 切走再切回（改 `SessionSidebar.tab-switch.test.tsx`，真的 `TabContent`）

- 停在中間：切回來同一個位置、不重新載入舊的批次。
- 停在最底：離開期間有新發言，切回來在最底而且看得到它。
- 搜尋分頁那一條不改。

### B 的截圖

前後各一組：在最底、往上捲到中間、最上面（「已到對話開頭」）、滑過一則同時另一則是最後點過的、淺色主題。同時量：載入更早一批前後，同一列在畫面上的位置差是 0。

## PR 層檢查（兩張都一樣）

併入最新 main 後：`pdx test spa-related -- <改到的檔案>`、十個 guard 測試、`pdx test tsc`、`pdx test arch-guard`。沒有改語系檔與 `lib/storage/keys.ts`，不跑 `spa-full`；`App.tsx` 的 related 若已接近全套就照跑並在 ready 寫明。

改壞法（一次一條，前後 `git status --short` 為空）：`visible` 判斷拿掉；單一窗格判斷拿掉；空白的寬度改 0；放開才寫改成拖曳中寫；載入舊批次後不補位置；在最底時不跟。每條都要有測試變紅。
