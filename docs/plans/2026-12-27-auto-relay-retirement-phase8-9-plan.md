# 自動接力退場 第 8、9 期計畫：App 刪核准卡、額度與暫停畫面

日期：2026-12-27
spec：`docs/specs/2026-12-27-auto-relay-retirement-spec.md`（§2.2 A4、A5，§4.3，§6，§7）
盤點：`docs/research/2026-12-27-auto-relay-inventory.md` §1.4、§3、§4（基準 `431709a10`，本計畫的行號都是在 `8a1ab0cc3` 重新量的）
前置：第 1 期（#4137，daemon 釘死）、第 2 期（#4141，App 拿掉切換鈕）已合併。只動 `spa/`。

| 代號 | 意思 |
|---|---|
| 接力卡 | approval kind `self_relay`、`member_relay` 的核准卡 |
| 沒人回 | `relay.unanswered.v1`：最後一張接力卡過期後留著不關、App 自己重讀、膠囊不倒數 |
| 暫停 | A5：`team.pause.v1`、`GET /api/team/paused`、解除按鈕、名冊上的暫停列 |
| 額度 | A4：每條對話鏈的額度數字、池額度、步進器、`PUT /api/team/relay-quota`、`team.relay_quota` 事件、held 清單 |
| root 讀取 | task groups 從 `GET /api/team/unattended` 的 `quotas` 列拿 session root（spec §4.3），**不動** |

## 0 使用者看到什麼

釘死之後 daemon 不會再開接力卡、不扣額度、不暫停任何 session，所以下面每一項在兩台主機上今天就已經看不到；刪掉的是空的畫面。

| 張 | 之後畫面上少了什麼 | 不變的 |
|---|---|---|
| P8-0 | 沒有（只換測試用的卡種） | 全部 |
| 8a | 核准卡的「沒人回」列與膠囊的「無人回應」字樣（只有接力卡會出現） | lead／adopt 卡、膠囊倒數、縮小與還原 |
| 9a | 無人值守面板的「暫停中」區塊；▾ 按鈕旁的暫停黃點；團隊面板成員列的「被擋下：…」與「解除」 | 無人值守開關、面板的決定紀錄、團隊面板其餘部分 |
| 9b1 | 面板的「接力額度」步進器與「額度用完，等你核准」；團隊設定塊的額度那一行；無人值守 tooltip 裡講接力自動核准與額度的半句（D3） | 團隊設定塊的人數上限與資料夾、task groups |
| 9b2 | 沒有（拿掉額度的寫入與 `team.relay_quota` 事件） | task groups 的 root |
| 9b3 | 沒有（拿掉額度的 wire、api 與 store 欄位） | task groups 的 root |
| 8b | 接力卡本身（標題、用量、閒置註記、重新申請標記、recap 摘要、說明句）與它的系統通知 | lead／adopt 卡、決定紀錄裡舊的接力紀錄照舊顯示「接力申請」「member 接力申請」 |

刪完之後的版面：
- 無人值守面板只剩決定紀錄（舊 daemon 才有的「自動核准清單」照舊，D5）。
- 團隊設定塊少一行。
- 其他地方不加新的說明文字。

## 1 拆張（D1）

spec 原本是三張（8、9a、9b），量過之後每一張都超過 20 檔，所以拆成七張，依序合併：

| 序 | 張 | 內容 | 檔數 | 為什麼排在這裡 |
|---|---|---|---|---|
| 1 | P8-0 | 共用測試裡拿 `self_relay` 當「單鍵卡」的 fixture 改成 `adopt`／`lead` | 13（全是測試） | 8b 會把接力卡種從型別拿掉，這些測試會編譯失敗。先換掉，8b 才能壓在 20 檔內。只改測試，不改行為 |
| 2 | 8a | 「沒人回」整套 | 18 | 它讀 `usePausedStore`。先拿掉，9a 刪暫停時就不必碰核准卡的檔 |
| 3 | 9a | 暫停的畫面與資料 | 17 | 獨立 |
| 4 | 9b1 | 額度的畫面（含 held 清單） | 18～20 | held 清單會比對 `member_relay`，8b 之前要先消失 |
| 5 | 9b2 | 額度的寫入與事件 | 13 | 9b1 之後才沒有人呼叫 writer |
| 6 | 9b3 | 額度的 wire、api 與 store 欄位，加上 9a 留下的暫停 flag | 13 | 9b2 之後 store 的寫入函式沒有呼叫者 |
| 7 | 8b | 接力卡與它的通知、payload 型別 | 19 | 最後：接力卡種從型別拿掉後，編譯器替我們找出所有殘留的分支 |

檔數把刪掉的檔與兩份語系檔都算進去。

## 2 逐項清單

路徑相對於 `spa/src/`。「刪」是整檔刪，「改」是在保留檔內刪掉一段，「留」是明確不動。

### 2.1 P8-0：測試換卡種（只改測試）

每一處都是拿 `self_relay` 當成「沒有授權欄位、一鍵核准」的卡，`adopt` 是另一種同樣性質的卡。行號是 `self_relay`／`member_relay` 出現的位置：

| 檔 | 位置 | 改成 |
|---|---|---|
| `components/ApprovalDialogHost.minimize.test.tsx` | `:5,28,33,174,181,216,224,226,266` | `adopt`（payload 換成 adopt 的） |
| `components/ApprovalDialogHost.approveAndView.test.tsx` | `:31-32,76,87,111`（`it.each` 四種卡） | 從清單拿掉兩種接力卡，留 `lead`、`adopt` |
| `components/ApprovalDialogHost.teamName.test.tsx` | `:31,236`（「非 lead 卡不顯示隊名」） | `adopt` |
| `components/ApprovalDialogHost.teamLabel.test.tsx` | `:32` | `adopt` |
| `lib/team/approval-decide.goto.test.ts` | `:32,35,65,86,88,105,112` | `adopt`；`member_relay_is_leads` 兩條是錯誤碼的測試，錯誤碼字面留著，卡種換 `lead` |
| `lib/team/approval-goto.test.ts` | `:181-183` | `adopt` |
| `lib/team/approval-ws.test.ts` | `:161,163,180,336-337` | `:161-180` 換 `adopt`；`:336-337`（`half` toast）在 8b 隨功能刪，這張不動 |
| `components/ApprovalPill.test.tsx` | `:21,69` | `adopt` |
| `stores/useApprovalStore.test.ts` | `:191` | `adopt` |
| `hooks/useNotificationDispatcher.approval.test.ts` | `:63` | `lead` |
| `lib/team/unattended-api.test.ts` | `:131`（approved 列） | `lead`；`:191-198` 是 held，9b3 隨功能刪 |
| `components/UnattendedPanel.test.tsx` | `:27,172-175`（approved 清單的類別標籤） | `adopt`／`lead`；測試名改成「kind labels for lead and adopt」 |
| `components/UnattendedButton.test.tsx` | `:34` | `lead` |

做完的檢查：`rg -n "self_relay|member_relay" --glob '*.test.*' spa/src` 只剩 8a／8b／9b 會整檔刪的測試，以及刻意留著的四處：
- `UnattendedPanel.log.test.tsx`：決定紀錄的字串 kind；
- `CompactionLine.test.tsx`：`reason` 字串，第 11 期處理；
- `approval-ws.test.ts:336`；
- `unattended-api.test.ts:191-198`。

### 2.2 8a：「沒人回」

| 檔 | 處理 | 內容 |
|---|---|---|
| `lib/team/approval-unanswered.ts` | 刪 | `isCardUnanswered`、`nearestDeadline`、`usePauseSources`、`useCardUnanswered`、`sessionHoldsUnanswered`。讀者只有 `ApprovalPill.tsx:14,70`、`ApprovalDialogHost.tsx:42,106`、`approval-reread.ts:20` |
| `lib/team/approval-unanswered.test.ts` | 刪 | |
| `lib/team/approval-reread.ts` | 刪 | `startUnansweredReread`，唯一讀者 `ApprovalDialogHost.tsx:43,56` |
| `lib/team/approval-reread.test.ts` | 刪 | |
| `lib/team/types.unanswered.test.ts` | 刪 | |
| `components/ApprovalDialogHost.unanswered.test.tsx` | 刪 | |
| `components/ApprovalDialogHost.tsx` | 改 | 刪 `:42-43` import、`:55-56` 的 `startUnansweredReread` effect、`:104-106` 的 `unanswered`、`:416-421` 的分支（倒數那一列無條件畫） |
| `components/ApprovalPill.tsx` | 改 | 刪 `:14` import、`:70` 的 `sources`；`:87-90` 改成所有開著的卡裡最小的 `deadline_at`（`count > 0` 時清單一定不空），`label_unanswered` 分支刪掉 |
| `components/ApprovalPill.test.tsx` | 改 | 刪 `usePausedStore` 的 reset（`:33`）與 unanswered 的案例（`:194` 一帶） |
| `stores/useApprovalStore.ts` | 改 | 刪 `applyUnanswered`（`:57-59,138-146`）；`applySnapshot` 的合併（`:122-131`）改回「同一張卡就留原物件」 |
| `stores/useApprovalStore.test.ts` | 改 | 刪 `applyUnanswered` 與 `withUnanswered` 合併的案例，「同一張卡留原物件」的案例留著 |
| `lib/team/types.ts` | 改 | 刪 `Approval.unanswered_at`（`:202-204`）、`isApproval` 的 `optional(v.unanswered_at, …)`（`:298`）、`UNANSWERED_CAPABILITY`（`:303-304`）、`withUnanswered`（`:309-317`）、`isUnanswered`（`:319-322`） |
| `lib/team/unattended-support.ts` | 改 | 刪 `:50` 的探測與 import |
| `lib/team/unattended-support.test.ts` | 改 | 刪 `:103-110`；`:157` 的 flag 對照列與 `:160` 的 ALL 清單拿掉 `relay.unanswered.v1` |
| `stores/useUnattendedStore.ts` | 改 | 刪 `unansweredSupport`（`:24-25`）、`SUPPORT_FLAGS`／`PROBE_ONLY_FLAGS`（`:41,43`）裡的名字、`setUnansweredSupport`（`:103-107`） |
| `locales/en.json`、`zh-TW.json` | 改 | 刪 `approval.dialog.unanswered_label`、`approval.dialog.unanswered`、`approval.pill.label_unanswered` |

`approval-api.test.ts` 裡的 `unanswered_at` 只是 fixture 的額外欄位。刪掉型別後它變成未知欄位，`isApproval` 照樣接受，所以不改。實作時用 tsc 確認；它要是變紅，就在這張改掉，算第 18 檔。

### 2.3 9a：暫停

| 檔 | 處理 | 內容 |
|---|---|---|
| `components/UnattendedPausedSection.tsx` | 刪 | 唯一外殼 `UnattendedPanel.tsx:26,271` |
| `components/PauseReleaseButton.tsx`＋`.test.tsx` | 刪 | 外殼 `TeamPanelRow.tsx:13,125`、`UnattendedPausedSection` |
| `lib/team/paused-api.ts`＋`.test.ts` | 刪 | |
| `lib/team/paused-refresh.ts`＋`.test.ts` | 刪 | 唯一啟動點 `main.tsx:20,69-70` |
| `lib/team/paused-text.ts` | 刪 | 讀者 `TeamPanelRow.tsx:14,124`、`UnattendedPausedSection.tsx:8` |
| `stores/usePausedStore.ts` | 刪 | 8a 之後的讀者只剩 `UnattendedPausedSection`、`UnattendedButton.tsx:17,55,69`、`paused-refresh.ts:12` |
| `components/team/TeamPanel.paused.test.tsx` | 刪 | |
| `components/team/TeamPanelRow.tsx` | 改 | 刪 `:13-14` import、`:39`、`:121-127` 的暫停列 |
| `components/UnattendedButton.tsx` | 改 | 刪暫停黃點（`:17,55,69,101,104,111-113`） |
| `components/UnattendedButton.test.tsx` | 改 | 刪 `describe('UnattendedButton paused dot (UP-5b)')`（`:314-335`）、`:9` import、`:318,341` 的 reset |
| `components/UnattendedPanel.tsx` | 改 | 刪 `:26` import、`:271` 的區塊 |
| `main.tsx` | 改 | 刪 `:20,69-70` |
| `locales/en.json`、`zh-TW.json` | 改 | 刪 `unattended.paused.row`、`unattended.paused.title`，以及 `paused.*` 的 11 個 key：`dot`、`light.bounced`、`light.lead`、`light.quota`、`light.unanswered`、`light.unanswered_member`、`release`、`release.confirm.body`、`release.confirm.title`、`release.failed`、`release.lead_hint` |

留給 9b3，不在這張的：
- `useUnattendedStore.pauseSupport`；
- `unattended-support.ts:49` 的探測；
- `types.ts:463` 的 `TEAM_PAUSE_CAPABILITY`。

這張刪掉 `paused-refresh.ts` 之後，這三樣就沒有讀者了。但它們跟 9b3 要改的是同三個檔，放在一起做，9a 才能壓在 20 檔以內。中間只隔一張 PR，沒有讀者的 flag 不影響行為。

留到第 11 期（D4）：`lib/team/roster.ts` 的 `paused` 欄位、`PauseCause`、`PAUSE_CAUSES` 的解析。daemon 的第 6b 期之前還會送這些欄位，解析器留著，送來的資料就照樣通過驗證。

### 2.4 9b1：額度的畫面

| 檔 | 處理 | 內容 |
|---|---|---|
| `components/UnattendedQuotaSection.tsx`＋`.test.tsx`＋`.input.test.tsx` | 刪 | 唯一外殼 `UnattendedPanel.tsx:25` |
| `components/UnattendedHeldSection.tsx`＋`.test.tsx` | 刪 | 唯一外殼 `UnattendedPanel.tsx:27`；它的 `:49` 比對 `member_relay` |
| `components/team/Steppers.tsx` | 改 | 刪 `QuotaStepper`、`QUOTA_MAX`（`:21`）與只有它用的 import。`StepButton`（`ThresholdStepper.tsx:5`）、`CapStepper`、`useHostLookResolver`（`CapStepper` 也用，`:67`）留 |
| `components/team/Steppers.names.test.tsx` | 改 | 刪 `describe('QuotaStepper accessible names')`（`:42` 起） |
| `components/team/TeamSettingsBlock.tsx` | 改 | 刪 `QuotaLine`（`:52-87`）、`:36` 的 quota 判斷與只有它用的 import |
| `components/team/team-settings.ts` | 改 | `offersAny` 與 offer 拿掉 `quota`（`:24-26,31-32,36`），D6 |
| `components/team/TeamSettingsBlock.test.tsx` | 改 | 刪額度那一行的案例。人數上限與資料夾的案例留，`quotaSupport` 的 setup 照需要改 |
| `components/team/TeamSettingsBlock.tab-switch.test.tsx` | 改 | 原本斷言「切走再切回額度數字還在」，改成斷言人數上限還在。tab-hosted 的回歸測試要保留，不能刪 |
| `components/team/TeamPanel.settingsBlock.test.tsx` | 改 | `:91-99` 改成「只有額度能力、沒有 cap 與 roots → 不畫」 |
| `components/UnattendedPanel.tsx` | 改 | 刪 `:25,27` import、`quotaHostOf`（`:125`）、`reads`／`readOf`／`quotaHosts`／`held`（`:254-265`）、兩個區塊（`:271-273`）與檔頭 `:13-17` 的說明。`watchHost`（`:201`）留給 9b2，epoch 的重讀（`:188-197`）留給 9b3 |
| `components/UnattendedPanel.test.tsx` | 改 | 刪 `describe('UnattendedPanel relay quota')`（`:478-655`）裡測額度與 held 的案例。`:622` 的重連重讀改寫成只斷言 epoch 圍欄（不再經過額度）。`:680` 的排列順序案例改成只剩 approved |
| `locales/unattended-tooltips.test.ts` | 改 | 跟 D3 的新文案 |
| `locales/en.json`、`zh-TW.json` | 改 | 刪 `unattended.quota.*` 14 個、`unattended.held.*` 3 個、`team.settings.quota_failed`／`quota_missing`／`quota_unreadable`、`team.settings.loading`（只有 `QuotaLine` 用）。改 `unattended.tooltip.on`／`off`（D3） |
| 可能要動：`TeamSettingsBlock.acceptance.test.tsx`、`.cap.test.tsx`、`.folders.test.tsx` | 改 | 只要裡面斷言額度那一行存在或不存在就要改；只做 `reset()` 的不動。實作時以 tsc 與 related 測試為準，三個都要動時共 20 檔 |

`unattended.quota.save_failed`、`pending_lineage` 是 writer（`relay-quota-writer.ts:148,165`）用的。writer 要到 9b2 才刪，所以這兩個 key 跟 writer 一起刪，**不在 9b1**。

### 2.5 9b2：額度的寫入與事件；9b3：wire、api 與 store 欄位

codex plan review 量出原本的 9b2 是 23 檔（§13 的 #1），所以拆成兩張。

**9b2：寫入與事件（13 檔）**

| 檔 | 處理 | 內容 |
|---|---|---|
| `lib/team/relay-quota-writer.ts`＋`.test.ts` | 刪 | 9b1 之後沒有呼叫者；`registerRefetch` 的唯一讀者是 `unattended-reader.ts:22,155` |
| `lib/team/relay-quota-ws.ts` | 刪 | |
| `hooks/useMultiHostEventWs.relay-quota.test.ts` | 改 | 整檔改寫成一條相容案例：送 `team.relay_quota`，不丟例外、`useRelayQuotaStore.reads` 不變（§4.1）。檔名留著，相容案例才有固定的位置。`useMultiHostEventWs.quota.test.ts` 測的是方案用量，**不碰** |
| `hooks/useMultiHostEventWs.ts` | 改 | 刪 `:28` import、`:317-326` 分支。沒有分支接的事件類型會被忽略（if 鏈沒有 else） |
| `lib/host-events.ts` | 改 | 刪 `:21` 的 `'team.relay_quota'` 字面與 `RELAY_QUOTA_EVENT_TYPE` |
| `lib/team/unattended-reader.ts`＋`.test.ts` | 改 | 刪 `watchHost`、`registerRefetch` 的接線；single-flight 與 10 秒逾時留 |
| `components/UnattendedPanel.tsx` | 改 | 刪 `watchHost`（`:201`） |
| `components/team/TeamSettingsBlock.tsx` | 改 | 刪 `watchHost`（`:60`） |
| `components/team/TeamSettingsBlock.tab-switch.test.tsx` | 改 | 刪 `resetWriter` 的 import 與呼叫 |
| `locales/en.json`、`zh-TW.json` | 改 | 刪 `unattended.quota.save_failed`、`unattended.quota.pending_lineage` |

**9b3：wire、api 與 store 欄位（13 檔）**

| 檔 | 處理 | 內容 |
|---|---|---|
| `lib/team/relay-quota-wire.ts`＋`.test.ts` | 改 | 刪 `parseRelayQuotaView`、`parseRelayQuotaEvent`；**留** `parseSessionQuotas`（root 讀取，`unattended-api.ts:91`）與它用的 `isQuotaValue` |
| `lib/team/relay-quota.ts`＋`.test.ts` | 改 | 留 store 名 `useRelayQuotaStore` 與 `reads`、`setRead`、`epochs`、`fence`、`forgetHost`。刪 `confirmed`、`writes`、`gets`、`applyEvent`、`applyAnswer`、`setWrite`、`clearWrite`、`shownValue`、`hasWrite`、`quotaKey`、`fieldKey`。`beginGet`／`endGet` 只剩 epoch 圍欄的那一半 |
| `lib/team/unattended-reader.ts`＋`.test.ts` | 改 | reader 直接讀 `epochs[hostId]`，不再經 `beginGet`／`endGet` 的事件暫存 |
| `lib/team/unattended-api.ts`＋`.test.ts` | 改 | 刪 `putRelayQuota`（`:222` 起）、`held` 的解析（`:95-105,120`）。留 `quotas` 的解析（`:90-93`）。測試刪 held 與 PUT 的案例（`:191-198,279,333`），加相容案例（§4） |
| `lib/team/unattended-support.ts`＋`.test.ts` | 改 | `quotaHostIds` 改成只看 `reads`；刪 `:49` 的 `team.pause.v1` 探測（9a 留下的）。`:394` 起的區段刪 `confirmed`／`writes`／`gets` 的斷言（`:422-441`），flag 的部分留 |
| `lib/team/types.ts` | 改 | 刪 `RelayQuotaPair`、`RelayQuotaView`、`RelayQuotaEvent`、`RelayQuotaField`、`UnattendedView.held`、`TEAM_PAUSE_CAPABILITY`。**留** `SessionQuota`、`RELAY_QUOTA_CAPABILITY`、`UnattendedView.quotas`／`quotasFailed` |
| `stores/useUnattendedStore.ts` | 改 | 刪 `pauseSupport`、`setPauseSupport`（`:22-23,52,98-102`）與兩份 flag 清單裡的名字。**留** `quotaSupport`（`root-cache.ts:135` 的 `rootsSupported` 要用） |
| `components/UnattendedPanel.tsx` | 改 | `:188-197` 的重連重讀照留，改讀 `epochs` |

兩張的先後：9b2 先刪 writer 與事件，store 的 `setWrite`、`applyEvent` 這些就沒有呼叫者了，9b3 再把它們刪掉。中間那一版只是多了沒人叫的函式，編譯照樣過、行為不變。

`UnattendedPanel.test.tsx` 的 `:622`（重連重讀）改寫放在 9b1：9b1 本來就在改這個檔，epoch 圍欄的行為在這三張之間不變。`TeamSettingsBlock.tab-switch.test.tsx` 會碰兩次：9b1 改斷言，9b2 刪 `resetWriter`（writer 刪掉後這行會讓 tsc 變紅）。

`TeamRootsEditor*.test.tsx`、`lib/task-groups/*.test.ts`、`TaskGroupView.test.tsx`、`useSessionRoots.test.ts` 只碰 `reads` 與 `quotaSupport`，兩者都留，**不改**。tsc 變紅的話，就在 9b3 補上，並在 PR 說明裡列出來（9b3 有 7 檔的餘裕）。

### 2.6 8b：接力卡

| 檔 | 處理 | 內容 |
|---|---|---|
| `components/approval/RelayBrief.tsx` | 刪 | `RelayTitle`、`RelayRecap`，唯一讀者 `ApprovalDialogHost.tsx:49,356,428-429` |
| `components/ApprovalDialogHost.selfRelay.test.tsx`、`.memberRelay.test.tsx`、`.idle.test.tsx`、`.relayBrief.test.tsx`、`.recapBrief.test.tsx` | 刪 | `recapBrief` 測的是 `RelayRecap` 在接力卡上（`:4`），lead 卡沒有 recap |
| `lib/team/types.memberRelay.test.ts` | 刪 | |
| `components/ApprovalDialogHost.tsx` | 改 | 刪 `isSelfRelay`、`isMemberRelay`、`memberRelay`、`relay`（`:78,82-83,88`），`nameShown`／`labelShown`／`grantOk`／`grant` 裡的兩個條件（`:245,249,258,283`），標題兩支（`:331-333`），`:353-358` 的 ref 列，`:386-407` 兩個分支，`:428-429` 的 recap，`:432-435` 兩句說明，`:39,45,49` 的 import。檔頭 `:4-5` 的說明改成 `lead`／`adopt` |
| `lib/team/types.ts` | 改 | `ApprovalKind`（`:12`）與 `APPROVAL_KINDS`（`:250`）拿掉兩種接力卡；刪 `SelfRelayPayload`、`MemberRelayPayload`、`selfRelayPayloadOf`、`memberRelayPayloadOf`（`:108-135,325-352`） |
| `lib/team/approval-format.ts`＋`.test.ts` | 改 | `approvalKindLabel` 拿掉兩支（`:35-36`），刪 `memberRelayNames`、`RELAY_HALF` 與 `closedToastText` 的 `half` 分支（`:57-59,76-78`） |
| `lib/team/approval-notify.ts`＋`.test.ts` | 改 | 刪 `:32-42` 的接力分支 |
| `lib/team/approval-ws.test.ts` | 改 | 刪 `:336-337`（`half` toast）；加相容案例（§4.1） |
| `lib/team/approval-api.test.ts` | 改 | 刪 `selfRelayPayloadOf` 的 `describe`（`:201-223`） |
| `components/UnattendedLogSection.tsx` | 改 | `kindText`（`:18-21`）自己把 `self_relay`／`member_relay` 對到 `approval.kind.self_relay`／`member_relay`：決定紀錄還會列舊的與手動 `/relay` 的紀錄（spec §5） |
| `locales/en.json`、`zh-TW.json` | 改 | 刪 `approval.dialog.` 下的 12 個：`title_self_relay`、`ref`、`usage`、`usage_value`、`idle_label`、`idle_note`、`reask`、`self_relay_note`、`title_member_relay`、`member`、`member_ref`、`member_relay_note`。刪 `approval.notify.` 下的 3 個：`title_self_relay`、`title_member_relay`、`body_member_relay`。再刪 `relay.half.toast`。**留** `approval.kind.self_relay`、`approval.kind.member_relay`（決定紀錄） |
| `locales/locale-completeness.test.ts` | 改 | `:125-127` 的 `usage_value`、`self_relay_note` 改成 `not.toContain`；`:118` 的 `approval.kind.self_relay` 留 |

19 檔。

`relay.half.label`、`label_not_cleared`、`tooltip`、`tooltip_path` 是 `--handoff` 的標記，**留**。`approval.dialog.adopt_*`、`max_members*`、`team_*` 都是 lead／adopt 卡的，**留**。

## 3 留下且不得改到

- **lead 與 adopt 卡**：`ApprovalDialogHost` 的 lead 表單、隊名、短標籤、名字卡、人數上限、資料夾、adopt 的目標欄位；縮小、焦點、鍵盤防誤觸、離線排隊。
  - `ApprovalDialogHost` 的 16 支測試刪掉 6 支（8a 的 `.unanswered`，8b 的 `.selfRelay`、`.memberRelay`、`.idle`、`.relayBrief`、`.recapBrief`）。留下的 10 支每張前後都要過：`.test`、`.adopt`、`.adoptRemote`、`.approveAndView`、`.focus`、`.leadName`、`.memberLimit`、`.minimize`、`.teamLabel`、`.teamName`。
- **hook 卡分流**：`approval-ws.ts` 的 `withoutHookKinds`、`feedHookCards`。
- **無人值守開關**：`UnattendedButton` 的開關本體與 tooltip 的 partial 系列、`UnattendedPanel` 的決定紀錄與舊 daemon 的 approved 清單、`unattended-ws.ts`、`useUnattendedStore` 裡的 `support`、`maxMembersSupport`、`maxMembersV2Support`、`editSupport`、`personSupport`、`stagesSupport`、`notifyGroupLabelsSupport`、`compactionSupport`、`quotaSupport`。
- **root 讀取**：`parseSessionQuotas`、`UnattendedView.quotas`、`useRelayQuotaStore.reads`／`epochs`／`fence`／`forgetHost`、`unattended-reader.ts` 的 single-flight、`lib/task-groups/root-cache.ts`、`session-roots-lifecycle.ts`、`hooks/useSessionRoots.ts`、能力名 `team.relay_quota.v1`。
- **團隊面板**：`TeamPanelRow` 其餘部分、`TeamSettingsBlock` 的人數上限與資料夾、`HalfHandoffMark` 與 fresh half 的整套（`--handoff`）。
- **設定頁**：`RelaySection` 與 prompt 編輯器。
- **同名但無關的**：`lib/quota`、`QuotaPanel`、`useHostQuota`、`useMultiHostEventWs.quota.test.ts`、`HandoffConfirmDialog`、`lib/team/quota-host.ts`（是通用的 `hostIdentityNow`）。語系裡的 `unattended.roots.*`、`hostroots.*`、`cap.*`、`field.*`、`pool.pause.*`、`watch.host.status.pause.*`。
- **第 11 期才處理的**：`CompactionLine` 與 `compaction-api.ts` 的 `reason: 'self_relay' | 'member_auto'`、`compaction.unmanaged.*`。

## 4 相容

### 4.1 新 App 配還沒刪第 5～7 期的 daemon（每條都要有測試）

| daemon 還會送的 | App 之後怎麼處理 | 測試（加在哪一張） |
|---|---|---|
| `approval.request` 的 snapshot／opened／closed 帶 `self_relay`／`member_relay` | 走既有的 `isUnknownKindRow`：snapshot 跳過那一列，其餘照套；opened 與 closed 整則忽略，不通知、不 toast。手動 `/relay` 時 daemon 只送 closed（`relay_person.go` 的 `announceClosed`），一樣忽略 | `approval-ws.test.ts`：混著接力卡的 snapshot 只留 lead；opened 接力卡不進 store、`showNotification` 沒被呼叫；closed 接力卡不 toast（8b） |
| `GET /api/team/approvals/{id}` 回接力卡 | 8a 之後 App 不再呼叫這支 API（reread 刪了） | — |
| 卡片帶 `unanswered_at` | 型別沒有這個欄位，`isApproval` 不看，照樣接受 | `useApprovalStore.test.ts`：帶 `unanswered_at` 的 lead 卡 snapshot 照常進 store（8a） |
| `GET /api/team/unattended` 帶 `held`、`approved` 裡有接力卡 | `held` 不再解析；`approved` 裡的接力卡在 8b 後是未知種類，跳過 | `unattended-api.test.ts`：帶 `held` 的回應照樣解析、`quotas` 照樣出 root（9b3）；approved 裡有 `self_relay` 時只少那一列（8b 不加檔：在 9b3 寫的案例裡用 `lead`，8b 合併後由既有的 `isUnknownKindRow` 案例涵蓋） |
| `team.relay_quota` WS 事件 | 沒有分支接，忽略 | `hooks/useMultiHostEventWs.relay-quota.test.ts` 整檔改寫成這一條：送 `team.relay_quota`，`useRelayQuotaStore.reads` 不變、不丟例外（9b2） |
| 名冊帶 `paused` | `roster.ts` 照解析（D4），沒有畫面讀它 | 現有的 `roster` 測試不改（9a） |
| `/api/info` 列 `team.pause.v1`、`relay.unanswered.v1` | 不再探測，列了也沒差 | `unattended-support.test.ts` 的 ALL 清單照列這兩個，斷言其餘 flag 照常（8a、9b3） |
| `GET /api/team/paused`、`PUT /api/team/relay-quota` | App 不再呼叫 | §7 的 rg 檢查 |

### 4.2 舊 App 配新 daemon

不在這七張的範圍。daemon 在第 11 期之前會繼續輸出舊欄位（spec §4.3）。

### 4.3 拆張之間

每一張合併後的狀態都自洽：
- P8-0 只改測試。
- 8a 之後接力卡還畫，但沒有「沒人回」；兩台主機上本來就沒有接力卡。
- 9a 之後暫停相關的 flag 還探測，但沒有讀者。
- 9b1 之後 writer 沒有呼叫者，但還編譯得過。
- 9b2 之後額度的寫入與事件消失，store 留著沒人叫的寫入函式。
- 9b3 之後 store 只剩 root 讀取需要的欄位。
- 8b 之後型別裡沒有接力卡。

## 5 孤兒掛載檢查

每一張在刪之前與刪之後，各跑一次下面的搜尋，並把結果貼進 PR 說明：

```
rg -n "<被刪元件名>" spa/src      # 刪之前：列出所有外殼；刪之後：必須是 0
```

| 張 | 被刪的元件 | 外殼 | 外殼測試（前後都要過） |
|---|---|---|---|
| 8a | （無元件，刪的是 hook 與 effect） | `ApprovalDialogHost`、`ApprovalPill` | `ApprovalDialogHost.test.tsx`、`ApprovalDialogHost.minimize.test.tsx`、`ApprovalPill.test.tsx` |
| 9a | `UnattendedPausedSection`、`PauseReleaseButton` | `UnattendedPanel`、`TeamPanelRow` | `UnattendedPanel.test.tsx`、`UnattendedPanel.log.test.tsx`；`TeamPanelRow` 沒有同名測試；外殼測試用 `TeamPanel.rowV2.test.tsx`（`:24` 以 `team-panel-row` 找成員列）、`TeamPanel.remote.test.tsx`、`TeamPanel.fresh.test.tsx` |
| 9a | 黃點 | `UnattendedButton` ← `TitleBar.tsx:205` | `UnattendedButton.test.tsx`、`TitleBar.test.tsx`（`:103` 斷言 `unattended-buttons` 的位置，`:713` 的 `describe('TitleBar unattended button')` 斷言按鈕畫出來並跨 remount 保持狀態） |
| 9b1 | `UnattendedQuotaSection`、`UnattendedHeldSection`、`QuotaStepper`、`QuotaLine` | `UnattendedPanel`、`TeamSettingsBlock` ← `TeamPanel.tsx:137` | `UnattendedPanel.test.tsx`、`TeamPanel.settingsBlock.test.tsx`、`TeamSettingsBlock.test.tsx`、`TeamSettingsBlock.tab-switch.test.tsx` |
| 8b | `RelayTitle`、`RelayRecap` | `ApprovalDialogHost` ← `App.tsx:316` | 留下的 `ApprovalDialogHost.*.test.tsx` 全部 |

`ApprovalDialogHost` 的掛載（`App.tsx:316`）、`UnattendedPanel` 的掛載（`UnattendedButton`）、`TeamSettingsBlock` 的掛載（`TeamPanel.tsx:137`）都不改。每一張都用 `rg` 證明掛載行前後一樣。

## 6 語系 key

- key 跟著最後一個用它的畫面，在同一張刪，兩份語系檔一起。每張刪的清單見 §2。
- 每張都指名跑 `locales/locale-completeness.test.ts`（en／zh-TW 對稱與佔位符）。
- 動態組 key（`` t(`…${x}`) ``）：這幾個前綴沒有命中（盤點 E）。`relay-quota-writer.ts` 傳給 `deps.message()` 的是字面 key，跟 writer 一起刪。
- 每張刪完都要搜：`rg -n "'<key>'" spa/src --glob '!locales/*'`，結果必須是 0。

## 7 每張都要做的參照檢查

刪掉的符號、檔名、路由與能力名，用 `rg` 搜整個 `spa/src`，結果必須是 0：
- 8a：`startUnansweredReread|useCardUnanswered|nearestDeadline|usePauseSources|UNANSWERED_CAPABILITY|unansweredSupport|withUnanswered|isUnanswered|applyUnanswered|relay\.unanswered\.v1`
- 9a：`usePausedStore|PauseReleaseButton|UnattendedPausedSection|pausedLightText|startPausedRefresh|fetchPaused|postPauseRelease|/api/team/paused`
- 9b1：`UnattendedQuotaSection|UnattendedHeldSection|QuotaStepper|QuotaLine`
- 9b2：`relay-quota-writer|relay-quota-ws|setQuota\b|registerRefetch|watchHost|RELAY_QUOTA_EVENT_TYPE|team\.relay_quota['"]|resetWriter`
- 9b3：`putRelayQuota|parseRelayQuotaView|parseRelayQuotaEvent|applyEvent|shownValue|hasWrite|fieldKey|quotaKey|pauseSupport|TEAM_PAUSE_CAPABILITY|team\.pause\.v1|/api/team/relay-quota`
- 8b：`RelayBrief|RelayTitle|RelayRecap|selfRelayPayloadOf|memberRelayPayloadOf|memberRelayNames|SelfRelayPayload|MemberRelayPayload|RELAY_HALF|isSelfRelay|isMemberRelay`

`self_relay|member_relay` 在 8b 之後只准出現在三處：
- `UnattendedLogSection.tsx` 的 `kindText`；
- `compaction-api.ts`、`CompactionLine.tsx`（第 11 期處理）；
- 兩個語系檔的 `approval.kind.*` 與 `compaction.unmanaged.self_relay`。

## 8 tab-hosted 元件

- 受影響的只有 `TeamSettingsBlock`：它是團隊面板裡、會跨分頁切換的元件。它的 state 原本就放在 store 裡（`useRelayQuotaStore`、`useTeamRosterStore`），9b1 拿掉額度那一行，不會把 state 搬回元件裡。`TeamSettingsBlock.tab-switch.test.tsx` 用真的 `TabContent` 切走再切回，9b1 改成斷言人數上限還在；檔案本身留著。
- `UnattendedPanel` 不是 tab-hosted（檔頭 `:19-21`：▾ 打開、關掉就消失）。
- `ApprovalDialogHost` 是 app 層的 overlay，不在分頁裡。

## 9 測試

### 9.1 TDD 的順序

刪除 PR 沒有新的行為可以先寫成紅燈。每個 Task 的做法是：

1. 先改或加**留下來的**測試，讓它斷言刪除之後的樣子。例如膠囊在只有 lead 卡時照樣倒數、approval-ws 收到接力卡就忽略、`UnattendedPanel` 只剩決定紀錄，`TeamSettingsBlock` 只剩人數上限與資料夾。
2. 確認這些測試在刪除之前，以應該紅的方式紅掉。
3. 刪程式，讓它們變綠。

相容的測試（§4.1）在刪除之前就該是綠的，因為走的是既有的路徑。刪掉之後它們要還是綠的。

### 9.2 Mutation（只針對新增或改寫的測試）

每一條一次只做一個變更：改完跑那個測試檔，確認紅了，再還原，並且核對 `git status` 為空。不在 mutation 以外的地方用 `git checkout -- <檔>`。

| 張 | 變更 | 預期紅的測試 |
|---|---|---|
| 8a | `ApprovalPill` 的最小值改成最大值 | `ApprovalPill.test.tsx` 兩張卡的倒數 |
| 8a | `applySnapshot` 對同一張卡改回新物件 | `useApprovalStore.test.ts`「留原物件」 |
| 9a | `UnattendedPanel` 把一個區塊的條件改成恆假 | `UnattendedPanel.test.tsx` 的區塊順序 |
| 9b1 | `offersAny` 加回 `o.quota`（以布林常數 true 模擬） | `TeamPanel.settingsBlock.test.tsx` 改寫的那條 |
| 9b1 | `tab-switch` 測的人數上限改成元件內 `useState` | `TeamSettingsBlock.tab-switch.test.tsx` |
| 9b3 | reader 不再寫 `reads` | root 的相容案例（`unattended-api`／`unattended-reader`） |
| 9b2 | `useMultiHostEventWs` 對 `team.relay_quota` 丟例外 | 改寫後的 `useMultiHostEventWs.relay-quota.test.ts` |
| 8b | `APPROVAL_KINDS` 加回 `self_relay` | `approval-ws.test.ts` 的三條相容案例 |
| 8b | `kindText` 拿掉 `self_relay` 的對應 | `UnattendedPanel.log.test.tsx:85`（`接力申請`），以及 `:116-117`、`:189` 的 `self_relay` 決定紀錄案例 |

### 9.3 PR 層指令（每張 merge 前，由我跑）

```
cd spa
# 1. 改到的每個檔（含刪掉的檔的 import 者）＋守門測試
L=/private/tmp/claude-501/s/889603118181/scratchpad/related.txt   # 本 session 的 scratchpad
{ git diff --name-only --diff-filter=d origin/main...HEAD -- src | sed 's#^spa/##'; <被刪檔的 import 者>; git ls-files 'src/**/*guard.test.ts'; } | sort -u > "$L"
xargs pdx test spa-related --json -- < "$L"
pdx test spa-file --json -- src/locales/locale-completeness.test.ts     # 碰到語系檔的那幾張
pdx test tsc-force --json
npx eslint <改到的 .ts/.tsx>                                              # 只跑改到的檔
```

- 每個 job 的 `snapshot.tree` 要等於 `git rev-parse HEAD^{tree}`。
- 被刪的檔沒辦法拿去餵 `vitest related`。所以刪除之前，先用 `rg -l` 把它的 import 者列出來，放進清單。
- 9a、9b2 會改到 `main.tsx`、`useMultiHostEventWs.ts`、`host-events.ts`，它們被很多地方 import。`vitest related` 跑得完就用它；逾時（124）就先跟 lead 說，改跑 `spa-full`。

**每一張都要跑的保留表面測試**（spec §7 的「留下來的路」在 App 端的部分；它們不在各張的 diff 裡，`vitest related` 不一定跟得到，所以固定指名跑）：

- `--handoff`／fresh half：`components/relay/HalfHandoffMark.test.tsx`、`hooks/useFreshHandoff.test.tsx`、`components/SortableTab.fresh.test.tsx`、`features/workspace/components/InlineTabList.fresh.test.tsx`、`components/team/TeamPanel.fresh.test.tsx`、`lib/team/roster.fresh.test.ts`、`lib/relay/fresh.test.ts`、`lib/relay/fresh-sync.test.ts`、`hooks/useMultiHostEventWs.relay-fresh.test.ts`、`lib/task-groups/fresh-tab.test.ts`；
- 決定紀錄：`components/UnattendedPanel.log.test.tsx`；
- 無人值守開關的外殼：`components/TitleBar.test.tsx`；
- lead／adopt 卡：`components/ApprovalDialogHost.test.tsx`、`.adopt.test.tsx`、`.memberLimit.test.tsx`。

用 `pdx test spa-file --json -- <檔>` 一次一支，或把它們併進 `spa-related` 的清單一起送。手動 `/relay`、lead 命令 member 接力這兩條路在 App 端沒有畫面；它們的端到端測試在 daemon，這七張不碰 daemon，所以不跑。

### 9.4 規模

| 張 | 檔 | 預估 diff（刪／加） |
|---|---|---|
| P8-0 | 13 | 約 −60／+60 |
| 8a | 18 | 約 −900／+40 |
| 9a | 17 | 約 −1,000／+20 |
| 9b1 | 18～20 | 約 −1,300／+60 |
| 9b2 | 13 | 約 −700／+30 |
| 9b3 | 13 | 約 −600／+40 |
| 8b | 19 | 約 −1,200／+60 |

## 10 Task 切分

每張一個 Sonnet subagent，一次一個；一個 Task 一個 commit。

**P8-0**
- T1：ApprovalDialogHost 的四支測試（`minimize`、`approveAndView`、`teamName`、`teamLabel`）。
- T2：lib 與 store 的測試（`approval-decide.goto`、`approval-goto`、`approval-ws`、`ApprovalPill`、`useApprovalStore`、`useNotificationDispatcher.approval`）。
- T3：無人值守的測試（`unattended-api`、`UnattendedPanel`、`UnattendedButton`）。

每個 Task 先跑那幾支測試，確認是綠的。

**8a**
- T1：膠囊。先改 `ApprovalPill.test` 的倒數案例，再改 `ApprovalPill.tsx`。
- T2：store。先加「帶 `unanswered_at` 的卡照收」的案例，再刪 `applyUnanswered` 與合併邏輯。
- T3：dialog。拿掉 `unanswered` 那一列與重讀的 effect，並刪 `approval-reread`、`approval-unanswered` 與它們的測試。
- T4：types、support、`useUnattendedStore`、語系。

**9a**
- T1：`TeamPanelRow` 的暫停列與解除按鈕，刪 `PauseReleaseButton`、`paused-text`、`TeamPanel.paused.test`。
- T2：`UnattendedButton` 的黃點。
- T3：`UnattendedPanel` 的暫停區塊。
- T4：資料端（`paused-api`、`paused-refresh`、`usePausedStore`、`main.tsx`）與語系。

**9b1**
- T1：`UnattendedPanel` 的額度與 held 區塊（含 `:622` 的改寫）。
- T2：`TeamSettingsBlock` 與 `team-settings`（含 tab-switch）。
- T3：`Steppers`。
- T4：tooltip 與語系。

**9b2**
- T1：改寫 `useMultiHostEventWs.relay-quota.test.ts` 成忽略案例，然後刪 `relay-quota-ws`、事件分支與 `host-events`。
- T2：writer 與它的呼叫點（`watchHost`、`registerRefetch`、`resetWriter`），以及語系。

**9b3**
- T1：先寫 root 的相容案例（帶 `held` 的回應、`quotas` 照出 root），再改 wire、api。
- T2：store 瘦身與 reader 改讀 `epochs`，`UnattendedPanel` 的重連重讀。
- T3：support、types、`useUnattendedStore`（暫停 flag）。

**8b**
- T1：`approval-ws` 的三條相容案例，然後改 `types` 的 kind 清單。
- T2：dialog 的分支與 `RelayBrief`。
- T3：`notify`、`format`、`UnattendedLogSection`、語系與 `locale-completeness`。

每張的 review 流程：R1 → 攻擊 → critic，彙整表貼在 PR 上；`pdx report ready` 之後，等 lead 點名 head 才合併。P8-0 也一樣（D2 不採用）。P8-0 攻擊方的 focus 要寫：逐條核對換成 `adopt`／`lead` 之後，原本靠「單鍵卡」走到的分支還走得到。

每張 ready 時，附上兩樣東西：
- §4.1 標在這一張的相容測試，逐條對到測試名；
- §5 的孤兒掛載搜尋，刪前與刪後各一次的結果。

## 11 需要 lead 決定

| # | 事項 | 我的建議 | 理由 |
|---|---|---|---|
| D1 | 三張拆成七張：P8-0 → 8a → 9a → 9b1 → 9b2 → 9b3 → 8b（§1） | 照這個拆 | 量過之後，三張都超過 20 檔（8：約 28 檔，9a：約 21 檔，9b：約 37 檔）。順序是由相依決定的：8a 解開核准卡對暫停 store 的依賴；held 清單要在接力卡種拿掉之前消失 |
| D2 | P8-0 是純測試、不改行為的 PR，review 只跑 R1 | 只跑 R1，加上「前後同一組測試都綠」的證據 | 它比照純搬移：沒有產品程式的改動，攻擊方沒有東西可以攻擊 |
| D3 | 無人值守 tooltip 拿掉接力那半句。zh-TW off：「無人值守模式已關閉。開啟後，『成為 lead』與納入申請一律拒絕，目前開著的也會被拒絕。工具權限與 agent 提問仍會等你」；on：「無人值守中：『成為 lead』與納入申請一律拒絕；工具權限與 agent 提問仍會等你。按下關閉」。en 照同樣的方式刪。`locales/unattended-tooltips.test.ts:23-24,32` 跟著改 | 照這樣改，放在 9b1 | 釘死之後，開關已經不會自動核准接力、也不看額度；文案跟行為不合。這是刪字，不是補說明 |
| D4 | 名冊的 `paused` 欄位、`PauseCause` 的解析留到第 11 期 | 留 | daemon 在第 6b 期之前還會送。只拿掉畫面就夠了；解析器要動，又會多碰 `roster.ts` 與它的測試 |
| D5 | 無人值守面板的「自動核准清單」（給沒有決定紀錄的舊 daemon 用）留著不動 | 留 | 兩台主機的 daemon 都有決定紀錄，這個清單本來就不畫。8b 之後，它對舊 daemon 只會是空的。要刪的話是另一塊不小的改動，屬於舊 daemon 的後備，留到第 11 期再看 |
| D6 | 團隊設定塊的掛載條件拿掉額度：主機只有額度能力、沒有 cap 也沒有 roots 時，整塊不畫 | 接受 | 那一塊只剩人數上限與資料夾。兩樣都沒有的主機上，它會是空的 |

### 11.1 lead 的決定（2026-12-27，layla）

| # | 決定 |
|---|---|
| D1 | 同意：七張，依序合併，每張 ≤ 20 檔 |
| D2 | **不採用，走完整 review**（R1 → 攻擊方 → critic）。P8-0 不是純搬移：換卡種的風險正好是「測試還在，但已經測不到原本那個分支」。攻擊方的 focus 寫成逐條核對換成 `adopt`／`lead` 之後，原本靠「單鍵卡」走到的分支還走得到；「前後同一組測試都綠」的證據照附 |
| D3 | 同意，放 9b1，文案照上表。這是從「自動接力拆掉」直接推出來的刪字，不另外問使用者 |
| D4 | 同意 |
| D5 | 同意 |
| D6 | 同意 |
| 另 1 | §4.1 的相容測試每一條都要真的寫出來，ready 時逐條對給 lead |
| 另 2 | §5 的孤兒掛載檢查，每張都附刪前、刪後兩次搜尋的結果 |

## 12 沒核對到的與已知限制

- `TeamSettingsBlock.acceptance`、`.cap`、`.folders` 這三支測試，要改的範圍以 tsc 與 related 的結果為準。
- 新 App 配還沒釘死的舊 daemon（開關開著）：接力卡不畫，會等到逾時被拒。兩台主機都已釘死，App 與 daemon 也是同一版一起部署，所以不處理。
- `retired-wire.guard.test.ts` 是監控分頁專用的守門。這次不把接力的檔加進去，參照檢查靠 §7 每張的 rg。

## 13 codex plan review（`task-my5b8itp-7uoydq`，gpt-5.6-sol，一輪）

| # | finding | severity／confidence | 處理 |
|---|---|---|---|
| 1 | 原本的 9b2 實際是 23 檔，超過 20 檔 | critical／1.00 | 同意。拆成 9b2（寫入與事件，13 檔）與 9b3（wire、api、store 欄位，13 檔），§1、§2.5。WS 的相容案例改成改寫 `useMultiHostEventWs.relay-quota.test.ts`，不另外挑檔 |
| 2 | 9a 只用 rg 證明 `TitleBar` 掛載，與 spec §7「外殼要有測試」不合 | important／0.98 | 同意，但外殼測試其實已經在：`TitleBar.test.tsx:103,713`（盤點寫「未見」是錯的）。§5 改成跑它；`TeamPanelRow` 的外殼測試也點名為 `TeamPanel.rowV2.test.tsx` 等 |
| 3 | 每張的驗證沒有點名 `--handoff`／fresh half 的測試，8b 刪 `relay.half.toast` 時可能誤傷 | important／0.96 | 同意。§9.3 加一份每張都跑的保留表面清單（fresh half 10 支、決定紀錄、TitleBar、lead／adopt 卡） |
| 4 | `UnattendedPanel.log.test.tsx:85` 已經斷言舊的 `self_relay` 顯示成「接力申請」，plan 卻寫「沒核對」 | minor／0.99 | 同意。§9.2 的 8b mutation 改指這幾條，§12 刪掉那一項 |

