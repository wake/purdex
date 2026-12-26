# 自動接力退場 第 4 期計畫：daemon 刪 A2、A3

日期：2026-12-27
spec：`docs/specs/2026-12-27-auto-relay-retirement-spec.md`
事實來源：`docs/research/2026-12-27-auto-relay-inventory.md`、`docs/research/2026-12-27-auto-relay-phase1-facts.md`
前置：第 1 期（#4137）已合併。正式環境的 `memberAutoOn()` 恆為 false，所以 A2、A3 的程式在正式環境早就不會動作，本期只是把它們拿掉。

| 代號 | 意思 |
|---|---|
| A2 | member 在 70% 向 lead 申請接力：申請、5 分鐘倒數、`--deny`、最後一次沒回的處理 |
| A3 | 70% 用量通知、閒置通知、閒置壓縮攔截、「已自動壓縮」通知 |
| A4 | 額度、池額度、`member_relay`、lead 命令的 `memberRelayGate`（第 7 期） |
| A5 | 暫停（第 6a／6b 期） |
| 4a／4b／4c | 本期拆成的三張 PR，依序合併 |
| L2 | D3 的建議：lead 路徑交易裡的「接受申請」留到第 7 期 |

## 0 使用者看到什麼

- **lead 與使用者**：第 1 期之後，70% 通知、閒置通知、閒置攔截通知、「已自動壓縮」通知、「申請接力」通知、「5 分鐘沒有回應，已暫停作業」、「無人值守：member … 已自動接力」都已經不會發生。本期刪掉的是不會再執行的程式，使用者看得到的變化只有三項：
  - `pdx relay <ref> --deny` 變成用法錯誤：stderr 是 `pdx relay: flag provided but not defined: -deny`，接著印出完整用法，結束碼 2（`ExitUsage`，`cmd/pdx/exitcodes.go:10`），不會送出任何請求。原本的 `--deny --wait 1m` 也是同一個錯誤與結束碼。
  - `pdx relay` 的用法行從 `[--wait <dur> | --deny]` 改成 `[--wait <dur>]`（`cmd/pdx/relay.go:41`）。
  - `pdx team` 的 TASK 欄不再出現「接力申請 (剩 N 分)」（`cmd/pdx/team_show_cmd.go:137-140`）。第 1 期之後本來就不會有開著的申請，所以實際上看不到差別。
- **舊 mod**：每一個呼叫拿到的回應都和今天一樣（§4.1）。
- **App**：沒有變化。能力清單不動，SPA 沒有引用任何被刪的欄位或路由（§7.3）。
- **另一台主機**：本機的 peer 盤點不再公告 `relay_ask` fact，收到 `relay_ask` fact 回 400 `unsupported_kind` 而且不存（§4.2）。

## 1 範圍與不做的事

### 1.1 本期做

- 4a（A3）：刪 70% 通知、閒置通知、閒置攔截的判斷與通知、「已自動壓縮」通知。`compacted` 只留下「收下、丟掉過期的交接檔、更新名冊」。hello 不再給 `idle_intercept`，也不再記錄 mod 回報的 `idle_intercept`。`team_members.notice_armed` 與 `mod_hello.idle_intercept` 停止讀寫。
- 4b（A2 主幹）：`POST /api/relay/ask` 換成固定回應。刪掉每 tick 的到期、撤回、補送通知，刪掉最後一次申請沒回的標記與暫停、無人值守代答、跨主機 `relay_ask` fact（接收端、對外公告、鏡像）。
- 4c（A2 收尾）：刪 `POST /api/team/relays/deny` 與 `pdx relay <ref> --deny`。刪 `pdx team` 的倒數與 daemon 端的 `relay_ask_until`。刪 `releaseAsk`（D4）。寄送端 `Stale` 改成一律丟 `relay_ask`（D5）。刪 store 裡只有 A2 在用的函式、`relay_asks` 的定期清理，以及 `compacted` 裡撤回申請的那一段。

### 1.2 不做（留給後面的期）

| 期 | 留下的東西 |
|---|---|
| 3（mod） | `cmd/pdx/plugin/purdex/skills/pdx-team/SKILL.md:42-44`，這三行還寫著 70% 通知、「已自動壓縮」、閒置攔截通知、申請接力與 `--deny`。`cmd/pdx/plugin/embed_test.go:774` 釘住 SKILL.md 裡「已自動壓縮（lead 未在 70% 時接力）」的字面。`register.js` 的 `ask()`、`interceptedLater` 等。本期只列出，不改 |
| 5（A1 閒置與半接力） | hello 的 `idle_minutes`／`idle_threshold`（`relay_handler.go:150-154`）、`relay.half.v1`、`begin --half/--reuse`。`relay_fresh_half` 是 `--handoff` 共用的，留著 |
| 6a／6b（A5 暫停） | `pause_release.go` 的 `releaseCard`（含 `afterAskDeny` 測試接縫，`pause_release.go:121`）、`endUnansweredPauseIn`（`pause_unanswered_store.go:120`）、`team.pause.v1`。另外是第 1 期開機清理那一步（`boot.go:105-141` 的 `retireAutoRelay`：`CloseAllRelayAsks`、`resumePauses`）與它用到的 `askMu`、`askAnswered`、`closeAsksIn`、`CloseAllRelayAsks` |
| 7（A4） | `memberRelayGate`；lead 路徑交易裡的「接受申請」（`relay_member_store.go:95-121`、`commands_relay_store.go:83-87`、`relay_member.go:214` 的 `askAnswered()`、`store.go:105-106` 的 `afterAskAccept`，即 D3 的 L2）；`relay.unanswered.v1` 能力名（D6） |
| 10（CLI 收尾） | `pdx relay ask`（`cmd/pdx/relay.go:422-462`）與 daemon 的 `POST /api/relay/ask` 固定回應；`pdx relay hello --idle-intercept`、`compacted --intercepted/--period` 這些已無作用的旗標；`device_scope.go` 的兩條；D7 列出的 `internal/team` 型別與常數 |
| 11（形狀與文字） | `compaction.go:62-93` 的 `Managed`／`memberAuto` 判斷簡化（`memberAutoOn` 因此留著）；語系檔掃描；專案文件；`relay_moved.go:107-113` 裡提到 `relay_ask` 的註解 |
| 8、9（App） | SPA 的核准卡、額度與暫停畫面（含「申請接力」字樣的卡片標題、`PauseReleaseButton`），本期不碰 SPA |

## 2 逐項刪除清單

判定欄：「刪」是刪掉，「改」是保留但改內容，「留」是明確不動。行號以起草時的基底（main `23feaf5c4` 加第 3 期計畫的兩個 commit）為準；之後合併的 #4141、#4146 只改 SPA，不影響這裡的 Go 行號。

### 2.1 4a：A3

程式（`internal/module/team/`，9 檔）：

| 檔:行 | 名稱 | 判定 | 呼叫端怎麼改／理由 |
|---|---|---|---|
| `notice_idle.go`（整檔 337 行） | `UsageIdleNoticeFmt`、`envInt`、`noticeIdleMinutes/Threshold`、`idlePeriod`、`noticeIdle`、`idleNotice`、`idleStart`、`endIdlePeriod`、`claim/releaseIdleTold`、`idleToldIs`、`markIdleCompacted`、`pruneIdle`、`interceptedIdle`、`interceptToldRec`、`interceptClaim`、`claim/restoreIntercept` | 刪 | 外部呼叫端只有 `compacted.go:50,89`、`sweeper.go:83`、`module.go:551`，都在同一張 PR 一起改 |
| `notice_usage.go:24` | `UsageNoticeFmt` | 刪 | 只有測試在用 |
| `notice_usage.go:32` | `agentIdle` | 刪 | 只有 `notice_idle.go` 在用。`agentRunning`、`agentWaiting`（`:33-34`）留著給 `relay_timeouts.go` 用 |
| `notice_usage.go:37-69` | `noticeThreshold`、`ArmNotice`、`DisarmNotice`、`DisarmNoticeForce` | 刪 | 呼叫端是 `module.go:550`、`compacted.go:94` 與通知本身。`notice_armed` 從此沒人寫 |
| `notice_usage.go:70-152` | `noticeUsage`、`usageNotice`、`rearm`、`sendUsageNotice` | 刪 | 呼叫端是 `sweeper.go:82` |
| `notice_usage.go:218-237` | `asksForItself`、`askOpen`、`relayOpen`（`*Module` 方法） | 刪 | 只有兩個通知檔在用。`team_handler.go:250` 的 `relayOpen` 是同名的區域閉包，與這裡無關，不要動 |
| `notice_usage.go:27-29, 153-216` | `AgentStatusReader`、`memberNoticeName`、`noticeToLead` | 留 | `module.go:134,546`、`kill --handoff`、`relay_timeouts`、`relay_moved`、`lead_notice`、`pause_release` 都在用 |
| `compacted.go:11-24` | 檔頭說明、`CompactedNoticeFmt`、`CompactedIdleNoticeFmt` | 刪／改 | 檔頭改成一句：「收下壓縮回報，丟掉過期的交接檔」。`fmt` import 跟著拿掉 |
| `compacted.go:40-57` | 攔截分支 | 改 | `manual` 還是 400；其餘一律 200 `{noticed:false, route:"silent"}`。不再讀開關，也不呼叫 `interceptedIdle` |
| `compacted.go:89-111` | `markIdleCompacted`、`DisarmNoticeForce`、通知與 `memberAutoOn` 判斷 | 刪 | `askAnswered()`（`:88`）之後直接回 200 `{}`。`:67-88`（讀 member、撤回申請）留到 4c |
| `relay_handler.go:23-24, 134` | `helloInfo.IdleIntercept`，以及寫入它的那一段 | 刪 | hello 不再記錄 mod 回報的 `idle_intercept` |
| `relay_handler.go:155-157` | `if m.memberAutoOn() { resp.IdleIntercept = … }` | 刪 | hello 不再給 `idle_intercept`。正式環境本來就因 `memberAutoOn()` 為 false 而不給 |
| `relay_member.go:44-56` | `modInterceptAcked` | 刪 | 唯一呼叫端是 `notice_idle.go:72`。`strconv` 在 `:40` 還有用 |
| `mod_hello_store.go:22-25, 37, 46` | `idle_intercept` 欄的寫入與讀取 | 改 | INSERT／UPSERT 與 SELECT 都拿掉這一欄。欄位本身與 `store.go:362` 的 `ensureColumn` 留著 |
| `module.go:132-143` | `noticeAt`、`idleMinutes`、`idleThreshold`、`idleMu`、`memberIdle`、`interceptTold`、`idleGenSeq` | 刪 | `status AgentStatusReader` 留著，註解改成只講 status。`sync` 還有其他鎖在用 |
| `module.go:550-551` | 初始化 `noticeAt`、`idle*` | 刪 | |
| `sweeper.go:82-83` | `m.noticeUsage()`、`m.noticeIdle()` | 刪 | `sweeper.go:66` 的 `pruneAskFlags` 是 hook ask，與這裡無關 |
| `relay_store_report.go:123` | UPDATE 裡的 `notice_armed = 1,` 片段 | 改 | 只拿掉這個片段，其餘 SQL 不動 |

測試（10 檔）：

| 檔 | 判定 | 說明 |
|---|---|---|
| `notice_idle_test.go`（377） | 刪 | 先把 `advance`（`:37`）搬走，它有 7 個保留檔在用 |
| `notice_usage_test.go`（191） | 刪 | 先把 `noticeFixture`（`:16-24`）搬走，保留的 `lead_notice_test.go` 在用 |
| `relay_intercept_test.go`（409） | 刪 | 整檔都是 A3 |
| `relay_ask_oldnotice_test.go`（120） | 刪 | 測的是 70% 通知與申請的互動 |
| `member_auto_gates_test.go`（169） | 刪 | 其中 5 條 A2 開關測試提前一張 PR 消失（D8） |
| `compacted_test.go` | 改 | 重寫。留 `compacted` helper（`:16-26`），因為 `relay_half_test.go:366-367` 與 `relay_fresh_surface_test.go:299` 在用 |
| `member_auto_test.go` | 改 | 刪 A3 測試（`:23-56` 重寫，`:66-85`、`:87-120`、`:165-230` 刪），A2 測試留到 4b |
| `relay_ask_sweep_test.go` | 改 | 刪 `TestRelayAsk_AutoCompactionWithdrawsAndSendsOnlyTheCompactionNotice`（`:222-243`），把 `forgetSent`（`:29-33`）搬走 |
| `relay_ask_handler_test.go` | 改 | 把 `livenessTick`（`:43-49`）搬走 |
| `handler_test.go` | 改 | 原樣收下 `noticeFixture`、`advance`、`livenessTick`、`forgetSent` |

### 2.2 4b：A2 主幹

程式（8 檔）：

| 檔:行 | 名稱 | 判定 | 呼叫端怎麼改／理由 |
|---|---|---|---|
| `relay_ask.go:17-109` | `handleRelayAsk` | 改 | 換成固定回應，形狀見 §2.4 |
| `relay_ask.go:111-115` | `writeMemberAutoOff` | 留 | 固定回應要用 |
| `relay_ask.go:117-243` | `notifyAskAsync`、`sendAskNotice`、`settleAsks`、`acceptOpenAsksOnTick`、`retryAskNotices` | 刪 | 呼叫端是 `sweeper.go:84` 與 `facts_handler.go:116`，同一張 PR 一起改。`errors`、`fmt` import 跟著拿掉 |
| `relay_ask_unattended.go`（整檔 108） | `listOpenAsks`、`acceptAskUnattended`、`acceptOpenAsksUnattended` | 刪 | 呼叫端是 `unattended.go:420` 與舊的 `relay_ask.go` |
| `unattended.go:420` | `approved += m.acceptOpenAsksUnattended()` | 刪 | 無人值守開關本身不動 |
| `sweeper.go:84` | `m.settleAsks()` | 刪 | |
| `facts_relay_ask.go`（整檔 131） | `maxMirrorWindowS`、`relayAskSuperseded`、`applyRelayAskIn`、`bodyHasState`、`remoteAskMember`、`remoteAskNoticeText` | 刪 | 呼叫端是 `facts_recv_store.go:119`、`facts_handler.go:114`、`relay_ask.go:164,170`、`relay_ask_unattended.go:42`，都在本張 PR 一起刪 |
| `facts_handler.go:114-118` | 套用 `relay_ask` 後通知 lead | 刪 | |
| `facts_handler.go:133` | `factKindApplied` 裡的 `team.FactRelayAsk` | 刪 | 必須與 `team_caps.go:24` 在同一個 commit |
| `facts_handler.go:153, 175-181` | `validateFact` 裡 `relay_ask` 的 mk 必填與欄位檢查 | 刪 | 種類檢查（`:77-80`）在前面，這兩段已經走不到。`:147` 的 `f.AskID` 長度檢查是線上型別的欄位，留著無妨 |
| `facts_recv_store.go:118-119` | `case FactRelayAsk` | 刪 | 不能只留這一邊：`factKindApplied` 收下而 switch 沒有對應時，會走 `default` 回 `ErrCommandUnsupported`，變成 500 |
| `internal/module/peers/team_caps.go:21-25` | `teamFactKinds` 裡的 `team.FactRelayAsk`與註解 | 改 | 與 `factKindApplied` 同一個 commit |

測試（11 檔）：

| 檔 | 判定 | 說明 |
|---|---|---|
| `relay_ask_handler_test.go`（約 267） | 刪 | 把 `postAsk`（`:17`）搬到 `member_auto_test.go` |
| `relay_ask_sweep_test.go`（約 216） | 刪 | `askedFixture` 透過路由開申請 |
| `relay_ask_unanswered_test.go`（312） | 刪 | 先把 `TestRelayAsks_UnansweredAtColumnOnAnOldTable`（`:171-185`）搬到 `boot_retired_test.go`，並把 `GetRelayAsk` 改成直接下 SQL 讀。這是保留中的遷移（`store.go:230`）的測試。**再把 `TestFinalAsk_EveryWayOutResumesTheMember` 的「the lead accepts」那一個 case（`:113-155`）改寫後搬到 `relay_ask_accept_test.go`**（§5.4-6）：它是 L2 留下的 `leaveAskAcceptedIn`（`relay_member_store.go:100-115`）唯一的回歸測試（codex plan review） |
| `relay_ask_accept_test.go` | 改 | 收下上面那條改寫後的測試（用 SQL 種資料）。這個檔在 4c 還會再改一次 helper |
| `relay_ask_unattended_test.go`（126） | 刪 | |
| `relay_ask_remote_review_test.go`（137） | 刪 | |
| `relay_ask_remote_test.go` | 改 | 只留兩條佇列測試並改寫：不再走 `postAsk`，改成直接用 `writeFactIn` 寫一筆 `relay_ask` fact（§5.4-4）。`remoteAskFixture`、`askFactsOf` 視需要留，其餘刪 |
| `member_auto_test.go` | 改 | 刪 A2 測試（`:122-163`、`:232-276`），加上固定回應的相容測試（§5.4-1），收下 `postAsk` |
| `notice_crosshost_test.go` | 改 | 刪 `TestRelayAskFact_TheLeadIsToldBySelfNotice…`（`:79-91`）與 `TestRelayAskFact_UnattendedAccept…`（`:114-132`），其餘留 |
| `boot_retired_test.go` | 改 | `retiredResidue` 不再用 `postAsk` 與 `MarkFinalAsksUnanswered`，改成：用 SQL INSERT 兩筆開著的申請，其中一筆 `unanswered_at>0`；用 `f.m.store.AddPause` 種一筆 `relay_unanswered` 暫停。四條測試的斷言不變 |
| `internal/module/peers/team_caps_test.go:30-31` | 改 | `wantFactKinds` 拿掉 `"relay_ask"`，註解跟著改 |
| `facts_handler_test.go` | 改 | 新增 `relay_ask` 的接收測試（§5.4-3） |

### 2.3 4c：A2 收尾

程式（13 檔）：

| 檔:行 | 名稱 | 判定 | 呼叫端怎麼改／理由 |
|---|---|---|---|
| `relay_ask_deny.go`（整檔 63） | `handleRelayDeny` | 刪 | 路由 `module.go:635` 同一個 commit 刪 |
| `module.go:635` | `POST /api/team/relays/deny` | 刪 | 舊 CLI 打過來會得到 404（§4.4） |
| `module.go:196-198, 664` | `askMu` 與 ask 路由的註解 | 改 | `askMu` 只剩 `boot.go` 在用，註解照實寫。ask 路由的註解寫「固定回應，第 10 期拿掉」 |
| `relay_ask_remote.go`（整檔 175） | `ErrAskLeadChanged`、`remoteAskCapsTimeout`、`askRemote`、`RelayAskForRequest`、`CreateRemoteRelayAsk` | 刪 | 4b 之後已沒有呼叫端 |
| `relay_ask_unanswered.go:11-104, 110-135, 145-156` | `unansweredAsk` 型別、`MarkFinalAsksUnanswered`、`markFinalAsks`、`markFinalAsksNoticeFor` | 刪 | 4b 之後已沒有呼叫端。`fmt`、`strings` import 跟著拿掉 |
| `relay_ask_unanswered.go:106-108, 140-143` | `leaveAskAcceptedIn`、`askAnswered` | 留 | `relay_member_store.go:113`（L2）、`boot.go:116`、`relay_member.go:214` 在用 |
| `relay_ask_store.go:35-163` | `ErrAskNotMember/Remote/RelayOpen`、`RelayAsk`、`relayAskCols`、`scanRelayAsk`、`GetRelayAsk`、`CreateRelayAsk`、`ExpireRelayAsks`、`inactiveMemberCond` | 刪 | 留下的程式都不再用 |
| `relay_ask_store.go:197-216, 235-395` | `WithdrawAsksOfInactiveMembers`、`WithdrawRelayAsk`、`OpenAskOf`、`MarkAskNotified`、`ListUnnotifiedAsks`、`OpenAskDeadlines`、`PruneRelayAsks`、`DenyRelayAsk`、`ReleaseDeniedAsk` | 刪 | `OpenAskOf` 與 `ReleaseDeniedAsk` 要看 D4，其餘的呼叫端都在本期刪掉 |
| `relay_ask_store.go:16-32, 165-196, 217-233` | `relayAskSchema`、`closeAsksIn`、`CloseAllRelayAsks` | 留 | 建表與第 1 期的開機清理要用 |
| `pause_release.go:73-77, 81-114` | `releaseOne` 裡讀申請的分支、`releaseAsk` | 刪（D4） | `releaseOne` 改成「有沒回的卡就 `releaseCard`，否則 `resumeOne`」。`:61-64` 的註解跟著改，`fmt` import 拿掉（只有 `:104` 在用）。`releaseCard`（`:116-150`）不動 |
| `facts_outbox.go:83-103` | `factOutbox.Stale` | 改（D5） | 改成對 `relay_ask` 一律回 true，不再讀 `relay_asks`。沒用到的 import 跟著拿掉 |
| `retention.go:53-62, 69, 79` | `relayAskRetention`、`pruneRelayAsks` 與兩處呼叫 | 刪 | 舊的已關閉申請會留在表裡（§6） |
| `team_handler.go:65-68, 71` | `OpenAskDeadlines` 與 `mv.RelayAskUntil = …` | 刪 | 留意 `:65` 宣告的 `err` 後面還有沒有人用。`Member.RelayAskUntil` 線上欄位留著（D7） |
| `compacted.go:67-88` | 讀 member、在 `askMu` 下 `WithdrawRelayAsk`、`askAnswered` | 刪 | 拿掉後 `compacted` 不再讀 store，store 出錯時原本的 500 也沒了（§4.1）。最終形狀：檢查欄位 → 攔截分支 → `DeleteFreshHalf`（`:59-61`）→ `rosterChanged`（`:62`）→ 200 `{}` |
| `cmd/pdx/relay_member_cmd.go:48, 59-61, 67-69, 92-106` | `--deny` 旗標、它與 `--wait` 的互斥檢查、分派、`runRelayDeny` | 刪 | 拿掉後 `--deny` 由 `relayFlags`（`relay.go:86-94`）擋下，回結束碼 2。`:40-44` 的註解若提到 deny 也一起改 |
| `cmd/pdx/relay.go:41, 71` | 用法行、退出碼 13 對照表裡的 `team.ErrNoOpenAsk` | 改／刪 | `pdx relay ask`（`:422-462`）與 `ErrNotMember` 留到第 10 期 |
| `cmd/pdx/team_show_cmd.go:137-140` | 「接力申請 (剩 N 分)」 | 刪 | `time`（`:22`）、`strings`、`taskNow`（`task_view.go:21`）都還有別處在用 |

測試（6 檔）：

| 檔 | 判定 | 說明 |
|---|---|---|
| `relay_ask_deny_test.go`（74） | 刪 | |
| `relay_ask_store_test.go`（221） | 刪 | `closeAsksIn` 之後只由 `boot_retired_test.go` 覆蓋 |
| `relay_ask_view_test.go`（40） | 刪 | |
| `relay_ask_accept_test.go` | 改 | 測的是 L2 留下的 lead 路徑接受申請，測試留著。`openAsk`（`:15-23`）改成 SQL INSERT（比照 `commands_relay_test.go:152`），`ask`（`:25-32`）改成 SQL SELECT 讀進測試自己的小 struct，要有 `State`、`OpID`、`ClosedAt` 三欄（`TestRelayCreate_AcceptsTheOpenAsk` 在 `:42` 斷言 `ClosedAt != 0`，這個斷言不能刪；codex plan review） |
| `cmd/pdx/relay_member_cmd_test.go` | 改 | 刪 `TestRelayCmd_DenyDeclinesTheAsk`（`:352-372`），以及假 daemon 的 `deny` 欄位與路由分支（`:24, 39-45`）。新增未知旗標測試（§5.4-5） |
| `cmd/pdx/relay_ask_cmd_test.go` | 改 | `TestTeamCmd_TaskColumnShowsAnOpenRelayAsk`（`:107-128`）改寫成「舊 daemon 還送 `relay_ask_until` 時，TASK 欄照樣不顯示」。`ask` 子指令的五條測試留到第 10 期 |

### 2.4 固定回應的 ask（4b，放在 `internal/module/team/relay_ask.go`）

`relay_ask.go` 只留 `handleRelayAsk` 與 `writeMemberAutoOff`，約 40 行。路由 `module.go:664` 不動。順序如下，每一步都沿用今天的程式與訊息，不寫新的文字：

1. daemon 正在停止：503 `not_ready`（今天的 `:19-22`）。
2. body 解不開：交給 `decodeBody`（`:23-26`）。`request_id` 不是 UUIDv4 或欄位不合法：400（`:27-34`）。
3. `ActiveRemoteMemberBySession`：讀取失敗回 500；是遠端 member 就回 `writeMemberAutoOff`，即 409 `relay_unsupported`，不讀對方能力、不寫 fact。
4. `ActiveMemberInLiveTeam`：讀取失敗回 500；是本機 member 就回 409 `relay_unsupported`；其他 session（含 lead）回 409 `not_member`，訊息沿用 `:86` 的「the session is not an active member of a live team」。
5. 不拿 `createMu`。今天拿它，是為了讓 `memberAutoOn` 的讀取與 adopt 依序發生；現在沒有任何寫入，不需要排序（D2）。

`writeMemberAutoOff` 的文字留著，因為舊 mod 只看錯誤碼，`member_auto_test.go:126` 也檢查 detail 含 "member"。

## 3 留下且不得改到

| 檔:行 | 東西 | 為什麼 |
|---|---|---|
| `relay_member.go`（`:44-56` 以外） | lead 的 `pdx relay <ref>`、`handleRelayCreate`、`memberRelayGate`、`:214` 的 `askAnswered()` | lead 路徑；A4 在第 7 期 |
| `relay_member_store.go:95-121`、`commands_relay_store.go:83-87`、`store.go:105-106` | 交易裡接受開著的申請、`afterAskAccept` | L2（D3）。第 4 期之後找不到開著的申請，等於不做事 |
| `store.go:107-108`、`pause_release.go:116-150` | `afterAskDeny` 接縫、`releaseCard` | `releaseCard`（`:121`）與 `pause_release_unanswered_test.go:135` 在用，屬 A5 |
| `pause_unanswered_store.go:120`、`pause_unanswered.go` | `endUnansweredPauseIn`、卡片的沒回暫停、`RelayLastAskPct` | `closeAsksIn`、`leaveAskAcceptedIn`、卡片路徑都在用 |
| `boot.go:105-141`、`module.go:209-211` | `retireAutoRelay`、`bootSkip` | 第 1 期的開機清理，到 6a 才拿掉 |
| `relay_handler.go:57-80`、`compaction.go:62-93` | `memberAutoOn`、`memberAutoLog` | 壓縮檢視還在用（`compaction.go:71`），第 11 期才簡化 |
| `compacted.go:59-62` | `DeleteFreshHalf`、`rosterChanged` | spec §4.1：丟掉過期的交接檔那一段要留 |
| `relay_handler.go`（hello 其餘部分） | `role`、`self_relay`、`threshold`、`min_growth`、`idle_minutes`、`idle_threshold`、`active_relay`、`fresh_half`、`waiting` | hello 欄位不動，閒置數字到第 5 期才拿掉 |
| `unattended.go`（`:420` 以外） | 無人值守開關、卡片代核准 | |
| 手動 `/relay` 的 person token 路徑、`kill --handoff`、`relay_half*.go`、`relay_fresh*` | | 留下來的三條路 |
| `notice_usage.go:27-34, 153-216`、`relay_timeouts.go` | `AgentStatusReader`、`agentRunning/Waiting`、`memberNoticeName`、`noticeToLead` | 其他通知在用 |
| `relay_moved.go:107-113`、`outbox_pump.go:257-310`、`facts_store.go:94` | `dropIfUnannounced`、佇列的 `attempt`、`writeFactIn` | 通用的佇列機制。`dropIfUnannounced` 仍包含 `relay_ask`，作為第二道保險 |
| `relay_ask_store.go:16-32`、`store.go:225, 230, 286, 362`、`migrate.go:317` | `relay_asks` 建表、`unanswered_at`、`notice_armed`、`mod_hello.idle_intercept` 的遷移 | 資料表與欄位留著，不遷移（§6） |
| `internal/core/info_handler.go:68`、`info_handler_test.go:420` | 能力清單 | 本期不動（D6） |
| `internal/team/*.go` | 線上型別與常數 | D7 |
| `cmd/pdx/relay.go:422-462`、`relay_member_cmd.go:108`、`team_show_cmd.go` 的 `quotaLine` | `pdx relay ask`、`awaitingApprovalLine`（結束碼 11）、額度欄 | 第 10 期／A4 |
| 同名但無關 | `internal/module/team/ask_*.go` 與 `store_ask_test.go`（hook 的 AskUserQuestion）、`sweeper.go:66` 的 `pruneAskFlags`、`team.ask_chat.v1`、`team_handler.go:250` 的 `relayOpen` 閉包、`internal/terminal/relay.go`、`internal/quota`、`spa/src/lib/quota`、`HandoffConfirmDialog` | spec §7 |

**A2 與 A5 的分界。** 原則是：只刪「只有 A2／A3 在用」的函式與它的呼叫行；還有其他呼叫端的暫停程式留到第 6 期。照這個原則逐一處理失去呼叫端的暫停程式：

- `MarkFinalAsksUnanswered` 會建 member 的 `relay_unanswered` 暫停，屬 A2「最後一次沒回」：4b 拿掉它的呼叫端，4c 刪掉它。
- `releaseAsk` 是一個人解除被「申請沒回」暫停的 member，屬 A2；它的呼叫端 `releaseOne` 屬 A5：4c 刪掉 `releaseAsk` 與 `releaseOne` 裡的那一行分支（D4）。
- `endUnansweredPauseIn`、`kickPauseOutbox`、`resumePauses`、`afterAskDeny` 都還有 A5 的呼叫端：留著。
- `askAnswered`（名冊加暫停寄件箱）在 4c 之後只剩 `boot.go:116` 與 `relay_member.go:214` 兩個呼叫端：留著，分別在 6a 與第 7 期處理。

## 4 相容

### 4.1 舊 mod 配新 daemon（逐列對照 spec §4.1）

| 舊 mod 的呼叫 | 第 1 期之後（今天） | 第 4 期之後 | 釘住的測試 |
|---|---|---|---|
| `pdx relay hello` | 200；`self_relay` 是 `off`；給閒置分鐘數與門檻；因 `memberAutoOn()` 為 false 而沒有 `idle_intercept` | 一樣。就算有人把 `member_auto` 打開，也不給 `idle_intercept`。mod 送來的 `idle_intercept` 收下但不存 | `member_auto_test.go` 重寫的 hello 測試（§5.4-2）、`relay_retired_hostconfig_test.go:59`（不改） |
| `pdx relay begin`（沒有 token） | 409 `self_relay_off` | 一樣，本期不碰 | 第 1 期的測試 |
| `pdx relay ask`，本機 member | 409 `relay_unsupported` | 一樣 | §5.4-1 |
| `pdx relay ask`，遠端 member | 409 `relay_unsupported`，不讀能力 | 一樣 | §5.4-1 |
| `pdx relay ask`，不是 member（含 lead） | 409 `not_member` | 一樣 | §5.4-1 |
| `pdx relay ask`，壞 request／停止中／store 出錯 | 400／503／500 | 一樣 | §5.4-1（壞 request_id） |
| `pdx relay ask`，非 member 重送一個第 1 期之前就存在的申請 id | 200 `replay`（只在這個 id 存在時） | 409 `not_member` | 不測。舊 mod 每次都產生新 id，這個情況實際上不會出現 |
| `pdx relay self` | 固定 off | 一樣，本期不碰 | 第 1 期的測試 |
| `pdx relay compacted`（auto／idle／manual） | 200；丟掉過期的交接檔；對 member 撤回申請（第 1 期起沒有申請）、停止閒置計算、撤銷 70% 通知的 armed 狀態；不通知 | 200 `{}`；丟掉過期的交接檔；更新名冊；不讀 store | `compacted_test.go`（§5.4-2）、`relay_half_test.go:366-367`、`relay_fresh_surface_test.go:299` |
| `pdx relay compacted`，store 出錯 | 500（讀 member 失敗或撤回失敗） | 200（不再讀 store） | 不測，屬於刪除 |
| `pdx relay compacted --intercepted` | `manual` 回 400；其餘回 200 `route:"silent"`（因 `memberAutoOn` 為 false） | 一樣，而且不再讀開關 | §5.4-2 |

舊 mod 收到 `route:"silent"` 會放掉 member 角色並重新 hello（`register.js:1719-1722`），之後 hello 不再給 `idle_intercept`，舊 mod 就不會再攔截。

### 4.2 跨主機 `relay_ask` fact（兩個方向）

會碰到 `relay_ask` 的地方共有六處。spec 只點名了前兩處：

1. 接收端認得的種類：`factKindApplied`（`facts_handler.go:133`）。
2. 對外公告的種類：`teamFactKinds`（`team_caps.go:24`）。
3. 接收端套用時的 switch：`facts_recv_store.go:118-119`。只拿掉第 1 處而留著這裡，不會出事（走不到）；反過來留著第 1 處而拿掉這裡，會回 500。
4. 寄送端的過期判斷：`Stale`（`facts_outbox.go:83-103`）。它在種類檢查之前執行，判定過期就直接丟、不送（`outbox_pump.go:258-275`）。
5. 寄送端「對方沒公告就丟」的清單：`dropIfUnannounced`（`relay_moved.go:113`）。不在清單裡的種類會退避並繼續卡在該主機的佇列頭（`outbox_pump.go:290-294`）。
6. 寄送端的重試：對方回 400 `unsupported_kind` 時，清掉能力快取並退避（`outbox_pump.go:296-306`）。`pumpBackoff` 從 30 秒開始加倍，上限 10 分鐘，沒有次數上限。

`team_facts` 沒有針對 `relay_ask` 的清理，被丟的 fact 狀態是 `dropped`。

第 1 處與第 2 處只要差一處，對方主機就會「公告有、送過去被拒、清快取、再讀到公告有」地無限退避，並擋住同一台主機後面的 `ended`。所以這兩處放在同一個 commit（4b-T3），`team_caps_test.go:31` 與新的接收測試一起釘住。

| 情況 | 會發生什麼 |
|---|---|
| 對方是舊的 member 主機，本機是新的 lead 主機（4b 之後） | 對方如果是第 1 期以後的版本，它的 member 一申請就在本地回 409（`relay_ask.go:41-43`），不會寫 fact。對方如果早於第 1 期，`askRemote` 讀本機能力，看不到 `relay_ask` 就在寫入前拒絕（`relay_ask_remote.go:59-62`）。對方的能力快取若還是舊的：fact 送過來，本機回 400 `unsupported_kind` 而且不存（`facts_handler.go:77-80`）；對方清掉快取並退避一次，下次讀到新能力，靠 `dropIfUnannounced` 丟掉。後面的 `ended` 最多晚一個退避（第一次 30 秒）。對方的申請 5 分鐘後關閉，`Stale` 也會丟掉它 |
| 對方是舊的 lead 主機（還公告 `relay_ask`），本機是新的 member 主機 | 本機不再產生 `relay_ask` fact（固定回應，不呼叫 `askRemote`）。升級前留在佇列裡的：4b 時 `Stale` 讀 `relay_asks`，開機清理已經把申請全部關閉（或那一列不存在），所以直接丟、不送；4c 起 `Stale` 一律丟，不讀表。不會送到對方，也不會擋住 `ended`。對方手上的舊鏡像在它自己的 5 分鐘視窗內到期 |
| 兩邊都是新的 | 不會產生任何 `relay_ask` fact。萬一收到，回 400 且不存 |
| 一台在 4a、另一台在 4b 或 4c | 4a 沒有改 A2，跨主機行為與第 1 期相同；上面兩列照樣成立 |

### 4.3 拆張之間的狀態

4a、4b、4c 各自上線都安全：每一張刪的都是正式環境已經不會執行的程式；路由、hello、能力清單的回應在三張之間都一樣。唯一的行為差異是 4c 拿掉 deny 路由與 `--deny` 旗標，CLI 與 daemon 的這兩處在同一張 PR 一起改。

### 4.4 CLI 與 daemon 升級空窗

- 新 CLI 配還沒重啟的舊 daemon：`pdx team` 忽略舊 daemon 送的 `relay_ask_until`。`--deny` 在 CLI 端就被擋下，結束碼 2，不送請求。
- 舊 CLI 配新 daemon（實際上很少見，同一台機器的 CLI 與 daemon 是同一個執行檔）：`--deny` 打到 `POST /api/team/relays/deny`，因為路由已刪而得到 404。CLI 實際印出的錯誤與結束碼沒有核對，預期是 1。

### 4.5 App

能力清單不變，`internal/core/info_handler_test.go:420` 不改。`GET /api/team` 的 `Member.relay_ask_until` 不再出現；它是 `omitempty`，而 SPA 沒有任何地方讀它（`spa/src` 搜尋結果為 0）。

### 4.6 降回舊版

資料表與欄位都沒有動，舊版照樣能啟動。舊版讀到的 `notice_armed` 與 `mod_hello.idle_intercept` 可能是舊值；第 1 期之後的舊版因為 `memberAutoOn()` 為 false，不會因此發出通知。舊版的開機清理會再關一次申請。

## 5 測試

### 5.1 整檔刪

- 4a：`notice_idle_test.go`（377）、`notice_usage_test.go`（191）、`relay_intercept_test.go`（409）、`relay_ask_oldnotice_test.go`（120）、`member_auto_gates_test.go`（169）。
- 4b：`relay_ask_handler_test.go`、`relay_ask_sweep_test.go`、`relay_ask_unanswered_test.go`、`relay_ask_unattended_test.go`、`relay_ask_remote_review_test.go`。
- 4c：`relay_ask_deny_test.go`、`relay_ask_store_test.go`、`relay_ask_view_test.go`。

### 5.2 在保留檔裡刪掉的測試函式

- `member_auto_test.go`：
  - 4a 刪 `TestMemberAuto_InterceptedIsSilentWhileOff`、`…_CompactedKeepsTheBookkeepingAndTellsNobodyWhileOff`、`…_UsageNoticeStillArmsAndSendsAfterOffToOn`、`…_UsageNoticeArmsWhileOff`、`…_IdleNoticeSkippedWhileOffAndSentOnceAfterOn`。
  - 4b 刪 `…_AskIsRefusedForAMemberWhileOff`、`…_RemoteMemberAskIsRefusedBeforeTheForward`、`…_OpenAskIsNotRetriedOrAcceptedWhileOff`、`…_FinalAskIsNotMarkedWhileOff`，前兩條由 §5.4-1 取代。
- `compacted_test.go`（4a）：原有 10 條全部換掉。
- `relay_ask_sweep_test.go`（4a）：`TestRelayAsk_AutoCompactionWithdrawsAndSendsOnlyTheCompactionNotice`。
- `notice_crosshost_test.go`（4b）：兩條 `TestRelayAskFact_*`。
- `relay_ask_remote_test.go`（4b）：除了兩條 `TestRemoteAskPump_*` 以外全部刪。
- `cmd/pdx/relay_member_cmd_test.go`（4c）：`TestRelayCmd_DenyDeclinesTheAsk`。

### 5.3 改寫

- `handler_test.go`（4a）：收下搬來的四個 helper，內容不變。
- `member_auto_test.go`：留 `memberAuto` helper、`TestMemberAuto_MemberAutoOnIsTrueWithNoReader`、`TestMemberAuto_LeadCanStillRelayAMember`。原本的 hello 測試裡「開關讀不到時只記一次 log」那段，改成直接呼叫 `f.m.memberAutoOn()` 三次，因為 hello 不再讀開關。
- `boot_retired_test.go`（4b）：改用 SQL 種資料，並收下搬來的舊表遷移測試（§2.2）。
- `relay_ask_remote_test.go`（4b）：佇列測試改成直接寫 fact。
- `relay_ask_accept_test.go`（4c）：helper 改用 SQL。
- `cmd/pdx/relay_ask_cmd_test.go`（4c）：TASK 欄改成測「不顯示」。

### 5.4 新增

1. **ask 的固定回應**（4b，`member_auto_test.go`）：在 `fakeAllOn`（開關全開）與無人值守開啟的 fixture 下（`gateFixture`，`rq2b_test.go:13`）：
   - 本機 member 得到 409 `relay_unsupported`；
   - 遠端 member 得到 409 `relay_unsupported`，fixture 是 `factsFixture`（`facts_outbox_test.go:19`）加 `seedRemote`（`remote_members_test.go:21`），斷言 `fc.capsAsked()==0`；
   - `sid-nobody` 與 lead `sid-1` 得到 409 `not_member`；
   - 壞的 `request_id` 得到 400；
   - 整個過程中 `relay_asks`、`team_facts` 都沒有新列，`relay_ops` 沒有新 op，沒有送出任何訊息。

   第二條：用 SQL 種一筆開著的舊申請，跑一次 `livenessTick`，沒有訊息、沒有 op。這條是 4b-T2 的紅燈測試。
2. **hello 與 compacted**（4a）：
   - hello（`member_auto_test.go`）：在 `fakeAllOn` 下，member 的 hello 回應沒有 `idle_intercept`，body 也不含這個字；`threshold`、`min_growth`、`idle_minutes`、`idle_threshold` 都還在且與常數相等。
   - compacted 收下（`compacted_test.go`）：`noticeFixture` 下 `auto`、`idle`、`manual` 都回 200 且 `noticed=false`，之後沒有訊息；空 `session_id` 與未知 trigger 回 400。
   - compacted 攔截：在 `fakeAllOn`、mod 版本 9 時，`--intercepted` 的 `auto` 與 `idle` 回 200 `route:"silent"` 且不送訊息；`manual` 回 400。
   - tick 不送通知（4a-T3）：`fakeAllOn` 下，member 閒置且用量 80%，跑一次 `livenessTick` 加 `advance` 超過閒置分鐘數，不會送出 70% 通知或閒置通知。
   - 丟掉過期交接檔沿用 `relay_half_test.go:366-367`，不另加。
3. **另一台主機送來 `relay_ask` fact**（4b，`facts_handler_test.go`，比照 `:130` 的 fixture）：lead principal 送來一筆 `Kind: team.FactRelayAsk`、欄位齊全的 fact，回 400 `unsupported_kind`；`factLogCount==0`；`relay_asks` 沒有新列；沒有送出訊息。之後用同一個 id 送 `ended`，照樣能完成，證明 id 沒有被佔用。
4. **寄送端**（4b，`relay_ask_remote_test.go`）：在 `host-L` 的佇列裡先用 `writeFactIn` 寫一筆 `relay_ask` fact，後面接一筆 `queueEnded`。
   - 情況 A：`host-L` 的能力有公告 `relay_ask`（舊的 lead 主機）。
   - 情況 B：沒有公告（新的 lead 主機）。

   兩種情況下 `drain` 之後，送出的只有那筆 `ended`；`relay_ask` 的狀態是 `dropped`；`ended` 的狀態是 `done`。這條在 4b（`Stale` 讀表）與 4c（`Stale` 一律丟）都要過。
5. **CLI**（4c，`relay_member_cmd_test.go`）：`driveMemberRelay(…, "--deny")` 與 `"--deny", "--wait", "1m"` 都回 `ExitUsage`；stderr 含 `flag provided but not defined: -deny`；假 daemon 沒有收到任何請求。

### 5.5 前後都要過的測試（不改）

- lead 的 `pdx relay <ref>`（含 `--wait` 與跨主機）：`relay_member_test.go:104`、`relay_claim_test.go:76`、`rq2b_test.go:33`、`commands_relay_handler_test.go:37`、`commands_relay_test.go:59` 與 `:149`（這條用 SQL 種申請，L2 之下不用改）、`relay_retired_hostconfig_test.go` 的兩條 `LeadRelay…`、`cmd/pdx/relay_member_progress_test.go:23`。
- 手動 `/relay`：`relay_person_test.go:49,120`。
- `--handoff`：`relay_handoff_test.go:163`、`cmd/pdx/team_cmd_test.go:769`。
- hello 與壓縮：`relay_retired_hostconfig_test.go:59`、`compaction_handler_test.go`、`member_compaction_test.go`。
- 暫停：`pause_release_unanswered_test.go`（含 `:130` 的 `afterAskDeny`）、`pause_release_test.go`。
- 其他：`mod_hello_store_test.go`、`facts_gate_test.go`、`facts_handler_test.go:130`。
- `/api/info` 的能力清單：`internal/core/info_handler_test.go:420`。`internal/core` 本期沒改，照測試分層規則不必跑；要多一層保險，可以在 4c 收尾跑一次 `pdx test go-pkg --json -- ./internal/core/`。

## 6 資料

- 不遷移。`relay_asks` 的建表（`relay_ask_store.go:16-32`、`store.go:225`）、`unanswered_at`（`store.go:230`）、`notice_armed`（`migrate.go:317`、`store.go:286`）、`mod_hello.idle_intercept`（`store.go:362`）都留著。
- `team_members.notice_armed`：4a 之後沒有程式讀寫。
- `mod_hello.idle_intercept`：4a 之後沒有程式讀，新寫入的列取欄位預設值 0；舊列保留原值，但沒人讀。
- `relay_asks`：4c 之後只剩兩處還在讀寫，這是條件 6 的例外。兩處都是「找不到開著的申請，什麼都不做」：
  1. `boot.go:110` 的開機清理 `CloseAllRelayAsks`，6a 隨清理步驟一起拿掉；
  2. L2 的 lead 路徑：`relay_member_store.go:103,108` 與 `commands_relay_store.go:84`，第 7 期拿掉。
- 舊的已關閉申請不再被定期清理（拿掉了 `pruneRelayAsks`），表會停在今天的大小，不會再長。
- 可以刪的 store 函式：`GetRelayAsk`、`CreateRelayAsk`、`ExpireRelayAsks`、`WithdrawAsksOfInactiveMembers`、`WithdrawRelayAsk`、`MarkAskNotified`、`ListUnnotifiedAsks`、`OpenAskDeadlines`、`PruneRelayAsks`、`DenyRelayAsk`、`OpenAskOf`、`ReleaseDeniedAsk`、`MarkFinalAsksUnanswered`、`RelayAskForRequest`、`CreateRemoteRelayAsk`、`ArmNotice`、`DisarmNotice`、`DisarmNoticeForce`、`(*Store).listOpenAsks`、`(*Store).applyRelayAskIn`、`(*Store).remoteAskMember`。
- 留下的 store 函式：`closeAsksIn`、`CloseAllRelayAsks`、`UpsertModHello`、`LoadModHello`（兩者改成不含 `idle_intercept`）。

## 7 孤兒檢查

`make lint` 只有 `gofmt -l cmd internal` 與 `go vet ./...`（`Makefile:31-36`），沒人用的函式、常數、型別、struct 欄位都不會被擋。編譯只擋沒用到的 import 與區域變數。所以下面的 grep 是每張 PR 唯一能發現漏刪的關卡。指令一律用 `rg -n -w <名稱> cmd internal spa/src`。

### 7.1 必須是 0

- 4a 之後：`noticeUsage`、`noticeIdle`、`usageNotice`、`sendUsageNotice`、`rearm`、`ArmNotice`、`DisarmNotice`、`DisarmNoticeForce`、`noticeThreshold`、`noticeIdleMinutes`、`noticeIdleThreshold`、`envInt`、`idlePeriod`、`interceptedIdle`、`markIdleCompacted`、`interceptToldRec`、`interceptClaim`、`claimIntercept`、`modInterceptAcked`、`asksForItself`、`askOpen`、`agentIdle`、`noticeAt`、`memberIdle`、`interceptTold`、`idleGenSeq`、`UsageNoticeFmt`、`UsageIdleNoticeFmt`、`CompactedNoticeFmt`、`CompactedIdleNoticeFmt`、`PDX_RELAY_IDLE_MINUTES`、`PDX_RELAY_IDLE_THRESHOLD`。`PDX_RELAY_THRESHOLD` 在 `internal/module/team` 裡為 0；`internal/team/wire_relay.go:141` 的註解、mod 的 JS 可能還有，屬第 3 期與第 10 期。
- 4b 之後：`notifyAskAsync`、`sendAskNotice`、`settleAsks`、`acceptOpenAsksOnTick`、`retryAskNotices`、`acceptAskUnattended`、`acceptOpenAsksUnattended`、`listOpenAsks`、`applyRelayAskIn`、`bodyHasState`、`remoteAskMember`、`remoteAskNoticeText`、`relayAskSuperseded`、`maxMirrorWindowS`。`facts_handler.go`、`facts_recv_store.go`、`team_caps.go` 裡的 `FactRelayAsk` 為 0。
- 4c 之後：`handleRelayDeny`、`runRelayDeny`、`askRemote`、`RelayAskForRequest`、`CreateRemoteRelayAsk`、`ErrAskLeadChanged`、`remoteAskCapsTimeout`、`GetRelayAsk`、`CreateRelayAsk`、`ExpireRelayAsks`、`WithdrawAsksOfInactiveMembers`、`inactiveMemberCond`、`WithdrawRelayAsk`、`MarkAskNotified`、`ListUnnotifiedAsks`、`OpenAskDeadlines`、`PruneRelayAsks`、`DenyRelayAsk`、`OpenAskOf`、`ReleaseDeniedAsk`、`releaseAsk`、`MarkFinalAsksUnanswered`、`markFinalAsks`、`markFinalAsksNoticeFor`、`ErrAskNotMember`、`ErrAskRemote`、`ErrAskRelayOpen`、`relayAskCols`、`scanRelayAsk`、`relayAskRetention`、`pruneRelayAsks`，以及字串 `接力申請 (剩`。
- 4c 之後需要分開看的三個：`RelayAsk` 型別在 `internal/module/team` 為 0（`team.RelayAsk*` 常數還在 `internal/team`，見 D7）；`unansweredAsk` 型別為 0，但 `relay_member_store.go:102-112` 有同名的區域變數，L2 之下留著；`/api/team/relays/deny` 只剩 `internal/team/wire_relay_member.go:167` 的型別註解（D7）。

### 7.2 必須還在

`memberAutoOn`（`relay_handler.go`、`compaction.go`）、`memberAutoLog`、`askAnswered`、`askMu`、`closeAsksIn`、`CloseAllRelayAsks`、`relayAskSchema`、`endUnansweredPauseIn`、`leaveAskAcceptedIn`、`afterAskAccept`、`afterAskDeny`、`releaseCard`、`retireAutoRelay`、`bootSkip`、`noticeToLead`、`memberNoticeName`、`AgentStatusReader`、`agentRunning`、`agentWaiting`、`writeMemberAutoOff`、`handleRelayAsk`、`handleRelayCompacted`、`DeleteFreshHalf`、`pruneAskFlags`。

另外這些也要還在：`team.FactRelayAsk`（`wire_fact.go:16`、`facts_outbox.go`、`relay_moved.go:113`）、`InterceptRouteSilent`、`RelayHelloRequest/Response.IdleIntercept`（線上型別與 CLI 的 `--idle-intercept`）、`relay.unanswered.v1`（`info_handler.go:68`、`info_handler_test.go:420`、SPA）、`notice_armed`（`migrate.go`）、`idle_intercept`（`store.go:362` 與線上 tag）。

### 7.3 SPA 與 mod

- `spa/src` 搜 `relay_ask_until|relays/deny|/api/relay/ask|idle_intercept|notice_armed|no_open_ask|relay_ask\b`，本期前後都是 0，SPA 不用改。
- 語系檔裡「申請接力」是 `self_relay` 卡片的標題（`zh-TW.json:2687, 2721`），「之後不再申請接力」是暫停解除的確認文字（`:2837`），分屬第 8、9 期，本期不動。
- mod 的 `register.js` 還在呼叫 `pdx relay ask` 與 `compacted --intercepted`，`SKILL.md:42-44` 還寫著 `--deny` 與各種通知，都屬第 3 期，所以這些搜尋在第 3 期合併前不會是 0。
- 外殼測試（`TitleBar` 等，spec §7）：本期沒有改 SPA，不適用。

6. **lead 接受一筆沒回的申請**（4b，`relay_ask_accept_test.go`，取代 `TestFinalAsk_EveryWayOutResumesTheMember` 的 accept case）：用 SQL INSERT 一筆 `sid-m1` 的開著申請（`unanswered_at>0`），`f.m.store.AddPause` 種一筆 `relay_unanswered` 暫停，`pause_bounces` INSERT 一列；lead 用 `f.createRelay` 接力這位 member，回 201。斷言與原測試相同：`relay_unanswered` 暫停列不見了；`f.noticesOf("sid-m1")` 的倒數第二則是 `team.PauseResumedMemberAccepted`、最後一則以「[pdx team] 暫停期間有 1 則訊息被退回」開頭；那筆申請的 state 是 accepted、`op_id` 是新 op、`closed_at` 不為 0。先寫好、確認在刪檔前就是綠的，再刪 `relay_ask_unanswered_test.go`。

## 8 Mutation

只對本期新增或改寫的測試做 mutation。

| # | PR | 改壞的地方 | 應該變紅的測試 |
|---|---|---|---|
| M1 | 4a | 把 `relay_handler.go` hello 裡「member_auto 開就給 `idle_intercept`」放回去 | §5.4-2 的 hello 測試（`fakeAllOn`） |
| M2 | 4a | `compacted` 攔截分支改回 `route:"member"` | §5.4-2 的攔截測試 |
| M3 | 4a | `compacted` 跳過 `DeleteFreshHalf` | `relay_half_test.go:366-367`（既有） |
| M4 | 4a | 把 `sweeper.go` 的 `m.noticeUsage()` 放回去（4a-T3 的檢查點） | §5.4-2 的 tick 不送通知測試 |
| M5 | 4b | 固定回應對本機 member 回 200，或對非 member 回 `relay_unsupported` | §5.4-1 |
| M6 | 4b | `relay_ask` 只放回 `factKindApplied`（不放回 `teamFactKinds`），以及反過來 | 前者讓 §5.4-3 變紅，後者讓 `team_caps_test.go:31` 變紅 |
| M7 | 4b | `Stale` 對 `relay_ask` 回 false，並把它從 `dropIfUnannounced` 拿掉 | §5.4-4 情況 B（`ended` 被擋住） |
| M8 | 4b | 拿掉 `closeAsksIn` 裡的 `endUnansweredPauseIn` 呼叫 | 改寫後的 `boot_retired_test.go`，證明新的種資料方式確實走到沒回暫停那一段 |
| M9 | 4c | `Stale` 改成永遠回 false | §5.4-4 情況 A（`relay_ask` 被送出） |
| M10 | 4c | 留著 `fs.Bool("deny", …)` 但不做事 | §5.4-5 |
| M11 | 4c | `team_show_cmd.go` 的倒數放回去 | 改寫後的 `relay_ask_cmd_test.go` |
| M12 | 4c | 拿掉 L2 留下的 lead 路徑 `UPDATE relay_asks`；另一條：UPDATE 不寫 `closed_at` | `relay_ask_accept_test.go` 的 `TestRelayCreate_AcceptsTheOpenAsk`，證明 SQL 種資料可用、`ClosedAt` 的斷言還在 |
| M13 | 4b | 拿掉 `relay_member_store.go` 接受申請時的 `leaveAskAcceptedIn` 呼叫 | §5.4-6（暫停列還在、沒有恢復通知） |

## 9 PR 層指令與規模

| PR | 檔數 | 程式（刪／加） | 測試（刪／加） | 指令 |
|---|---|---|---|---|
| 4a | 19 | 約 565／12 | 約 1,605／100 | `pdx test go-pkg --json -- ./internal/module/team/`；`pdx test lint --json` |
| 4b | 20 | 約 460／12 | 約 1,480／210 | `pdx test go-pkg --json -- ./internal/module/team/ ./internal/module/peers/`；`pdx test go-race --json -- ./internal/module/team/`（handler 不再拿 `createMu`，屬鎖的變動，D9）；`pdx test lint --json` |
| 4c | 19 | 約 835／10 | 約 405／50 | `pdx test go-pkg --json -- ./internal/module/team/`；`pdx test mod-changed --json`（動到 `cmd/pdx`）；`pdx test lint --json` |

合計：57 檔，程式約刪 1,860 行、加 35 行；測試約刪 3,490 行、加 320 行；整檔刪 18 個（程式 814 行、測試 2,694 行）。

- 每張都超過 800 行，按 spec §6「刪除的 PR 靠檔數成立」，以每張 ≤20 檔成立。
- 兩張不夠：A3 約 19 檔、A2 約 38 檔。一張是 57 檔。
- 4a 與 4b 沒有動 `cmd/pdx`，但 `lint` 的 `go vet ./...` 會把整個 repo（含引用 `teammod` 的執行檔）編譯一次，足以確認沒有編譯錯誤。
- codex review 的提示要寫明「不要跑完整測試套件，只看 diff」。純刪除的 PR 要不要只跑 R1，是 spec §9 的待決事項（D10）。

## 10 Task 切分

每個 task 是一個 commit，結束時都要過三關：

- `pdx test go-pkg --json -- <該 PR 的套件>` 綠；
- `pdx test lint --json` 綠；
- §7 對應的 grep 計數符合。

純刪除的 task 沒有新的紅燈測試，以「刪之前 grep 計數大於 0、刪之後為 0，且既有測試全綠」代替。有新行為斷言的 task 先寫測試，確認在目前的程式上是紅的，再改程式。

### 4a

- **4a-T1 搬共用測試 helper**：把 `noticeFixture`、`advance`、`livenessTick`、`forgetSent` 原樣搬到 `handler_test.go`。完成條件：四個定義各只剩一處，位置在 `handler_test.go`；team 套件全綠。
- **4a-T2 mod 看得到的回應**：
  1. 先寫 §5.4-2 的 hello 與 compacted 測試（在 `fakeAllOn` 下是紅的）。
  2. 改 `compacted.go`：攔截分支、`:89-111`、兩個常數、`fmt` import。刪 `relay_handler.go:155-157`。
  3. 刪 `relay_intercept_test.go` 整檔、`member_auto_test.go` 裡兩條與攔截或壓縮相關的測試、`relay_ask_sweep_test.go:222-243`。`notice_idle_test.go`／`notice_usage_test.go` 裡因此變紅的函式先刪，整檔在 T3 刪。

  完成條件：M1、M2、M3 驗過。
- **4a-T3 背景通知與資料**：
  1. 先寫 §5.4-2 的 tick 測試（紅）。
  2. 刪 `sweeper.go:82-83`、`notice_idle.go`、`notice_usage.go` 的 A3 部分、`module.go:132-143, 550-551`、`relay_member.go:44-56`、`helloInfo.IdleIntercept` 與 `relay_handler.go:134`；改 `mod_hello_store.go` 與 `relay_store_report.go:123`。
  3. 刪 `notice_idle_test.go`、`notice_usage_test.go`、`relay_ask_oldnotice_test.go`、`member_auto_gates_test.go`，以及 `member_auto_test.go` 剩下的 A3 測試。

  完成條件：M4 驗過；§7.1 的 4a 清單全為 0。
- **4a-T4 PR 收尾**：跑 §9 的 4a 指令，跑 §7.2 與 §7.3 的檢查。

### 4b

- **4b-T1 固定回應的 ask**：
  1. 先寫 §5.4-1 第一條（紅）與 §5.4-4（目前就是綠的，先固定下來）。
  2. 換掉 `handleRelayAsk`，暫時留著 `relay_ask.go:117-243`。
  3. 把 `postAsk` 搬到 `member_auto_test.go`；改寫 `boot_retired_test.go` 並收下舊表遷移測試；刪 `relay_ask_handler_test.go`、`relay_ask_sweep_test.go`、`relay_ask_unanswered_test.go`、`relay_ask_unattended_test.go`、`relay_ask_remote_review_test.go`；把 `relay_ask_remote_test.go` 縮成兩條佇列測試；刪 `member_auto_test.go` 的 A2 測試。

  4. 在刪 `relay_ask_unanswered_test.go` 之前，先把 §5.4-6 寫進 `relay_ask_accept_test.go` 並確認是綠的。

  完成條件：M5、M8、M13 驗過。
- **4b-T2 背景的申請處理**：
  1. 先寫 §5.4-1 第二條（紅）。
  2. 刪 `relay_ask.go:117-243`、`sweeper.go:84`、`facts_handler.go:114-118`、`relay_ask_unattended.go`、`unattended.go:420`；刪 `notice_crosshost_test.go` 的兩條 `TestRelayAskFact_*`。

  完成條件：對應的 grep 為 0。
- **4b-T3 `relay_ask` fact**：
  1. 先寫 §5.4-3（紅，目前會回 200 並套用）。
  2. 同一個 commit 改 `facts_handler.go:133, 153, 175-181`、`facts_recv_store.go:118-119`、`team_caps.go:21-25` 與 `team_caps_test.go:30-31`；刪 `facts_relay_ask.go`。

  完成條件：M6、M7 驗過；4b 的 grep 全為 0；`./internal/module/peers/` 也綠。
- **4b-T4 PR 收尾**：跑 §9 的 4b 指令（含 go-race）與孤兒檢查。

### 4c

- **4c-T1 `--deny`**：
  1. 先寫 §5.4-5（紅）。
  2. 刪 CLI 的旗標、分派、`runRelayDeny`，改用法行，刪 `relay.go:71`；刪 `module.go:635` 與 `relay_ask_deny.go`；刪 `relay_ask_deny_test.go`；改 `relay_member_cmd_test.go`。

  完成條件：M10 驗過；`pdx test mod-changed --json` 綠。
- **4c-T2 倒數**：
  1. 先改寫 `relay_ask_cmd_test.go`（紅）。
  2. 刪 `team_show_cmd.go:137-140` 與 `team_handler.go:65-68, 71`；刪 `relay_ask_view_test.go`。

  完成條件：M11 驗過。
- **4c-T3 `releaseAsk`**（D4，純刪除）：改 `pause_release.go:61-114`，刪 `OpenAskOf`、`ReleaseDeniedAsk`。完成條件：`pause_release*_test.go` 全綠，對應的 grep 為 0。
- **4c-T4 store 與寄送端**：
  1. 改 `Stale`（`facts_outbox.go:83-103`）；刪 `compacted.go:67-88`、§2.3 列出的 `relay_ask_store.go` 與 `relay_ask_unanswered.go` 各段、`relay_ask_remote.go`、`retention.go:53-62, 69, 79`；更新 `module.go` 的註解。
  2. 刪 `relay_ask_store_test.go`；把 `relay_ask_accept_test.go` 的 helper 改成 SQL。

  完成條件：M9、M12 驗過；§7.1 的 4c 清單全為 0。
- **4c-T5 PR 收尾**：跑 §9 的 4c 指令，以及整期的 §7 檢查。

## 11 lead 的決定（2026-12-27）

D1～D9、D11 照下面的「建議」做，實作時不用再問。codex plan review（task-my52tlhp-8f1zsx）的兩條 finding 已併入：`ask` helper 要讀 `closed_at`（§2.3）、「lead 接受沒回的申請」的回歸測試在 4b 改寫保留（§5.4-6、M13），4b 因此是 20 檔。**D10 不採用**：三張都走完整流程（R1 → 攻擊 → critic），因為每張都有少量新邏輯（固定回應、`Stale` 的改寫、CLI 旗標），而且「純刪除只跑 R1」是 spec §9 還沒由使用者決定的事。

- **D1 拆張**：建議拆成 4a、4b、4c 三張，每張 19 檔。理由：每張 ≤20 檔（CLAUDE.md:101、spec §6），而且每張刪的都是正式環境不會執行的程式，各自上線都安全。替代方案是兩張（約 19 加 38 檔，違反規定），或一張（57 檔）。
- **D2 固定回應的形狀與位置**：建議照 §2.4，留在 `relay_ask.go`，保留 503 與 400 的檢查，不拿 `createMu`，沿用 `writeMemberAutoOff` 的文字。理由：回應完全不變，第 10 期連檔帶路由一起刪即可。替代方案是搬到 `relay_handler.go` 旁邊、刪掉 `relay_ask.go`；這樣會多動一個檔，但沒有好處。
- **D3 lead 路徑的「接受申請」**：建議 L2，留到第 7 期，不改 `relay_member_store.go:95-121`、`commands_relay_store.go:83-87`、`relay_member.go:214`、`store.go:105-106`。理由：題目要求不碰 lead 路徑；這段在第 4 期之後找不到開著的申請，等於不做事；第 7 期本來就要改這幾個檔。代價是 `relay_asks` 還有這一處讀寫（§6），`relay_ask_accept_test.go` 也要改用 SQL 種資料。替代方案 L1 是本期刪掉，會多 6 檔，需要第四張 PR。
- **D4 `pause_release.go` 的 `releaseAsk`**：建議在 4c 刪掉 `releaseAsk`（`:81-114`）與 `releaseOne` 的分支（`:73-77`）。理由：spec 把「最後一次沒回的處理」歸在 A2；它只對「有 `unanswered_at>0` 的開著申請」起作用，而 4b 之後不會再產生這種申請；它讓每次有人解除暫停都要讀一次 `relay_asks`（`OpenAskOf`）。替代方案是留到 6a，那樣 `OpenAskOf`、`ReleaseDeniedAsk`、`RelayAsk`、`scanRelayAsk` 也要跟著留，4c 少 1 檔。
- **D5 寄送端 `Stale`**：建議在 4c 改成對 `relay_ask` 一律回 true（`facts_outbox.go:83-103`），`dropIfUnannounced`（`relay_moved.go:113`）不動。理由：這樣就不再讀 `relay_asks`，舊佇列不論對方公告什麼都會被丟，不會卡住後面的 fact。替代方案是不改；靠開機清理把申請全部關閉，結果一樣，但多讀一次表。
- **D6 `relay.unanswered.v1` 歸哪一期**：建議第 7 期，第 4 期不動 `info_handler.go:68` 與 `info_handler_test.go:420`。理由：它的說明是「暫停原因 `relay_unanswered`、核准卡的 `unanswered_at`、一個人解除等於拒絕、依原因的退回文字（RT-2a）」，指的是卡片（A4）與暫停（A5），不是 A2 的申請；SPA 的 `types.ts:202,303-304`、`approval-unanswered.ts`、`PauseReleaseButton.tsx:19` 都在用。卡片與暫停之中最晚刪的是第 7 期；第 6b 期的計畫可以再確認能否提前。
- **D7 `internal/team` 的線上型別與常數**：建議留到第 10 期。包括 `RelayDenyRequest/Response`、`ErrNoOpenAsk`、`RelayAskNoticeFmt`、`RelayAskRemoteNoticeFmt`、`RelayAskFinalSuffix`、`RelayAskUnansweredLeadFmt`、`UnattendedAskAcceptedFmt`、`RelayAskDeniedByUserLeadFmt`、`MinMemberAskModVersion`、`RelayAskHoldS`、`RelayAskWithdraw*`、`IdleInterceptMembers`、`MinIdleInterceptModVersion`、`IdleInterceptNoticeFmt`、`InterceptRouteMember`、`Member.RelayAskUntil`、`PauseResumedMemberDenied`。理由：要多動 4 個檔，會讓某一張超過 20 檔；`pdx relay ask` 的型別本來就到第 10 期才拿掉，集中一次處理比較乾淨；lint 不會因為它們沒人用而失敗。§7.1 已註明這些名字還會被搜到。
- **D8 `member_auto_gates_test.go`**：建議在 4a 整檔刪。理由：分兩張刪會讓 4b 到 20 檔。代價是 5 條 A2 開關測試早一張 PR 消失；它們保護的程式在正式環境本來就因開關恆 false 而不會執行，下一張就刪。
- **D9 4b 跑 go-race**：建議跑一次。理由：handler 不再拿 `createMu`，照「鎖或 goroutine 有變動才跑 -race」的規定算是變動。4a 與 4c 只刪掉鎖的使用者，留下的程式沒有改鎖，不用跑。
- **D10 review 流程**：spec §9 還沒決定。本期三張只加了固定回應的縮減版與幾條相容測試，建議比照「純刪除」只跑 R1，再加 §7 的檢查；在你決定之前照完整流程走。
- **D11 `writeMemberAutoOff` 的文字**：建議不改。理由：它講的是「主機設定把 member 自動接力關了」，已經不完全準確；但這是刪除 PR，不寫新的文字，第 10 期連路由一起拿掉。

## 12 未核對與已知限制

- 沒有跑任何測試、建置或 lint。行數與檔數都是讀檔估計的；4a、4b、4c 能各自編譯，是根據呼叫端分析推論出來的。
- `notice_idle_test.go`、`notice_usage_test.go` 裡哪幾條會在 4a-T2 先變紅，沒有逐條核對。
- 拿掉 70% 與閒置通知之後，保留的 A2 測試和其他使用 `livenessTick` 的測試裡，有沒有人在數訊息數而受影響：只用 grep 確認過沒有人釘通知的文字，沒有跑。
- 刪除後的 import 與變數沒有逐一核對：`relay_ask_store.go`（`errors`、`database/sql`）、`facts_outbox.go`（`encoding/json`、`database/sql`、`errors`）、`team_handler.go:65` 的 `err`、`relay_member_cmd.go` 的 `net/http`／`daemonclient`。
- `writeFactIn` 寫一筆 `relay_ask` fact 需要哪些 `TeamFact` 欄位，要照 `relay_ask_remote.go:113` 一帶的寫法，沒有細看。
- 舊 CLI 打到已刪的 deny 路由，實際印出什麼、回什麼結束碼，沒有核對（預期是 404 與 1）。Go flag 套件的錯誤字樣 `flag provided but not defined: -deny` 是依標準庫行為寫的。
- 開機清理留到 6a，是沿用第 1 期分析的結論；`relay.unanswered.v1` 歸第 7 期是推論。
- 舊 mod 處理 `compacted` 回應的部分，只讀了 `register.js:1707-1724` 的 `interceptedLater`，沒有讀 `events.js:584-606`。
- `team_facts` 裡 `dropped` 列的清理沒有查。
- `relay_moved.go:107-113` 裡提到 `relay_ask` 的註解在 4c 之後會有點過時，本期不改，留給第 11 期。
- 拆張之間有幾段保留的程式暫時沒有測試：`compacted` 的撤回（4b 到 4c）、`releaseAsk`（4b 到 4c）、`member_auto_gates` 的 A2 開關（4a 到 4b）。
