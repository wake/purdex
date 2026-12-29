# deck／chat 右側欄（我的發言、整段搜尋）與「跳到最新」按鈕 — 規格

- 日期：2026-12-28
- 範圍：Mac App（SPA ＋ daemon）。iOS 不在這份規格內。
- 計畫：`docs/plans/2026-12-28-deck-right-sidebar-plan.md`
- 事實標記：【讀程式】＝讀過程式碼；【量測】＝在本機實際跑過；【推論】＝由前兩者推出、未實測。

## 1. 目標與不做的事

### 目標

1. deck 與 chat 的捲動區加一顆「跳到最新」的圓形向下箭頭。只在讀者不在最底部時出現，按下後回到最新內容，並恢復自動跟著捲到底。
2. deck 與 chat 的窗格右邊加一條**新的右側欄**：最右邊是一排直向的分頁圖示（下稱 rail），旁邊是內容區。分頁只有兩個：
   - **我的發言**：只列使用者本人打的訊息，點一下跳回那一則。
   - **搜尋**：daemon 搜整段對話，結果新的在前，點一下跳過去並標亮。
3. 兩個清單都**分批載入**：先拿最新的一批，清單捲到底才拿下一批。daemon 每批同時受筆數上限與時間上限約束，接近 200 MB 的紀錄檔也不會讓單一請求卡住。

### 不做的事

- **既有的右側面板（`SessionRightPanel`／`panel-memory`）原封不動**：步驟詳情、檔案樹、git 變更的入口、行為與寬度規則都不改。新側欄是另一個元件（理由見 §3）。
- terminal 檢視不顯示新側欄。
- 手機白名單不加這兩個端點，iOS 也不做。手機版的「跳到最新」另案處理。
- 不搜步驟（指令、路徑）、不搜輸出、不搜思考內容、不搜子 agent 的紀錄，也不跨接力或 `/clear` 搜到前一個 session（與 `docs/specs/2026-10-15-conversation-scrollback-spec.md` §4.2「Search and jump cover the live segment only」一致）。上方搜尋列在已載入範圍內照舊能搜到步驟。
- 不建搜尋索引、不加分頁按鈕、不加第二個搜尋輸入框。
- 側欄寬度不能拖拉，也不加側欄的快捷鍵。
- 不做跨 session、跨主機的「我的發言」。

## 2. 現況

### 2.1 檢視與窗格

- 一個 session 分頁有三種檢視：`terminal | deck | chat`（`spa/src/stores/useSessionViewStore.ts:14`）【讀程式】。
- terminal 層一直掛著，切到 deck／chat 時只是看不見（`SessionPaneContent.tsx:198-237`）。deck 由 `DeckPane` 掛（`:255-265`），chat 由 `ChatPane` 掛（`:266-276`）【讀程式】。
- worker（execution）窗格也用同一組 `DeckPane`／`ChatPane`（`components/execution/WorkerDeckPane.tsx:214-219`），所以底下的 `DeckView`／`ChatView`、捲動 hook、`SessionPanelSplit` 都是共用的【讀程式】。

### 2.2 既有的右側面板

- 狀態在 `lib/conversations/panel-memory.ts`。以窗格為鍵，一個窗格同時只有**一份**內容（`states: Map<paneId, PanelState>`，`:59`）。內容有 `chain | output | subagent | changes | files` 五種（`:7-17`）【讀程式】。
- `openPanel` 會**取代**原本的內容；返回堆疊只有一層（`back?: PanelContent`，`:29-30`、`:71-76`）【讀程式】。
- 換對話（binding 改變）時，除了檔案樹以外一律關掉（`rebindPanel`，`:86-92`）。捲動位置只存一個 `scrollTop`，不分內容種類（`:31`、`:103-106`）【讀程式】。
- 寬度：內容 42%、320～640 px；變更 60%、最少 320 px、沒有上限（`:40-57`）。對話至少要留 `CHAT_MIN_W = 360` 才能並排停靠，否則改成疊在對話上的 modal 疊層：對話變成 `inert`，焦點鎖在面板裡，旁邊有 scrim（`components/deck/split-layout.ts:5-11`、`SessionSplit.tsx:53-57`、`:104-114`）【讀程式】。
- Esc 或 ✕ 關閉面板（`SessionRightPanel.tsx:56-67`、`:89`）【讀程式】。
- terminal 層也掛同一個 `SessionPanelSplit`，用的是同一個窗格鍵與 binding（`SessionPaneContent.tsx:161-163`、`:206-215`）。所以在 deck 開的面板，切到 terminal 時也看得到【讀程式】。

### 2.3 搜尋列（⌘F，#2665）

- `components/deck/FindBar.tsx`，狀態在 `lib/conversations/find-memory.ts`，以 `findKey(paneId, sessionId)` 為鍵（`:25`）。⌘F 呼叫 `requestFind`（`:41-44`），Esc 或 ✕ 呼叫 `closeFind`，連同搜尋字一起清掉（`:47-51`）【讀程式】。
- 只搜 SPA 已載入的那幾輪：`deckUnits`／`chatUnits`（`lib/conversations/find-units.ts:109-128`）。比對規則在 `lib/nex/transcript-search.ts`【讀程式】：
  - 先做 NFC，再去頭尾空白；
  - 最短長度：含 CJK 字是 1 個字，否則 2 個字（`:27-45`）；
  - 不分大小寫、字面比對（`new RegExp(escape(q), 'giu')`，`:54-58`）。
- ⌘F 只有焦點在這個窗格裡時才算數。從既有右側面板裡按的 ⌘F 不歸搜尋列（`DeckPane.tsx:61-66`、`ChatPane.tsx:68-73`、`components/deck/find-target.ts:4-6`）【讀程式】。

### 2.4 捲動

- `hooks/useTranscriptScroll.ts` 由 deck 與 chat 共用（`DeckView.tsx:119`、`ChatView.tsx:118`）。規則是「只有在最底部的讀者，內容變長時才跟著捲」（檔頭 `:12-28`；`docs/specs/2026-09-28-worker-pane-theme-spec.md` §6）【讀程式】。
- 「是否在最底部」是內部的 `atBottom` ref（`:191`），判斷標準是離底部 24 px 以內（`:80`），沒有對外提供。另一個 ref `resume`（`:200`）表示「下一次內容變長時，不管讀者在哪都捲到底」，目前只有搜尋列關閉時會用到【讀程式】。
- 「跳到」某一則：`useConversationStore.jumpTo` 用 `around=` 取那一則附近的 20 輪（`stores/useConversationStore.ts:277-297`），再交給 `applyAround` 標成 `detached`。detached 期間，即時更新不會併進畫面（`lib/conversations/model.ts:88-100`、`:150-155`）【讀程式】。
- **`jumpTo` 目前在正式程式裡沒有任何呼叫者**，只有測試在用（`grep jumpTo spa/src` 只出現在 store 本身與 `useConversationStore.test.ts`）【讀程式】。所以 deck 上方那條「正在看較早的內容，回到最新」（`deck-back-live`，`DeckView.tsx:164-169`）目前不會出現；chat 從來沒有這條【讀程式】。
- 目前沒有「跳到最底」的按鈕。

### 2.5 daemon 怎麼拿到整段對話（量測題的回答）

- 讀取路徑：`GET /api/conversations/{provider}/{session_id}` → `handleSnapshot`（`internal/module/conversation/http.go:132-210`）。順序是：先驗證全部參數（`:130-131`），再 `cache.Acquire`（`:178-185`），再在 `entry.Exclusive` 裡 `refresh`（`:187-190`），最後取窗口【讀程式】。
- **整份解析結果在快取期間都常駐記憶體**。`convfeed.Entry` 持有一個 `ccnorm.Normalizer`，裡面是全部的輪與項目，每則文字最多 64 KiB（`convmodel/model.go:18`）。另外還有一份 `conv()` 快照（`entry.go:88-90`、`:314-321`），而且是複製出來的（`ccnorm/normalizer.go:360-373`、`turns.go:173-188`）。也就是說，一個對話在記憶體裡有兩份【讀程式】。
- **不是每次請求都重讀檔案**。`Refresh` 只讀上次讀到的位置之後新增的內容（`norm.Next()` 到目前大小，`entry.go:162-210`）。只有在檔案換了、變短了、前面的位元組被改寫、或出現空洞時，才開新的 epoch 從頭讀（`:212-227`、`:178-190`）。讀檔每次 2 MiB，每讀一塊就檢查一次 context；超過 8 MiB 的單行直接跳過（`reader.go:30-33`、`:56-59`）【讀程式】。
- **快取上限與淘汰規則**：最多 16 個對話；沒有被釘住的項目閒置 10 分鐘後丟掉；滿了就丟最久沒用、而且沒被釘住的那個；全部都被釘住時，回 `ErrBusy`，HTTP 是 503 `busy`。每分鐘掃一次（`cache.go:10-15`、`:64-95`、`:104-162`）【讀程式】。
- WebSocket 連線期間會一直釘住它的項目（`ws.go:257-264`）。所以畫面上開著的 deck／chat，它的對話一定在記憶體裡【讀程式】。
- 每個新建的 Entry 都會拿到一個隨機的 epoch（`entry.go:98-102`、`:117-136`）。項目被淘汰後重新讀入，epoch 就變了，不只是檔案被改寫時才變【讀程式】。
- 同一輪裡，項目的位置在一個 epoch 內不會變（normalizer 只往後加，`entry.go:436-438`）。輪的 `Index` 也只往後加【讀程式】。
- **量測**【量測】（2026-12-28，mlab，只印筆數與時間）：
  - `~/.claude/projects/-Users-wake-Workspace-wake-purdex/` 底下最大的一個：22,879,639 bytes（約 22.9 MB）；`time rg -c -F -i 'tmux' <檔>` 命中 769 行，`0.174 s`。
  - 目前最大的一份對話紀錄是 lead 自己這個 session 的（進 worktree 後檔案搬到 worktree 對應的專案目錄）：**198.3 MB**；同一個指令命中 2,236 行，`real 0.53 s`（lead 量）。
  - 這是「逐位元組掃一次」的下限（rg 有 SIMD，檔案已在系統快取裡）。Go 的正規表示式會慢得多，所以每批一定要有時間上限（§6）。

### 2.6 權限

- 手機（裝置權杖）的白名單採預設拒絕（`cmd/pdx/device_scope.go:14-81`），對話相關只放行 snapshot、subagent 與 ws（`:49-51`）。不在名單上的路由一律回 403 `device_forbidden`（`:92-102`）【讀程式】。
- 測試把白名單鎖成固定集合（`cmd/pdx/device_scope_test.go:63-86`），並用真的 daemon 路由逐一核對（`:109-165`）【讀程式】。

## 3. 既有面板適不適合拿來當新側欄的底

**結論：不直接擴充既有面板，也不完全另起爐灶。只借用它的記憶寫法，另寫一個小模組 `lib/conversations/sidebar-memory.ts` 和一個新元件。** 既有面板一行都不改。

依據【讀程式】：

| | 既有面板（`panel-memory` ＋ `SessionSplit`） | 新側欄 |
|---|---|---|
| 存在方式 | 用到才開，一次一種內容（`panel-memory.ts:59`、`:71-76`） | 常駐：rail 一直在，內容區可收合 |
| 內容 | 詳情檢視（某串步驟、某個完整輸出、檔案樹、diff） | 兩份清單，各有自己的資料、游標與捲動位置 |
| 狀態 | 一份 `content` 加一層 `back`，捲動只有一個值（`:22-32`） | 每個分頁各一份清單資料與捲動位置，互不覆蓋 |
| 寬度 | 42%（320～640）或 60%（`:40-57`） | 固定 280 px 的窄欄 |
| 窄窗格 | modal 疊層：對話 `inert`、焦點鎖住、有 scrim（`SessionSplit.tsx:53-57`、`:104-114`） | 要能邊打搜尋字邊看結果，不能讓上方搜尋列變成 inert |
| terminal | 與 terminal 層共用同一份記憶（`SessionPaneContent.tsx:161-163`、`:206-215`） | terminal 不顯示 |

**硬塞進既有面板會壞的地方：**

1. **開步驟詳情會把清單蓋掉**：`openPanel` 是取代。讀者在「我的發言」點進某一則，再點那則的「顯示全部」，清單就不見了。返回堆疊只有一層，從清單到輸出再到子 agent 之後就回不去清單。
2. **清單的資料與捲動會互相覆蓋**：一個窗格只有一個 `scrollTop`，換分頁後就歸零。分批載入的游標與已載入的結果也沒有地方放。
3. **terminal 會看到清單**：terminal 層讀的是同一份 `panel-memory`，必須到處加「這兩種不算」的過濾。
4. **窄窗格的搜尋打不了字**：疊層是 modal，搜尋列所在的對話欄會變成 `inert`，結果和搜尋字無法同時操作。
5. **寬度不對**：清單用 42%（至少 320 px）太寬，佔掉對話的空間，在分割畫面裡更容易被擠成疊層。

**照樣沿用的寫法**（不另創第二種）：

- 以窗格為鍵的外部 store：`Map` 加 listeners 加 `useSyncExternalStore`，元件卸載後狀態還在。這是 tab-hosted 規則，寫法照 `panel-memory.ts:59-134`、`find-memory.ts:22-67`。
- binding 用 `conversationBinding(hostId, sessionId)`（`panel-memory.ts:35`）。換對話時，只指向舊對話的資料作廢；不指向對話的部分（例如「目前開的是哪個分頁」）保留。這跟 `rebindPanel` 留下檔案樹是同一條規則（`:86-92`）。
- 窗格離開時在 `releasePane` 一起清掉（`pane-release.ts:61-80`，比照 `forgetPanel` 在 `:72` 的位置）。
- Esc 的判斷規則（略過文字欄位與 `defaultPrevented`）照 `SessionRightPanel.tsx:56-67`。
- 停靠門檻沿用 `CHAT_MIN_W = 360`（`split-layout.ts:5`），寬度量法沿用 `SessionSplit.tsx:18-33` 的 `useWidth`（只加 `export`）。

## 4. 要的行為

### 4.1 「跳到最新」按鈕（P1）

- deck 與 chat 的捲動區右下角有一顆圓形的向下箭頭（`ArrowDown`），浮在捲動內容上面，不跟著內容捲動。
- **什麼時候出現**：已經放好初始位置、對話不是空的，而且「離底部超過 24 px」或「目前是 detached」兩者之一成立。在最底部時看不到。
  - 例：讀者往上捲去看三輪之前的回覆，按鈕出現；捲回最底，按鈕消失。
  - 例：讀者從「我的發言」跳到兩百輪之前的那一則，畫面是 detached；就算捲到這段的最下面，按鈕也還在，因為真正的最新內容還在後面。
- **按下去**：
  - 若是 detached，先 `returnToLive`，再等新的最新窗口畫出來；
  - 接著捲到最底並恢復跟隨，之後新訊息進來會繼續自動捲到底，直到讀者自己往上捲。
  - 距離在一個畫面以內時平滑捲動，更遠就直接跳，跟 `follow` 現有的規則一樣（`useTranscriptScroll.ts:392-395`）。
- 上方搜尋列開著時也有效。它只改捲動位置，不改搜尋列的狀態。
- **worker 窗格一起適用**：worker 用的是同一組 `DeckView`／`ChatView` 與同一個 hook（§2.1）【讀程式】。
- 文案：`aria-label`／`title` 用新 key `deck.to_bottom`（「跳到最新」／"Jump to latest"）。
- **「回到最新」文字列刪掉**（連同 `deck.back_live` 這個 key；lead 裁定）：
  1. 它只在 detached 時出現，而目前沒有任何正式程式會造成 detached（§2.4），等於一直沒用過；
  2. 這次加了跳轉之後，detached 時向下箭頭一定看得到，按了就回到最新，功能完全涵蓋；
  3. chat 從來沒有這條，兩邊剛好變得一致；
  4. 符合「狀態已經交代清楚的就不加文字」的原則。

### 4.2 側欄外殼（P2）

**版面**（只有 deck／chat 讀得到對話時才有；載入中、讀不到的狀態都沒有，跟既有面板一樣）：

```
┌────────────── 窗格 ──────────────────────────────────┬────────┬────┐
│ 既有的 SessionPanelSplit（對話＋既有詳情面板，不動）    │ 內容區  │rail│
│                                                      │ 280 px │28px│
└──────────────────────────────────────────────────────┴────────┴────┘
```

- **rail**：28 px 寬，從上往下是「我的發言」（`ChatText`）、「搜尋」（`MagnifyingGlass`）。點亮的圖示是強調色，樣式比照 `FilesButton` 的按下狀態。每個圖示的 `aria-label`／`title` 就是分頁名稱：我的發言用新 key `sidebar.prompts`，搜尋沿用 `room.search.placeholder`。rail 本身用 `<nav aria-label={t('sidebar.rail')}>`。
- **開合**：
  - 點一個沒亮的圖示，開那個分頁；
  - 再點同一個，收合內容區，rail 留著；
  - 開著 A 時點 B，換成 B。
  - 內容區沒有標題列也沒有 ✕：點亮的圖示已經說明了是哪個分頁，再點一次就收起來。
- **一律隱藏**：
  - 有一顆「側欄」開關（`SidebarSimple`），放在 deck／chat 狀態列右端，就在既有的檔案、變更兩顆鈕旁邊。worker 的狀態列也有一顆。
  - 關掉之後 rail 和內容區都不畫，窗格的版面與今天完全一樣。
  - 這是裝置本機的持久設定：`useLayoutStore` 多一個欄位 `sessionSidebarHidden: boolean`，所有窗格共用一個值，而且不進 Profile Sync（這個 store 只有一個欄位會被投影出去，見 `lib/profile/projections.ts:74`）。
  - 開關的 `aria-label`／`title` 用新 key `sidebar.toggle`，`aria-pressed` 表示側欄是否顯示。
- **主機不支援**：主機的 `/api/info` 沒有宣告對應的 capability，那個分頁的圖示就不出現。兩個都沒有時，rail 和隱藏開關都不出現（舊 daemon 的窗格長得跟今天一樣）。
- **記憶**：每個窗格各自記住自己開的是哪個分頁、每個分頁清單捲到哪裡，以及兩份清單已經載入的批次與游標。切走分頁再回來、deck 與 chat 互切，都保持原樣。換對話（`/clear`、接力、重建）時，開著哪個分頁保留，清單資料與捲動位置清空，下次從最新重新拿。這些記憶只在記憶體，App 重開就沒了；只有「一律隱藏」會持久保存。
- **terminal**：不畫 rail，也不畫內容區。新側欄的記憶跟 `panel-memory` 是兩回事，所以 terminal 層什麼都不用改。

**窗格寬度不夠時（內容區）**（lead 裁定：不做疊層）：

- 內容區一律停靠在 rail 左邊，寬 280 px，對話那一欄讓出空間。
- 窗格窄到對話欄剩不到 `CHAT_MIN_W = 360` px（窗格 < 668 px，例如 13 吋螢幕切三格）時，照樣停靠，對話欄會變窄。這時在清單上點一則，跳過去之後內容區自動收合，讓讀者看到對話；只有發起跳轉的那個分頁還開著時才收合（等跳轉的期間換到別的分頁，或換走又重新打開「我的發言」，都不收合）。
- 不做疊層的理由：疊層要量捲動區的位置、跟著搜尋列與輸入框的高度重算，還有 Tab 走到被蓋住的對話的問題；這種寬度只出現在三格分割，不值得。之後真的有人在窄窗格常用再補。
- 側欄外框一律存在，隱藏、沒有分頁時也一樣，只是不畫 rail 與內容區。對話那一欄永遠在同一個位置，開關側欄不會讓對話重新掛載（捲動位置、草稿不受影響）。
- 估算如下【推論】：只算邏輯像素，窄的左側欄 44 px（`features/workspace/components/ActivityBarNarrow.tsx:142` 的 `w-11`），分割線忽略不計。「窄」表示對話欄不到 360 px。

| 螢幕寬 | 單一窗格 | 左右兩格 | 三格 |
|---|---|---|---|
| 1470（13" Air） | 1426 | 713 | 475：窄 |
| 1512（14" Pro） | 1468 | 734 | 489：窄 |
| 1728（16" Pro） | 1684 | 842 | 561：窄 |
| 1920（外接） | 1876 | 938 | 625：窄 |

**與既有詳情面板同時存在時**：

- 兩者都在窗格右側。規則只有兩條，比「寬就並排」更單純：
  1. **既有面板開著時，新側欄的內容區一律不畫，只剩 rail**，不管窗格多寬。既有面板關掉後，內容區自動回來，回到原本的分頁與捲動位置。新側欄的記憶完全不受影響，只是暫時不畫。這段期間 rail 上沒有點亮的圖示。
  2. **既有面板開著時點 rail 圖示**：先關掉既有面板（呼叫既有的 `closePanel`），再顯示那個分頁。
- 例：在「我的發言」點進第 40 輪那一則，再點該輪的「顯示全部」：完整輸出佔了右邊，rail 還在，我的發言暫時收起；按 ✕ 關掉輸出，我的發言回來，捲動位置不變。
- 不做三欄並排的理由【推論】：
  - 三欄至少要 360 ＋ 320 ＋ 280 ＋ 28 ≈ 988 px，變更檢視甚至要將近 1300 px；
  - 分割畫面裡幾乎碰不到這種寬度，卻要多一套寬度計算與狀態。
- 既有面板的寬度算法不變，但它量的是自己的容器：rail 在容器外面，所以實際門檻多了 28 px。
  - 一般內容的停靠門檻從窗格 680 變成 708，變更從 900 變成 928；
  - 上表的四種兩格寬度，停靠與否都和今天一樣【推論】。13" 左右兩格只多出 5 px 餘裕，P2 要用 App 實測。

### 4.3 我的發言（P3a、P3b、P3c）

- **列什麼**：只列 source 是 `user` 或 `queued` 的使用者訊息。這是沿用既有的兩個分類，不另寫判斷：
  - daemon 的 `Entry.UserItems`：只收 source 為 `user` 或 `queued`（`internal/convfeed/copy_turns.go:84-98`，第 92 行）；
  - SPA 的 `OWN_TEXT_SOURCES = {'user','queued'}`（`lib/conversations/image-sniff.ts:46`）。
- **因此不列的**【讀程式，`internal/convmodel/ccnorm/user.go`】：
  - 別的 session／member 傳來的訊息、plugin 自己的訊息（`peer`，`:153-159`、`:168-177`）；
  - 背景工作通知（`task`，`:160-161`）、排程喚醒（`scheduled`，`:162-163`）；
  - hook／系統注入的 meta 列：直接丟掉，不會變成項目（`:134-137`）；
  - `/指令`（`slash`）和 `!指令`（`bash`）：不列（lead 裁定，§13 第 1 條）。
  - 經由 mod 以使用者身分送出的訊息（App 的送出走這條）算 `user`，會列（`:164-167`）。
- **每列**：時間加上開頭文字。
  - 時間：今天的只顯示 `HH:mm`，不是今天的顯示 `YYYY-MM-DD HH:mm`。沿用 `formatHandoffTime`（`lib/relay/handoff-time.ts:7-15`），不另寫；
  - 開頭文字：daemon 回前 200 個字，SPA 用 `userText`（`find-units.ts:42-48`）把圖片參照換掉，最多兩行，超過就截斷。
- **順序與分批**：新的在前。第一批 100 則，清單捲到距底部 120 px 以內時拿下一批。內容不夠長、捲不動時也會自動拿下一批（規則同 `hooks/useOlderTurns.ts` 的 `TOP_REACH = 120` 與自動補頁，只是方向相反）。
  - 拿批失敗（409 `cursor_stale` 以外）時自動重試同一批：1 s、2 s、4 s，之後每 8 s 一次，分頁開著就不放棄；期間清單末端維持 `deck.paging`。
  - 一次請求 15 秒沒有回應也算失敗，走同一條重試；400 `bad_cursor` 與 409 `cursor_stale` 一樣清空重來。游標連續被拒（中間沒有任何一批帶游標的成功）時，第一次立刻重來，之後照同一組間隔（1 s、2 s、4 s、8 s）等過才重來；換對話後重新計數。
  - 清單末端：還在拿時顯示 `deck.paging`（「載入較早的內容…」）；拿完了顯示 `deck.history_start`（「已到對話開頭」）。兩個 key 都是現成的。
- **即時更新**：已載入的對話裡若出現比清單最新一則還新的 `user`／`queued` 項目，就直接加在清單最上面，不另外打 API。
- **與 daemon 對齊**：分頁掛上時（已有清單），以及對話視窗換新（`generation` 變了，例如重連、跳轉後回到最新）而且不是 detached 時，不帶游標再問一次最新一批，拿「清單記下的、daemon 第一批回過的最新一則」去比對。它跟列一起存在清單裡，只有被採用的那一批會寫它（逾時或已取消的回應碰不到）。比對的不是清單第一列：即時更新接上去的列不算。
  - 第一批是空的清單（沒有比對點）也會核對：daemon 這時有東西就清空、從第一批重讀；
  - 核對送出後清單被整份重讀過（例如游標被拒）：這一次的回應作廢；
  - 它在這一批的第 0 個：沒有新東西，不寫入；
  - 在第 n 個：這一批的前 n 則補在它上面；只有視窗有、daemon 還沒有的列（例如還在佇列的）留在最上面，同一則不重複；游標與是否到底不變；比對點改成這一批的第 0 則；
  - 這一批裡沒有它（中間隔了超過一批），或清單裡已經沒有那一列：清空，從第一批重讀；
  - 這一批是空的、請求失敗、或回來前分頁已卸載：清單不變、不顯示、不重試，下一次視窗換新再核對。
- **點一則**：
  - 那一則已經在畫面上的輪裡：直接捲過去，置中（`jumpTo` 對已在視窗裡的項目不讀資料、回 `ok`，並取消還沒回來的上一次跳轉）；
  - 不在：呼叫 `jumpTo(hostId, sessionId, itemId)`，等新窗口畫出來再捲過去；
  - 這會是 `jumpTo` 第一個正式呼叫者。跳到的窗口不含最新一輪時畫面處於 detached，向下箭頭可以回到最新（§4.1）；窗口含最新一輪時照既有規則（`applyAround`）仍接著即時更新。
  - 捲過去後呼叫 `release()`，正在串流的回覆不會把讀者拉走。
  - `jumpTo` 回 `item_not_found`／`item_not_shown` 時，該列下方顯示 `panel.gone`（「這段內容已不在對話中」）。其他錯誤不顯示任何東西，再點一次就重試。

### 4.4 整段搜尋（P4a、P4b）

- **輸入沿用上方搜尋列**：搜尋字就是 `find-memory` 裡那個窗格加對話的 `query`，沒有第二個輸入框。
  - 點 rail 的搜尋圖示：開搜尋分頁，同時 `requestFind`，打開上方搜尋列並把焦點放進去；
  - **⌘F 也會打開搜尋分頁**（lead 裁定：使用者要的是「搜尋時右邊列出結果」）。條件是側欄沒有被一律隱藏、主機有宣告搜尋的 capability，對話欄還留得住 360 px（窗格 ≥ 668 px），而且既有的詳情面板沒有開著（§4.2：面板開著時側欄的記憶不動）；不符合時 ⌘F 只開上方搜尋列，跟今天一樣；
  - 搜尋列關掉（Esc 或 ✕）時，若目前是搜尋分頁，就回到開搜尋之前的狀態：原本開著「我的發言」就回到它，原本收合就收合。
- **搜尋字變了**：等 250 ms 沒再打字，就丟掉舊結果、取消進行中的請求，從最新重新搜。
  - 字太短（`normalizeQuery` 回 null）就不送請求，清單清空。
  - 已載入範圍內的標亮與「n / m」照舊由搜尋列負責，沒有任何改變。
- **送出的字**：SPA 送 `normalizeQuery(query)` 的結果（已經做過 NFC、去頭尾空白）。daemon 再檢查一次長度。
- **每列結果**：
  - 時間：規則同 §4.3；
  - 誰說的：
    - `user`／`queued`／`slash`／`bash` 顯示「你」，沿用 `deck.user.you` 的寫法，不帶時間；
    - `peer` 顯示對方名字；
    - `task`／`scheduled` 顯示 `deck.user.background`／`deck.user.schedule`；
    - agent 顯示 `AgentHeader` 那個模型圖示；
    - 分類用既有的 `userCaption`（`lib/conversations/deck-format.ts:29-39`），只取它的 `kind` 與 `name`；它回傳的 `time` 只到 `HH:mm`，這裡不用；
  - 命中片段：daemon 給一段純文字，SPA 用同一個 `searchPattern(query)` 在片段裡找出每一處，用 `<mark>` 標亮。
- **順序與分批**：新的在前，每批最多 30 則，清單捲到底才拿下一批（規則同 §4.3）。
  - daemon 每批另有時間上限（§6）。時間到了沒找到也會回游標，SPA 就接著要下一批，直到清單填滿畫面或 daemon 不再回游標。
  - 清單末端：還在往前找時顯示 `deck.paging`；找完而且有結果時顯示 `deck.history_start`；找完但一則都沒有時顯示 `room.search.none`（「沒有符合的結果」）。
- **點一則**：
  - 那一則不在已載入的輪裡時，先 `jumpTo`，同 §4.3；
  - 載入後，若畫面上那一則的文字也找得到這個搜尋字（用 `searchPattern` 比對 unit 的文字），就把搜尋列的「目前所在的符合處」設成那一則的第一處，並請搜尋列自己捲過去。這是搜尋列 Enter 走的同一條路（`FindBar.tsx:103-111`）：遠處的輪先展開 `reveal`（agent 文字還只是純文字、收合的 peer 訊息，見 `find-units.ts:61-63`、`:74-103`），再捲到那一處並標成目前位置；
  - 畫面上那一則找不到搜尋字時（只命中在 markdown 符號或網址裡），改走 §4.3 的跳法：展開那一則、把它捲到中間，不改搜尋列的目前位置；
  - chat 的 peer 行沒有自己的 unit（`chatUnits` 不收），改捲到那一輪（`data-turn-index`）。
- **daemon 與畫面不一致的地方**（已知，接受）：
  - daemon 搜的是原始 markdown，畫面搜的是轉成純文字之後的內容（`proseText`）。只命中在 markdown 符號或連結網址裡的結果，點過去會落在那一則，但沒有標亮；
  - Go 標準庫沒有 NFC（`go.mod` 沒有 `golang.org/x/text`）【讀程式】。紀錄裡若是分解形式的文字（例如從 Finder 複製的檔名），daemon 搜不到，畫面上的搜尋列找得到；
  - 搜尋開始後才進來的新訊息，以及已經掃過之後才被修訂的既有訊息（例如還在輸出中的那一則回覆），都不在這次的結果裡，要改字才會重搜；在已載入範圍內，上方搜尋列仍然找得到。

### 4.5 鍵盤

- **⌘F**：照舊打開上方搜尋列（`DeckPane.tsx:61-66`），另外在 §4.4 的條件成立時一起打開搜尋分頁。新側欄不在 `find-target.ts` 認定的面板範圍內，所以焦點在側欄裡按 ⌘F，也會打開或聚焦搜尋列。
- **Esc**：
  - 焦點在側欄內容區（不在文字欄位、事件也沒被處理過）時，收合內容區，rail 留著。事件掛在側欄自己的根元素上，不掛 document，所以不會跟既有面板搶；
  - 搜尋列的 Esc 照舊先關掉搜尋列（`FindBar.tsx:203-212`），連帶收合搜尋分頁；
  - 既有面板的 Esc 不變。
- rail 圖示與清單每一列都是 `<button>`，可以用 Tab 移動，Enter／空白鍵觸發。

### 4.6 文案（i18n）

- 語系檔是 `spa/src/locales/en.json` 與 `zh-TW.json`，平面 key，兩個檔要有同一組 key（`locale-completeness.test.ts`）【讀程式】。
- 新增 4 個 key：`deck.to_bottom`、`sidebar.rail`、`sidebar.toggle`、`sidebar.prompts`。刪除 `deck.back_live`。
- 4 個 key 全部在 P1 一次加完。語系檔全域相依，改到它的 PR 在 PR 層要跑 vitest 全套（`spa-related` 會逾時）。集中在 P1，之後的 PR 就不必再跑全套。
- 其他都用現成的：`room.search.placeholder`、`room.search.none`、`deck.paging`、`deck.history_start`、`panel.gone`、`deck.user.*`。

## 5. 端點契約

### 5.1 共用：分批游標

- 格式沿用 convfeed 現有的 `"<epoch>:<數字>"`，用 `convfeed.ParseCursor` 解析（`entry.go:405-427`）。對用戶端是不透明的字串。
- 數字的意思跟 WebSocket 的 cursor 不同：這裡是「上一批最後看過的那則訊息的位置」，值為 `turn_index × 2^32 + item_index`。下一批從比它更舊的訊息看起（先比輪，再比輪內位置）。
- 這兩個值在同一個 epoch 內不會變（§2.5）。
- 綁定 epoch：游標的 epoch 不是目前的 epoch 就回 **409 `cursor_stale`**，SPA 收到後丟掉清單從最新重來。會發生在紀錄被改寫或換檔，也會發生在項目被淘汰後重新讀入（§2.5）。
- 格式不對（`ParseCursor` 失敗，或輪、位置超出 32 位元）回 **400 `bad_cursor`**。
- 回應裡沒有 `cursor` 就表示已經看到最舊的一則，沒有下一批了。
- 為什麼不在游標裡放 rev：對話一直在長，rev 每加一行就變。綁 rev 的話，讀者往下捲的時候游標就失效了。epoch 才是「舊位置還算不算數」的正確粒度。

### 5.2 `GET /api/conversations/{provider}/{session_id}/prompts`

- 名稱：`prompts` 沿用 Claude Code 的用語（UserPromptSubmit），也是 convmodel 註解裡對使用者訊息的稱呼。路徑放在既有 snapshot 底下，跟 `subagents/`、`git/` 並列【讀程式，`module.go:215-224`】。
- 查詢參數：
  - `cursor`（選填，§5.1）；
  - `limit`（選填，1–200，預設 100，用既有的 `intParam`，`http.go:117-128`）。
- 順序：先驗 provider，再驗 session id，再驗參數，最後才碰快取。跟 snapshot 一樣，驗證全部在開檔之前（`http.go:130-131`）。
- 200 回應：

```json
{
  "prompts": [
    { "id": "<item id>", "turn_index": 412, "item_index": 0, "at": 1766900000000, "source": "user", "text": "前 200 個字" }
  ],
  "cursor": "3f9a…:1769526181888"
}
```

  - 新的在前。只收 `IsOwnPrompt(source)`（`user`、`queued`，§4.3）。`text` 是原文的前 200 個 rune，不加省略號。
  - 大小上限【推論】：200 則 ×（200 rune × JSON 跳脫後最多 6 bytes ＋ 約 150 bytes 欄位）≈ 270 KB，遠低於 4 MiB（`module.go:56`），不需要截斷邏輯。
- 錯誤（同一套 `{"error": code}`，`http.go:111-114`）：

| 狀態 | code | 何時 |
|---|---|---|
| 404 | `provider_unsupported` | provider 不是 `claude` |
| 400 | `bad_session_id` | 不是 UUID |
| 400 | `bad_limit` / `bad_cursor` | 參數不合法 |
| 409 | `cursor_stale` | epoch 不符 |
| 503 | `busy` | 快取全滿而且全部被釘住 |
| 404 / 503 / 500 | `not_found` / `file_changed` / `resolve_failed`、`read_failed` | 與 snapshot 相同（`writeRefreshError`，`http.go:213-226`） |
| 403 | `device_forbidden` | 手機權杖（白名單外） |

### 5.3 `POST /api/conversations/{provider}/{session_id}/search`

- 用 POST：搜尋字放在 body，**不進 URL**，所以不會出現在任何代理、瀏覽器記錄或日後可能加上的存取 log。
- **搜尋字不寫進 log，也不出現在任何錯誤回應裡**：錯誤只回 code，解碼錯誤也只回 code（`decodeBodyErr`，`submit.go:264-278`）。
- 請求 body（最大 32 KiB，沿用 `decodeBodyErr`）：

```json
{ "q": "tmux 視窗", "cursor": "3f9a…:1769526181888", "limit": 30 }
```

  - `q`：必填。daemon 先 `strings.TrimSpace`，再檢查長度：
    - 含 CJK 字（`unicode.Han`、`Hiragana`、`Katakana`、`Hangul`、`Bopomofo`，加上 `ー`、`ｰ`）時至少 1 個 rune，否則至少 2 個；
    - 最多 256 個 rune；
    - 規則與 `transcript-search.ts:27-45` 相同。
  - `cursor`：選填。`limit`：選填，1–100，預設 30。
- 比對：
  - 用 `regexp.MustCompile("(?i)" + regexp.QuoteMeta(q))`，也就是不分大小寫的字面比對。Go 的 `(?i)` 與 JS 的 `iu` 都是 Unicode simple case folding【推論】，P4a 用一份共用的測試檔，讓兩邊跑同一張表來確認；
  - 對象是每則 `user` 項目（任何 source）的 `text`，以及每則 `agent_text` 的 `markdown`；
  - 一則訊息不管命中幾處都只算一筆結果。
- 200 回應：

```json
{
  "results": [
    { "item_id": "<id>", "turn_index": 388, "item_index": 5, "at": 1766800000000,
      "kind": "agent", "snippet": "…先把 tmux 視窗的大小固定下來，再…" },
    { "item_id": "<id>", "turn_index": 120, "item_index": 0, "at": 1766500000000,
      "kind": "user", "source": "peer", "from": { "kind": "peer", "name": "freya" }, "snippet": "…" }
  ],
  "cursor": "3f9a…:1666447310848"
}
```

  - 新的在前。`kind` 是 `user` 或 `agent`；`source`、`from` 只在 `user` 時才有，形狀同 convmodel（`item.go:100-119`）。
  - `snippet`：從第一處命中往前取 40 個 rune、往後取 100 個 rune，連續空白（含換行）壓成一個空格，前後有截斷時加 `…`。片段裡一定包含完整的第一處命中。
  - 沒有 `cursor` 表示已經搜到最舊的一則。**時間到了**時，就算 `results` 是空的也會回 `cursor`，意思是「還沒搜完，可以繼續」。
  - 一次搜尋是由新到舊走一遍：游標越過之後才新增或被修訂的訊息，不會出現在後面的批次裡，也不會回 `cursor_stale`（游標只綁 epoch，見 §5.1）。
- 錯誤：同 §5.2，另外加上：

| 狀態 | code | 何時 |
|---|---|---|
| 400 | `bad_json` | body 不是剛好一個 JSON 物件 |
| 413 | `too_large` | body 超過 32 KiB |
| 400 | `query_too_short` / `query_too_long` / `bad_limit` | 參數不合法 |
| 503 | `busy` | 已有 2 個搜尋在跑（見 §6），或快取忙 |

- **SPA 端**（與「我的發言」共用 `usePagedList`）：
  - `cursor_stale`、`bad_cursor`：從頭重搜，連續被拒時的間隔同 §4.3；
  - 其他 4xx（`query_too_short`／`query_too_long`、403、404 等，重試也不會變的錯誤）：不重試，末端不顯示任何東西，已經載入的結果留著；改字或重開搜尋列才會再問；
  - 其餘失敗（503 `busy`、5xx、連不上、15 秒沒有回應）：同 §4.3，自動重試同一批，1 s、2 s、4 s，之後每 8 s 一次，分頁開著就不放棄，期間末端維持 `deck.paging`。P4b 審查時由 lead 改定：`busy` 是暫時狀態，daemon 拒絕它時不掃描；設次數上限之後畫面會停在什麼都不顯示，讀者無從重試。

### 5.4 capability 與權限

- `/api/info` 在 conversation 模組就緒時宣告（跟 `conversations.stages.v1` 放在同一個條件下，`internal/core/info_handler.go:139-142`）：
  - `conversations.prompts.v1`：第一個端點；
  - `conversations.search.v1`：第二個端點。
- SPA 讀 `useNexHostStore` 的 `daemonCapabilities`。比照 `selectGitFileV1`／`selectFsTreeV1` 的寫法（`stores/useNexHostStore.ts:68-71`、`:243-246`），加兩個 selector。沒有宣告就不畫那個圖示（§4.2）。
- **只給管理權杖**：兩個路由都不加進 `deviceAllowed`。測試把手機權杖打這兩個路由會拿到 403 這件事釘住（§12）。
- **capability 要有真模組測試**：用真的 conversation 模組註冊進真的 core，Init 之前 `/api/info` 沒有、Init 之後有（擴充 `cmd/pdx/conversation_stages_register_test.go:17-38`）。

## 6. 整段搜尋怎麼做、耗時上限怎麼保證

**做法：掃記憶體裡的模型，不掃檔案、不建索引。**

- **為什麼掃模型**【讀程式】：
  - 畫面上開著的對話一定已經在記憶體裡，WebSocket 會釘住它（§2.5）；
  - 模型裡已經分好「誰說的」，文字也已經解好；
  - 原始檔大部分是工具的輸入輸出與 JSON 外殼，直接掃檔會命中大量畫面上看不到的東西，還要重新解析 JSON。
- **為什麼不建索引**【推論】：
  - 中文要 n-gram 索引，記憶體要再多一份，對話每長一行還要維護；
  - 加上「分批＋時間上限」之後，掃一遍已經夠快（見下）。

**一批的流程**：

1. 驗證 provider、session id、body、搜尋字與游標。這一步**不碰快取**。
2. 搶搜尋名額：模組層一個容量 2 的 semaphore，搶不到直接回 503 `busy`，不排隊。寫法照 `subagent.go:57-63`。
3. `cache.Acquire` 加上 `Exclusive(refresh)`，跟 snapshot 相同。refresh 只讀新增的部分（§2.5）。
4. 呼叫新的 `Entry.Messages()`：在 entry 的鎖裡，用一次鎖同時拿到 epoch 與全部 user／agent_text 訊息的參照。只複製字串的參照，不複製內容：Go 字串是不可變的，複製只是 O(項目數) 的指標。拿到就放開鎖，**比對在鎖外做**，不會擋住同一個對話的 WebSocket 輪詢。
5. 從游標位置（沒有游標就從最新）往舊的方向逐則比對：
   - 每看一則就檢查 `ctx.Err()`：用戶端走了，什麼都不回就停；
   - 再看有沒有超過**本批時間上限**；
   - 滿 `limit` 筆或時間到就停，回結果加游標；
   - 看完最舊的一則就停，不回游標。

**耗時上限的預設值**：

- **每批時間上限 400 ms**。依據【量測＋推論】：
  - 22.9 MB 的紀錄用 rg 逐位元組掃一次是 0.174 s，198 MB 的是 0.53 s（§2.5）；
  - daemon 只掃模型裡的 user／agent 文字，量比檔案小很多（大部分位元組是工具輸入輸出）【推論】；
  - 但 Go 的 `(?i)` 正規表示式沒有 rg 那種 SIMD 加速，每 byte 會比較慢【推論】；
  - 一般大小的對話多半一批就能搜完；198 MB 等級的對話，罕見字要接好幾批，但每一批都短，清單會一批一批長出來；
  - P4a 的 benchmark（20 MB 合成文字，mlab M4，主機忙碌時）量到拉丁字母 11.85 MB/s、漢字遠高於門檻；拉丁字母低於 20 MB/s，所以採 400 ms（原本預設 250 ms）。
- **每批筆數上限 30**（請求可在 1–100 之間指定）。
- **並行上限 2**：同時最多 2 個搜尋在比對。
- **取消**：
  - SPA 每換一次字就 abort 上一個請求，daemon 從 `r.Context()` 看到後停止；
  - SPA 每個請求最多等 15 s（比照 `READ_TIMEOUT_MS`，`useConversationStore.ts:49`）。
- **時間上限沒蓋到的部分**：
  - 第 3 步的 refresh 不受 400 ms 約束。對話不在快取裡時，要先把整份檔讀完，跟第一次打開 deck 一樣；
  - 實際上只有畫面上開著的對話會被搜，而它一定已經在快取裡【推論】；
  - 剩下的保護是 SPA 的 15 s 逾時，以及 refresh 本身每讀 2 MiB 就檢查 context（`reader.go:56-59`）。
- **「我的發言」不設時間上限**：只走訪項目、不比對文字，是 O(項目數) 的指標走訪，毫秒等級【推論】。

## 7. 資料與狀態放哪

| 資料 | 放哪 | 生命週期 |
|---|---|---|
| 一律隱藏 | `useLayoutStore.sessionSidebarHidden`（persist，裝置本機，不進 Profile Sync） | 永久，全裝置一個值 |
| 開著哪個分頁（`'prompts' \| 'search' \| null`），以及開搜尋之前的分頁 | 新 `lib/conversations/sidebar-memory.ts`，以窗格為鍵 | 記憶體；換對話保留；窗格釋放時清掉 |
| 每個分頁的捲動位置 | 同上，每個分頁一個值 | 記憶體；換對話清空 |
| 我的發言：已載入的列、游標、是否拿完 | 同上（綁 binding） | 記憶體；換對話或 `cursor_stale` 時清空 |
| 搜尋：搜尋字、已載入的結果、游標、是否找完 | 同上（綁 binding，並記住是哪個搜尋字） | 記憶體；換字、換對話或 `cursor_stale` 時清空 |
| 搜尋字本身 | 既有 `find-memory`（不動） | 同今天 |
| 待處理的跳轉（unit id、輪 index、序號） | 新 `lib/conversations/jump-memory.ts`，以 `findKey(pane, session)` 為鍵 | 跳完或失敗就清掉 |
| 是否在最底部 | `useTranscriptScroll` 回傳值新增 `atBottom`（React state，只有值翻轉時才更新） | 元件內 |
| daemon 端 | 不新增任何儲存，只讀既有的快取項目 | — |

## 8. 跟既有規格條文的關係

沒有條文需要推翻。下表列出受影響、需要補一句的條文（原文 → 新文 → 為什麼）。

| 出處 | 原文 | 新文 | 為什麼 |
|---|---|---|---|
| `docs/plans/2026-10-10-interface-u3-plan.md:153-156`（D10）與 `docs/specs/2026-10-10-interface-u3-spec.md:60` | Right panel — inside the pane, right side, width 42 %…; Esc / ✕ closes | **補充**：右側面板（不改）的右邊另有一條新側欄 rail；面板的 42% 以 rail 左側的寬度計算。面板開著時新側欄內容區暫不畫；點 rail 會先關掉面板 | 新側欄是獨立元件（§3），共存規則見 §4.2 |
| `docs/specs/2026-12-27-terminal-view-panels-spec.md` 做法 1 | 終端機下方放同一條 `SessionStatusRow`（…＋兩顆鈕），跟 deck／chat 的狀態列是同一個元件 | **補充**：仍是同一個元件；deck／chat（與 worker）那條在兩顆鈕旁多一顆側欄開關，terminal 那條不加 | terminal 沒有新側欄（決定 2） |
| `docs/specs/2026-09-28-worker-pane-theme-spec.md` §6 | Follow only from the bottom, always | **補充**：「跳到最新」按鈕是明確的「回到最底並恢復跟隨」動作，跟關掉搜尋列的 resume（alpha.463）同一類 | 規則本身不變，只是多一個入口 |
| `docs/specs/2026-10-15-conversation-scrollback-spec.md` §4.2 | Search and jump cover the live segment only | 不變；整段搜尋與我的發言也只涵蓋目前這個 session | 一致 |
| `docs/specs/2026-10-08-interface-u1-spec.md` §8.2（對話 API） | snapshot／increments／ws 的契約 | **補充**：新增 §5.2、§5.3 兩個端點，純加法 | 該節是對話 API 的總表 |
| `DeckView.tsx:164-169`（程式，沒有規格條文） | detached 時顯示「回到最新」文字列 | 刪除，由向下箭頭取代（§4.1；lead 裁定） | 目前沒有正式呼叫者會進 detached；新按鈕涵蓋它 |

## 9. 既有面板的入口與掛載點：這次都不動

逐一確認過的清單【讀程式】，這次的 PR 都不能碰到：

- **開啟**：
  - `ChangesButton`：`SessionStatusRow.tsx:46`，以及 worker 的 `WorkerDeckPane.tsx:207`；
  - `FilesButton`：`SessionStatusRow.tsx:44`；
  - deck 的「顯示全部」與子 agent：`DeckPane.tsx:58` 的 `onOpenPanel`，經 `DeckView` 的 `TurnView` actions；
  - chat 的工作列與檔案標籤：`ChatView.tsx:79`、`:81`；
  - 面板內的步驟：`SessionRightPanel.tsx:52-53`。
- **關閉**：
  - `SessionRightPanel.tsx:63`（Esc）、`:89`（✕）；
  - `SessionSplit` 的 scrim 與疊層 Esc，經 `SessionPanelSplit.tsx:39`；
  - `FilesButton.tsx:17-19`：tmux session 換了就關；
  - `rebindPanel`：`SessionPanelSplit.tsx:35-38`、`SessionRightPanel.tsx:45-48`；
  - `releasePane` 的 `forgetPanel`：`pane-release.ts:72`。
- **掛載**：
  - `SessionPanelSplit`：`DeckPane.tsx:85`、`ChatView.tsx:151`、`SessionPaneContent.tsx:206`（terminal）；
  - terminal 的開合與焦點：`SessionPaneContent.tsx:161-173`。
- **會碰到同一行、但不改既有按鈕的地方**：側欄開關要放在檔案、變更兩顆鈕旁邊，所以 `SessionStatusRow` 多一個選填 prop（只有 `SessionPaneContent.tsx:181` 的 deck／chat footer 傳，terminal 那條 `:231` 不傳），`WorkerDeckPane.tsx:207` 的 `actions` 在 `ChangesButton` 後面多放一顆。兩顆既有按鈕的 props 與行為不變。
- **新側欄唯一會用到既有面板的地方**：用 `usePanel` 讀「面板是否開著」，以及點 rail 時呼叫 `closePanel`。兩者都是既有的公開函式，用法不變。

## 10. 風險

1. **跳轉與自動跟隨互搶**：
   - `jumpTo` 換掉窗口的同一次 commit 裡，deck 的 `follow()` effect 也會跑。讀者原本在最底部時，它會先把畫面捲到新窗口的底部；
   - 處理方式：跳轉是 layout effect，一定早於 `follow`（passive effect）；捲完立刻 `release()`，之後 `follow` 不會再把讀者拉到底。真正有先後關係的是補舊頁的定位（也是 layout effect）：跳轉排在它之後，deck 與 chat 都是。另外用 rAF 重試，最多 20 幀，等那則畫出來；
   - 這是最容易出錯的一段，P3b 有專門的測試與改壞法。
2. **窄窗格時對話欄會被擠窄**（窗格 < 668 px）：不做疊層是刻意的取捨（§4.2）。對話欄最窄約 170 px（13 吋切三格），內容會折行但不會壞版；P2 用隱藏視窗截一張確認沒有橫向捲軸。
3. **13" 左右兩格的既有面板門檻只剩 5 px 餘裕**（§4.2）：
   - 分割線與視窗邊框可能吃掉這 5 px，讓原本停靠的面板改成疊層；
   - P2 要用隱藏視窗截圖實測 1470 寬左右兩格；若真的翻轉，就把 rail 縮到 24 px。
4. **Go 正規表示式的吞吐量**：P4a 量到拉丁字母 11.85 MB/s，低於 20 MB/s 的門檻，每批時間上限已調成 400 ms（§6）。
5. **epoch 會因為快取淘汰而改變**：閒置 10 分鐘或快取滿 16 個時會被丟掉，重讀後游標就失效，SPA 會從頭重搜。被釘住的對話（畫面開著）不會遇到這種情況。
6. **daemon 與畫面的比對對象不同**（markdown 與純文字、沒有 NFC）：§4.4 已列出，接受。

## 11. 分期

每期一張 PR，≤ 800 行 diff（含測試）、≤ 20 個檔。估計行數如下【推論】：

| 期 | 內容 | 估計 | 依賴 |
|---|---|---|---|
| P1 | 跳到最新按鈕（deck、chat、worker）；刪「回到最新」文字列；4 個新 i18n key | ~350 行／10 檔 | 無 |
| P2 | 新側欄外殼：rail、開合、一律隱藏、與既有面板共存、記憶模組。這期還沒有分頁，所以畫面上看不出變化。檔數剛好在上限，超過就把一律隱藏的開關拆成 P2b | ~710 行／20 檔 | P1（同區域，避免衝突） |
| P3a | daemon：`Entry.Messages()`、`OwnPrompt`、共用游標、`GET …/prompts`、capability、權限測試 | ~430 行／11 檔 | 無（可與 P1、P2 並行） |
| P3b | SPA 跳轉機制：jump-memory ＋ `useJumpTarget`，接進 DeckView／ChatView。這期沒有呼叫者，由測試直接驅動 | ~350 行／8 檔 | P1 |
| P3c | SPA 我的發言分頁：API、capability selector、分批清單 hook、`PromptsTab`、切分頁回歸測試 | ~660 行／14 檔 | P2、P3a、P3b |
| P4a | daemon：`POST …/search`、比對與片段、時間上限、semaphore、共用比對測試檔、benchmark | ~440 行／7 檔 | P3a |
| P4b | SPA 搜尋分頁：API、標亮片段、搜尋列與分頁同開同關、搜尋列的 `seek`、共用比對測試檔的 SPA 端 | ~460 行／13 檔 | P3c、P4a |

- 原本的 P3b 估計約 900 行，超過上限，所以拆成 P3b（跳轉）與 P3c（分頁）。
- 每期合併後照慣例另開 bump PR。

## 12. 怎麼測

測試分三層，照 `CLAUDE.md`：開發中只跑改到的測試檔；PR 層只跑受影響的；全套留給發版。各期的細節與改壞法在計畫裡，以下是一定要有的測試：

- **P1**：
  - hook 層的 `atBottom` 會在離開與回到底部時翻轉；
  - `toBottom()` 之後內容變長會跟著捲；
  - detached 時按鈕即使在底部也會出現，按下會先 `returnToLive`；
  - chat 有同樣的行為；
  - 原本的 `deck-back-live` 測試改成斷言它不存在。
- **P2**：
  - rail 開合；同一顆再點會收合；
  - 隱藏時版面與今天一致（沒有 rail 的 DOM）；
  - 隱藏設定持久化；
  - 既有面板打開時內容區不畫、關掉後恢復；
  - 點 rail 會關掉既有面板；
  - 窄窗格照樣停靠（沒有疊層、對話不是 inert）；
  - 換對話時保留分頁、清空資料；
  - 切分頁再切回來狀態仍在（真的 `TabContent`）；
  - terminal 不畫 rail。
- **P3a／P4a（Go）**：
  - 參數與 body 的每一種錯誤碼；
  - 驗證在碰快取之前；
  - 分類只收 user 與 queued；
  - 新的在前；
  - 游標接續不重複也不漏；
  - epoch 變了回 409；
  - 搜尋的時間上限（用可注入的時鐘）即使 0 筆也回游標；
  - semaphore 滿時回 503；
  - 搜尋字不進 log、也不進任何錯誤回應；
  - 共用比對測試檔（Go 與 vitest 讀同一份）；
  - 手機權杖打兩個路由拿到 403；
  - 真模組註冊後 `/api/info` 才有兩個 capability。
- **P3b／P3c／P4b**：
  - 分批清單（捲到底才要下一批；清單太短時自動要；兩種結尾狀態）；
  - 已載入就直接捲、沒載入呼叫 `jumpTo`；
  - 跳轉排在 follow 之後；
  - 即時新增的發言加在最上面；
  - 換字從頭搜並取消舊請求；
  - 搜尋列關閉時搜尋分頁一起收合；
  - 片段標亮用的是 `searchPattern`；
  - capability 沒宣告時不畫圖示。
- **真機**：P2 實測 1470 寬左右兩格（§10 第 3 點）；P4b 在 mlab 最大的對話上實際搜一次常見字與罕見字，記下每批的回應時間。

## 13. lead 裁定（2026-12-28）

1. **「我的發言」不列 `/指令` 與 `!指令`。** 使用者要找的是自己問過的話；沿用既有的 user、queued 分類，不分成兩套規則。
2. **⌘F 會一起打開搜尋分頁**，條件見 §4.4；關掉搜尋列時回到開搜尋之前的分頁狀態。
3. **「一律隱藏」的開關放在 deck／chat 狀態列右端**（既有的檔案、變更鈕旁），這台裝置所有窗格共用一個值。
4. **與既有面板共存採較單純的規則**：既有面板開著時，新側欄內容區一律收起只剩 rail；點 rail 會先關掉既有面板。**窄窗格不做疊層**，照樣停靠（§4.2）。
5. **「回到最新」文字列刪掉**，由向下箭頭取代。
