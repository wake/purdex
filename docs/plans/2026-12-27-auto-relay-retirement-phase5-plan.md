# 自動接力退場 第 5 期計畫：daemon 刪閒置接力與半接力

日期：2026-12-27
spec：`docs/specs/2026-12-27-auto-relay-retirement-spec.md`
基準：main `f64a21c89`（行號以 `7fa4274e8` 為準，兩者在 `internal/`、`cmd/` 的 Go 程式相同）
前置：第 1 期（釘死）、第 3 期（mod 不再發起，810）、第 4 期（daemon 刪 A2、A3，810）都已合併。釘死之後，沒有 person token 的 `POST /api/relay/begin` 在正式環境一律回 409 `self_relay_off`，本期要刪的程式早就走不到。

| 代號 | 意思 |
|---|---|
| 閒置接力 | 對話閒置 40 分鐘、用量 ≥40% 時 mod 發起的 `begin --reason idle`：開一張 5 分鐘的卡 |
| 半接力 | 閒置卡沒人回、或無人值守開著時，mod 只寫交接檔、不換對話（`begin --half`，`relay_ops.mode = half`） |
| 門檻卡 | 用量到 70% 時 mod 發起的普通 `begin`：開一張 10 分鐘的 `self_relay` 卡。**不在本期** |
| fresh half | 一份剛寫好、還沒被用掉的交接檔（`relay_fresh_half` 一列）。`pdx kill --handoff` 與手動 `/relay` 會重用它，**要留** |

## 0 使用者看到什麼

沒有變化。閒置接力與半接力從 11-07 起兩台主機就沒有再發生過（開關關著，808 起釘死）。本期是把走不到的程式拿掉。

## 1 範圍

### 1.1 本期做

1. `begin` 不再認得閒置與半接力：請求裡的 `reason`、`idle_minutes`、`half` 不讀、不驗、不存；沒有 5 分鐘的卡；沒有「daemon 自己核准的半接力」。
2. `hello` 的回應拿掉 `idle_minutes`、`idle_threshold`（spec §4.1 指定在本期拿掉）。
3. `report` 的 `resumed`（閒置的申請被新 prompt 打斷時用的）不再有任何 op 收：「這是閒置的申請就放行」那一段刪掉，拒絕的部分原樣留著（L8）。
4. 「半接力寫完時把還開著的閒置卡關成 `close_reason: half`」的三行。
5. 無人值守巡檢裡「閒置卡不核准、讓它逾時」的分支。
6. 對應的常數、payload 欄位與測試。

### 1.2 不做（lead 的決定，2026-12-27）

| # | 不做的 | 歸哪一期 | 理由 |
|---|---|---|---|
| L1 | **門檻卡**：`begin` 沒有 person token 時開 `self_relay` 卡的那一段（`relay_begin.go:287-322`）、`beginApproved` 的呼叫點、`personApproveOpen`、`reconcileAwaitingOp`、`reuseCardWaiting`、`state == "paused"` 的 409、`hello` 的 `threshold`／`min_growth` | 新的一列 **7b**（第 7 期之後） | `internal/module/team` 有 35 個測試檔、183 處拿「普通 begin 開一張卡」當入口，其中約 15 個檔是暫停與額度的測試，第 6、7 期才整檔刪。現在拿掉入口，等於要先改寫一批馬上會被刪的測試。spec §6 第 5 期的文字本來就只寫「閒置與半接力」 |
| L2 | **重問**：`reask_id` 的驗證與分支、`ReleaseTokenValid`、`CreateSelfRelayCard`、payload 的 `Reask`／`ReaskID` | 6a | 它是「暫停解除後重新問一次」，store 在 `pause_release_store.go`，測試在 `pause_release_test.go` |
| L3 | `hello` 的 `waiting` | 6a | 它讀 `approval_requests.unanswered_at`（能力 `relay.unanswered.v1`） |
| L4 | 請求型別 `RelayBeginRequest` 的 `Reason`／`IdleMinutes`／`Half` 三個欄位、CLI 的 `--reason`／`--idle-minutes`／`--half`、常數 `RelayBeginReasonIdle`／`RelayReasonResumed` | 10（CLI 收尾） | 跑很久的對話還在用舊 mod，它呼叫的是新的 `pdx`；旗標不認得會變成舊 mod 沒看過的錯誤（spec §4.1）。daemon 這一側本期就不再讀它們 |
| L5 | payload 的 `SelfRelayPayload.Reason` 欄位 | 6a | `pause_unanswered.go:22`（`isFinalCard`）還在讀舊列的這個欄位。本期起不再寫入 |
| L6 | 推播的閒置文案（`internal/push/content.go:146-159,207-221`） | 6b | 它自己解 JSON、不引用本期刪的符號；6b 本來就要動推播 |
| L8 | `report cancelled --error resumed` 對現有 op 的拒絕（400 `bad_transition`，帶著 op）與「`resumed` 只能配 `cancelled`」的 400 | 10（跟 CLI 的 `resumed` 一起） | codex 審 plan 時指出：整段刪掉的話，手動 `/relay` 與 lead 命令的 op 收到 `resumed` 會從「拒絕」變成「取消」，違反 spec §2.1「行為不變」。所以只刪放行閒置申請的那一支 |
| L7 | `RelayModeHalf` 常數、`ReportRelay(written)` 對 `mode = half` 的收尾（`relay_store_report.go:319`）、`reusableHalf` 認 `half`（`relay_fresh.go:112`）、`isReuseOf`（`retention.go:238`） | 不刪 | 舊資料要讀得出來（spec §5）。兩台主機 12-27 查過：mlab 有 20 筆 `mode = half`、全是 `cancelled`；air26 0 筆；兩台 `relay_fresh_half` 都是 0 列、開著的 `self_relay`／`member_relay` 卡都是 0 |

## 2 逐項刪除清單

| 檔 | 位置 | 動作 |
|---|---|---|
| `internal/module/team/relay_half.go` | 整檔（44 行） | 刪：`halfClient`、`beginHalf`、`isIdleCard` |
| `internal/module/team/relay_begin.go` | `:38-54` | 刪 `switch req.Reason` 整段與上方兩行註解 |
| | `:55-66` | 刪三個 `req.Half` 的檢查 |
| | `:131-133` | payload 只留 `UsedPercentage`、`Window`、`Manual`、`Person`、`ReuseOp`（拿掉 `Reason`、`IdleMinutes`、`Half`、`HalfOnTimeout`） |
| | `:251-254` | 只留 `deadlineS := int64(team.SelfRelayDeadlineS)` |
| | `:280-286` | 刪半接力分支與上方註解 |
| | `:405-406` | `sameBeginPayload` 拿掉 `sp.Reason == req.Reason`、`sp.IdleMinutes == req.IdleMinutes`、`sp.Half == req.Half` |
| `internal/module/team/relay_handler.go` | `:151` | 刪 `IdleMinutes: …, IdleThreshold: …` 那一行 |
| `internal/module/team/relay_report.go` | `:61-71` | 區塊留著，註解改成現況；呼叫改成 `m.refuseResumed(w, id)` |
| | `:172-203` | `refuseResumedUnlessIdle` 改名 `refuseResumed`，拿掉「讀核准列、`sp.Reason` 是 idle 就放行」那一段（`:187-198`）：op 讀不到回 500、沒有這個 op 回 true（store 會答 404）、其餘一律回原本那個 400 `bad_transition`。`encoding/json` 的 import 跟著拿掉（只剩這裡在用） |
| | `:299-301` | 刪 `if op.Reason == team.RelayReasonHalf { c.Reason = … }` 三行 |
| `internal/module/team/unattended.go` | `:400-409` | 刪 `isIdleCard(a) && …` 分支 |
| `internal/team/wire_relay.go` | `:76-77`、`:80-81`、`:323-324` | 刪常數 `RelayIdleMinutes`、`RelayIdleThresholdPct`、`SelfRelayIdleDeadlineS`、`MinHalfModVersion` 與它們的註解 |
| | `:121-123`、`:133-137` | `SelfRelayPayload`：刪 `IdleMinutes`、`Half`、`HalfOnTimeout`；`Reason` 留著，註解改成「只有舊列有；`isFinalCard` 讀到暫停刪掉為止」；`ReuseOp` 的註解跟著改 |
| | `:187-190` | `RelayHelloResponse`：刪 `IdleMinutes`、`IdleThreshold` 與註解 |
| | `:224-226` 與 `Half` 欄位 | `RelayBeginRequest`：欄位不動，註解改成「舊 mod 會送，daemon 不讀；旗標在 CLI 收尾時拿掉」 |
| | `:55-56` | `RelayBeginReasonIdle`、`RelayReasonResumed` 留著，註解改成現況（前者只剩 CLI 與舊列；後者沒有 op 會收，daemon 一律拒絕） |
| `internal/module/team/store.go` | `:600-602` | `Close.Reason` 的註解拿掉 `half` 那半句（只改註解）。`:107` 的註解若指向已不存在的函式，順手更正 |
| `internal/core/info_handler.go` | `:69` | `relay.half.v1` 的註解改成現況：交接檔的重用（`relay_ops.mode`、`begin --reuse`、`POST`／`GET /api/relay/fresh`、`relay.fresh` 事件、roster 的 `fresh_handoff`、hello 的 `fresh_half`）；能力名不動 |

不加任何新邏輯。`resumed` 對保留下來的 op 回應不變（L8）。

## 3 留下且不得改到

- 手動 `/relay`：`relay_begin.go` 的 `case person`、`validPerson`、`beginPerson`、`replayOfBegin`、`reuse_op` 的驗證（`:229-244`，mod 每次 begin 都帶 `--reuse`，`register.js:574-582`）、`ErrReuseInvalid`、`reuseStillFreshIn`。
- lead 命令 member 接力（`relay_member.go`、`relay_claim.go`、跨主機的 `commands_relay*`）。
- `pdx kill --handoff` 與交接檔重用：`relay_fresh_half` 表、`FreshHalfOf`、`DeleteFreshHalf`、`FreshHalves`、`sweepFreshHalves`、`reusableHalf`、`freshFileOf`、`handleRelayFresh`（含 `reuseCardWaiting`，L1）、`handleRelayFreshGet`、`relay.fresh` 事件、`RelayModeHandoff`、`MinHandoffModVersion`、`RelayReasonHalf`、能力名 `relay.half.v1`。
- `hello` 的 `role`、`self_relay`、`threshold`、`min_growth`、`fresh_half`、`active_relay`、`waiting`。
- `pdx relay compacted`。
- 同名無關的不碰：`internal/wwd` 的 `IdleMinutes`（主機閒置）、`internal/terminal/relay.go`、`internal/quota`。

## 4 相容

| 情況 | 結果 | 由誰證明 |
|---|---|---|
| 舊 mod 重新 hello | 回應沒有 `idle_minutes`，舊 mod 不啟動閒置計時器（`git show 9531394ab:cmd/pdx/plugin/purdex/hooks/register.js` 的 `:273-278`、`:1597`） | §5.3 N1 |
| 舊 mod 沒有重新 hello、計時器到期，送 `begin --reason idle --idle-minutes 40`（或加 `--half`） | 409 `self_relay_off`，跟今天一樣（今天是驗證通過後才回 409；之後是不驗證直接回 409） | §5.3 N1 |
| 舊 mod 送 `report cancelled --error resumed` | 只有它手上有一張閒置的申請時才會送，而那張申請開不出來。真的送來，跟今天對非閒置 op 的回應一樣：400 `bad_transition`，op 不動 | §5.3 N3 |
| 新 mod | 不讀 `hello` 的這兩個欄位（`register.js:210-217`） | 不必測 |
| App | 沒有讀到本期拿掉的任何回應欄位。舊卡的 payload 是原樣的 JSON（`internal/team/wire.go:184` 的 `json.RawMessage`），`reason`、`idle_minutes`、`half_on_timeout` 照舊送到 App，由第 8 期處理 | 不必測 |
| 部署當下有進行中的半接力 | 不會有：部署閘門要求 `relays_active = 0`，而且兩台都沒有未結束的 `mode = half`（L7） | 部署閘門 |
| 降回 810 | 811 之後不會寫出舊版讀不懂的資料 | — |

## 5 測試

### 5.1 整檔刪

- `internal/module/team/relay_idle_test.go`（247 行，7 條，全是閒置）。
- `internal/module/team/relay_half_card_test.go`（99 行，3 條：閒置卡與半接力的先後）。其中 `TestOpEndedOtherwise_ClosesItsCardWithoutAReason` 測的「終結的 report 會關掉還開著的卡」由 `relay_report_test.go` 的 `TestRelayReport_CancelledClosesTheOpenApprovalOnce`、`TestRelayReport_TerminalReportClosesTheRowFirst` 涵蓋（刪之前先讀這兩條確認）。

### 5.2 在保留檔裡刪或改

| 檔 | 動作 |
|---|---|
| `relay_half_test.go` | 刪：`TestHalfBegin_ClaimedAtOnceNothingSpent`、`TestHalfBegin_OnlyWithReasonIdle`、`TestHalfBegin_TheSwitchRefusalsApply`、`TestIdleBegin_UnattendedSplitsOnTheModVersion`、`TestIdleCard_FiveMinutes`、`TestIdleCard_SwitchOnSplitsOnTheModVersion`、`TestHalfBegin_RefusesAReaskToken`、helper `halfBeginReq`。`TestBeginReplay_HalfAndReuseAreTheRequestsIdentity`：留 reuse 的部分，改名 `TestBeginReplay_ReuseIsTheRequestsIdentity`。其餘 14 條留著 |
| `relay_half_test.go` 的 `halfOp` | **改寫種資料的方式**（見 5.2.1） |
| `relay_fresh_surface_test.go` | 刪 `TestIdleCard_RecordsHalfOnTimeoutFromTheModProtocol`（`:386` 起） |
| `relay_retired_hostconfig_test.go` | `:62-63` 反過來：hello 不帶閒置數字（N1） |
| `pause_unanswered_test.go` | `TestFinalCard_OthersTimeOutAsToday` 拿掉「an idle ask at 95 %」那一個 case（`:159-167`）。`:207` 那一列（舊列的 `Reason: idle` 不是最後一張卡）留著，L5 |
| `member_auto_test.go` | `:34` 拿掉 `IdleMinutes`／`IdleThreshold` 的比對；`:86` 的 `team.RelayIdleMinutes+1` 改成字面值 `41` |
| `cmd/pdx/relay_test.go` | `:55` 的假回應拿掉 `IdleMinutes: 40, IdleThreshold: 40`；刪 `TestRelayCmd_HelloPrintsIdleNumbers`（`:547`）。`--reason`／`--half`／`resumed` 的 CLI 測試不動（L4） |

#### 5.2.1 `halfOp`

現在的 `halfOp` 用 `begin --half` 造一個 `mode = half`、`claimed` 的 op，`freshHalfWithFile` 再把它走到寫完。用到的測試有 `relay_half_test.go`、`relay_fresh_surface_test.go`、`tmux_origin_test.go`。`beginHalf` 刪掉後改成：

1. `f.personOpened(sid)`（手動 `/relay` 的路：一個 `claimed` 的 self op 與已核准的列）；
2. `UPDATE relay_ops SET mode = 'half' WHERE id = ?`（模擬舊 daemon 留下的列；同檔 `openIdleCardWithHalfOp` 原本就是這樣改 mode）；
3. report `writing`，回傳讀回來的 op。

**這一步排在刪程式之前，自己一個 commit**：改完在還沒刪的程式上跑一次套件，全綠，證明新的種法跟舊的等價。要是有測試依賴 `decided_by` 是「閒置寫接力檔」或 payload 的 `half: true`，那條就是閒置專屬的，照 5.2 刪。

### 5.3 新增（先紅再綠）

| # | 檔 | 內容 | 在現在的程式上 |
|---|---|---|---|
| N1 | `relay_retired_hostconfig_test.go`（真的 hostconfig 接上 team 模組） | (a) hello 的原始回應裡沒有 `idle_minutes`、`idle_threshold` 這兩個 key；`threshold`、`min_growth` 還在。(b) 沒有 person token 的 begin 帶 `reason: idle, idle_minutes: 40`，以及再加 `half: true`，都回 409 `self_relay_off` | (a) 紅；(b) 綠（前後都要過） |
| N3 | `relay_report_test.go` | `TestRelayReport_ResumedIsRefusedForEveryOp`（取代被刪的 `TestRelayReport_ResumedOnlyForIdleOps` 與 `TestRelayReport_ResumedIsOnlyACancelledReason` 裡跟保留路徑有關的斷言）：(a) 手動 `/relay` 開出的 `claimed` op 收到 `cancelled --error resumed` → 400 `bad_transition`、回應帶著 op、op 仍是 `claimed`；(b) lead 命令開出的 member op 同樣；(c) 不存在的 op → 404；(d) `failed --error resumed` → 400 | 全綠（前後都要過） |
| N2 | `relay_half_test.go`（假的開關，全開） | `TestBegin_AnOlderModsIdleAndHalfAreIgnored`：begin 帶 `reason: idle, idle_minutes: 40, half: true` → 201，op 是 `awaiting_approval`、`mode` 空、列是開著的卡、期限是 600 秒，列的原始 payload 裡沒有 `"reason"`、`"idle_minutes"`、`"half"`、`"half_on_timeout"`，`relay_fresh_half` 沒有列。第二段：無人值守開著、mod 協定 8、begin 帶 `reason: idle` → 走普通的自動核准，`mode` 空 | 紅（今天是 `claimed`、`mode = half`） |

### 5.4 前後都要過的測試（不改）

- 手動 `/relay`：`relay_person_test.go` 整檔（`:49`、`:120`、`:191`）、`cmd/pdx/relay_person_cmd_test.go`。
- lead 命令 member 接力含 `--wait`：`relay_member_test.go:104`、`relay_claim_test.go:76`、`relay_retired_hostconfig_test.go` 的兩條 `LeadRelay…`、`cmd/pdx/relay_member_progress_test.go:23`。
- `pdx kill --handoff`：`relay_handoff_test.go:163`、`:269`（`TestHandoffKill_AFreshIdleHalfIsReused`，用 `halfOnDisk` 直接種，不經 begin）、`cmd/pdx/team_cmd_test.go:769`。
- 交接檔重用與舊的 half 列：`TestWritten_ClosesAHalfAndKeepsItsFile`、`TestWritten_ClosesAHandoffToo`、`TestWritten_HalfAndHandoffSendNoCancelNotice`、`TestReuse_*` 五條、`TestFresh_*` 兩條、`TestHello_CarriesTheFreshHalf`、`TestReuseCard_ApproveRefusesWhenTheFreshHalfIsGone`、`relay_fresh_surface_test.go` 其餘、`tmux_origin_test.go`。
- 釘死的證明：`relay_retired_hostconfig_test.go`。
- 能力清單：`internal/core/info_handler_test.go:420`（本期只改註解）。

## 6 資料

不動任何表與欄位。`relay_ops.mode = 'half'` 的舊列照舊讀得出來；之後不會再有新的。

## 7 孤兒檢查

### 7.1 必須是 0

```
rg -n 'beginHalf|halfClient|isIdleCard|refuseResumedUnlessIdle|SelfRelayIdleDeadlineS|MinHalfModVersion|RelayIdleMinutes|RelayIdleThresholdPct|閒置寫接力檔|halfBeginReq|idleBeginReq|beginIdle\(' internal cmd
rg -n 'HalfOnTimeout|IdleThreshold' internal/team internal/module/team cmd/pdx
rg -n 'RelayBeginReasonIdle|RelayReasonResumed|\.IdleMinutes|\.Half\b' internal/module/team --glob '!*_test.go'
```

第三條在非測試檔只允許兩筆：`pause_unanswered.go:22`（L5）與 `relay_report.go` 讀 `RelayReasonResumed` 的那一行（L8）。

### 7.2 必須還在

`RelayModeHalf`、`RelayModeHandoff`、`RelayReasonHalf`、`reusableHalf`、`freshFileOf`、`reuseCardWaiting`、`handleRelayFresh`、`ErrReuseInvalid`、`ReleaseTokenValid`、`CreateSelfRelayCard`、`"relay.half.v1"`、`internal/push/content.go` 的 `self_relay_idle`（L6）、`cmd/pdx/relay.go` 的 `--reason`／`--idle-minutes`／`--half`（L4）。

### 7.3 SPA 與 mod

本期不動。`rg -n 'idle_minutes|idle_threshold' cmd/pdx/plugin spa/src` 的結果刪前刪後要一樣（mod 是 0；SPA 的幾筆是舊卡的顯示，第 8 期）。

## 8 Mutation

N1(a) 與 N2 先在現在的程式上紅過，就是「把舊程式放回去會被抓到」的證據，不另外做。M1、M2 針對改寫過的 `halfOp`，證明新的種法真的走到 `mode = half` 的程式；M3 針對 N3（它在刪除前後都是綠的，要靠 mutation 證明它有在驗）：

| # | 改壞的地方 | 應該變紅 |
|---|---|---|
| M1 | `relay_store_report.go:319` 的收尾條件拿掉 `RelayModeHalf` | `TestWritten_ClosesAHalfAndKeepsItsFile` |
| M2 | `relay_fresh.go:112` 的 `reusableHalf` 不認 `RelayModeHalf` | `TestReuse_ValidCarriesTheFileAndTheRowGoesAtTheClaim` |
| M3 | `refuseResumed` 一律回 true | N3 的 (a)、(b) |

一次一條、做完還原、前後 `git status --short` 都是空的；每條只跑 `pdx test go-pkg --json -- ./internal/module/team/`。

## 9 PR 層指令與規模

- `pdx test go-pkg --json -- ./internal/module/team/ ./internal/team/`
- `pdx test go-pkg --json -- ./cmd/pdx/`（改到 `relay_test.go`）
- `pdx test lint --json`（`go vet ./...` 會把整個 repo 編譯一次）
- 不跑 `-race`：沒有動到鎖或 goroutine。不跑 `go test ./...`。

一張 PR，19 檔：程式 8（刪 1、改 7）、測試 9（刪 2、改 7，多了 `relay_report_test.go`）、文件 2（本計畫、spec §6 的兩列）。程式約刪 175 行；測試約刪 640 行、加 80 行。超過 800 行，按 spec §6 以 ≤20 檔成立。實作中若發現還有檔要動而會超過 20 檔，先停下來回報 lead，不要自己擴大。

## 10 Task 切分

每個 task 一個 commit，結束時 `go-pkg`（該 task 動到的套件）與 `lint` 都要綠。

| # | 內容 |
|---|---|
| T0 | 文件：本計畫、spec §6 改第 5 期那一列並加 7b（lead 已寫好，照 commit） |
| T1 | 改寫 `halfOp`（5.2.1）。程式不動。套件全綠 |
| T2 | 加 N1、N2、N3。確認 N1(a) 與 N2 紅、N1(b) 與 N3 綠，把紅的輸出留在回報裡 |
| T3 | 照 §2 刪程式，照 §5.1、§5.2 刪與改測試。N1、N2 轉綠，§5.4 全綠，§7 三條 grep 符合 |
| T4 | §8 的 M1、M2、M3（不留 commit）；跑 §9 三條指令，回報 job id 與 tree |

## 11 codex 審閱（`task-my5lqomk-9hgnbu`，帶 spec）

八個檢查點七個無問題：刪除清單與檔數完整、舊 mod 的閒置 begin 在釘死的環境確實仍回 409、`close_reason: half` 那三行在保留路徑上不可達、`halfOp` 的新種法不會讓保留的測試失效、分期切法不會讓留下的程式讀到已刪的欄位、N2 的斷言成立、SPA／mod／CLI 沒有漏掉的讀者。一條 important（信心 0.99）：`resumed` 整段刪掉會放寬保留路徑 → 已改成 L8、N3、M3。

## 12 未核對與已知限制

- `internal/team/relay_prompts.go:30` 的註解提到 why 有 `idle`、`threshold`；交接 prompt 的範本與編輯器 spec 說要留，文字留到第 11 期一起掃。
- `relay_fresh.go`、`relay_store_report.go` 幾處註解還寫著「idle half」。行為沒有錯（舊列就是這樣來的），本期不改，以免多動檔案。
- iOS App 在另一個 repo，沒有看；它不呼叫 `relay hello`／`begin`。
- 本期之後 `CreateSelfRelayApproved` 只剩 `beginApproved`（第 7 期）一個呼叫端。
