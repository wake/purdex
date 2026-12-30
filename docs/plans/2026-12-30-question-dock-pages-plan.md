# 計畫：提問卡一次一題

規格：`docs/specs/2026-12-30-question-dock-pages-spec.md`。一張 PR，分支 `deck-question-pages`。每個 task 一個 commit，先寫測試。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 記住目前在第幾題 | `spa/src/lib/conversations/dock-memory.ts:DockDraft` | extend | 草稿已經以 pane＋approval 為鍵、跨重掛保留，多一個欄位即可 | `QuestionDock.tsx` 的 `readDockDraft`／`writeDockDraft` |
| 這一題有沒有答案 | `spa/src/lib/conversations/asks.ts:buildAnswers` | reuse | 對單一題呼叫 `buildAnswers([q], [pick])` 就是同一條規則 | `QuestionDock.tsx` 用它決定「送出」能不能按 |
| 按鈕樣式 | `QuestionDock.tsx:BTN`、`BTN_PRIMARY` | reuse | 上一題用 `BTN`、下一題用 `BTN_PRIMARY` | 同檔 |

## Task 1：草稿記住頁碼

- `dock-memory.ts`：`DockDraft` 加 `page: number` 與題目的身分 `sig: string`（每題的題目文字、是否複選、各選項文字組成，規格 §2.4）；
  `emptyDraft` 給頁碼 0；`readDockDraft` 改收題目清單，身分不符就回空草稿（取代原本只比題數），頁碼超出範圍或不是非負整數時改成 0。
  算身分的函式放在 `dock-memory.ts` 並匯出，`QuestionDock` 的 `AskCard` key 用同一個。`useDockCards` 依 approval 清草稿的行為不變。
- 同一個 commit 更新所有 `DockDraft` 的使用處與測試 fixture（至少 `QuestionDock.tsx`、`useSessionViewStore.test.ts` 的 `writeDockDraft`），不能留型別錯誤。
- 測試：`dock-memory` 的測試檔（沒有就新增）：預設 0、寫入後讀回、超出範圍回 0、同題數換題目回空草稿、只改選項文字回空草稿。

## Task 2：一次一題

- `QuestionDock.tsx`：`Questions` 只畫 `draft.page` 那一題；標題列在多題時加頁碼（可見文字與 `aria-label` 在這個 task 一起接好）；
  按鈕列照規格 §2.2；送出中「上一題」停用（§2.5）；唯讀（含送出後才變唯讀）不分頁（§2.6）。
- 語系（`zh-TW.json`、`en.json`）：`deck.dock.prev`「上一題」／"Back"、`deck.dock.next`「下一題」／"Next"、
  `deck.dock.page`「{{n}}/{{total}}」、`deck.dock.page_label`「第 {{n}} 題，共 {{total}} 題」／"Question {{n}} of {{total}}"。
- 測試（`QuestionDock.test.tsx`）：規格 §4 的「多題」「送出中不能換題」「多題的唯讀卡」「分頁切換」各條；既有多題測試改成跟著換題。單題測試不動。

## Task 3：高度上限與捲動

- 規格 §2.7。`SessionPaneContent.tsx` 的 `session-footer`：縱向 flex，只在裡面有提問卡時套用規格 §2.7 的上限
  （`has-[[data-question-dock]]:max-h-[min(calc(100%_-_3rem),calc(45%_+_9.5rem))]`；它是 `DeckView.tsx:183` 與 `ChatView.tsx:175` 那個縱向 flex 的直接子元素，百分比拿得到欄高）；
  快速回覆、輸入框、狀態列包在一個 `shrink-0` 的 div 裡。`QuestionDock` 的外層（加 `data-question-dock`）與 `Shell` 都是 `flex min-h-0 flex-col`，
  內容區 `min-h-0 overflow-y-auto`，標題列、訊息、按鈕列、`dock-more` 都 `shrink-0`。拒絕訊息 `line-clamp-3`＋`title`。
- 不加 `container-type`、不多包外框（原因見規格 §2.7）；不用 JS 量高度。
- 測試：規格 §4 的結構斷言。

## Task 4：換題後的焦點

- 規格 §2.8：只由「上一題／下一題」的點擊移一次焦點（不要寫成監聽頁碼的 effect），目標是新一題的第一個選項，沒有選項時是「其他」。
- 移焦點用 `focus({ preventScroll: true })`。
- 測試：規格 §4「焦點」各條。

## Task 5：截圖與 PR

- 隱藏視窗實測（工具與截圖都不進 repo）：規格 §4 最後一條。由 lead 安排，不在實作 subagent 的範圍。
- PR 層：`pdx test spa-full`（動到語系檔）、`pdx test tsc-force`、eslint、`pdx test arch-guard`。
