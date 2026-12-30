# 燈號用語統一（計畫）

規格：`docs/specs/2026-12-30-agent-turn-outcome-spec.md` §8。一張 PR，只動 `spa/` 與文件。

## 做法

1. **語系檔**（`zh-TW.json`、`en.json`）
   - `agent.light.*`：新增 `running`、`waiting`、`done`、`error`、`stale_for`（`連線逾時：{{n}} 分鐘沒有更新`）、`error_with_reason`（`錯誤停止：{{reason}}`）；只有名稱的「連線逾時」用新鍵 `timed_out`，舊的 `stale` 拿掉（舊版匯入的自訂語系裡它還帶 `{{n}}`，沿用會缺字）；`interrupted` 改「使用者終止」。`failed.*` 與 `failed_with_message` 不動。
   - `chat.status.running`／`waiting`／`error`、`deck.system.interrupted`、`deck.done`（整輪的收尾列，PR 審查後由 lead 決定加入）改成正式名稱；`hosts.agent_status.waiting`／`error` 也改（執行中、閒置不動）。
2. **`lib/agent-lights/light-note.ts`**：`lightNoteTitle(note, t)` 換成 `lightTitle(status, note, isUnread, t)`，一個函式決定每一盞燈的文字；和 `status` 對不上的 `note` 忽略。`staleLightProps(note, t)` 換成 `lightProps(title: () => string | undefined)`：沒有文字回 `{}`，有就回 `role`、`aria-label`、`title`，滑鼠進入時重算（連線逾時的分鐘會變）。key、函式與呼叫端在同一個 commit 改完。
3. **`TabStatusIndicator.tsx`、`TeamSeatLight.tsx`**：圓點與菱形都用 `lightTitle`；有文字就帶 `role="img"`、`aria-label`、`title`，沒有就都不帶。等核准的外層改成「等使用者回答：等待核准」（`agent.light.waiting` 接既有的 `executions.activity.awaiting_approval`，用既有的 `agent.light.failed_with_message` 樣板相接，不新增字串），裡面的圓點不再帶名稱，免得唸兩次。
4. **replace 模式的未讀**：`TabIcon.tsx`、`renderInlineTabIcon.tsx` 的四個 replace 呼叫補傳 `isUnread={showDotUnreadPip}`，燈才知道是「執行完成」；replace 不用它決定顏色，畫面不變。
5. **`ActivityBarNarrow.tsx`**：提示與 `aria-label` 現在直接顯示英文原值（`running`、`stale`），改用 `agent.light.<狀態>`（`stale` 對到 `timed_out`）。

6. **`TeamSidebarBlock.tsx` 的 `MemberLightDot`**（收合團隊的成員燈，自己畫、不走上面兩個元件）：有狀態文字時用既有的 `team.seat_state_suffix` 組成「席位名稱：狀態」，沒有就維持席位名稱。成員的未讀本來就不顯示，所以 `isUnread` 給 `false`。

## 測試（先寫）

- `light-note.test.ts`：六個名稱中英各一次；錯誤停止有原因、只有訊息、都沒有；連線逾時的分鐘會累加；`idle` 已讀沒有文字；中斷且未讀是使用者終止；對不上的 `note` 忽略。
- 兩個燈的元件測試：每一種狀態的 `title` 與 `aria-label`；等核准只有一個名稱。
- `TabIcon.test.tsx` 與 inline 圖示：dot、iconDot、badge 三種樣式的 `idle`＋未讀都是「執行完成」；作用中的分頁沒有。
- `ActivityBarNarrow.test.tsx`：提示與 `aria-label` 用正式名稱。

- `team-ghost-fold-names.test.tsx`：成員燈有狀態時是「Kenji：執行中」，沒有狀態時只有名稱。
- `SessionsSection.test.tsx`：等使用者回答、錯誤停止。
- 會因此變紅、要跟著改的既有斷言：`TabStatusIndicator.test.tsx`（waiting 沒有 `title`、error 沒有原因時沒有 `[title]`、舊原因當完整名稱）、`TeamSeatLight.test.tsx`、`InlineTab.persona.test.tsx` 兩處 `getByRole('img')`（頭像與燈都會符合，要指名）、`ActivityBar.test.tsx`、`ActivityBarNarrow.test.tsx`、`ChatView.test.tsx`、`TurnLines*.test.tsx`、`DeckItem.test.tsx`（系統列改、工具步驟的 Interrupted 不改）。hover 重算分鐘、新事件重設的測試要保留。

PR 層：`spa-full`、`tsc-force`、eslint、`arch-guard`。

## 刻意不改（PR 說明列出）

- 工具步驟：`deck.status.*`、`deck.live.running`、`lib/conversations/turn-row.ts` 的「已中斷」。
- `executions.activity.awaiting_approval` 的字串本身（別處也在用）、`deck.dock.*`、`notification.*`。
- `SessionStatusBadge.tsx`：沒有任何地方使用。
