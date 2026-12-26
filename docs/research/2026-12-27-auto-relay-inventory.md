# 自動接力退場：程式盤點

> 2026-12-27 的唯讀盤點（subagent），基準 `431709a10`（1.0.0-alpha.805）。行數與 `path:line` 以那個 commit 為準。給 `docs/specs/2026-12-27-auto-relay-retirement-spec.md` 用；文中的「你」指 lead。

基準是 `431709a10`（alpha.805），沒有改檔，也沒有跑測試或建置。行數都是 `wc -l`。凡標「約」，是我讀過的區塊範圍加總，不是逐行核對。

## 0. 先看這幾個重點

1. **「無人值守模式」不只管接力。**
   - `AutoApprovable` 只有 self_relay 與 member_relay（`internal/team/wire_unattended.go:36`），所以自動核准那塊是 A。
   - 但開關還有三個別的用途，所以整個模式不能一起刪：
     - 開著時拒絕 agent 的 lead／adopt 請求（`wire_unattended.go:45-51`，`adopt_handler.go:296`）。
     - 開著時拒絕 agent 的 spawn 資源卡（`spawn_resources.go:5,91`）。
     - 影響 watch 巡檢間隔（`internal/module/watch/patrol.go:61-119`）。
   - 開關本體、面板、事件、日誌我標 D，要你決定。
2. **`relay_ops.mode` 的 `half` 和 `handoff` 共用同一套機制，`pdx kill --handoff` 就走這條。**
   - 共用的有：`relay_fresh_half` 表、`RelayReasonHalf`（`relay_store_report.go:288-340`）、`relay_claim.go:82`、`kill_handoff.go:134`。
   - 只有「閒置半接力」是 A，handoff 要留。
   - SPA 的 `HalfHandoffMark`、`relay.fresh` 事件也靠這張表，所以標 D。
3. **SPA 的 task-groups 靠 relay-quota 讀取拿 session 的 root。**
   - `lib/task-groups/root-cache.ts:133-136` 用 `quotaSupport`（capability `team.relay_quota.v1`）判斷能不能問 root。
   - root 資料來自 `useRelayQuotaStore` 的 `quotas` 列（`session-roots-lifecycle.ts:82-98`、`hooks/useSessionRoots.ts:21-32`）。
   - 那份資料又來自 `GET /api/team/unattended`（`unattended-reader.ts`）。
   - 直接刪 quota 或 capability 會讓 task groups 失效，舊 App 也一樣。要先有 root 的替代來源。
4. **`useUnattendedStore` 是通用 capability 旗標倉。**
   - 它同時放了 stages、notifyGroupLabels、maxMembers、compaction 等旗標（`stores/useUnattendedStore.ts:20-45`）。
   - 它被約 20 個檔案 import，包括 `useSendQueueDriver.ts:31`、`group-labels-writer.ts:81`、`max-members.ts:113`、`team-settings.ts:30`。
   - 只能瘦身，不能刪。
5. **同名但不相關的東西（誤刪風險）：**
   - `internal/terminal/relay.go`（365 行）及其測試（201+353+38）是 PTY 的 WebSocket relay，與 context 接力無關。
   - `internal/quota/*`、`internal/module/quota/*`、`spa/src/lib/quota/*`、`QuotaPanel`、`useHostQuota` 是 Claude 方案用量，不是接力額度。
   - `HandoffConfirmDialog`（終端機 ↔ worker 的「切換」）、`lib/pool/pause.ts`、`unattended.roots/hostroots/cap` 這幾組 i18n key 也不屬於接力。
6. **member_auto 同時擋的五件事都是系統自己發起，全部是 A：**
   - 70% 申請（`relay_ask.go`）。
   - 閒置攔截（`compacted.go:46`）。
   - 閒置通知（`notice_idle.go`）。
   - 70% 使用量通知（`notice_usage.go:70-150`）。
   - 壓縮通知給 lead（`compacted.go:97-108`）。
   - 拿掉之後，lead 不會再收到「member 已自動壓縮」通知，這是行為改變，需要你點頭。

## 1. 分類表

行數格式是「非測試｜測試」。測試依檔名對應，部分測試檔混了 B 內容，已註明。

### 1.1 daemon，`internal/module/team/`

| 類 | 檔案 | 行數 | 說明 |
|---|---|---|---|
| A | `relay_ask.go`、`relay_ask_deny.go`、`relay_ask_remote.go`、`relay_ask_store.go`、`relay_ask_unanswered.go`、`relay_ask_unattended.go`、`facts_relay_ask.go` | 1253｜2021（`relay_ask_*_test.go`） | member 申請全套 |
| A | `relay_half.go`、`notice_idle.go` | 381｜1274（`relay_half_test`、`relay_half_card_test`、`relay_idle_test`、`notice_idle_test`） | 閒置半接力、閒置通知。`relay_half_test.go` 內有約 150 行 handoff／fresh 是 B（44、203-258、397、528 附近） |
| A | `pause_*.go`（24 檔，含測試）；`peers/pause_gate.go`；`push/pause_push.go`；`internal/team/wire_pause.go` | 1972＋105＋44＋170｜3548＋355＋112 | 額度暫停、lead 連帶暫停、最後一次申請沒回的暫停。`PauseCauseUnanswered` 只有自動路徑會進入 |
| A | `member_relay.go`、`member_relay_store.go` | 449｜併入 quota 測試 | member_relay 核准卡與池額度 |
| A | `relay_intercept_test.go`、`member_auto_test.go`、`member_auto_gates_test.go` | —｜409＋455 | 閒置攔截、五件自動事的開關測試 |
| A | `quota_test.go`、`rq1b`、`rq2a`、`rq2b` | —｜603＋446＋440＋205 | 額度與池的測試 |
| A | `hostconfig/relay_quota.go`、`internal/team/wire_quota.go` | 79＋64｜70＋44 | `relay_quota` 規則開關與額度事件 |
| A（有一小段 B） | `compacted.go` | 112｜185（`compacted_test.go`） | 整個 `/api/relay/compacted`。唯一該保留的是 `:59` 壓縮後丟掉 fresh half |
| B | `quota.go` | 366 | A 約 164：`SetRelayQuota` 160-197、`spendSelfQuotaIn` 241-264、`quotaRuleOn` 起 265-366。要留：`chainRootIn` 25-46、`RelayQuotasOf` 72-159（root 用）、`KnownSession`／`ProcessOfSession` 198-240 |
| B | `quota_handler.go` | 170 | A 約 78：`handleRelayQuotaPut` 18-82、`broadcastRelayQuota` 121-133。`fillQuotas` 145- 要留（root） |
| B | `relay_begin.go` | 415 | A 約 100：`reason idle`／`half` 驗證 38-66、`reask_id` 67-72、reask token 207-222、reask 卡 255-275、半接力與自動核准 280-293、`holdForQuota` 315-317。`beginPerson` 276-279 是手動，要留 |
| B | `relay_handler.go` | 231 | A 約 113：`memberAutoOn` 55-79、`handleRelaySelf` 182-229、hello 的 `IdleIntercept` 155-157 與 `Waiting` 175-181、`selfRelayState` 的開關與 paused 判斷 94-115 |
| B | `unattended.go` | 476 | A 約 79：`beginApproved` 220-282、`autoApprovableRow` 361-376。其餘（`approve`、lead／adopt 拒絕、`sweepUnattended`）屬 D |
| B | `store_unattended.go` | 344 | 手動 `/relay` 也走 `CreateSelfRelayApprovedThen`（`relay_person.go:47`）。自動核准查詢（約 158-330）與 `CreateSelfRelayOrPause` 約 100 行是 A（估計，未逐行核） |
| B | `notice_usage.go` | 237 | A 約 150：`ArmNotice`／`DisarmNotice` 起 24-151、`asksForItself`／`askOpen` 218-237。`memberNoticeName` 153-176 與 `noticeToLead` 178-216 被 `compacted`／`kill_handoff`／`pause_lead_notice` 共用，要留 |
| B | `relay_report.go` | 409 | A 約 45：`resumed` 61-70、`refuseResumedUnlessIdle` 173-206 |
| B | `sweeper.go` | 345 | 呼叫點：`:57` `reconcilePauses`、`:66` `pruneAskFlags`、`:82-84` `noticeUsage`／`noticeIdle`／`settleAsks`、`:96,140,190` `reconcileUnattended`。約 10 行 |
| B | `module.go` | 947 | 欄位、註冊與路由：`:112-143,172-183,198-200,398-407,485-488,528-530,613-614,632,649,661,664-665,696-701`。約 60 行（估計） |
| B | `compaction.go` | 185 | `:65-92` 的 `Managed` 由 selfRelay／memberAuto 決定，拆掉後恆為 true（見 §4） |
| B | `relay_fresh.go` | 203 | `FreshHalfOf`、`DeleteFreshHalf`、`reusableHalf`、`freshFileOf` 要留。`handleRelayFresh` 124-157、`sweepFreshHalves` 158-174 的 `--stale` 屬 D |
| B | `roster.go`、`retention.go`、`relay_store_report.go:123`、`migrate.go` | — | 零星：`roster.go:104,137-138,153-155` 的 `pauses`／`RelayQuota`；`relay_store_report.go:123` 的 `notice_armed=1`；`retention.go` 的 ask prune |
| D | `relay_fresh_events.go` | 135｜421（`relay_fresh_surface_test`） | `GET /api/relay/fresh`、`relay.fresh` 事件。內容是 fresh half 的 SPA 表面，要看 `--handoff` 的顯示要不要留 |
| D | `unattended_handler.go` | 242｜448 | 開關本體的 GET／PUT 與事件 |
| D | `unattended_test.go`、`store_unattended_test.go`、`unattended_log_test.go` | —｜685＋508＋137 | 混了 A 與 D，需拆 |
| C | `relay_claim.go` | 164｜238 | member claim／seen |
| C | `relay_member.go` | 356｜373 | lead 命令的 `handleRelayCreate`。內含 `memberRelayGate` 290-356 是 A，約 67 行 |
| C | `relay_member_store.go` | 206 | 傳 gate 參數，gate 改成 nil |
| C | `relay_forwarded.go`、`relay_moved.go` | 291＋223｜571＋610 | 跨主機 member 與位址轉移 |
| C | `relay_person.go` | 126｜409 | 手動 `/relay`。內有 `personResume`（pause 機制，要改）與 `personApproveOpen`（開著的卡片，改成永遠不會進入） |
| C | `relay_close.go`、`relay_reconcile.go`、`relay_timeouts.go`、`relay_store*.go`（lineage／report／retention） | 142＋227＋322＋… | op 狀態機、逾時、lineage |
| C | `relay_prompts_handler.go`、`commands_relay_*.go`、`kill_handoff.go`、`kill_adopted.go` | 24＋49＋148＋157 | 手動與 member 路徑用的 prompt、遠端 relay 命令、kill handoff |
| C | `last_turn.go` | 199 | 與接力無關（member 最後一輪摘要） |
| 其他 B | `internal/module/peers/deliver_local.go:77-88` | — | 呼叫 pause gate，拆掉 `pause_gate.go` 時要同步改 |
| 其他 B | `hostconfig/relay.go` | 257 | 見 §1.5 |

**非測試合計：**

- A 整檔：4629 行。
  - team 模組內 4167：ask 1253、idle／half 381、pause 1972、member_relay 449、compacted 112。
  - 另外 462：peers gate 105、push pause 44、wire_pause 170、`relay_quota.go` 79、`wire_quota.go` 64。
- B 可刪：約 924 行（team 內，其中 `store_unattended`、`module.go`、零星幾項是估計）。
- D：約 1100 行（`unattended_handler.go` 242、`hostconfig/unattended.go` 218、`unattended.go` 其餘約 397、`store_unattended.go` 其餘約 244，另加 `relay_fresh_events.go` 135）。

**測試合計（A 整檔）：** team 內約 9982（ask 2021、idle／half 1274、intercept 409、pause 3548＋355＋112、member_auto 455、quota 1694、`relay_quota` 70、`wire_quota` 44）。B 檔的測試（`relay_handler_test` 494、`relay_person_test` 409、`relay_report_test` 585、`relay_store_test` 586 等）混有自動內容，我沒有逐一分開。D 的 Go 測試約 2547（unattended 1778＋hostconfig 643＋wire 126）。

### 1.2 CLI，`cmd/pdx/`

| 類 | 位置 | 行數 | 說明 |
|---|---|---|---|
| A | `relay.go:422-462` `runRelayAsk` | 41 | |
| A | `relay.go:585-613` `runRelaySelf` | 29 | `/relay off｜on｜status` |
| A | `relay.go:155-186` `runRelayFresh` | 32 | 隨 `--stale` 一起走（D） |
| A | `relay.go:188-220` `runRelayCompacted` | 33 | 是否保留 `--trigger manual` 見 §3 |
| A | `relay_member_cmd.go:94-106` `runRelayDeny`，加 `:48,59-61,67-68` | 約 20 | |
| A | `relay_member_cmd.go:108` 的 `awaitingApprovalLine`，與 `:42-44` 註解中「池額度用完 → exit 11」 | 約 5 | |
| A | `team_show_cmd.go:109-112` `quotaLine`，`:137-140` `RelayAskUntil` | 約 20 | |
| A | `relay.go:28-41` usage、`hello --idle-intercept`、`begin` 的 `--reason`／`--idle-minutes`／`--reask`／`--half`、`wait --return-unanswered` | 約 40 | 旗標宣告 |
| A | 測試：`relay_ask_cmd_test` 128、`relay_quota_guard_test` 79、`unattended_guard_test` 88、`quota_register_test` 25 | —｜320 | |
| B | `relay.go`（706｜`relay_test.go` 773）、`relay_member_cmd_test.go`（373）、`device_scope.go:59,61` | | 含上述 A 區塊；`device_scope` 的 `PUT /api/team/relay-quota` 與 `POST /api/relay/self` 兩條要拿掉 |
| C | `relay_lock_cmd.go`、`kill_cmd.go`、`compact_cmd.go`、`setup.go:161-190`（`relays_active` 守門） | | `pdx relay <ref>`（`--wait`）、`pdx relay person`、`pdx relay wait`（`relay.go:471`）、`pdx kill --handoff` |

CLI 非測試 A 合計約 185 行。

### 1.3 mod，`cmd/pdx/plugin/purdex/hooks/`

`register.js`（2281 行）的 A 整個函式約 288 行：

| 範圍 | 內容 | 行數 |
|---|---|---|
| `:645-668` | `recheckMember` | 24 |
| `:670-680` | `uuid4` | 11 |
| `:682-718` | `maybeAsk`、`ask` | 37 |
| `:720-751` | `maybeBegin`（門檻觸發） | 32 |
| `:858-899` | `reaskBegin`、`takeReask`、`drainReask` | 42 |
| `:1371-1385` | `unansweredRow`、`markUnanswered` | 15 |
| `:1582-1636` | idle relay | 55 |
| `:1638-1663` | `halfLive`、`halfLater` | 26 |
| `:1707-1724` | `interceptedLater` | 18 |
| `:1777-1804` | `adoptWaitingLater` | 28 |

另外還有約 170 行分散在 B 區塊裡：

- 狀態欄位 `fresh()`：`:130-154`。
- `hello`：`:246-249`、`:264-289`。
- `begin`：`:770-775`、`:801-823` 的 idle、half、reask、`paused_no_quota` 分支。
- `session.receive` 的 reask：`:1975-1979`。
- `session.start` 的環境變數：`:2004-2010`。
- `turn.start`：`:2034,2043`。
- `turn.complete`：`:2069-2074`。
- `classic.SessionStart`：`:2138-2141`。
- `prompt.submit`：`:2177-2194`。
- `session.compact`：`:2231-2238,2252-2255`。
- `/relay off｜on｜status`：`:2262-2280`。
- 常數：`:59,61-66,85-87,96-98,102-106`。

mod 的 A 與 B 可刪合計約 460 行。

手動、member、壓縮要留的部分：

- `relayNow` 與 `approveOpenCard`（`:1197-1284`）。
- `waitLoop`（`:1339`）、`settle`、`startWrite`、`startClear`、`claim`（`:1462`）、`handoffReused`（`:1505`）。
- `recover*`（`:1814-1900`）、`maybeAutoCompact`／`selfCompactHooks`（`:1521-1571`）。
- `events.js` 沒有 A。`:584-606` 的 `pdx relay compacted` 回報是 B。

測試：

- `relay.test.ts`（4818）至少有 1326 行是 A：`:366-636` 的 member ask 271 行、`:3672-4085` 的 idle 414 行、`:4178-4818` 的 ladder／unanswered／half 641 行。其他段（`:1542-1700` 的 deny 與 +10，約 200 行左右）還有自動內容，未計入。
- `member.test.ts`（1034）：`:414-723` reask 310 行、`:856-1034` 閒置攔截 179 行，共 489 行是 A。
- `events.test.ts` 沒看到需要拆的。

### 1.4 SPA，`spa/src/`

| 類 | 檔案 | 非測試｜測試 |
|---|---|---|
| A | `UnattendedQuotaSection.tsx`、`UnattendedHeldSection.tsx`、`UnattendedPausedSection.tsx`、`PauseReleaseButton.tsx`、`relay-quota-wire.ts`、`relay-quota-writer.ts`、`relay-quota-ws.ts`、`paused-api.ts`、`paused-refresh.ts`、`paused-text.ts`、`usePausedStore.ts`、`approval-unanswered.ts`、`approval-reread.ts`、`approval/RelayBrief.tsx` | 1014｜2663 |
| B | `ApprovalDialogHost.tsx`（577） | 拿掉 self_relay／member_relay／unanswered 分支：`:78-88,104-106,245-258,283,331-333,353-406,416-435`，約 100 行 |
| B | `hosts/RelaySection.tsx`（173） | 三個 toggle 約 35 行（`:73-93,118-~150`）；prompt 編輯器要留 |
| B | `components/team/Steppers.tsx`、`TeamSettingsBlock.tsx` | `QuotaStepper`（約 30）、`QuotaLine`（`:52-86`，約 35） |
| B | `lib/host-config-api.ts`（`:18-46,103`）、`lib/host-config-parse.ts`（`:26-49,256-291`）、`stores/useHostConfigStore.ts`（`:45-82,349`） | 約 40 |
| B | `lib/team/types.ts`（550）、`useApprovalStore.ts`、`approval-ws.ts` | 約 100（relay-quota／paused／unanswered 型別） |
| B | `TeamPanelRow.tsx:13,39,121-127` 的 paused 列 | 約 10 |
| B | `lib/team/relay-quota.ts`（194｜218） | 先用替代來源取代 root 讀取（§0.3），之後這個 store 才能刪 |
| B | i18n | 約 70 個 key × 2 個語系；key 前綴見 §3 |
| D | 無人值守開關：`UnattendedPanel`、`UnattendedButton`、`UnattendedLogSection`、`unattended-*.ts`、`useUnattendedStore`（瘦身）、`quota-host.ts` | 1341｜3067 |
| D | fresh half 表面：`fresh-sync`、`fresh-ws`、`fresh`、`handoff-time`、`useRelayFreshStore`、`useFreshHandoff`、`HalfHandoffMark`、`fresh-tab` | 420｜1548 |
| C | 手動／member 路徑與無關的：`relay-prompt*`（77＋50＋38）、`RelayPromptEditor`、`LeadNameCard`、`HandoffConfirmDialog`、`QuotaPanel`／`useHostQuota` | |

SPA 的 A 加 B 非測試合計約 1500 行。測試 A 是 2663。我把 `ApprovalDialogHost.memberLimit.test.tsx` 扣掉了，它測的是 lead 卡的成員上限（153 行），不是接力。

### 1.5 設定與資料

| 項目 | 類 | 說明 |
|---|---|---|
| host config `relay.self_solo`、`self_lead`、`member_auto` | A | 欄位與 `relaySwitchesOf`（`hostconfig/relay.go:99-111`）、`normalizeRelay`（`:172-185`） |
| host config `relay.spawn_resource_check` | D | RT-5a，不屬自動接力 |
| host config `relay.prompt_write`、`prompt_fix`、`prompt_seed` | C | |
| host config `relay_quota` | A | `KeyRelayQuota`，單獨一列 |
| `unattended_events` 表（hostconfig DB） | D | 開關日誌 |
| `host_config` 的 `unattended` 列 | D | |
| `relay_asks` 表（含 `unanswered_at`） | A | |
| `relay_quotas` 表 | A（但 `root_session_id` 計算要留） | |
| `session_prefs.self_relay_paused` | A | |
| `relay_fresh_half` 表 | B | `kill --handoff` 與 idle half 共用 |
| `session_pauses`、`pause_outbox`、`pause_bounces`、`pause_release_tokens` | A | `session_pauses.cause` 的 CHECK 含 `quota`／`lead`／`relay_unanswered` |
| `approval_requests.unanswered_at` | A | |
| `mod_hello.idle_intercept` | A | |
| `team_members.notice_armed` | A | `notice_pending`／`notice_since` 是 release 通知用，要留 |
| `relay_ops.mode`（`''`、`half`、`handoff`） | B | `half` 只有自動；`handoff` 要留；欄位本身留著 |
| `relay_ops` 表其他欄位 | C | |
| `session_lineage` | C | |
| `team_relay_commands`、`remote_member_refs` | C | |
| `team_facts` 裡 `kind='relay_ask'` | A | 跨主機 outbox 裡可能留有舊列（`wire_fact.go:16`） |
| `approval_requests` 歷史 `self_relay`／`member_relay` 列 | B | 決策列表（`store_unattended.go:232` `decisionKinds`）還會讀，kind 常數要留 |

**部署過的 schema：** 上述表與欄位多半是 `CREATE TABLE IF NOT EXISTS` 或 `ensureColumn` 加出來的。只要不 `DROP`，不需要遷移。必須有遷移的是：

- `session_pauses.cause` 的 CHECK（`pause_store.go:25-34`）：若縮小允許值，要重建表。
- host config 的 `relay` 列：舊列帶著 `self_solo`／`self_lead`／`member_auto`。daemon 的讀取是嚴格的（`hostconfig/relay.go:256-291` 對照 `host-config-parse.ts:256-291`，未知 key 就拒絕）。移除欄位時必須先容忍舊 key，再寫一次遷移把 key 清掉，不然 `/api/hostconfig` 讀取會 invalid。
- 仍在飛行中的舊 op 與卡片（見 §4）。

### 1.6 文件

- `cmd/pdx/plugin/purdex/skills/pdx-team/SKILL.md`（63 行）要改的段落：
  - `As a lead` 內：member 用量通知與「已自動壓縮」通知的段落、member 閒置攔截通知的段落、「member 申請接力你有 5 分鐘」那一整段（含 `--deny`）。
  - `As a member` 內：「Your Purdex mod asks your lead for a relay by itself at 70%」。
  - `Self relay` 整節：mod 會自己問使用者、`/relay off｜on｜status`、「relay quota 是使用者的」、「The team's member limit」。這節要大改成只講手動 `/relay`。
  - 兩處「Never turn on 無人值守模式」：D 決定後再改。
  - `Commands the person types` 內「無論 unattended」的句子仍成立。
- 專案 `CLAUDE.md` 只有 `:32,35,54` 提到接力，是命名與 lineage 規則，要留。沒有自動接力專段。
- `docs/` 下的 spec 本身是歷史文件，我沒有盤。

## 2. 三個開關的端到端路徑

### 開關 1：self relay 的自動觸發（門檻、閒置、半接力、reask）

1. **mod 觸發點：**
   - `turn.complete` hook（`register.js:2047`）：`:2069` 先 `drainReask`，`:2070` 才 `maybeBegin`，`:2071-2074` `armIdle`。
   - `maybeBegin`（`:722-751`）的條件：`helloOK`、非 member、`!pausedLatch`、`compactionPolicy()?.managed` 為假、用量 ≥ 門檻（70）、距上次詢問成長 ≥ 20000 token 與 +10 個百分點（`:738-741`）。
   - 閒置：`armIdle`（`:1595`）計時，`idleFire`（`:1611`）觸發，`begin(..., idle=true)`。
   - 半接力：idle 卡逾時時 `settle` 呼叫 `halfLater`（`:1396,1647`），`begin(..., half=true)`。
2. **CLI：** `begin()`（`:768`）→ `pdx relay begin --self`（`relay.go:297`）。
3. **daemon：**
   - `POST /api/relay/begin`（`module.go:659` → `relay_begin.go:21`）。
   - 先 `selfRelayState`（`relay_handler.go:86`）讀 host 開關（`hostconfig/relay.go:229`）。
   - 開關關閉就回 409 `self_relay_off`（`relay_begin.go:121`）。
   - 開著則寫 op（`awaiting_approval`）與 `self_relay` 核准卡（`relay_begin.go:244-259,294-320`），廣播 `opened`。
   - 閒置的另外走：`relay_begin.go:282-286` → `relay_half.go:17`。
4. **mod 等待：**
   - `waitLoop`（`register.js:1339`）→ `pdx relay wait`（`relay.go:471`）→ `GET /api/relay/wait/{id}`（`module.go:662`）。
   - 超時未答：`pause_unanswered*.go` 與 `relay_ask_unanswered.go:112` 會暫停 session，mod 設 `pausedLatch`。
5. **SPA：**
   - 事件 `approval.request`（`useMultiHostEventWs.ts:293`）→ `approval-ws.ts` → `useApprovalStore`。
   - `ApprovalDialogHost.tsx:78,353-435` 畫卡片（`self_relay`），idle 註記在 `:398-406`，unanswered 在 `:416-419`。
   - `ApprovalPill.tsx` 與推播（`push/content.go:144-148`）。
   - 暫停列：`TeamPanelRow.tsx:121-127` 加 `PauseReleaseButton`。
6. **開關：** 頁面 `RelaySection.tsx:73-132`（toggle）→ `useHostConfigStore.saveRelay`（`:349`）→ `PUT /api/hostconfig/relay`（`hostconfig/module.go:90`）。

### 開關 2：member 在 70% 自動向 lead 申請

1. **mod：** `maybeBegin` 的 member 分支（`register.js:724-727`）→ `maybeAsk`（`:686`）→ `ask`（`:705`）→ `pdx relay ask`。90% 以上不再問（`LAST_ASK_PCT`，`:64,691`）。
2. **CLI：** `runRelayAsk`（`relay.go:425`）。
3. **daemon：**
   - `POST /api/relay/ask`（`module.go:661` → `relay_ask.go:18`）。
   - 先看 `memberAutoOn`（`relay_ask.go:41,53`，`relay_handler.go:60`）。
   - 寫 `relay_asks` 表（`relay_ask_store.go:88-142`，視窗 300 秒，`wire_relay_member.go:105`）。
   - 通知 lead（`relay_ask.go:119-190`，格式 `RelayAskNoticeFmt`，`wire_relay_member.go:119`）。
   - 掃描：`sweeper.go:84` → `settleAsks`（`relay_ask.go:191`）。
   - 最後一次沒回：`markFinalAsks`（`relay_ask_unanswered.go:112`），暫停 member。
   - 無人值守時自動接受：`relay_ask_unattended.go:36,86`。
4. **lead 的回應：** `pdx relay _<ref>`（`relay_member_cmd.go:45`）→ `POST /api/team/relays`（`module.go:631` → `relay_member.go:58`）。在同一個交易中把 ask 標 accepted。`--deny`（`relay_member_cmd.go:94`）→ `POST /api/team/relays/deny`（`module.go:632` → `relay_ask_deny.go:13`）。
5. **SPA：** 沒有卡片。lead 只在對話裡看到 `[pdx team]` 文字。`pdx team` 輸出有倒數（`team_show_cmd.go:137-140`）。
6. **相關但不屬三開關：** `notice_usage.go`（70% 且閒置通知）、`notice_idle.go`（閒置通知）、`compacted.go:46-108`（閒置攔截與壓縮通知）也受 `member_auto` 控制。

### 開關 3：無人值守的自動核准、額度、池額度

1. **使用者開關：** `TitleBar.tsx:205` → `UnattendedButton` → `UnattendedPanel`（`UnattendedPanel.tsx`）→ `PUT /api/team/unattended`（`module.go:645` → `unattended_handler.go:118`）→ `hostconfig/unattended.go:175` → 事件 `team.unattended`（`unattended_handler.go:186-217`）→ SPA `unattended-ws.ts`。
2. **自動核准 self relay：**
   - 開著時，`relay_begin.go:287-292` 呼叫 `beginApproved`（`unattended.go:220`）。
   - 未立即核准的，由 `sweeper.go:96,140,190` 的 `reconcileUnattended` → `sweepUnattended`（`unattended.go:384`）→ `autoApprove`（`unattended.go:283`）→ store 關閉（`team_store.go:245`）。
3. **額度：**
   - `quotaRuleOn`（`quota.go:265`）、`spendSelfQuotaIn`（`quota.go:241`）。
   - 額度用完走暫停（`CreateSelfRelayOrPause`，`store_unattended.go:47`）或 `holdForQuota`（`quota.go:292`，`relay_begin.go:315`）。
   - 額度 PUT：`PUT /api/team/relay-quota`（`module.go:649` → `quota_handler.go:18`）。
   - 額度 SPA：`UnattendedQuotaSection.tsx`、`Steppers.tsx`（`QuotaStepper`）、`TeamSettingsBlock.tsx:52-86`，寫入走 `relay-quota-writer.ts`。
4. **member 池額度：**
   - `memberRelayGate`（`relay_member.go:290-356`）在 lead 發 `pdx relay` 時扣池（`spendPoolIn`，`member_relay_store.go:239`）。
   - 池為 0 且無人值守＋規則開：暫停 member（`:325-337`，`writeMemberPauseIn`）。
   - 暫停機制不適用時（`pauseEntryOn` 為假）才建 `member_relay` 卡，`ApprovalDialogHost.tsx:82-83,331-333,386-394,429-433` 顯示。
   - 這條路徑只在「無人值守開＋額度規則開」時才會出現，prod 兩台都關。
5. **暫停與解除：**
   - `GET /api/team/paused`、`POST /api/team/paused/{session_id}/release`（`module.go:613-614`）。
   - SPA：`paused-api.ts`、`PauseReleaseButton.tsx`、`UnattendedPausedSection.tsx`。
   - 解除後 reask：mod 收到 `[pdx-relay:control] reask id=`（`member.js:22-29`，`register.js:1975-1979`）。

**手動 `/relay` 的實際路徑（保留）：**

- mod `command.run{relay}`（`register.js:2265`）→ `relayNow`（`:1197`）→ `personToken`（`pdx relay person`，`relay.go:363`）→ `begin(manual, personToken)`。
- daemon `beginPerson`（`relay_person.go:45`）同一個交易寫出已核准的 `self_relay` 列與 `claimed` op，沒有卡片、不扣額度。
- mod 進入 `awaiting`，`waitLoop` 馬上拿到 approved，接 `startWrite`、`startClear`、seed。
- 所以 `self_relay` 核准種類、`GET /api/relay/wait/{id}`、`pdx relay wait`、`awaiting` 狀態都要留。

## 3. 對外介面清單

「呼叫端」欄：誰還在用它。

**API 路由**

| 路由 | 處理 | 呼叫端 |
|---|---|---|
| `POST /api/relay/ask` | A | 只有 mod `ask()`（`register.js:705`）與 `pdx relay ask` |
| `POST /api/team/relays/deny` | A | 只有 `pdx relay --deny` |
| `POST /api/relay/self` | A | `/relay off｜on｜status`；`device_scope.go:61` 允許手機呼叫（SPA 搜不到呼叫） |
| `POST /api/relay/fresh`、`GET /api/relay/fresh` | D | mod 的 `dropHalf(stale)`（`register.js:1702`）；SPA 只透過 `relay.fresh` 事件 |
| `POST /api/relay/compacted` | A（留 `--trigger manual` 的 fresh 清除則是 B） | mod `compactedAfter`／`compactedLater`（`register.js:1576,1726`）、`events.js:584-606` |
| `PUT /api/team/relay-quota` | A | SPA `relay-quota-writer.ts`；`device_scope.go:59` 允許手機 |
| `GET /api/team/paused`、`POST /api/team/paused/{id}/release` | A | SPA `paused-api.ts` |
| `GET/PUT /api/team/unattended` | D | SPA `unattended-api.ts`、`unattended-reader.ts`（連 root 資料）；`watch` 模組讀的是 hostconfig 的服務，不是這個路由 |
| `PUT /api/hostconfig/relay_quota` | A | SPA 沒有搜到呼叫（`rg relay_quota spa/src` 只出現在 store、event、wire） |
| `PUT /api/hostconfig/relay`（`self_solo`／`self_lead`／`member_auto`） | 欄位 A | SPA `RelaySection` |
| `POST /api/relay/begin` 的參數 `reason`／`idle_minutes`／`reask_id`／`half`／`reuse_op` | A（`reuse_op` 屬 B 看 `--handoff`） | 只有 mod `begin()` |
| `GET /api/info` 的 `relays_active` | C | `pdx setup`（`setup.go:161-190`）、SPA 重啟確認 |

**WebSocket 事件**

| 事件 | 類 | 呼叫端 |
|---|---|---|
| `team.unattended` | D | SPA `unattended-ws.ts`；`useMultiHostEventWs.ts:305` |
| `team.relay_quota`（`RelayQuotaEventType`） | A | SPA `relay-quota-ws.ts`；`useMultiHostEventWs.ts:317` |
| `relay.fresh` | D | SPA `fresh-ws.ts`；`:337` |
| `approval.request` | C | 其他 kind（lead、adopt、hook）還在用 |

**capability（`internal/core/info_handler.go:53-73`）**

| 名稱 | 行 | 處置與呼叫端 |
|---|---|---|
| `relay.unattended.v1` | `:53` | D；SPA `unattended-support.ts`。移除只會讓舊 App 隱藏按鈕 |
| `team.relay_quota.v1` | `:59` | 不能直接移除：SPA `rootsSupported`（`root-cache.ts:135`）、`team-settings.ts:31` 用它。需先有 root 的替代 |
| `team.pause.v1` | `:65` | A；SPA `pauseSupport` |
| `relay.unanswered.v1` | `:68` | A |
| `relay.half.v1` | `:69` | D（含 `--handoff` 的 fresh 顯示） |
| `team.person.v1` | `:67` | 要留（person token 用於 `/relay`、`/team`） |
| `team.decision_log.v1` | `:70` | D |
| `team.compaction.v1`、`team.max_members.*`、`team.edit.v1` | | 與接力無關，留 |

`core/info_handler_test.go:420` 釘住整份 capability 清單，改動時要同步。

**CLI 旗標與輸出欄位**

| 項目 | 處置 |
|---|---|
| `pdx relay ask` | 整個子指令 A |
| `pdx relay self` | 整個子指令 A |
| `pdx relay fresh` | D |
| `pdx relay compacted` | A，保留 manual 時為 B |
| `pdx relay hello --idle-intercept` | A |
| `pdx relay begin --reason idle --idle-minutes --reask --half` | A |
| `pdx relay begin --reuse` | B（看 handoff） |
| `pdx relay begin --manual --person` | C，要留 |
| `pdx relay wait --return-unanswered` | A |
| **`pdx relay <ref> --deny`** | **沒意義**：只拒絕 member 的 ask（`relay_member_cmd.go:92-106`），ask 拆掉後永遠 `no_open_ask`（`relay.go:71`） |
| **`pdx relay <ref> --wait`** | **仍有意義**：等 op 結束拿結果（`followRelayOp`、`finishRelayOp`）。只需拿掉「member 池用完等待核准」的輸出與 exit 11 說明（`relay_member_cmd.go:42-44,108`） |
| `pdx team` 的 `relay quota` 行（`team_show_cmd.go:109-112,159-167`）與 member 的 `RelayAskUntil` | A |
| `pdx compact` 的 COMPACT 欄「接力」值（`compact_cmd.go:115` 的 `CompactionReasonSelfRelay`） | B（看 `Managed` 怎麼改） |

**host config 欄位**：見 §1.5。**DB**：見 §1.5。

**i18n key 前綴**（`en.json`，`zh-TW.json` 同）：

- `unattended.quota.*`（14）、`unattended.held.*`（3）、`unattended.paused.*`（2）：A。
- `approval.dialog.*` 中 self_relay／member_relay／idle／unanswered 相關約 20 個：A；其餘 `approval.dialog.*` 屬 lead／adopt／hook，要留。
- `hosts.relay.*`（33）：`self_solo`、`self_lead`、`member_auto` 與說明約 8 個是 A；prompt 編輯器相關要留。
- `paused.*`（約 10）：A。
- `relay.half.*`（5）：D。
- `team.settings.quota_*`：A。
- `unattended.panel`／`log`／`tooltip`／`button_*`／`list`／`toast`／`approved`／`on_label`：D。
- `unattended.roots.*`（18）、`unattended.hostroots.*`（16）、`unattended.cap.*`（11）、`unattended.field.*`：與接力無關，不要動。

## 4. 刪除時的風險點

### 孤兒掛載

| 要刪的元件 | 外殼 | 刪了之後 |
|---|---|---|
| `UnattendedQuotaSection`／`HeldSection`／`PausedSection` | 只被 `UnattendedPanel.tsx` import（rg 確認） | 面板剩日誌與開關；面板有測試（`UnattendedPanel.test.tsx` 807、`.log.test.tsx` 251） |
| `UnattendedPanel` | 只被 `UnattendedButton.tsx` import；按鈕只被 `TitleBar.tsx:205` 掛 | 若走 D 的「整個移除」，`TitleBar.tsx` 要同時拿掉 import 與掛載；`title-bar-styles.ts` 也引用 |
| `PauseReleaseButton` | `TeamPanelRow.tsx:13,125`、`UnattendedPausedSection` | `TeamPanelRow` 的 paused 列要一起拆（`:121-127`），有 `TeamPanel.paused.test.tsx` |
| `RelayBrief` | 只被 `ApprovalDialogHost.tsx:49,356,428-429` | 該檔留，改掉三處 |
| `ApprovalDialogHost` | `App.tsx:316` 掛載 | lead／adopt／hook 還要用，不可誤刪；它有 14 個分檔測試 |
| `RelaySection` | 只被 `lib/register-modules/index.tsx` 掛 | 留（prompt 編輯器），只拿掉三個 toggle |
| `HalfHandoffMark`／`useFreshHandoff` | `SortableTab`、`InlineTab`、`TeamPanelRow`、`TeamMemberBeads`、`TeamGhostLeadRow`、`TeamCell` 共 6 處 | D 決定刪就要改這 6 個外殼，各有 `.fresh.test` |
| `useUnattendedStore` | 約 20 個 import（§0.4） | 只能瘦身，不能整檔刪 |
| `useRelayQuotaStore` | `useSessionRoots.ts`、`session-roots-lifecycle.ts`、`Steppers.tsx`、`TeamSettingsBlock.tsx`、`unattended-reader.ts` | task groups 依賴它的 root 資料；`TeamSettingsBlock` 在 quota 拿掉後可能只剩 cap／folders，要確認外殼仍會被掛（`team-settings.ts:36` `offersAny`） |

先前有過「777 刪功能弄丟 TeamPanelArea」的前例，這次每張 SPA PR 都該逐一檢查上表的外殼測試。外殼測試目前有：`TitleBar`（未見專屬測試，需確認）、`TeamPanel.*.test`、`ApprovalDialogHost.*.test`（14 檔）、`SortableTab.fresh.test`、`InlineTabList.fresh.test`。

### 共用狀態機：只有自動路徑會進入的狀態

op 狀態（`wire_relay.go:20-31`）：

- `awaiting_approval`：self 只有自動路徑會進入（手動的 `beginPerson` 直接寫成 `claimed`，`relay_person.go:47`）；member 只有「無人值守＋額度規則開＋池為 0」會進入（`relay_member.go:325-355`）。**這個狀態在手動／lead 命令路徑上不會出現**，但 `personApproveOpen`（`relay_person.go:69`）、`relay_begin.go:164-181`、`reconcileAwaitingOp`（`relay_close.go:110`）、`relay_report.go:360-372`、`relay_handler.go:172-181` 都為它保留了分支，刪除時要一併處理。
- `requested`：member 與手動 lead 命令都會進入，要留。
- `forwarded`：跨主機 member，要留。
- `claimed`／`writing`／`written`／`cleared`／`done`／`failed`／`cancelled`：共用。
- 理由欄位：`resumed`（`relay_report.go:61`）、`paused_no_quota`、`denied`／`timeout`（卡片）只有自動路徑；`half` 是自動閒置與 handoff 共用；`compacted` 在 `session.compact` hook 取消待決卡片時產生（`register.js:2244-2248`），卡片拿掉後不會再發生。
- mod 狀態：`beginning`／`awaiting` 仍會經過（手動路徑會短暫進入）；`awaiting` 之後的 `unanswered`、`idleAsk`、`halfBeginning` 等是自動專用旗標。

approval kind：`self_relay` 要留（手動路徑的核准紀錄）；`member_relay` 只有池額度用完時才建。

### 仍在執行的舊資料

- **mlab 上 id 開頭 b98b2160、`forwarded` 狀態的 member op**（2026-10-21 殘留；我沒有開那個 DB，只依指令描述）：
  - `ListActiveRelayOps`（`relay_store.go:181`）會把它列為進行中。
  - `handleInflight`（`handler.go:81-90`）會把它算進 `RelaysActive`，所以 `pdx setup` 的 `setupRelayGuard`（`setup.go:164-190`）每次都要 `--force`。
  - `ReleaseMember`（`release_store.go:21-26`）看到它會拒絕釋出那個 member。
  - 唯一索引 `relay_ops_one_open`（`relay_store.go:52-53`）讓該 session 的新接力回 `relay_open`。
  - `judgeRelayTimeout`（`relay_timeouts.go:51-100`）沒有 `forwarded` 的 case，所以不會自己逾時。
  - 可能收尾它的只有：遠端回報 `relay_failed`（`relay_forwarded.go:209`）、主機被移除（`relay_forwarded.go:246`）、`relay_moved`。
  - 這些程式都屬 C，拆自動接力不會動到它。但要知道它已經存在兩個多月，與這次拆除無關，可以單獨清。
- **進行中的 `awaiting_approval` op 與 `open` 的 `self_relay`／`member_relay` 卡**：
  - 刪掉 `member_relay_store.go` 的 in-transaction 關閉（`closeMemberRelay`、`CancelMemberRelayIfGone`，`:76,264`）後，沒有人再把 member op 從 `awaiting_approval` 推走。
  - self 的 reconcile（`relay_report.go:344-398`）只處理 self。
  - 因此要在刪除那張 PR 加一次性開機清理：取消這些 op 與卡片。我沒有證據 prod 現在有這種列，但無法驗證。
- **`relay_asks` 開著的列：**
  - 刪 `PruneRelayAsks`（`relay_ask_store.go:293`）之後這張表不會再清。
  - 建議表留著，停止寫入與讀取，不 `DROP`。
- **`session_pauses` 列：**
  - 刪掉 pause 後，prod 若還有 `cause='relay_unanswered'` 或 `quota` 的列，`peers/deliver_local.go:77-88` 的 gate 拆掉前會一直擋訊息。
  - 順序要先解除再拆（見 §5）。
- **跨主機 outbox 裡的 `relay_ask` 事實**（`team_facts`）：
  - 接收端的 `applyRelayAskIn`（`facts_relay_ask.go:28`）拆掉後，舊版本主機仍可能送 `relay_ask`。
  - 要確認 `facts_handler`（`facts_handler.go`）對未知 kind 的回應是丟棄而不是重試（我沒有逐行驗證，標為未確認）。

### daemon 與 mod 版本錯開

- **新 daemon ＋ 舊 mod（VERSION 9，仍會自動問）：**
  - `begin` 沒有 person token 時，daemon 應回 409 `self_relay_off`。舊 mod 會當成被拒，+10 個百分點才再問（`register.js:807-812`）。**不要回 404**，否則每次 turn 結束都會再 spawn 一次 `pdx relay begin`（只有 exit 13 才更新 `lastAskPct`，其他錯誤保持原狀）。
  - `ask` 若 404：`ask()`（`register.js:711-717`）只處理 exit 0 與 13，其他 exit 不更新 `lastAskPct`，**每個 turn 結束都再 spawn 一次** `pdx relay ask`。daemon 保留回 409 `relay_unsupported` 的行為（`relay_ask.go:111-116` 已有此碼，mod 在 `:715` 會把它當「已問過」）。
  - `/relay off｜on｜status` 打 `pdx relay self` 404：回「pdx relay self … 失敗」文字，無傷。
  - `pdx relay compacted --intercepted` 若 daemon 不再宣告 `idle_intercept`（`relay_handler.go:155-157`），舊 mod 不會攔截，無傷。
  - `hello.fresh_half`、`hello.waiting` 拿掉：舊 mod 判斷 `typeof … === 'object'`，缺欄位不報錯。
  - 舊 mod 在 hello 之後還可能收到 `idle_minutes`／`threshold`：daemon 如果不再給，`helloOK` 為真但門檻維持預設 70，仍會嘗試 `begin`，被 409 擋回。
  - 注意 `MinMemberAskModVersion=3`（`wire_relay_member.go:106`）：`asksForItself`（`notice_usage.go:218`）看到 mod 版本 ≥3 就**不送** 70% 使用量通知。新 mod 版本升到 10 之後依然 ≥3，若 daemon 還留著 `notice_usage.go` 而 mod 已不問，lead 會完全收不到通知（沒有人通知）。兩者要同一輪處理，或先刪 daemon 的這條判斷。
- **舊 daemon ＋ 新 mod（不再自動問）：**
  - 手動 `/relay`（`MinManualRelayModVersion=4`）、lead 命令（`MinMemberRelayModVersion=2`）、handoff（`MinHandoffModVersion=8`）所需最低版本，新 mod 版本 ≥ 9 都滿足。**VERSION 不能往下改。**
  - 舊 daemon 仍會對 member 發 `[pdx team] …申請接力` 通知（若 `member_auto` 為開），但新 mod 不會真的送 ask；lead 照做會得到 `no_open_ask`。
  - 舊 daemon 若發 `reask` 控制訊息：新 mod 必須保留吞掉它的 `session.receive` 分支（`register.js:1975-1979`，`member.js:22-29`），否則這行字會進到模型的 context。
  - 新 mod 必須保留：`hello.active_relay` 的恢復（`recoverLater`，`:1818`）、`session.receive` 的 control 訊息、`claim`。這是 member 與手動共用。
- **舊 SPA ＋ 新 daemon：**
  - capability 沒宣告時，SPA 的 `support`／`quotaSupport` 變成 `no`：隱藏按鈕、隱藏額度。但 task groups 的 root 也跟著停掉（§0.3）。
  - SPA 讀 `/api/hostconfig` 的 `relay` 欄位若少了 `self_solo` 等：`host-config-parse.ts:256-291` 嚴格解析會判成 problem。daemon 要繼續輸出（值恆為 false 或固定）直到舊 App 退場，這是 #3970 同類風險。
- **新 SPA ＋ 舊 daemon：**
  - 能力偵測是 capability 驅動，缺的功能不顯示；但新 SPA 不能假設 `relay.fresh`、`team.pause` 等事件已消失。

### 另外兩個行為改變

- `compaction.go:65-92`：`Managed` 目前是「self relay 開，或 member 且 member_auto 開 → false」。拆掉這兩個開關後恆為 true，意味著 mod 的自動壓縮與閒置壓縮攔截一定生效。prod 兩台是 false，不變；但別的主機若 host config 仍是預設（兩個都 true）就會從「接力管理」改成「壓縮管理」。需要先確認所有主機的 `relay` 列。
- `register.js:730` 與 `:2224` 的 `compactionPolicy()?.managed` 判斷也要跟著簡化。

## 5. 建議的拆法

規則是 ≤800 行 diff **或** ≤20 檔。純刪除的 diff 行數會很大，所以主要靠「檔數 ≤20」成立。總量大約是非測試 7,700 行、測試約 15,000 行，會超過 20 張。下面把 pause 家族拆兩張，其餘盡量一張一個主題。

先決條件（不寫程式）：

- **P0 決定（你）：** D 清單裡哪些留。至少要回答三題：無人值守開關本體留不留（§0.1）、`HalfHandoffMark` 對 `--handoff` 留不留、member 壓縮通知要不要保留。
- **P0 備註：** root 的替代來源要先有（§0.3），建議 `GET /api/team/roots` 或沿用 `unattended` 回應的 `quotas` 子欄位但改名；這是 SPA 刪 quota 的前置。

**順序原則：先關入口（mod），再關 daemon 的產生者，最後刪實作，SPA 最後。** 理由：mod 更新要透過 `pdx setup`，而 `setup` 在有進行中接力時會拒絕（`setup.go:161-190`），所以 mod 先走；daemon 保留相容 stub 一個版本；SPA 的舊 App 長期存在，最後才能動且要保留相容。

| PR | 內容 | 檔數／行數 | 依賴 |
|---|---|---|---|
| 1 | **mod：關入口。** `VERSION` 升 10；刪 `maybeBegin` 的門檻觸發、`maybeAsk`／`ask`／`recheckMember`、`idleFire`／`armIdle`、`halfLater`、`reaskBegin`／`takeReask`（但保留 reask 控制訊息的吞掉）、`interceptedLater`、`adoptWaitingLater`、`/relay off｜on｜status`、環境變數；`relay.test.ts` 與 `member.test.ts` 對應段落 | 約 5 檔；register.js 約 460 行，測試約 1815 行 | 無 |
| 2 | **daemon：停止產生。** hello 不再給 `idle_*`／`idle_intercept`／`fresh_half`／`waiting`；`begin` 對非 person 一律回 409 `self_relay_off`；`POST /api/relay/ask` 回 409 `relay_unsupported`；sweeper 不再呼叫 `noticeUsage`／`noticeIdle`／`settleAsks`；`/api/relay/self` 回固定值 | 約 10 檔 | 1（已部署；舊 mod 仍相容） |
| 3 | **刪 member ask 與通知：** `relay_ask*.go`、`facts_relay_ask.go`、`notice_idle.go`、`notice_usage.go` 的 A 部分、`compacted.go` 的通知與攔截、`relay_ask_deny.go`、路由、`pdx relay ask`／`--deny`／`awaitingApprovalLine`、`team_show_cmd` 的 ask 欄、`relay_ask_cmd_test` | 約 20 檔（src 9＋tests 13）；約 1500 行 src＋2500 行 test | 2 |
| 4 | **刪閒置半接力與 intercept：** `relay_half.go`、`relay_half_test`、`relay_half_card_test`、`relay_idle_test`、`relay_intercept_test`；`begin` 的 idle／half 驗證與分支；`mod_hello.idle_intercept` 讀寫；`wire_relay.go` 的常數 | 約 10 檔 | 3 |
| 5a | **刪暫停（上）：** pause 的 store 與核心（`pause_store`、`pause_enter_store`、`pause_resume*`、`pause_unanswered*`、`pause_member_store`、`pause_release*`）與對應測試；`relay_person.go:26-41` 的 `personResume`；`session_pauses` 改成讀取後忽略 | 約 20 檔 | 3、4 |
| 5b | **刪暫停（下）：** `pause_outbox`、`pause_handler`、`pause_lead_notice`、`pause_held`、`peers/pause_gate.go`＋`deliver_local.go:77-88`、`push/pause_push.go`、`wire_pause.go`、`GET /api/team/paused`、roster 的 `paused`；**先**開機時清掉所有 `session_pauses` 列 | 約 20 檔 | 5a |
| 6 | **刪額度與 member 池：** `quota.go` 的 A、`quota_handler.go` 的 A、`member_relay.go`、`member_relay_store.go`、`memberRelayGate`、`hostconfig/relay_quota.go`、`wire_quota.go`、rq 測試；**加開機清理：** 取消所有 `awaiting_approval` op 與 open 的 `self_relay`／`member_relay` 卡、關閉 open 的 `relay_asks`；`PUT /api/team/relay-quota` | 約 18 檔 | 5b；需 P0 的 root 替代來源 |
| 7 | **刪無人值守的接力部分：** `beginApproved`、`autoApprove` 的 relay kind、`CreateSelfRelayOrPause`、`store_unattended` 的自動核准查詢、`relay_ask_unattended`（若 3 沒刪）；開關本體依 P0 決定 | 約 8 檔 | 6，P0 |
| 8 | **hostconfig：** 拿掉 `self_solo`／`self_lead`／`member_auto`，`normalizeRelay` 容忍舊 key、輸出固定值；`compaction.go` 的 `Managed` 簡化；`RelayThresholdPct` 等常數；`session_prefs` | 約 8 檔 | 7；先確認所有主機的 `relay` 列 |
| 9 | **SPA（卡片）：** `ApprovalDialogHost` 的 self_relay／member_relay／unanswered 分支、`RelayBrief`、`approval-unanswered`／`approval-reread`、`types.ts`、相關 `ApprovalDialogHost.*.test` | 約 20 檔 | 6 之後；舊 App 仍相容 |
| 10 | **SPA（額度與暫停）：** `UnattendedQuotaSection`／`HeldSection`／`PausedSection`、`relay-quota-*`、`paused-*`、`PauseReleaseButton`、`Steppers`／`TeamSettingsBlock` 的 quota、`TeamPanelRow` 的 paused 列；`useUnattendedStore` 瘦身；**root 改用新來源** | 約 20 檔，拆成 10a（額度）與 10b（暫停＋root）較穩 | 5b、6、P0 |
| 11 | **SPA（設定頁）：** `RelaySection` 的 toggle、`host-config-api`／`parse`／`store` 的三個欄位（保留舊值容忍） | 約 8 檔 | 8 |
| 12 | **CLI 收尾：** `pdx relay self`／`fresh`／`compacted` 的 A 部分、`device_scope.go` 兩條、`relay.go` 旗標與 usage、`compact_cmd.go` 的「接力」值 | 約 8 檔 | 8 |
| 13 | **文件與 i18n：** `SKILL.md`（§1.6）、`CLAUDE.md`、`unattended.quota.*`／`paused.*`／`relay.half.*`／`approval.dialog.*` 與 `hosts.relay.*` 的 A 部分、CHANGELOG | 約 6 檔 | 全部 |
| D 另行 | 依 P0：無人值守開關（`UnattendedPanel` 等）、fresh half 表面、`team.decision_log.v1` | | P0 |

順序要點：

- 先 mod 後 daemon，再 SPA。
- PR 5b 之前必須先有「清掉 `session_pauses` 列」的開機步驟。
- PR 6 之前必須有 root 的替代來源，否則 task groups 與 notifylabel 壞掉。
- 每張 SPA PR 都要附孤兒掛載檢查（§4 的表）。

## 6. 與「約 7,000 行」對照

| | 文件／doc | 我的數字 |
|---|---|---|
| 非測試，A 整檔 | — | team 內 4167；加 peers／push／wire／hostconfig 462，共 4629 |
| 非測試，B 可刪 | — | Go 約 924＋CLI 約 185＋mod 約 460＋SPA 約 480，約 2050 |
| 非測試 A＋B 合計 | 約 7000（`24-background-compaction.md:20`） | 約 7,700（含 SPA 的 A 整檔 1014） |
| D（要你決定） | 未計 | daemon 約 1100＋135；SPA 1341＋420，合計約 3,000 |
| 測試 A | 約 11,000（只算 team 模組） | Go 約 10,302＋mod 至少 1815＋SPA 約 2663，約 14,800（未含 B 檔裡混的測試，也未含 D 的約 7,200） |

結論：量級上「約 7,000」站得住，我算到約 7,700（不含 D）。

兩處要修正文件的說法：

- `24-background-compaction.md:130` 的 6946 行（team 模組 relay 相關非測試）我重現不了。`relay_*.go` 非測試只有 5392 行，其中有 C 類（`relay_claim`、`relay_member`、`relay_forwarded`、`relay_moved`、`relay_person` 等）約 2053 行。所以那個數字把要留的混進去了。
- 該文件 `:223` 與 `:221` 的「期 1：mod 端關掉」描述裡，把 `maybeBegin`／ask 階梯／`armIdle` 說成 `register.js:643-760`。實際是 `:645-751` 加 `:1582-1636` 的 idle，範圍不連續。「mod 協定版本升到 10」可行，但不能降到 8 以下（§4）。
- 該文件說「member 不是自動而是 lead 手動命令」的推論（`:148`）成立：`beginPerson` 與 `createMemberRelayFor` 都不會寫 `mode`／`used_percentage`。我沒有開 DB 驗證。

## 7. 沒核對與不確定的地方

- 我沒有開任何 DB，prod 的 `relay_asks`、`session_pauses`、`relay_ops` 實際列數都沒查。b98b2160 的敘述只依你的指令。
- B 檔的「約」數字（`store_unattended.go`、`module.go`、`relay_report.go`、`relay_handler.go` 的 hello 欄位）是讀過區塊後的估計，不是逐行。
- `relay.test.ts` 的 1326 是下限（只算整段是 A 的區塊），`:1542-1700` 等段的自動內容沒拆。
- `facts_handler` 對未知 fact kind 的處理、`TitleBar` 是否有專屬測試，都沒確認。
- `hostconfig` 的 `relay_quota` PUT 路由沒有 SPA 呼叫端，但手機端或 CLI 之外的客戶端我看不到。
- 我只讀了 `docs/specs` 裡兩份（rq2、member-relay-ask）的相關段落，lead-team-relay-spec 與 relay-quota-spec-plan 只靠程式註解裡的引用判斷「誰發起」。
- `device_scope.go:59,61` 讓手機可呼叫 `PUT /api/team/relay-quota` 與 `POST /api/relay/self`；手機 App 是否真有呼叫，SPA 原始碼裡找不到，原生 App 沒看。

**我沒做的：** 沒有跑測試或建置，沒有開 prod DB，沒有讀 `docs/specs` 全文。
**要小心：** 自動接力已死，但「無人值守模式」與 root 讀取還有別的消費者（watch、lead／adopt／spawn 拒絕、task groups）。沒先決定 D 與替代 root 來源就動手，會把這些一起弄壞。
