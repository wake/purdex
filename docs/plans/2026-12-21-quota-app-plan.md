# 額度線第 3 期 plan：App 的額度標籤與清單

spec：`docs/specs/2026-12-21-quota-and-accounts-spec.md` §3（資料）、§5（節奏）、§7（介面）。daemon 端（`GET /api/quota`、`quota.changed`、`quota.v1`）已在 main。

實際畫面（2026-12-21 以真元件加假資料截圖確認）：狀態列右端與 deck 底列各有一組 `圖示＋環＋百分比`，5 小時與 7 天的環和數字都是**剩餘**，顏色看已用（70／90）。新標籤沿用同一套，不混用已用與剩餘。
兩台主機都同時登入 Claude 與 Codex，所以上線後看到的是標籤，不是兩個環。

兩張 PR，各 ≤800 行。

## Reuse

| Need | Existing path:symbol | Decision | Reason |
|---|---|---|---|
| 每台主機一份、多處共用的讀取 | `spa/src/hooks/useNexHostQuota.ts` | extend（改寫成 `useHostQuota.ts`，舊檔刪除） | 訂閱數歸零就停、同主機只有一份，正是需要的；資料來源換掉 |
| 顏色、環、剩餘百分比、倒數 | `lib/usage-display.ts:usageTone/ringGeometry/remainingPct/formatResetsIn` | reuse | |
| 供應商圖示 | `lib/agent-icons.tsx` | reuse（claude → cc、codex → codex，跟使用者選的樣式走） | |
| 能力檢查 | `useNexHostStore.byHost[id].daemonCapabilities`（`lib/pool/store.ts:50` 的用法） | reuse | |
| 只通知的事件 | `lib/pool/pool-events.ts`、`useMultiHostEventWs.ts` 的 `isPoolEvent` 分支 | reuse 做法 | 同樣要先核對 `connectionKey` |
| 浮動清單 | `components/FloatingPanel.tsx` | extend：`placement: 'above'` | 狀態列在最底，現有的 below 會蓋住自己 |
| 主機色點 | `components/HostBadge.tsx` | reuse | |

# PR-3a：讀 daemon 的額度，換成標籤

## Task 1 — `spa/src/lib/quota/quota.ts`（純函式，先寫測試）

- 型別對應 `internal/quota/types.go`；`parseReadings(json)` 逐筆防禦：不是物件、沒有 `provider`／`account_id` 就丟那筆；視窗沒有有限的 `percent_used` 就丟那個視窗。未知欄位忽略。
- `liveWindows(r, now)`：重置時間已過的視窗不算（spec §7）。沒有重置時間的保留。
- `tightest(r, now)`：`percent_used` 最高的；相同時取重置較晚的；沒有就 null。
- `byProvider(readings)`：固定順序 claude、codex、gemini、grok，其餘照字母；沒有可用視窗的供應商不算「一家」。

## Task 2 — `spa/src/hooks/useHostQuota.ts`

- 每台主機一份，多處共用；第一個讀者掛上時讀，最後一個離開就停。
- 只有主機 `connected` 且宣告 `quota.v1` 才讀。能力或連線晚到時補讀；斷線保留最後讀數。
- 每 10 分鐘重讀，**只在 `document.visibilityState === 'visible'`**；從隱藏變回可見且上次讀取超過 10 分鐘就立刻讀。這個 GET 就是 daemon 的「有人在看」（spec §5）。
- 收到 `quota.changed` 就重讀；同一台同時只有一個請求在外，途中又來通知就在它回來後補一次。
- 主機設定換了（`connectionKey` 不同）時，舊請求的回應丟掉。
- 失敗保留舊讀數，不顯示錯誤。403／404 視為沒有。
- 刪除 `useNexHostQuota.ts`；`fetchNexHost` 與 `NexQuota` 仍有別的使用者就留著。

## Task 3 — 事件

`lib/host-events.ts` 加 `'quota.changed'`；`useMultiHostEventWs.ts` 比照 `isPoolEvent` 分支，核對 `connectionKey` 後呼叫 `quotaChanged(hostId)`。

## Task 4 — `components/status/UsageSegments.tsx`

- `CcUsageSegments`：context 環不動。其餘交給新的 `QuotaSegments({ hostId, fallback, keep })`：
  - 主機沒有 `quota.v1` 或還沒讀到 → 用 `fallback`（statusLine 的 5h／7d，就是現況）。
  - 只有 Claude 一家 → 現有的 5h／7d 兩個環，資料來自 daemon；沒有的視窗不畫，不補 0。
  - 兩家以上 → 每家一個 `QuotaTag`：供應商圖示、環（剩餘）、剩餘百分比、重置倒數。只用顏色警示，不因讀數舊而變暗。
  - Claude 有讀數但沒有可用視窗、只剩 Codex 一家時，仍用標籤（不能把 Codex 畫成無名的環）。
- `HostQuotaSegments`（worker）改成同一個 `QuotaSegments`，沒有 fallback。
- 提示（`title`＋`aria-label`）：供應商、方案、每個視窗的剩餘與倒數、讀數時間；`login_expired`、`rate_limited`、`error` 各一句白話。`label`（email）不放提示。
- 狀態列窄於 700px 時：標籤先收掉倒數，再依現有規則整組隱藏；deck 底列（`keep`）不隱藏，只收倒數。
- 時鐘沿用 `useNow`／`useResetClock`。
- 文案進 `en.json`、`zh-TW.json`。

測試：各分支的渲染、70／90 邊界、重置經過的當下換成次緊的視窗、舊 daemon 走 fallback、隱藏時不讀、恢復可見補讀、兩處同時掛載只發一個請求、通知合併、換主機設定時丟掉舊回應、切走再切回。

# PR-3b：點開的清單

## Task 5 — `FloatingPanel` 加 `placement: 'above'`

底邊貼在錨點上緣，高度隨內容長高，不高過標題列、不蓋住錨點；捲動與縮放時照舊重新定位。既有兩種位置的測試不變。

## Task 6 — `components/status/QuotaPanel.tsx`

- 標籤或環是一個 `<button>`（`aria-expanded`），外觀不變；點了開、再點關。點擊不搶終端機焦點（`lib/keep-focus`）。
- 開啟時對每台連線中、宣告 `quota.v1` 的主機送一次 `refresh=1`，並在開著的期間訂閱它們。
- 一列一個帳號：供應商圖示、帳號名稱、最緊視窗的環與剩餘、倒數、來源主機的 `HostBadge`。最緊的在上。
- 同一個 `provider＋account_id` 在多台主機有讀數時合併成一列：每個視窗取 `at` 最新的；餘額與方案取 `at` 最新的那筆；狀態取最近一次成功的，全部失敗才顯示失敗。
- 點一列展開：每個視窗一行（名稱、剩餘、倒數），餘額一行。模型視窗用供應商給的名稱（例如 Fable）。
- 狀態與讀數時間放在該列提示。不加標題以外的說明文字。
- 不放切換帳號的入口（只在設定頁，第 6 期）。

測試：合併規則、排序、展開、開啟時每台只送一次 `refresh=1`、Esc 與點外面關閉、鍵盤可操作。

## 驗收

- 以真元件加假資料的隱藏視窗截圖核對：一家、兩家、快用完、登入過期、窄視窗，深色與淺色各一組。截圖不進 repo。
- 部署後在真 App 核對：兩台主機的 Claude 與 Codex 數字與供應商頁面一致；清單把同一個帳號合併成一列。
