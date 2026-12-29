# deck／chat 右側欄與「跳到最新」按鈕：實作計畫

- 日期：2026-12-28
- 規格：`docs/specs/2026-12-28-deck-right-sidebar-spec.md`（以下 §x 指規格的章節）
- 分期：P1 → P2 → P3a → P3b → P3c → P4a → P4b。一期一張 PR，每張 ≤ 800 行 diff（含測試）且 ≤ 20 個檔。P3a、P4a 是 Go，可以跟 SPA 的期並行。
- 每個 task 都先寫測試，看它紅，再實作讓它綠，然後獨立 commit。

## 測試分層（每份 brief 都要附上）

| 層 | 跑什麼 | 指令 |
|---|---|---|
| 開發中（TDD） | 只跑改到的測試檔或套件 | SPA：`pdx test spa-file src/<路徑>.test.tsx`（cwd 是 `spa/`）；Go：`pdx test go-pkg ./internal/<套件>/` |
| PR merge 前，SPA | 受影響的測試，加型別檢查 | `pdx test spa-related src/<改到的檔>…`＋`pdx test tsc` |
| PR merge 前，Go | 改到的套件，加 lint | `pdx test go-pkg ./internal/convfeed/ ./internal/module/conversation/ ./internal/core/ ./cmd/pdx/`（只列改到的）＋`pdx test lint` |
| 發版 | 全套 | lead 負責，PR 不跑 |

- **例外：P1 改到語系檔**。語系檔全域相依，`spa-related` 會逾時，所以 P1 的 PR 層改跑 `pdx test spa-full`。四個新 key 全部放在 P1，之後各期都不碰語系檔（§4.6）。
- `.wwd/tasks.toml` 裡 merge 層的 Go task 叫 `go-changed`，指令跟 `go-pkg` 完全一樣，只差 class。lead 要照 merge 層記帳就換成 `go-changed`。
- 不跑 `go test ./...`、不跑完整 vitest、不跑 `-race`（這次沒有改到鎖或 goroutine：P4a 的 semaphore 是非阻塞的 channel，照抄 `subagent.go:57-63`）。
- 被 wwd 排隊就照提示等，不要自己加 `&`、不要繞過。
- 只能 kill 自己起的 pid，禁止 `pkill -f`／`killall`。不在 mlab 起 vite dev server。
- **mutation**：只針對各期新增的測試。一次只做一條，前後的 `git status` 都必須是空的，Go 帶 `-timeout 60s`。做完一定還原。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 側欄的窗格記憶（切分頁會卸載，狀態放元件外） | `spa/src/lib/conversations/panel-memory.ts:59-134`（Map＋listeners＋`useSyncExternalStore`） | 照抄寫法，另開 `sidebar-memory.ts` | 現有面板一次只有一份內容，`openPanel` 會整個取代（§3） | `panel-memory.ts:22-32`、`:71-76` |
| 拿既有面板當新側欄的底 | `SessionRightPanel`／`SessionSplit`／`panel-memory` | **不用** | 一次一種內容、只有一個 scrollTop、modal 疊層、42% 寬（§3 的五點） | `panel-memory.ts:59`、`SessionSplit.tsx:53-57`、`:104-114` |
| 對話身分（binding） | `panel-memory.ts:35` `conversationBinding` | 直接用 | 同一個鍵，換對話就作廢 | `SessionPanelSplit.tsx:35-38` |
| 換對話的作廢規則 | `panel-memory.ts:86-92` `rebindPanel`（檔案樹不指向對話，保留） | 照同一條規則：分頁保留，清單資料與捲動清掉 | 不自創第二種規則 | 同左 |
| 窗格釋放時清掉 | `spa/src/lib/conversations/pane-release.ts:61-80` `releasePane` | 加一行 `forgetSidebar` | 比照 `forgetPanel`（`:72`） | 同左 |
| 量容器寬度 | `spa/src/components/deck/use-width.ts:7` `useWidth`（`SessionSplit.tsx` 與 `SessionSidebar.tsx` 共用） | 直接用 | 第一個 paint 就是對的寬度，另外有 ResizeObserver | 同左 |
| 對話最少要留多寬 | `spa/src/components/deck/split-layout.ts:5` `CHAT_MIN_W` | 直接用 | 同一條「對話至少 360」的規則 | 同左 |
| Esc 的判斷 | `SessionRightPanel.tsx:56-67` | 判斷條件照抄，事件掛在側欄自己的根元素上 | 不跟既有面板的 document listener 搶 | 同左 |
| 裝置本機的持久開關 | `spa/src/stores/useLayoutStore.ts:140`（`bottomNavCompact` 的 toggle）、`:148-158` partialize | 加一個欄位 `sessionSidebarHidden` | 這個 store 只投影 `tabPosition` 到 Profile Sync | `spa/src/lib/profile/projections.ts:74` |
| capability selector | `spa/src/stores/useNexHostStore.ts:69` `selectGitFileV1` | 照寫兩個 | 舊 daemon 沒宣告就藏起來 | `:244` `selectFsTreeV1` |
| 在最底部嗎 | `spa/src/hooks/useTranscriptScroll.ts:191` `atBottom` ref | 改成也提供 React state（只在值翻轉時 setState） | 按鈕要跟著重畫 | `:297-305`、`:399`、`:414` |
| 回到最底並恢復跟隨 | `useTranscriptScroll.ts:200` `resume`、`:368-408` `follow` | `toBottom = released=null; resume=true; follow()` | `follow` 遇到 resume 一定捲到底，平滑或直接跳的規則也照它的 | `:390`、`:394-401` |
| 從 detached 回到最新 | `spa/src/stores/useConversationStore.ts:299` `returnToLive` | 直接用 | 目前只有 `deck-back-live` 在用 | `DeckView.tsx:164-169` |
| 跳到沒載入的那一則 | `useConversationStore.ts:277-297` `jumpTo` | 直接用（第一個正式呼叫者） | 已經有 `around=`，也會標 detached | `lib/conversations/model.ts:86-96` |
| 我的發言的分類 | `internal/convfeed/copy_turns.go:92`（`UserItems`）、`spa/src/lib/conversations/image-sniff.ts:46` `OWN_TEXT_SOURCES` | 把 :92 的條件抽成 `convfeed.OwnPrompt`，`UserItems` 與新端點共用 | 只有一套規則 | 同左 |
| 游標解析 | `internal/convfeed/entry.go:399-427` `Cursor`／`ParseCursor` | 用 `ParseCursor` 解析；數字部分改成位置 | 格式與檢查都現成 | §5.1 |
| 讀對話的順序（先驗證，再 Acquire，再 refresh） | `internal/module/conversation/http.go:130-190` `handleSnapshot` | 照同一個順序 | 驗證不碰快取 | 同左 |
| refresh 錯誤對應 | `http.go:213-226` `writeRefreshError` | 直接用 | 同一組錯誤碼 | 同左 |
| 查詢參數 | `http.go:117-128` `intParam` | 直接用 | | 同左 |
| JSON body 解碼 | `internal/module/conversation/submit.go:264-278` `decodeBodyErr` | 直接用 | 只回錯誤碼，不回內容；有 32 KiB 上限 | 同左 |
| 搶不到就 503 的併發上限 | `internal/module/conversation/subagent.go:57-63` | 照抄 | 非阻塞，不排隊 | 同左 |
| 手機權杖白名單 | `cmd/pdx/device_scope.go:49-51` | **不加**；只擴充 `device_scope_test.go` 的禁止清單 | 只給管理權杖 | `device_scope_test.go:109-165` |
| 真模組註冊 → `/api/info` | `cmd/pdx/conversation_stages_register_test.go:17-38` | 擴充同一支測試 | 規定要有真模組測試 | 同左 |
| capability 宣告 | `internal/core/info_handler.go:139-142` | 加兩行，放在同一個條件下 | 只在 conversation 模組就緒時 | 同左 |
| 搜尋字正規化與比對 | `spa/src/lib/nex/transcript-search.ts:40` `normalizeQuery`、`:54` `searchPattern` | SPA 直接用；Go 照它的規則寫，再用共用測試檔核對 | 兩邊同一套規則 | `:27-45` |
| Go 與 TS 共用測試資料 | `spa/src/lib/notify/notify-title.test.ts:12`（readFileSync 讀 `internal/push/testdata/…`） | 照抄 | 已有先例 | 同左 |
| 片段標亮 | `searchPattern`＋`<mark>`（`spa/src/components/deck/DraftTags.tsx:57`） | 照抄寫法 | | 同左 |
| 搜尋結果跳到那一處並標成目前位置 | `spa/src/components/deck/FindBar.tsx:103-111`（reveal → highlight → onJump） | 加一個 `seek` 計數讓 FindBar 自己捲 | 展開、捲到那一處、標亮、release 全部現成 | `find-memory.ts:16-17`（`focus` 是同一種計數） |
| 跳轉目標與要展開的東西 | `spa/src/lib/conversations/find-units.ts` `userUnitId`／`agentUnitId`／`deckUnits`／`chatUnits`（`:109`、`:119`） | 直接用 | 已經算好 `reveal` | `:61-63` |
| 時間格式 | `spa/src/lib/relay/handoff-time.ts:7` `formatHandoffTime` | 直接用 | 今天顯示 `HH:mm`，其他天加日期 | 同左 |
| 說話者 | `spa/src/lib/conversations/deck-format.ts:29` `userCaption` | 直接用，但只取回傳值的 `kind` 與 `name`；時間另外用 `formatHandoffTime` | `userCaption` 回傳的 `time` 只到 `HH:mm`，跨日的清單不能用（codex plan review 第 3 條）；`userTone` 分不出背景工作與排程、也沒有對方名字，所以不用它 | `deck-format.ts:17-22`、`:29-39` |
| 發言文字（把圖片參照換掉） | `find-units.ts:42` `userText` | 直接用 | | 同左 |
| 清單末端的狀態文字 | `deck.paging`、`deck.history_start`、`room.search.none`、`panel.gone` | 直接用 | 不加新字串 | `spa/src/locales/zh-TW.json:2864-2865` |
| 捲到邊緣就載入下一批 | `spa/src/hooks/useOlderTurns.ts:19` `TOP_REACH = 120`、自動補頁 | **不直接用**；門檻照它，另寫一個小 hook | 它綁著輪的分頁與 `shiftBy`，方向也相反 | `useOlderTurns.ts:51` |
| 「進入視野」的偵測 | `spa/src/components/deck/use-in-view.ts` | **不用** | 它只會變 true 一次，不能反覆觸發 | 同左 |
| 分頁切走再切回的回歸測試 | `spa/src/components/execution/WorkerDeckPane.tab-switch.test.tsx` | 照抄 | CLAUDE.md 的 tab-hosted 規則 | 同左 |
| 搜尋索引 | — | **不做** | 有分批與時間上限，逐則掃就夠快（§6） | §2.5 量測 |

---

## P1：跳到最新按鈕（~350 行／10 檔）

**範圍**：§4.1。deck、chat、worker 都要有（worker 共用同一組元件），並刪掉「回到最新」文字列。四個新 i18n key 也在這期一次加完。

### T1.1 `useTranscriptScroll`：對外提供「在最底部嗎」與 `toBottom()`

- **先寫測試**：新檔 `spa/src/hooks/useTranscriptScroll.bottom.test.tsx`（約 120 行）。
  - 用 `renderHook` 搭一個假的捲動 div，`scrollHeight`、`clientHeight`、`scrollTop` 用 `Object.defineProperty` 控制，`scrollTo` 自己實作。
  - 斷言：
    1. 初次 `follow()` 之後 `atBottom === true`；
    2. 往上捲超過 24 px，再觸發 `onScroll`，變成 `false`；
    3. 捲回離底部 24 px 以內，變回 `true`；
    4. `release()` 之後是 `false`；
    5. `toBottom()` 之後 `scrollTop` 到底、`atBottom === true`，而且下一次內容變長再 `follow()` 會跟著捲。
  - 不寫「值沒變就不 setState」的測試：React 對相同的 primitive 本來就不重畫，render 次數驗不出來（codex plan review 第 1 條）。`mark` 仍先比 ref 再 setState，只是為了不在每個捲動事件排一次更新。
- **實作**：`spa/src/hooks/useTranscriptScroll.ts`（約 +25 行）。
  - 加 `const [bottom, setBottom] = useState(true)` 與 `mark(v)`，`mark` 同時寫 ref 並在值不同時 setState。原本寫 `atBottom.current = …` 的七處（`:256`、`:298`、`:305`、`:340`、`:399`、`:414`、`:438`）都改成呼叫 `mark`。
  - `toBottom = useCallback(() => { released.current = null; resume.current = true; follow() }, [follow])`。
  - `TranscriptScroll` 介面加 `atBottom: boolean` 與 `toBottom: () => void`，回傳的 `useMemo` 也帶上。

### T1.2 共用按鈕元件與 deck 接線

- **先寫測試**：`spa/src/components/deck/DeckView.test.tsx`（約 +70 行）。
  - 原本斷言 `deck-back-live` 出現、按了會呼叫 `returnToLive` 的那段，改成斷言 detached 時 `deck-back-live` **不存在**。
  - 新增：
    1. 在最底部時沒有 `deck-to-bottom`；
    2. 往上捲之後出現，按下去捲到底，按鈕消失；
    3. `doc.detached = true` 時，就算 scrollTop 在底部也看得到按鈕。按下去會呼叫 `returnToLive`；store 換成 live 的 doc（`detached: false`）之後，才捲到底並恢復跟隨；
    4. 空對話（`deck-empty`）時沒有按鈕。
- **實作**：
  - 新檔 `spa/src/components/deck/ToBottomButton.tsx`（約 25 行）：圓形，`ArrowDown`，`aria-label`／`title` 用 `t('deck.to_bottom')`，`absolute bottom-3 right-4`，`data-testid` 由呼叫端傳入。
  - `spa/src/components/deck/DeckView.tsx`（約 +20／-6 行）：
    - 把 `deck-scroll` 包進 `<div className="relative flex min-h-0 flex-1 flex-col">`，按鈕放在這個外框裡（只是給按鈕定位用）；
    - 刪掉 `:164-169`；
    - `const wantBottom = useRef(false)`。onClick：detached 時設 `wantBottom.current = true` 並呼叫 `returnToLive`，否則直接 `scroll.toBottom()`；
    - 在 `:137` 的 follow effect **之後**加一個 effect：`if (wantBottom.current && !doc.detached) { wantBottom.current = false; scroll.toBottom() }`，deps 是 `[doc.detached, doc.generation]`；
    - 顯示條件：`scroll.placed && !empty && (!scroll.atBottom || doc.detached)`。

### T1.3 chat 接線

- **先寫測試**：`spa/src/components/deck/ChatView.test.tsx`（約 +50 行）。內容跟 T1.2 的 1～3 一樣，testid 用 `chat-to-bottom`，detached 與 returnToLive 從 props 傳入。
- **實作**：
  - `spa/src/components/deck/ChatView.tsx`（約 +18 行）：
    - props 加 `detached?: boolean`、`onReturnToLive?: () => Promise<void>`。ChatView 的規矩是資料一律從 props 拿；
    - 捲動區一樣包一層 `relative` 外框，其餘同 T1.2。
  - `spa/src/components/deck/ChatPane.tsx`（約 +3 行）：傳入 `conversation.entry.doc.detached`，以及 `() => useConversationStore.getState().returnToLive(hostId, sessionId)`。

### T1.3b worker 也有按鈕

- `spa/src/components/execution/WorkerDeckPane.test.tsx`（約 +20 行）：worker 的 deck 與 chat 往上捲之後各自出現 `deck-to-bottom`／`chat-to-bottom`。worker 今天共用 `DeckPane`／`ChatPane`（`WorkerDeckPane.tsx:214`），這條是防它之後改走別的組合時漏掉。不用改正式程式。

### T1.4 i18n

- `spa/src/locales/en.json`、`zh-TW.json`（各 +4／-1 行）：
  - 新增 `deck.to_bottom`（「跳到最新」／"Jump to latest"）、`sidebar.rail`（「側欄」／"Sidebar"）、`sidebar.toggle`（「顯示側欄」／"Show sidebar"）、`sidebar.prompts`（「我的發言」／"My messages"）；
  - 刪除 `deck.back_live`。
- 測試：既有的 `src/locales/locale-completeness.test.ts`（兩個檔的 key 要一樣）。

### P1 PR 層

- `pdx test spa-full`（因為改到語系檔）＋`pdx test tsc`。
- 用 Electron 隱藏視窗截一張 deck 往上捲的畫面，確認按鈕位置沒有壓到 `StatusOverlay` 的「載入較早的內容…」。

### P1 改壞法（每一條都要讓測試變紅）

1. `toBottom` 裡拿掉 `resume.current = true`：T1.1 的第 5 條紅。
2. `mark` 只寫 ref、不 setState：T1.1 的第 2 條紅。
3. 顯示條件拿掉 `|| doc.detached`：T1.2 的第 3 條紅。
4. onClick 在 detached 時不呼叫 `returnToLive`：T1.2 的第 3 條紅。
5. `wantBottom` 的 effect 不檢查 `!doc.detached`：T1.2 的第 3 條紅（會在舊窗口就捲到底，換成 live 之後沒有再捲）。
6. ChatPane 不傳 `detached`：T1.3 的第 3 條紅。
7. 不刪 `deck-back-live`：T1.2 改寫過的那條紅。

---

## P2：側欄外殼（~710 行／20 檔）

**範圍**：§4.2。rail、開合、一律隱藏、與既有面板共存、記憶模組（窄窗格不做疊層，照樣停靠）。正式程式裡分頁清單是空的（P3c、P4b 才加），所以使用者看不出變化；測試用 `vi.mock` 換掉分頁清單來驅動。

### T2.1 `sidebar-memory.ts`

- **先寫測試**：新檔 `spa/src/lib/conversations/sidebar-memory.test.ts`（約 90 行）。
  1. `toggleSidebarTab(pane, b, 'prompts')` 會開，再呼叫一次會收合（`tab` 變 null）；開著 prompts 時呼叫 'search' 會換成 search；
  2. `setSidebarScroll(pane, 'prompts', 120)` 只改 prompts 那一格；
  3. `rebindSidebar(pane, b2)`：保留 `tab`，清掉每個分頁的 `scroll` 與清單資料；
  4. `forgetSidebar(pane)` 之後讀回預設值；
  5. `useSidebar` 在值變時通知訂閱者，沒變時不通知。
- **實作**：新檔 `spa/src/lib/conversations/sidebar-memory.ts`（約 90 行）。
  - 結構是 `Map<paneId, { binding, tab: SidebarTab | null, scroll: Partial<Record<SidebarTab, number>>, lists: Partial<Record<SidebarTab, unknown>> }>`。`lists` 這期先保留欄位，P3c 才定型別。
  - 匯出 `readSidebar`、`toggleSidebarTab`、`openSidebarTab`、`collapseSidebar`、`rebindSidebar`、`setSidebarScroll`、`forgetSidebar`、`useSidebar`。
  - 寫法照 `panel-memory.ts:59-134`。

### T2.2 分頁清單與 capability 的接點

- 新檔 `spa/src/lib/conversations/sidebar-tabs.ts`（約 15 行）：`useSidebarTabIds(hostId): SidebarTab[]`。P2 一律回 `[]`；P3c、P4b 各加一行 capability 判斷。
- 不另寫測試，由 T2.3、T2.4 用 `vi.mock` 驅動。

### T2.3 `SessionSidebar` 元件

- **先寫測試**：新檔 `spa/src/components/deck/SessionSidebar.test.tsx`（約 210 行）。用 `vi.mock('../../lib/conversations/sidebar-tabs')` 回 `['prompts','search']`，分頁內容用假元件。寬度用 `widthOverride` prop 控制，比照 `SessionSplit`。
  1. 沒有分頁或隱藏時，不畫 rail 也不畫內容區；但 children 的 DOM 節點跟顯示時是**同一個**（同一個 element 參照），不會重新掛載；
  2. 點圖示開分頁，`aria-pressed` 為 true；再點一次收合，rail 還在；
  3. 寬 668 與寬 667 都是停靠（內容區是 children 那一欄的兄弟節點，沒有疊層、沒有 scrim），children 那一欄**沒有** `inert`；`narrow`（給分頁內容用的旗標：對話欄不到 `CHAT_MIN_W`）在 668 是 false、667 是 true；
  4. （原本的疊層定位測試刪除。）
  5. `usePanel` 有值時（用 `openPanel` 開一個 chain），內容區不畫，rail 沒有亮的圖示；`closePanel` 之後內容區回來，還是原本的分頁；
  6. 既有面板開著時點 rail 的圖示，會呼叫 `closePanel`（斷言 `readPanel(pane)` 是 undefined），然後顯示那個分頁；
  7. 焦點在內容區、按 Esc 會收合；焦點在 `<input>` 裡按 Esc 不收合；事件已經 `defaultPrevented` 也不收合；
  8. binding 變了，分頁保留、捲動歸零；
  9. 卸載再掛回來，分頁與捲動位置都還在。
- **實作**：新檔 `spa/src/components/deck/SessionSidebar.tsx`（約 170 行）。
  - 結構：`<div data-testid="session-sidebar-frame" className="relative flex h-full min-w-0"><div className="flex min-w-0 flex-1 flex-col">{children}</div>{docked aside}{rail}</div>`；
  - rail 是 `<nav aria-label={t('sidebar.rail')}>`，寬 `w-7`；內容區 `w-[280px]`；
  - `narrow = width - 28 - 280 < CHAT_MIN_W`，經 context 或 prop 傳給分頁內容（P3c、P4b 用它決定點一則之後要不要收合）；沒有疊層；
  - 記住開搜尋之前的分頁（`prevTab`），給 P4b 的 ⌘F 用，這期只加欄位與 `openSidebarTab`／`restoreSidebarTab` 兩個函式與測試；
  - binding 檢查照 `SessionPanelSplit.tsx:35-38` 用 `useLayoutEffect`。
- `spa/src/components/deck/SessionSplit.tsx`：`useWidth` 加 `export`（+1 行）。

### T2.4 一律隱藏的開關

- **先寫測試**：
  - `spa/src/stores/useLayoutStore.test.ts`（約 +20 行）：`toggleSessionSidebar` 會翻轉值；persist 出去的物件裡有 `sessionSidebarHidden`；rehydrate 一份沒有這個欄位的舊資料，值是 false。
  - `spa/src/components/deck/SessionStatusRow.test.tsx`（約 +25 行）：傳了 `sidebarToggle` 才有 `sidebar-toggle` 按鈕，沒傳就沒有。這是 terminal 那條的情況。按下去會翻轉 store 的值，`aria-pressed` 跟著變。分頁清單是空的時候，就算傳了也不畫。
- **實作**：
  - `spa/src/stores/useLayoutStore.ts`（約 +8 行）：加欄位、toggle，並加進 partialize。
  - 新檔 `spa/src/components/deck/SidebarToggle.tsx`（約 25 行）：用 `SidebarSimple` 圖示，樣式照 `FilesButton`，`useSidebarTabIds(hostId).length === 0` 時回 null。
  - `spa/src/components/deck/SessionStatusRow.tsx`（約 +3 行）：加選填 prop `sidebarToggle?: boolean`，在 `ChangesButton` 後面畫。
  - `spa/src/components/SessionPaneContent.tsx:181`（+1 行）：deck／chat 的 footer 傳 `sidebarToggle`。`:231`（terminal）**不動**。
  - `spa/src/components/execution/WorkerDeckPane.tsx:207`（+1 行）：`actions` 在 `ChangesButton` 後面加上 `<SidebarToggle …/>`。

### T2.5 掛載點與釋放

- **先寫測試**：
  - `spa/src/lib/conversations/pane-release.test.ts`（約 +8 行）：`releasePane` 之後，`readSidebar(pane)` 是預設值。
  - `spa/src/components/deck/DeckView.test.tsx` 或 `DeckPane` 的既有測試（約 +15 行）：deck 有 `session-sidebar-frame`，而且 `SessionPanelSplit` 在它裡面。
  - `ChatView.test.tsx`（約 +10 行）：同上。
  - `spa/src/components/execution/WorkerDeckPane.test.tsx`（約 +15 行）：worker 的 deck 與 chat 也有 `session-sidebar-frame`，狀態列有側欄開關。
- **實作**：
  - `spa/src/lib/conversations/pane-release.ts`（+2 行）：import 並呼叫 `forgetSidebar(paneId)`，位置在 `forgetPanel`（`:72`）旁邊。
  - `spa/src/components/deck/DeckPane.tsx:85`（約 +3 行）：用 `<SessionSidebar paneKey={paneId} binding={binding} hostId={hostId} sessionId={sessionId}>` 包住 `SessionPanelSplit`。
  - `spa/src/components/deck/ChatView.tsx:151`（約 +3 行）：同上。

### P2 PR 層

- `pdx test spa-related src/lib/conversations/sidebar-memory.ts src/components/deck/SessionSidebar.tsx src/components/deck/SidebarToggle.tsx src/stores/useLayoutStore.ts src/components/deck/SessionStatusRow.tsx src/components/deck/DeckPane.tsx src/components/deck/ChatView.tsx src/components/SessionPaneContent.tsx src/components/execution/WorkerDeckPane.tsx src/lib/conversations/pane-release.ts src/components/deck/SessionSplit.tsx`
- 加上 `pdx test tsc`。
- **真機**：用 Electron 隱藏視窗，在 1470 寬、左右兩格的情況下，暫時讓 `useSidebarTabIds` 回兩個分頁，截圖確認既有面板仍然停靠（§10 第 3 點）。如果翻轉成疊層，就把 rail 改成 24 px 再截一次。另外截一張 13 吋切三格（窗格約 475 px）開著內容區的畫面，確認對話欄被擠窄時沒有橫向捲軸（§10 第 2 點）。截圖結果寫進 PR。

### P2 改壞法

1. `narrow` 的判斷 `<` 改成 `<=`：T2.3 的第 3 條（寬 668）紅。
2. children 那一欄加上 `inert`：T2.3 的第 3 條紅。
3. 外框只在有分頁時才畫（`if (!tabs.length) return children`）：T2.3 的第 1 條（同一個 element）紅。
4. 拿掉「既有面板開著時不畫內容區」：T2.3 的第 5 條紅。
5. 點 rail 時不呼叫 `closePanel`：T2.3 的第 6 條紅。
6. Esc 不檢查文字欄位：T2.3 的第 7 條紅。
7. `rebindSidebar` 把 `tab` 也清掉：T2.1 的第 3 條與 T2.3 的第 8 條紅。
8. partialize 拿掉 `sessionSidebarHidden`：T2.4 的 persist 斷言紅。
9. `releasePane` 不呼叫 `forgetSidebar`：T2.5 紅。
10. `SessionPaneContent.tsx:231` 也傳 `sidebarToggle`：沒有現成測試會抓到，所以 T2.4 要多一條：terminal view 的 footer 裡沒有 `sidebar-toggle`（用 `SessionPaneContent` 既有的 terminal 測試加一個斷言）。

---

## P3a：daemon `GET …/prompts`（~430 行／11 檔）

**範圍**：§5.1、§5.2、§5.4（prompts 那一半）。純 Go，可以跟 P1、P2 並行。

### T3a.1 `convfeed.Messages()` 與 `OwnPrompt`

- **先寫測試**：新檔 `internal/convfeed/messages_test.go`（約 90 行），用 `helpers_test.go` 的 `newMem`／`src`／`refresh`。
  1. 回傳的 epoch 等於 `Cursor()` 冒號前那段；
  2. 只收 user 與 agent_text 兩種項目（step、thinking 不收），由舊到新；
  3. `Turn`、`Pos` 是那一輪的 `Index`，以及項目在該輪完整清單裡的位置；
  4. 再 `Append` 一行之後重讀，舊項目的 `Turn`／`Pos` 不變；
  5. `From` 是值的複製：改回傳值的 `From.Name` 不會影響下一次的回傳；
  6. `OwnPrompt`：user、queued 是 true；peer、task、scheduled、slash、bash 是 false。
- **實作**：
  - 新檔 `internal/convfeed/messages.go`（約 55 行）：
    - `type Message struct { Turn, Pos int; ID string; At int64; Agent bool; Source convmodel.Source; From convmodel.From; Text string }`；
    - `func (e *Entry) Messages() (epoch string, out []Message)`：在 `e.mu` 鎖內走 `e.conv().Turns`，agent 取 `Markdown`、user 取 `Text`。字串只複製字串頭；
    - `func OwnPrompt(s convmodel.Source) bool`。
    - 註解寫 `shortcut: 每批都把整份對話走一遍（O(項目數)），對話上看十萬則時改成從游標位置開始收`。
  - `internal/convfeed/copy_turns.go:92`（約 ±1 行）：改成呼叫 `OwnPrompt`。既有的 `copy_turns_test.go` 要維持綠。
- `imports_test.go` 的邊界不受影響（只用到標準庫與 convmodel）。

### T3a.2 共用的分批游標

- **先寫測試**：新檔 `internal/module/conversation/pages_test.go`（約 50 行）。
  1. `encodePage(epoch, turn, pos)` 再 `parsePage` 會得到原值；
  2. 格式不對、turn 或 pos 超過 32 位元時回 `errBadCursor`；
  3. `older(m, turn, pos)` 的比較：先比輪，再比位置；同一則不算更舊。
- **實作**：新檔 `internal/module/conversation/pages.go`（約 40 行）：`encodePage`／`parsePage`（底層用 `convfeed.ParseCursor`）、`older`。

### T3a.3 handler 與路由

- **先寫測試**：新檔 `internal/module/conversation/prompts_test.go`（約 170 行），用 `http_test.go` 的 `newEnv`／`e.transcript`／`e.get`／`errCode`。
  1. 回應新的在前，只有 user 與 queued，`text` 最多 200 個 rune；
  2. `limit=2` 時回 2 則加 `cursor`；帶 cursor 再要一次，接著回下一批，不重複也不漏；最後一批沒有 `cursor`；
  3. 每一種錯誤碼：`provider_unsupported`、`bad_session_id`、`bad_limit`（0、201、abc）、`bad_cursor`；
  4. **驗證不碰快取**：參數錯誤時，transcript 檔一次都沒被開（用 env 的 fake resolver 計次，或斷言快取裡沒有 entry）；
  5. epoch 不符回 409 `cursor_stale`（拿一個合法格式但 epoch 不同的游標）；
  6. 找不到 transcript 回 404 `not_found`，跟 snapshot 一樣；
  7. **真的重建之後舊游標失效**：拿到第一批的游標後，把 transcript 檔改寫成較短的內容（照 `internal/convfeed/entry_test.go:213` 起的寫法，另外各跑一次整檔換掉與同 inode 改寫），再帶舊游標要下一批：回 409 `cursor_stale`，不是把舊位置套到新內容上。
- **實作**：
  - 新檔 `internal/module/conversation/prompts.go`（約 70 行）：`handlePrompts`，順序照 `handleSnapshot`，錯誤走 `writeRefreshError`。
  - `internal/module/conversation/module.go:215-224`（+1 行）：`mux.HandleFunc("GET /api/conversations/{provider}/{session_id}/prompts", m.handlePrompts)`。

### T3a.4 capability 與權限

- **先寫測試**：
  - `cmd/pdx/conversation_stages_register_test.go`（約 +4 行）：Init 之前沒有 `conversations.prompts.v1`，Init 之後有。
  - `cmd/pdx/device_scope_test.go:118-142` 的禁止清單（+1 行）：`{"GET", "/api/conversations/claude/<uuid>/prompts"}`，斷言手機權杖拿到 403。
- **實作**：`internal/core/info_handler.go:141` 後面（+1 行）：`out = append(out, "conversations.prompts.v1") // GET …/prompts?cursor&limit: the person's own messages, newest first, in batches; admin token only`。

### P3a PR 層

- `pdx test go-pkg ./internal/convfeed/ ./internal/module/conversation/ ./internal/core/ ./cmd/pdx/`＋`pdx test lint`。

### P3a 改壞法

1. `OwnPrompt` 也收 `SourcePeer`：T3a.1 的第 6 條與 T3a.3 的第 1 條紅。
2. `Messages` 回傳由新到舊：T3a.1 的第 2 條紅。
3. `older` 的 `<` 改成 `<=`：T3a.2 的第 3 條與 T3a.3 的第 2 條（重複）紅。
4. 拿掉 epoch 比對：T3a.3 的第 5、7 條紅。
5. 把 `Acquire` 移到驗證之前：T3a.3 的第 4 條紅。
6. `limit` 上限檢查拿掉：T3a.3 的第 3 條（201）紅。
7. 路由加進 `deviceAllowed`：`TestDeviceAllowed_ExactSet` 與新加的禁止清單紅。
8. capability 改成無條件宣告：stages register 測試的 Init 之前那段紅。

---

## P3b：跳轉機制（~350 行／8 檔）

**範圍**：§4.3「點一則」的機制部分。這期沒有任何 UI 呼叫它，由測試直接呼叫 `requestJump`。

### T3b.1 `jump-memory.ts`

- **先寫測試**：新檔 `spa/src/lib/conversations/jump-memory.test.ts`（約 40 行）：`requestJump(key, {unitId, turnIndex})` 之後讀得到，而且每次 `seq` 都遞增；`clearJump(key, seq)` 只清掉同一個 seq（舊的 clear 不會清掉新的請求）；換 key 互不影響。
- **實作**：新檔 `spa/src/lib/conversations/jump-memory.ts`（約 40 行），鍵是 `findKey(paneId, sessionId)`，寫法照 `find-memory.ts`。同時在 `pane-release.ts` 加 `forgetJumpsOfPane`（+2 行）。

### T3b.2 `useJumpTarget`

- **先寫測試**：新檔 `spa/src/components/deck/DeckView.jump.test.tsx`（約 140 行），用真的 `DeckView`、假的 doc（30 輪，前 10 輪會是 light，因為 `EAGER_TURNS = 20`），並 mock `scrollTo`、`getBoundingClientRect`。
  1. 對一則畫面上有的 user 項目 `requestJump`：那個 `[data-search-unit]` 被捲到中間（斷言 `scrollTop` 的算法），然後呼叫 `release`。下一個 commit 再 append 一輪，`scrollTop` 不變；
  2. **同一個 commit** 裡同時有新的一輪進來，讀者原本在最底部：最後停在跳轉目標，不是最底部（跳轉捲完會 `release()`，follow 不會再拉到底）；
  3. 目標是 light 輪裡的 agent 文字：先 `fold.expand(unit.reveal)`，等它畫出來才捲；
  4. 目標的 `[data-search-unit]` 找不到（例如 chat 的 peer 行）：改捲到 `[data-turn-index]`；
  5. 一直找不到：rAF 重試 20 幀後放棄，清掉 jump；不會一直重試；
  6. 跳完會清掉 jump，之後重新 render 不會再捲一次。
- 新檔 `spa/src/components/deck/ChatView.jump.test.tsx`（約 50 行）：chat 的 user 泡泡與 peer 行，各跑一次上面的第 1 條與第 4 條。
- **實作**：
  - 新檔 `spa/src/components/deck/useJumpTarget.ts`（約 70 行）：`useJumpTarget({ key, box, units: () => SearchUnit[], fold, release, generation })`。
    - 用 `useLayoutEffect`（一定早於 follow 的 passive effect，靠 `release()` 保住位置），呼叫位置放在補舊頁的 hook（`useOlderTurns`）**之後**；
    - 找 unit，有沒展開的 `reveal` 就 expand 並 return；
    - 找 element，捲到中間（算法照 `search-highlight.ts` 的 `scrollRangeIntoView`），然後 `release()`、`clearJump`；
    - 找不到 element 就 rAF 重試。
  - `spa/src/components/deck/DeckView.tsx`（+4 行）：在 `:137` 之後呼叫，units 傳 `() => deckUnits(doc.turns, EAGER_TURNS, entry.subagents)`。只在有 jump 時才算，搜尋列關著時不必一直算。
  - `spa/src/components/deck/ChatView.tsx`（+4 行）：同上，units 用 `chatUnits(turns)`。

### P3b PR 層

- `pdx test spa-related src/lib/conversations/jump-memory.ts src/components/deck/useJumpTarget.ts src/components/deck/DeckView.tsx src/components/deck/ChatView.tsx src/lib/conversations/pane-release.ts`＋`pdx test tsc`。

### P3b 改壞法

1. 跳轉 effect 放到 follow effect 之前：T3b.2 的第 2 條紅。
2. 跳完不呼叫 `release`：T3b.2 的第 1 條（append 之後被拉到底）紅。
3. 不展開 `reveal`：T3b.2 的第 3 條紅。
4. 拿掉 `[data-turn-index]` 的退路：T3b.2 的第 4 條與 chat 的第 4 條紅。
5. 不限制重試次數：T3b.2 的第 5 條紅（用 fake timers 推 30 幀，斷言 jump 已清）。
6. 跳完不 `clearJump`：T3b.2 的第 6 條紅。
7. `clearJump` 不比對 seq：T3b.1 紅。

---

## P3c：我的發言分頁（~660 行／14 檔）

**範圍**：§4.3 其餘部分。第一個看得到的分頁。

### T3c.1 API 與 capability

- **先寫測試**：
  - `spa/src/lib/conversations/api.test.ts`（約 +30 行）：`fetchPrompts(host, sid, {cursor, limit, signal})` 打的是 `…/prompts?cursor=…&limit=…`，回應照原樣傳出來；409 時丟出 `ConversationApiError(409, 'cursor_stale')`。
  - `spa/src/stores/useNexHostStore.test.ts`（約 +10 行）：`selectPromptsV1` 只在 `daemonCapabilities` 含 `conversations.prompts.v1` 時為 true。
- **實作**：
  - `spa/src/lib/conversations/api.ts`（約 +15 行）；
  - `spa/src/stores/useNexHostStore.ts`（約 +5 行）；
  - `spa/src/lib/conversations/sidebar-tabs.ts`（+1 行）：有 capability 時加入 `'prompts'`。

### T3c.2 分批清單 hook

- **先寫測試**：新檔 `spa/src/components/deck/usePagedList.test.tsx`（約 130 行），用假的 `fetchPage(cursor, signal)`。
  1. 掛上去就拿第一批；
  2. 捲到距底部 120 px 以內才拿下一批，沒到就不拿；
  3. 第一批太短（內容高度 ≤ 可視高度）時自動拿下一批，直到夠長或沒有游標；
  4. 回應沒有游標時 `done = true`，之後捲到底也不再拿；
  5. 409 `cursor_stale` 時清空並從頭拿；
  6. 拿的過程中卸載會 abort；掛回來時用記憶裡的游標接著拿，已載入的列不重拿；
  7. `key` 變了（P4b 的搜尋字）時丟掉舊結果、abort 進行中的請求。舊請求晚到的回應不會寫進新的清單；
  8. 拿批失敗（409 `cursor_stale` 以外，含 503 `busy`）：1 s、2 s、4 s 後重試同一批，之後每 8 s 一次，分頁開著就不放棄（fake timers）。
- **實作**：新檔 `spa/src/components/deck/usePagedList.ts`（約 85 行）。
  - 清單狀態存在 `sidebar-memory` 的 `lists[tab]`，型別定為 `{ key: string; items: T[]; cursor: string | null; done: boolean }`。`loading` 與 AbortController 放元件內就好，卸載時本來就要 abort；
  - 門檻常數 `NEAR_END = 120`，註解指向 `useOlderTurns.ts:19`。
- `spa/src/lib/conversations/sidebar-memory.ts`（約 +25 行）：`lists` 的型別、`patchSidebarList`、`resetSidebarList`。對應的測試加在 `sidebar-memory.test.ts`（約 +20 行）。

### T3c.3 `PromptsTab`

- **先寫測試**：新檔 `spa/src/components/deck/PromptsTab.test.tsx`（約 150 行），用 mock 的 `fetchPrompts` 與真的 store。
  1. 每列顯示 `formatHandoffTime(at, now)` 與 `userText` 的開頭，新的在前；
  2. 末端狀態：還有游標時是 `deck.paging`，拿完了是 `deck.history_start`；
  3. 已載入的對話裡出現比第一列更新的 user 項目時，它出現在最上面，而且沒有重複（用 id 去重）；
  4. 點一列，目標在已載入的輪裡：直接 `requestJump`，不呼叫 `jumpTo`；
  5. 點一列，目標不在：先 `jumpTo`，回 `'ok'` 之後才 `requestJump`；回 `item_not_found` 時那一列下面顯示 `panel.gone`；
  6. 窄窗格（`narrow`）時點一列會收合內容區；不窄時不收合；
  7. 清單捲動位置寫進 `setSidebarScroll`，掛回來時恢復。
- **實作**：
  - 新檔 `spa/src/components/deck/PromptsTab.tsx`（約 95 行）；
  - `spa/src/components/deck/SessionSidebar.tsx`（約 +8 行）：分頁定義表加上 `prompts`（圖示 `ChatText`、`aria-label` 用 `sidebar.prompts`、內容是 `PromptsTab`）。

### T3c.4 分頁切走再切回的回歸測試

- 新檔 `spa/src/components/deck/SessionSidebar.tab-switch.test.tsx`（約 80 行），照 `WorkerDeckPane.tab-switch.test.tsx` 的寫法用真的 `TabContent`。
  - 開我的發言、載入兩批、捲到中間；
  - 切到另一個分頁再切回來；
  - 斷言：分頁還開著、兩批都在且沒有重拿（fetch 次數不變）、捲動位置相同。

### P3c PR 層

- `pdx test spa-related src/lib/conversations/api.ts src/stores/useNexHostStore.ts src/lib/conversations/sidebar-tabs.ts src/lib/conversations/sidebar-memory.ts src/components/deck/usePagedList.ts src/components/deck/PromptsTab.tsx src/components/deck/SessionSidebar.tsx`＋`pdx test tsc`。
- **真機**：在 mlab 最長的對話開我的發言，一路捲到「已到對話開頭」，記下總批數與每批的回應時間，寫進 PR。

### P3c 改壞法

1. 沒到 120 px 就拿下一批：T3c.2 的第 2 條紅。
2. 拿掉「太短就自動補」：T3c.2 的第 3 條紅。
3. 409 時不清空：T3c.2 的第 5 條紅。
4. 清單存在元件的 `useState`：T3c.2 的第 6 條與 T3c.4 紅。
5. `key` 變了不 abort、不比對 key：T3c.2 的第 7 條紅。
6. 即時新增不去重：T3c.3 的第 3 條紅。
7. 目標已載入也呼叫 `jumpTo`：T3c.3 的第 4 條紅。
8. `sidebar-tabs` 不看 capability：T3c.1 的 selector 測試，加上 `SessionSidebar.test.tsx` 補一條「沒有 capability 就沒有圖示」紅。

---

## P3c-2：審查後續（跳轉取消＋清單對齊）

- **T1**：`jumpTo` 對已在視窗裡的項目不讀資料、回 `ok`，並取消還沒回來的上一次跳轉；分頁請求不取消（`Runtime.page` 用來分辨兩者）。
- **T2**：`PromptsTab` 一律走 `jumpTo`。取代 T3c.3 第 4 條「已載入不呼叫 `jumpTo`」與 P3c 改壞法第 7 條。
- **T3**：清單與 daemon 對齊（規格 §4.3「與 daemon 對齊」）。`PromptsTab.tsx` 檔案層級一個 Map（key 是 `paneKey + '\0' + binding`）：`restarts` 是整份重讀的號碼（當 `usePagedList` 的 `listKey`，加一就丟掉舊列與進行中的請求）。掛上時與 `generation` 變了且不是 detached 時核對一次。不用「清單現在的第一列」當比對點：即時新增（`newerThan`）會先把視窗裡的新訊息接到最上面，那樣一定命中第 0 個，缺口補不回來。測試的 store 視窗裡要放比快取清單新的訊息。
- **T5**：`usePagedList` 對 400 `bad_cursor` 清空重來；一次請求 15 秒沒回應算失敗並 abort；換 key 時把舊清單從記憶裡丟掉（卸載時不丟）。
- **修 1～3**（codex 審查）：比對點與清單版本放進清單本身。`PagedList` 加 `first`（第一批的第 0 個，空批就沒有）與 `rev`（每次採用第一批取一個新號碼），由 `usePagedList` 在採用第一批時跟列一起寫；原本的 `heads` Map 刪掉。核對送出時記 `rev`，回來時 `rev` 不同就作廢；沒有 `first` 的清單也核對，daemon 有東西就整份重讀。
- **修 4**：窄窗格點一則，`jumpTo` 回來時只有「我的發言」還是開著的分頁才收合。
- **修 5**：游標連續被拒（中間沒有帶游標的一批被採用）時，第一次立刻清空重讀，之後等 1 s、2 s、4 s、8 s 才清空重讀；等的期間卸載或換 key 就不清。
- **修 6**（增量審查）：換對話（或換 key）時，游標被拒的連續計數歸零，新清單第一次被拒立刻重讀。
- **修 7**：收合再加一個條件——發起跳轉的那個 `PromptsTab` 實例還掛著；換走又重新打開「我的發言」後，舊的跳轉回來不收合新開的分頁。

### P3c-2 改壞法

1. 拿掉 `jumpTo` 捷徑裡的 `rt.nav.abort()`。
2. 捷徑改用 `!cur.paging` 判斷進行中的是不是跳轉。
3. 拿掉捷徑裡補叫 `loadBefore`。
4. `bad_cursor` 從清空重來的條件拿掉。
5. 拿掉請求期限。
6. 期限到了不 abort 那一次請求。
7. 拿掉換 key 時的清除。
8. T3 比對點改用清單的第一列。
9. T3 找不到比對點時全部接上去而不重讀。
10. T3 拿掉 `detached` 的判斷。
11. T3 拿掉「沒有清單／沒有比對點就不做事」。
12. T3 補上之後不更新比對點。
13. T3 補的時候不去重。
14. 修 3：核對回來時不比 `rev`。
15. 修 2：採用第一批時不寫 `first`。
16. 修 1：沒有 `first` 的清單不核對。
17. 修 4：拿掉「還是開著的分頁才收合」的條件。
18. 修 5：連續被拒時不等，直接清空重讀。
19. 修 6：拿掉換 key 時的 `refused.current = 0`。
20. 修 7：收合條件拿掉 `mounted.current &&`。

第 11 條在修 1 之後只剩「沒有清單就不做事」。

---

## P4a：daemon `POST …/search`（~440 行／7 檔）

**範圍**：§5.3、§6。純 Go。

### T4a.1 共用比對測試檔

- 新檔 `internal/module/conversation/testdata/search-match-cases.json`（約 40 行）。每筆是 `{ "q", "text", "valid", "match" }`，至少要涵蓋：
  - ASCII 大小寫；
  - 一個漢字（valid）、一個拉丁字母（invalid）、兩個拉丁字母（valid）；
  - 片假名與長音 `ー`；
  - 頭尾空白；
  - 正規表示式特殊字元（`a.b` 不能命中 `axb`）；
  - 希臘字母 Σσς；
  - Kelvin 符號 K；
  - 全形英數。
- Go 端的測試在 T4a.2，SPA 端在 P4b。兩邊跑同一張表。

### T4a.2 比對、片段與驗證

- **先寫測試**：新檔 `internal/module/conversation/search_test.go` 的前半（約 90 行）。
  1. 讀 `testdata/search-match-cases.json`，`validQuery` 與 `matcher` 的結果要跟每一筆的 `valid`／`match` 相同；
  2. `snippet`：命中在開頭、中間、結尾三種情況；前後是否有截斷時的 `…`；換行壓成一個空格；片段一定包含完整的第一處命中；多位元組字不會被切壞（`utf8.ValidString`）；
  3. `q` 超過 256 個 rune 時是 `query_too_long`。
- **實作**：新檔 `internal/module/conversation/search.go` 的前半（約 60 行）：`validQuery`（判斷用 `unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul, unicode.Bopomofo)` 加上 `ー`、`ｰ`）、`matcher`（`regexp.MustCompile("(?i)" + regexp.QuoteMeta(q))`）、`snippet`。

### T4a.3 handler：分批、時間上限、併發上限

- **先寫測試**：`search_test.go` 的後半（約 130 行），用 `e.post`。
  1. 新的在前，user 與 agent 都有，`kind`／`source`／`from` 正確；一則訊息只出一筆；
  2. `limit=2` 時分批接續，不重複也不漏，最後一批沒有游標；
  3. **時間上限**：handler 讀的時鐘是可注入的（`m.now`，預設 `time.Now`）。測試讓時鐘每次呼叫就前進 100 ms，上限 250 ms：
     - 第一批在掃到第 3 則時就停了，回目前找到的加上游標；
     - 一則都沒找到也要回空陣列加游標；
  4. 每一種錯誤碼：`bad_json`、`too_large`、`query_too_short`、`query_too_long`、`bad_limit`、`bad_cursor`、`cursor_stale`；`cursor_stale` 另外用「拿到游標後把 transcript 檔改寫」的真實重建再驗一次（同 T3a.3 第 7 條）；
  5. 用 `t.Cleanup` 把 `log.SetOutput` 導到 buffer。跑完所有錯誤情況後，buffer 與每一個錯誤回應的 body 裡**都沒有**搜尋字（用一個特殊字串當 q，例如 `zq9-secret-term`）；
  6. 先把 semaphore 的兩格占滿，第三個請求立刻回 503 `busy`；
  7. 請求的 context 一開始就取消：handler 不寫任何 body，而且掃描沒有跑完（計數器斷言）。
- **實作**：
  - `search.go` 的後半（約 80 行）：`handleSearch`，順序是「解碼 → 驗證 → 搶 semaphore → Acquire → refresh → `Messages()` → 往舊的方向掃」。每看一則就檢查 `ctx.Err()` 與 deadline；
  - `internal/module/conversation/module.go`（約 +4 行）：路由、`searchSem: make(chan struct{}, 2)`、`now` 欄位，以及 `searchBatchBudget = 250 * time.Millisecond`。（實作時依 benchmark 改為 400 ms，見規格 §6。）

### T4a.4 benchmark

- `search_test.go` 加 `BenchmarkSearchScan`（約 25 行）：合成 20 MB 的中英混合文字，罕見字、一批跑到完。PR 裡附上 `pdx test --adhoc -- go test -run '^$' -bench BenchmarkSearchScan -benchtime 3x ./internal/module/conversation/` 的結果。
- 換算出 MB/s 之後依 §6 決定要不要把 250 ms 調成 400 ms。這是唯一一次 bench，不進 PR 層的常規檢查。

### T4a.5 capability 與權限

- `cmd/pdx/conversation_stages_register_test.go`（+2 行）：`conversations.search.v1`。
- `cmd/pdx/device_scope_test.go` 的禁止清單（+1 行）：`{"POST", "/api/conversations/claude/<uuid>/search"}`。
- `internal/core/info_handler.go`（+1 行）。

### P4a PR 層

- `pdx test go-pkg ./internal/module/conversation/ ./internal/core/ ./cmd/pdx/`＋`pdx test lint`。

### P4a 改壞法

1. 拿掉 deadline 檢查：T4a.3 的第 3 條紅。
2. 時間到時不回游標：T4a.3 的第 3 條（空陣列加游標）紅。
3. semaphore 改成阻塞（`m.searchSem <- struct{}{}` 不加 `select default`）：T4a.3 的第 6 條逾時紅（測試本身要加 1 s 的 deadline）。
4. 錯誤回應帶上 `q`（例如 `query_too_short: <q>`）：T4a.3 的第 5 條紅。
5. 拿掉 `(?i)`：共用測試檔的大小寫那幾筆紅。
6. CJK 最短長度改成 2：共用測試檔的單一漢字那筆紅。
7. 不 `QuoteMeta`：`a.b` 那筆紅。
8. 同一則訊息多處命中出多筆：T4a.3 的第 1 條紅。
9. 不檢查 `ctx.Err()`：T4a.3 的第 7 條紅。
10. 路由加進 `deviceAllowed`：device scope 測試紅。

---

## P4b：搜尋分頁（~460 行／13 檔）

**範圍**：§4.4。輸入沿用上方搜尋列；點結果時，能讓搜尋列自己移過去就讓它移。

### T4b.1 共用比對測試檔的 SPA 端

- 新檔 `spa/src/lib/nex/transcript-search.daemon-cases.test.ts`（約 30 行）：照 `notify-title.test.ts:12` 用 `readFileSync` 讀 `internal/module/conversation/testdata/search-match-cases.json`，`normalizeQuery` 與 `searchPattern` 的結果要跟每一筆相同。
- 如果有一筆兩邊結果不同，**不改測試檔去遷就**。在 PR 寫明是哪一筆，並更新 §4.4 的「已知不一致」。

### T4b.2 API、capability、分頁定義

- **先寫測試**：
  - `api.test.ts`（約 +25 行）：`searchConversation` 是 POST，body 是 `{q, cursor, limit}`，**URL 裡沒有 q**；
  - `useNexHostStore.test.ts`（約 +8 行）：`selectSearchV1`。
- **實作**：`api.ts`（約 +15 行）、`useNexHostStore.ts`（約 +5 行）、`sidebar-tabs.ts`（+1 行）。

### T4b.3 搜尋列的 `seek`

- **先寫測試**：`spa/src/components/deck/FindBar.test.tsx`（約 +40 行）。
  1. `seekFind(key, { unitId, ordinal: 0, unitPos: -1 })` 之後，FindBar 會展開那個 unit 的 `reveal`、捲到那一處、把它標成目前位置，並呼叫 `onJump`；
  2. 只改 `sel`、不 bump `seek` 時，不會捲動，這是今天的行為。
- **實作**：
  - `spa/src/lib/conversations/find-memory.ts`（約 +8 行）：`FindState` 加 `seek: number`，加 `seekFind(key, sel)`（同時設 `sel` 與 `win`，並 `seek + 1`）；
  - `spa/src/components/deck/FindBar.tsx`（約 +4 行）：在 `:94` 那個 layout effect **之前**加 `useLayoutEffect(() => { if (seek) wantScroll.current = true }, [seek])`，主 effect 的 deps 加上 `seek`。

### T4b.4 `SearchTab`

- **先寫測試**：新檔 `spa/src/components/deck/SearchTab.test.tsx`（約 170 行）。
  1. 搜尋字由 `find-memory` 的 `query` 來；停止輸入 250 ms 後才送請求，送的是 `normalizeQuery` 的結果；
  2. 字太短時不送，清單清空；
  3. 換字時 abort 舊請求。舊的回應晚到也不會出現在新清單裡（用一個延後 resolve 的 mock）；
  4. 每列有時間（`formatHandoffTime`，跨日帶日期）、說話者（`userCaption` 的 `kind`／`name`，不用它的 `time`；agent 用模型圖示），片段裡命中的部分包在 `<mark>` 裡，大小寫不同也標得到；
  5. 末端狀態有三種：還在找是 `deck.paging`；找完有結果是 `deck.history_start`；找完沒結果是 `room.search.none`；
  6. 空批加游標時會自動接著要下一批；
  7. 點一則，畫面上那一則的文字也找得到搜尋字：呼叫 `seekFind`，**不**呼叫 `requestJump`；
  8. 點一則，畫面上找不到搜尋字（只命中在 markdown 網址裡）：呼叫 `requestJump`，不呼叫 `seekFind`；
  9. 點一則，目標不在已載入的輪裡：先 `jumpTo`，成功後再走第 7 或第 8 條。
- **實作**：
  - 新檔 `spa/src/components/deck/SearchTab.tsx`（約 115 行），用 `usePagedList`，key 是正規化後的搜尋字；
  - `SessionSidebar.tsx`（約 +12 行）：
    - 分頁定義表加上 `search`（圖示 `MagnifyingGlass`，`aria-label` 用 `room.search.placeholder`）；
    - 點搜尋圖示打開時，同時 `requestFind(findKey(paneKey, sessionId))`；
    - **⌘F 也打開搜尋分頁**（§4.4）：搜尋列從關變開（`useFindState(...).open` 變成 true）時，若側欄沒有被一律隱藏、有搜尋的 capability、不是 `narrow`、而且既有的詳情面板沒有開著（§4.2：面板開著時側欄的記憶不動），就 `openSidebarTab(pane, binding, 'search')`（它會記下 `prevTab`）；
    - 搜尋列關掉（`open` 變成 false）而目前是搜尋分頁時，`restoreSidebarTab`：回到 `prevTab`（沒有就收合）。
- `SessionSidebar.test.tsx`（約 +45 行）：點圖示同開；⌘F（搜尋列打開）會開搜尋分頁，`narrow`、一律隱藏、沒有 capability 三種情況各自不開；關搜尋列時原本開著「我的發言」就回到它、原本收合就收合。

### P4b PR 層

- `pdx test spa-related src/lib/conversations/api.ts src/stores/useNexHostStore.ts src/lib/conversations/sidebar-tabs.ts src/lib/conversations/find-memory.ts src/components/deck/FindBar.tsx src/components/deck/SearchTab.tsx src/components/deck/SessionSidebar.tsx`
- 另外直接指名 `pdx test spa-file src/lib/nex/transcript-search.daemon-cases.test.ts`。它只讀 JSON，`related` 找不到它。
- 加上 `pdx test tsc`。
- **真機**：在 mlab 最大的對話，各搜一次常見字（例如 `tmux`）與罕見字（例如一串不存在的英文）。記下每批的回應時間、批數、找完所需的總時間，寫進 PR。

### P4b 改壞法

1. 不 debounce：T4b.4 的第 1 條（請求次數）紅。
2. 不比對 key 就寫入結果：T4b.4 的第 3 條紅。
3. 片段標亮改成區分大小寫的 `indexOf`：T4b.4 的第 4 條紅。
4. 找完沒結果時顯示 `deck.history_start`：T4b.4 的第 5 條紅。
5. 一律走 `seekFind`：T4b.4 的第 8 條紅。
6. FindBar 不看 `seek`：T4b.3 的第 1 條紅。
7. 搜尋列關掉時搜尋分頁不收合：`SessionSidebar.test.tsx` 新加的那條紅。
9. 搜尋列打開時不開搜尋分頁，或 `narrow` 時也開：`SessionSidebar.test.tsx` 的 ⌘F 那幾條紅。
10. 關搜尋列時一律收合（不回 `prevTab`）：「回到我的發言」那條紅。
8. `searchConversation` 把 q 放進 query string：T4b.2 的「URL 裡沒有 q」紅。

---

## 每期的完成條件

- PR 層的指令全綠。
- 每一條改壞法都實際做過、看到紅、再還原。PR 裡逐條列出「改了哪一行 → 哪支測試紅」。
- `git diff --stat` 的行數與檔數在上限內；超過就先拆，不硬塞。
- 既有面板的入口與掛載點清單（§9）裡的每一行，`git diff` 都沒有動到。唯一的例外是 §9 寫明的 `SessionStatusRow` 選填 prop 與 `WorkerDeckPane.tsx:207` 的 `actions`。
