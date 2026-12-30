# 計畫：提問卡一次一題

規格：`docs/specs/2026-12-30-question-dock-pages-spec.md`。一張 PR，分支 `deck-question-pages`。每個 task 一個 commit，先寫測試。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 記住目前在第幾題 | `spa/src/lib/conversations/dock-memory.ts:DockDraft` | extend | 草稿已經以 pane＋approval 為鍵、跨重掛保留，多一個欄位即可 | `QuestionDock.tsx` 的 `readDockDraft`／`writeDockDraft` |
| 這一題有沒有答案 | `spa/src/lib/conversations/asks.ts:buildAnswers` | reuse | 對單一題呼叫 `buildAnswers([q], [pick])` 就是同一條規則 | `QuestionDock.tsx` 用它決定「送出」能不能按 |
| 按鈕樣式 | `QuestionDock.tsx:BTN`、`BTN_PRIMARY` | reuse | 上一題用 `BTN`、下一題用 `BTN_PRIMARY` | 同檔 |

## Task 1：草稿記住頁碼

- `dock-memory.ts`：`DockDraft` 加 `page: number`；`emptyDraft` 給 0；`readDockDraft` 對題數不符的草稿照舊回空草稿，頁碼超出範圍或不是非負整數時改成 0。
- 測試：`dock-memory` 既有測試檔（沒有就新增）補三條：預設 0、寫入後讀回、超出範圍回 0。

## Task 2：一次一題

- `QuestionDock.tsx`：`Questions` 只畫 `draft.page` 那一題；標題列在多題時加頁碼；按鈕列照規格 §2.2。
- 語系（`zh-TW.json`、`en.json`）：`deck.dock.prev`「上一題」／"Back"、`deck.dock.next`「下一題」／"Next"、
  `deck.dock.page`「{{n}}/{{total}}」、`deck.dock.page_label`「第 {{n}} 題，共 {{total}} 題」／"Question {{n}} of {{total}}"。
- 測試（`QuestionDock.test.tsx`）：規格 §4 的多題各條；既有多題測試改成跟著換題。單題測試不動。

## Task 3：高度上限與捲動

- 卡片不超過窗格高度的 45%，題目區捲動、標題列與按鈕列固定（規格 §2.7）。先讀 `SessionPaneContent.tsx` 的 `footer` 與 deck、chat 兩個檢視怎麼擺它，
  用 CSS 做；不改終端機那一層的大小。
- 測試：結構斷言（`data-testid="dock-scroll"` 包住題目區、按鈕列不在裡面）。

## Task 4：換題後的焦點

- 換題（不含第一次出現）後把焦點移到新一題的第一個選項；頁碼的 `aria-label`。
- 測試：按下一題後 `document.activeElement` 是新一題的第一個 `dock-option`；卡片剛出現時焦點不變。

## Task 5：截圖與 PR

- 隱藏視窗截圖（工具與截圖都不進 repo）：四題、單題很長，窗格高 600 與 300，改動前後各一組。
- PR 層：`pdx test spa-full`（動到語系檔）、`pdx test tsc-force`、eslint、`pdx test arch-guard`。
