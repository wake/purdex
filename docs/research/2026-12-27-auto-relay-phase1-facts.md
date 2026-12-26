# 自動接力退場第 1 期（釘死）：查證到的事實

> 2026-12-27 的唯讀查證（subagent），基準 `431709a10` 的 Go 與 SPA 程式。給第 1 期的計畫用。

我只讀檔，沒改任何檔，也沒跑測試、建置或 git。路徑都省略前綴 `/Users/wake/Workspace/wake/purdex/`。`internal/module/hostconfig` 簡寫為 `hc/`，`internal/module/team` 簡寫為 `team/`。

## 先說會影響計畫的幾個發現

1. team 模組取得開關的唯一入口是 `m.switches.RelaySwitches()`。它在 `team/module.go:508-515` 從 registry 取 `hostconfig.RelaySwitchesKey`，只有 5 處呼叫：`team/relay_handler.go:64`（`memberAutoOn`）、`:94`（`selfRelayState`）、`team/relay_begin.go:103`、`team/compaction.go:65`、`team/spawn_resources.go:39`。額度規則只有 `team/quota.go:269` 一處讀。
2. `RelaySwitches()` 回傳的結構還帶 `SpawnResourceCheck`（`hc/relay.go:39`）。釘死時如果整包回傳 `RelaySwitches{}`，`spawn_resources.go:39` 會壞。`hc/relay_test.go:203` 的 `TestRelaySwitches_SpawnResourceCheck` 斷言它在 PUT 後為 true。
3. `hc/relay.go:229` 的 `RelaySwitches()` 與 GET 走的路徑不同。GET 走 `readRelay`（`hc/relay.go:195`）加 `relaySwitchesOf`（`:99`，預設 true）。從未寫過的 key 走 `emptyFor`，回常數 `relaySwitchesJSON`（`hc/handler.go:79`、`hc/relay.go:64`），內容是 `{"self_solo":true,"self_lead":true}`。
   - spec §3.1 要「GET 回 false」，所以要另外處理 `emptyFor`、`readRelay` 與 PUT 回應，不能只改 `RelaySwitches()`。這點我沒查出 spec 預期怎麼做，沒確認。
4. `member_auto` 的序列化規則在 `hc/relay.go:51`：只有 false 才寫進 JSON。釘死後 GET 會輸出 `member_auto:false`，所以三個 key 都在。SPA 在 `member_auto` 缺少時會判成 true（見第 5 組）。
5. `memberAutoOn` 在 `m.switches == nil` 時回 true（`team/relay_handler.go:55-57`，測試 `team/member_auto_test.go:58`）。釘死如果只做在 hostconfig，這條「沒有 reader」的路徑不受影響。
6. `team/boot_test.go:13` 的 `wantBootOrder` 寫死了開機步驟順序。新增清理步驟必須同步改它。

## 1. hostconfig 測試與其他引用

### 1.1 會被釘死影響的 hostconfig 測試（斷言 true 的行數）

- `hc/relay_test.go`
  - `TestRelaySwitches_DefaultsPutAndReader`（`:21`）
    - `:23-25` 斷言預設等於 `DefaultRelaySwitches`。
    - `:30-32` PUT `self_solo:false` 後，讀到 `{false,true,true}`，即 `SelfLead` 與 `MemberAuto` 為 true。
    - `:29`、`:36`、`:41` 斷言 PUT／GET 回傳 `self_lead:true`。
  - `TestInit_RegistersRelaySwitchReader`（`:59`）：`:68-70` 經 registry 讀到 `DefaultRelaySwitches`。
  - `TestGetHostConfig_RelayDefaultUnchanged`（`:136`）：用 `relaySwitchesJSON` 與 `json.Marshal(DefaultRelaySwitches)` 逐位元比對（`:139-147`）。
  - `TestRelayPrompts_DefaultsAndStored`（`:153`）：`:165-167` 斷言 `RelaySwitches()` 等於 `{false,true,true}`。
  - `TestRelaySwitches_IgnoreABadStoredPrompt`（`:174`）：`:181-183` 同上。
  - `TestPutRelay_RestoreDefaultClearsTheKey`（`:189`）：`:195` 回應含 `relaySwitchesJSON`。
  - `TestRelaySwitches_SpawnResourceCheck`（`:203`）：`:211`、`:222` 的回應含 `self_solo:true,self_lead:true`。
- `hc/relay_member_auto_test.go`
  - `TestRelayMemberAuto_PutAndStore`（`:13`）：`:22` 與 `:47` 斷言 `sw.MemberAuto` 為 true，`:19`、`:30`、`:40` 斷言 JSON 含 `self_lead:true`。
  - `TestRelayMemberAuto_GetDefaultsAndBadRow`（`:63`）：`:66` 斷言 GET 預設為 true。
  - `TestRelayMemberAuto_ReaderErrorsOnBadStoredValue`（`:75`）：斷言儲存值壞掉時 `RelaySwitches()` 回 error。這條釘死後要決定保不保留。
  - `TestRelayMemberAuto_PromptsSurviveAFalsePut`（`:85`）：`:94` 斷言 false，釘死後仍成立。
- `hc/relay_quota_test.go`
  - `TestRelayQuota_DefaultsOffAndRoundTrips`（`:13`）：`:27-29` 存 `rule:true` 後斷言 `RelayQuotaRule()` 為 true。
  - `TestRelayQuota_AStoredGarbageValueIsAnErrorNotOn`（`:44`）：`:48-51` 斷言 error 且為 false。
  - `TestRelayQuota_AnOlderAppsRelayPutLeavesTheRuleOn`（`:55`）：`:61-63` 斷言規則仍為 true。
- `hc/read_test.go`
  - `TestReadRelay_ABadPromptBodyIsDroppedAlone`（`:258`）：`:270`、`:275` 斷言 `readRelay` 的 `items` 含 `SelfLead:true`、`MemberAuto:true`。
  - `TestRead_AValidValueReadsAsNormalized`（`:28`）：`:45` 以 `{"relay", ...}` 案例比對。
  - `TestReadRelay_SwitchesFailClosed`（`:244`）斷言壞值時三個都 false，釘死後仍成立。
- 斷言 GET 整包 JSON 的測試：
  - `hc/handler_test.go:25`（`TestHandlerGetEmpty`，空庫輸出 `self_solo:true,self_lead:true`）。
  - `hc/unattended_test.go:309`（`TestHostConfig_GetAndPutNeverSeeUnattended`，同一字串）。
  - `hc/handler_read_test.go:75`（`TestHandlerGet_MixedRowsAnswerTheGoodOnesAndDropped`，`self_lead:true`）。
  - 這三處會受「GET 回 false」影響。
- 不受影響：`hc/compaction_test.go:111` 只是 PUT relay 後檢查 compaction 沒被動到。

### 1.2 其他地方的引用

`cmd/` 完全沒有引用 `DefaultRelaySwitches`、`RelaySwitches{`、`RelaySwitches()`、`RelayQuotaRule()`。`cmd/pdx/plugin/prompts_test.go:32` 只用 `team.DefaultRelayPromptBodies`，那是另一個符號。

非測試程式（`internal/`）：
- `RelaySwitches()` 共 5 處，位置見上方「先說」第 1 點。
- `RelayQuotaRule()` 共 1 處：`team/quota.go:269`。
- `DefaultRelaySwitches` 與 `hostconfig.RelaySwitches{` 在 hostconfig 以外沒有非測試使用。

測試（都在 `internal/module/team/`，共 11 個檔）：
- `hostconfig.DefaultRelaySwitches` 共 7 處：
  - `relay_role_test.go:55`、`:86`
  - `member_auto_test.go:18`
  - `relay_handler_test.go:143`、`:223`
  - `handler_test.go:516`
  - `manual_member_relay_test.go:270`（`_ =`，沒有實際作用）
- `hostconfig.RelaySwitches{` 共 14 處：
  - `relay_role_test.go:14`（`everySwitch`）、`:118`、`:130`、`:276`
  - `member_auto_test.go:40`
  - `compaction_handler_test.go:69`、`:135`
  - `relay_half_test.go:105`
  - `unattended_test.go:248`
  - `relay_handler_test.go:141`、`:219`
  - `modread_compaction_test.go:19`
  - `release_handler_test.go:78`、`:84`
- `RelayQuotaRule()` 只有假 reader：`rq1b_test.go:24`。

### 1.3 team 測試用假 reader，不走真 hostconfig

team 的測試全部用假的注入。
- `team/handler_test.go:336-340` 定義 `fakeSwitches.RelaySwitches()`。
- `handler_test.go:516` 在 `newFixture` 建立 `&fakeSwitches{sw: hostconfig.DefaultRelaySwitches}`。
- `handler_test.go:520` 與 `:525` 把假 reader 註冊到 `hostconfig.RelaySwitchesKey` 與 `hostconfig.RelayQuotaKey`。
- 額度規則用 `fakeQuotaRule`（`rq1b_test.go:24`），測試以 `f.qrule.set(true, nil)` 開啟。例子有 `rq2a_test.go:132`、`pause_enter_test.go:70`、`pause_member_test.go:151`。
- 開關用 `f.switches.set(...)`，例如 `relay_handler_test.go:141`。

因此 hostconfig 層的釘死不會讓 team 現有測試變紅。這也代表 team 測試不能證明釘死有效。

team 裡有 3 個測試用真的 `hostconfig.New()`，但只用於 prompts 或 unattended，不碰三個開關：`team/relay_prompts_handler_test.go:69`、`team/unattended_handler_test.go:23-25`、`internal/module/peers/personas_pool_test.go:110`。`internal/module/watch/wake_settings_test.go:42` 也用真的，但不碰這些開關。

## 2. 一次性清理要用的 store 函式

### 2.1 現成函式

**(a) 把 open 核准卡關成取消**
- `(*Store).CloseIfOpen(id string, c Close) (team.Approval, bool, error)`，在 `team/store.go:653`。實作是 `closeWhere`（`:676`）。這個函式有 CAS（只在 `state='open'` 時更新），只更新資料庫，不廣播。
- 對 `member_relay` 卡，`closeWhere` 會轉給 `closeMemberRelay`（`team/member_relay_store.go:76`），同一個交易把 op 一起搬走。
- 模組層：`(*Module).closeAs(id, Close{State: team.StateCancelled, DecidedAt: now})`，在 `team/module.go:767`。
  - 它經 `closeWith`（`:781`）與 `closeWithOp`（`:787`）呼叫 `announceClosed`（`:802`）。
  - `announceClosed` 會廣播 `closed` 事件、喚醒 long-poll、取消 held 狀態，並呼叫 `afterClose`（`team/relay_close.go:23`）。
  - 開機時已有同樣用法：`team/relay_report.go:366`（abandoned）、`team/member_relay.go:98`。
- 找開著的卡用 `(*Store).ListOpen()`（`team/store.go:788`）。

**(b) 取消 `awaiting_approval` 的 relay op**
- 沒有單獨的「取消 op」公開函式，通常靠關卡片連動。
  - self_relay 卡：`afterClose` 取得 `RelayOpByRequest`（`team/relay_store.go:169`），再呼叫 `ReportRelay(opID, RelayReport{State: RelayCancelled, ...})`（`team/relay_store_report.go:190`）。
  - member_relay 卡：`closeMemberRelay` 內的 `moveOpWithRowIn`（`team/member_relay_store.go:54`）在同一交易搬 op。
  - 狀態對應見 `opReportForClosedRow`（`team/relay_close.go:60`）：cancelled 與 abandoned 都變成 `cancelled{abandoned}`。
- 直接取消 op 可用 `(*Store).ReportRelay`。轉換表允許 `awaiting_approval → cancelled`（`team/relay_store_report.go:26-29`）。它會呼叫 `queueRelayFailedIn`、`notifyOp`，必要時 `onFacts` 與 `onCommands`，不會自己廣播 approval 事件。
- 另有 `CancelMemberRelayIfGone`（`team/member_relay_store.go:264`）與 `PauseHeldRow`（`team/pause_member_store.go:62`），但這兩個有條件，不適合無條件清理。
- 孤兒 op（沒有對應卡片）：`reconcileAwaitingOp`（`team/relay_close.go:110`）會把它取消成 `abandoned`。開機的 `reconcileRelays` 已處理。

**(c) 清 `session_pauses` 與附表**
- 實際表名與建表位置都在 `team/pause_store.go:25-58`：`session_pauses`、`pause_outbox`、`pause_bounces`、`pause_release_tokens`。
- 沒有一個函式能一次靜默清光四張表。現有的刪除都不符合：
  - `ResumePauses(scope, at, newMod, newToken)`（`team/pause_resume_store.go:61`）。`ResumeScope{All:true}` 只選 cause 為 `quota` 或 `lead` 的列（`:36-37`，`relay_unanswered` 不會被選到）。它還會在 `pause_outbox` 寫通知、解除權杖與 reask 控制，不是靜默清除。
  - `endUnansweredPauseIn`（`team/pause_unanswered_store.go:122`）只刪 `relay_unanswered` 一種 cause，並寫通知。
  - `DeletePauseOutbox(seq)`（`team/pause_outbox.go:57`）一次刪一列。
  - `PruneReleaseTokens(before)`（`team/pause_resume_store.go:271`）只刪過期的權杖。
  - `pause_bounces` 只有隨 session 刪除的 `DELETE ... WHERE session_id = ?`。
- 結論：靜默清除需要新寫一個 store 函式，在單一交易內 `DELETE` 四張表。要不要通知被暫停的 session，spec 沒寫，我沒確認。

**(d) 關掉 open 的 `relay_asks`**
- `WithdrawRelayAsk(sessionID, reason, now) (bool, error)`，在 `team/relay_ask_store.go:219`，關單一 session 的 open ask。
- `WithdrawAsksOfInactiveMembers(now) (int64, error)`，在 `:201`，只關「成員已不在」的 ask。
- 兩者都呼叫未導出的 `closeAsksIn(tx, cond, args, reason, now, text)`（`:171`）。它把 `state='open'` 的列改成 `withdrawn`，並對 `unanswered_at>0` 的 ask 呼叫 `endUnansweredPauseIn`，所以會順便刪 `relay_unanswered` 暫停並寫通知。
- 沒有「關全部 open」的公開函式。要寫的話可以在 store 內呼叫 `closeAsksIn(tx, "1=1", nil, reason, now, text)`。
- 這些 store 函式都不廣播。
- 順序提醒：要先關 asks，再關卡片與暫停。

### 2.2 `Module.Init`、`Module.Start` 與 `reconcileAfterBootGrace`

- `Init`（`team/module.go:479-596`）只做接線，沒有資料修正：建立 limiter 與 channel；註冊 pauseGate；從 registry 取 origins、sender、switches（`:508-515`）、prompts、compaction、unattended、quotaRule（`:528`，選配）；`initSpawn`；開 `team.db`（`OpenStore`）；設 `store.onCommands`、`onFacts`、`opChanged` 等回呼；載入 `LoadModHello`；註冊一批 registry 服務。
- `Start`（`team/module.go:687`）：
  1. 設 `bootAt`。
  2. 呼叫 `bootReconcile()`。
  3. 訂閱 turn end 與 snapshot。
  4. 啟動 5 個 goroutine：`runNotices`、`runPauseOutbox`、`runSweeper`、`runRetention`、`runRoster`。
  5. `expireCommands`。
  6. 啟動各 pump。
- `bootReconcile` 的步驟表在 `team/boot.go:54-92`：`relay dir`、`leases`（唯一 fatal）、`roster baseline`、`relay`（`reconcileRelays`）、`kill recover`、`spawn resume`、`unattended`、`pauses`。
- `reconcileAfterBootGrace`（`team/relay_reconcile.go:212`）不適合放清理。它在 `bootAt + BootGraceS` 之後、第一次 liveness tick 才執行，只重跑「已 claimed 之後的 op 與 frame 對帳」（`reconcileOpsFromFrames`）。它依賴 registry 與 frame，不是一次性資料清理，而且延遲 30 秒。

### 2.3 最適合放清理的位置

建議在 `bootSteps()` 加一個新步驟，放在 `"roster baseline"` 之後、`"relay"` 之前，設為非 fatal。理由：
- `"unattended"` 步驟（`team/boot.go:70-79`）在無人值守開啟時會 `sweepUnattended("boot")` 自動核准還開著的卡。清理必須在它之前，否則舊備份還原後的 open 卡會先被核准。
- `"roster baseline"` 的註解寫明它要在所有寫入之前，這樣清理造成的名冊變化才會被公告。
- `"relay"` 步驟（`reconcileRelays`，`team/relay_report.go:344`）會處理 open 卡與 op。先清掉殘留，它剩下的工作更簡單。
- `"pauses"` 步驟（`reconcilePauses(true)`）在無人值守關閉時會恢復 `quota` 與 `lead` 的暫停，但不處理 `relay_unanswered`，所以清理不能指望它。
- 開機步驟用 `createMu` 保護（`reconcileRelays` 與 `unattended` 步驟都拿它），新步驟也要拿。
- 冪等：每次先 `ListOpen` 與查表，沒有殘留就是空操作。
- `team/boot_test.go:13` 的 `wantBootOrder` 要同步加上新步驟名。
- 好處是步驟表是「開機修正的唯一入口」，註解（`boot.go:11`）也寫了順序是狀態機之間的契約。

## 3. 釘死後自動成立的五件事，現有測試涵蓋情況

先說前提：以下所有測試的開關都來自假 reader，是「開關關閉時的行為」，不是「真 hostconfig 被釘死」。真正證明釘死的 hostconfig 層測試要新寫。

**(a) `POST /api/relay/begin` 無 person token、開關關時回 409 `self_relay_off`：有涵蓋。**
- `team/relay_handler_test.go:128` 的 `TestRelayBegin_Refusals`，`:141-142` 設 `SelfSolo:false` 後斷言 409 `ErrSelfRelayOff`。
- `team/relay_role_test.go:115` 的 `TestRelayHello_LeadReadsTheLeadSwitch`，`:126` 斷言 lead 的 `self_lead` 關時為 409 `self_relay_off`。
- `team/unattended_test.go:237` 的 `TestRelayBegin_UnattendedMemberPausedOrOffRaisesNothing`，`:248` 用 `RelaySwitches{}`（三個全關）。
- `team/relay_half_test.go:103` 的 `TestHalfBegin_TheSwitchRefusalsApply`，`:107` 斷言 409 `self_relay_off`。
- `team/manual_member_relay_test.go:57` 的 `TestManualBegin_ALocalMemberOpensACardUnderTheOrdinarySwitch`，`:65` 斷言 manual 的 member 在 `SelfSolo:false` 時為 409 `self_relay_off`。
- `team/release_handler_test.go:68-70` 是表驅動的 off 案例。
- 實作在 `team/relay_begin.go:116-123`。person token 會跳過開關檢查（`:114`）。
- 例外要寫進計畫：member 角色且非 manual 時，回的是 409 `member_relay_is_leads`，不是 `self_relay_off`（`relay_begin.go:119-121`；測試 `unattended_test.go:242` 與 `relay_role_test.go:65` 的 `TestRelayBegin_MemberIsRefused`）。

**(b) `POST /api/relay/ask` 在 `member_auto` 關時：有涵蓋。**
- `writeMemberAutoOff`（`team/relay_ask.go:113-115`）回 HTTP 409，錯誤碼 `relay_unsupported`（`team.ErrRelayUnsupported`，`internal/team/wire_relay_member.go:64`）。
- 但只對「在本機活躍的 member」與「遠端 member」回這個：`relay_ask.go:41-44`（遠端）與 `:55-64`（本機）。非 member 仍照舊回 409 `not_member`。lead 也是 `not_member`。
- 測試：
  - `team/member_auto_test.go:122` 的 `TestMemberAuto_AskIsRefusedForAMemberWhileOff`，斷言 409 `relay_unsupported`，也斷言非 member 與 lead 仍是 `not_member`。
  - `team/member_auto_test.go:150` 的 `TestMemberAuto_RemoteMemberAskIsRefusedBeforeTheForward`，遠端 member 同樣 409，且沒有轉發。
  - `team/member_auto_test.go:233` 的 `TestMemberAuto_OpenAskIsNotRetriedOrAcceptedWhileOff`。
- CLI：`cmd/pdx/relay_ask_cmd_test.go:61` 的 `TestRelayCmd_AskRefusalsAreExit13WithTheCodeLast`，包含 `ErrRelayUnsupported`，exit 13。
- mod：`maybeAsk`（`cmd/pdx/plugin/purdex/hooks/register.js:686`）開頭沒有任何開關旗標。它只檢查：
  - 門檻：`u.percent < s.threshold`（`:688`）。
  - 成長下限：`s.floor`（`:689`）。
  - `s.lastAskPct`：`>= LAST_ASK_PCT`（90）或 `< lastAskPct + REASK_POINTS`（10）（`:690`）。
  - 以及 `helloOK`、`role`、`state`、`askBusy`（`:693-694`）。
- `ask()`（`register.js:705`）在 exit 13 且 stderr 碼為 `relay_open` 或 `relay_unsupported` 時，設 `s.lastAskPct = u.percent`（`:715`）。所以不會每個回合再問，要再漲 10 個百分點，或超過 90% 就不再問。
- 不認得的碼（例如 `bad_request`、404）、exit 20 與 exit 1 不會記，下個回合會再問，見 `relay.test.ts:455`。
- 測試：`relay.test.ts:440-451` 的 `a 409 relay_unsupported also waits for +10 points`（迴圈裡的兩個案例之一），驗證問一次後，同百分比不再問，漲到 80% 才第二次。
- 這也證實 spec §4.1 的說法：新 daemon 對舊 mod 若回 404，舊 mod 會每回合再問。

**(c) lead 的 `POST /api/team/relays` 在額度規則關時不扣額度、不建卡、不暫停 member：有涵蓋。**
- `team/rq2b_test.go:33` 的 `TestRelayCreate_GateTable`，「rule off」案例（`:44`）斷言：201，op 為 `requested`，池額度不變（3）、沒有 `member_relay` 卡、有控制訊息。
- `team/pause_member_test.go:93` 的 `TestMemberPause_OnlyAnEmptyPoolWhileUnattendedPauses`，「rule off」案例在池為 0 時仍是 `requested`，且 `len(f.pauses()) != 0 || len(f.outbox()) != 0` 為假（`:114`），即不暫停。
- `team/rq1b_test.go:63` 的 `TestQuotaRule_OffSpendsNothing`：規則關時 self 額度不扣。
- `team/pause_enter_test.go:204` 的 `TestPauseEnter_OnlyWithTheSwitchAndTheRuleOn`：規則關時不進入暫停。

**(d) 無人值守開著、self relay 開關關時不會自動核准接力：有涵蓋。**
- `team/unattended_test.go:237` 的 `TestRelayBegin_UnattendedMemberPausedOrOffRaisesNothing`：`f.unatt.set(true)`，再設 `RelaySwitches{}`，斷言 409 `self_relay_off`，`ListOpen()` 為空，事件數為 0。
- 另見 `team/relay_half_test.go:150` 的 `TestIdleCard_SwitchOnSplitsOnTheModVersion`（規則關、開關開的卡）。
- 沒有涵蓋：member_auto 關時，遠端 `acceptAskUnattended`（`team/relay_ask_unattended.go:36`）不自動接受 ask，`TestMemberAuto_AskIsRefusedForAMemberWhileOff` 在 `:123` 用 `gateFixture(t, true, true, 2)` 建好無人值守並斷言沒有 op（`:136`），算有涵蓋。

**(e) `compaction.go` 的 `Managed` 在兩個開關都關時為 true：有涵蓋，但要留意條件。**
- 實作在 `team/compaction.go:88-93`：`Managed` 預設 true；只有 `role==member && memberAuto`，或 `state=="on"` 時才變 false。`state=="on"` 還要 `selfRelayState` 回 on，member 角色永遠回 off（`relay_handler.go:91-93`）。
- `team/compaction_handler_test.go:46` 的 `TestCompactionView_Table`：`:69` 設 `RelaySwitches{}` 並先 `f.memberAuto(false)`（`:63`），涵蓋 none／lead／member 三種角色，斷言 `Managed` 為 true。
- `team/compaction_handler_test.go:133` 的 `TestCompactionView_HostConfigUnreadableUsesTheDefaults`，`:135-140` 斷言 `Managed`。
- `team/modread_compaction_test.go:13` 的 `TestModReader_CarriesTheEffectiveCompaction`（`:19`），比對與 `compactionView` 一致。
- 反向測試（開關開時 `Managed` 為 false）：`compaction_handler_test.go:96`（`SelfRelayOnIsNotManaged`）與 `:114`（`MemberAutoOnIsNotManaged`）。釘死後這兩條，如果仍用假 reader，仍會綠。要不要在刪除期處理，spec 沒寫。

## 4. 要留下來的三條路：最接近端到端的測試

### (a) 使用者手動 `/relay`（person token，`beginPerson`）

- Daemon（Go），`team/relay_person_test.go`：
  - `TestPersonRelay_BeginIsApprovedAtOnce`（`:49`）：mint token → `beginPerson` → 201，卡由 person 核准，token 失效，沒有 `opened` 廣播。走到 begin 為止，沒有 claim 以後的步驟。
  - `TestPersonRelay_TheSwitchesDoNotApply`（`:120`）：`everySwitch` 每種開關組合，包含 self 全關，person begin 都被核准。這是釘死後 `/relay` 仍可用的關鍵測試。
  - `TestPersonRelay_AnOpenCardIsApprovedByThePerson`（`:68`）、`TestPersonRelay_ReleasesThePauseWithoutAReask`（`:151`）。
  - 後半段（claim 到 done）在 `team/relay_report_test.go:44` 的 `TestRelayReport_ForwardPathLineageAndTitle`（`f.begin` 加 `f.decide approve`，走 writing、written、cleared、done）。這是 self op 一般路徑，不是 person 專用。我沒找到 person begin 一路到 done 的單一測試，標為沒確認。
- CLI（`cmd/pdx`）：
  - `relay_person_cmd_test.go:17` 的 `TestRelayCmd_BeginPersonFlagReachesTheRequest`。
  - `relay_person_cmd_test.go:39`（拒絕時 exit 13）、`:75`（`pdx relay person` 印 token）。
- mod：
  - `relay.test.ts:2699`：`/relay now sends --manual`，同時驗證帶 `--person` token、先呼叫 `relay person`。
  - `relay.test.ts:2813`：`/relay whose begin the daemon approved at once ... goes straight to the write prompt`，走到送出寫入 prompt。
  - `relay.test.ts:2764`（有 open 卡時核准該卡）、`:2801`（無 token 時不接力）。
  - 完整走到 `/clear` 的 person 專用單一測試，我沒找到。

### (b) lead 命令 member 接力（`handleRelayCreate` → claim → 完成，含 `pdx relay <ref> --wait`）

- Daemon（Go）：
  - `team/relay_member_test.go:104` 的 `TestRelayCreate_OpensARequestedOpBoundToTheMember`：create 到 `requested`，含重放與 `relay_open`。
  - `team/relay_claim_test.go:76` 的 `TestClaim_IsIdempotentAndCarriesTheLead`：claim。
  - `team/relay_member_test.go:294` 的 `TestCleared_MemberOpBindsToItsProcStart`：到 cleared。
  - `team/rq2b_test.go:33` 的 `TestRelayCreate_GateTable`：create 加控制訊息。
  - 跨主機：`team/commands_relay_handler_test.go:37`、`team/commands_relay_test.go:59`。
  - 沒有單一 Go 測試把 create → claim → writing → written → cleared → done 串在一起，成員路徑要靠上面幾條拼。
- CLI（`cmd/pdx`）：
  - `relay_member_cmd_test.go:126` 的 `TestRelayCmd_MemberRelayPrintsTheOpExit0`。
  - `relay_member_cmd_test.go:213`（`WaitMapping`）、`:239`、`:252`、`:260`（`--wait` 的各種結束碼）。
  - `relay_member_progress_test.go:23` 的 `TestRelayCmd_WaitPrintsOneLinePerStateChangeInOrder`：輪詢到 requested、已看到、claimed、writing、written、cleared、done，最後 exit 0，這是最接近端到端的 CLI 測試。
- mod：
  - `member.test.ts:138`：control 在閒置時到達，立刻 `seen` 與 `claim`，送出寫入 prompt。
  - `member.test.ts:844` 的 `RT-3c T39: a member op without the handoff mode still clears`：從 control 收到，到寫檔、到 `clear` 指令，是最完整的一條。
  - `member.test.ts:95`（只認有標記且來自 peer 的 control）、`:162`（claim 失敗什麼都不做）。

### (c) `pdx kill <ref> --handoff`

- Daemon（Go），`team/relay_handoff_test.go`：
  - `TestHandoffKill_OpensAHandoffOpAndSendsTheControl`（`:88`）。
  - `TestHandoffKill_WrittenKillsTheMemberAndTellsTheLeadOnce`（`:163`）：`killHandoff`、`walkHandoff`（claim、writing）、寫檔、`written`，斷言成員被 kill、lead 收到一則「已交接」通知。這是最完整的端到端。
  - 另見 `:144`（written 與 kill 的 claim 同交易）、`:196`（簽號失敗）、`:220`、`:326`（開機還原）、`:110`（拒絕）。
- CLI（`cmd/pdx`）：
  - `team_cmd_test.go:769` 的 `TestKillCmd_HandoffPostsAndWaitsForTheClosedMember`：送 `handoff:true`，追蹤 op，成員關閉後 exit 0。
  - `team_cmd_test.go:785`（不成功時 exit 非 0）、`:801`（不回應 14，被拒 13）。
- mod：`member.test.ts:801` 的 `RT-3c T39: a handoff claim writes the file, reports written, and does not clear, half, or ask`；`member.test.ts:822`（reuse 時不寫檔）與 `:833`。

## 5. App 這一側

### 5.1 `RelaySection.tsx`

- 三個切換鈕（都在 `spa/src/components/hosts/RelaySection.tsx`）：
  - `self_solo`：`:120-124`，`testId="relay-self-solo"`，`onChange` 在 `:123`。
  - `self_lead`：`:127-131`，`testId="relay-self-lead"`，`onChange` 在 `:130`。
  - `member_auto`：`:135-141`，`testId="relay-member-auto"`，`onChange` 在 `:140`；`:136` 是說明文字 `relay-member-auto-note`。
- 存檔：三個鈕都呼叫同一個 `toggle(field)`（`:73`）。`toggle` 排進 `queueHostConfigSave`（佇列鍵由 `hostConfigQueueKey(hostId, 'relay')` 產生，`:79`），在任務執行時讀 store 的目前值，再呼叫 `useHostConfigStore.getState().saveRelay(hostId, { ...current, [field]: !current[field] })`（`:83`）。
- `saveRelay` 定義在 `stores/useHostConfigStore.ts:118`，實作 `:349`（`save(hostId, 'relay', 'relay', items)`）。送出時 `wireItems`（`lib/host-config-api.ts:101-108`）只在 `member_auto === false` 時才帶這個 key。
- `locked`（`:128-ish` 的 `const locked = !editable`）時，點擊在 `onChange` 就被擋掉。

### 5.2 測試檔與針對三個切換鈕的測試

測試檔：
- `components/hosts/RelaySection.test.tsx`
- `components/hosts/RelaySection.tab-switch.test.tsx`（只測 prompt 草稿，與切換鈕無關）
- `components/hosts/HostConfigProblem.test.tsx`
- `lib/host-config-api.test.ts`
- `lib/host-config-parse.test.ts`
- `stores/useHostConfigStore.test.ts`
- `locales/locale-completeness.test.ts`（`:132` 檢查 `hosts.relay.member_auto` 的文字）
- `components/team/CompactionLine.test.tsx`（`:50`，`reason: 'member_auto'`）

針對切換鈕的測試（`RelaySection.test.tsx`）：
- `:62` 顯示三個鈕的儲存值，並檢查 member_auto 說明文字。
- `:74` 切換 `self_solo` 與 `self_lead` 時送整包 relay。
- `:84` `member_auto` 送翻轉後的值；離線時不送。
- `:94` 英文文字。
- `:103` 兩次點擊序列化；`:112` 對同一個鈕連點兩次。
- `:122` 存檔失敗顯示錯誤；`:131` 舊 daemon 沒有 relay 欄位時顯示 unsupported 並隱藏鈕；`:138` 離線。
- `:213` `member_auto false survives a self-switch toggle, a prompt save, and a toggle after a 409 refresh`。
- `:365` 離線時點 `member_auto` 不會存。
- `HostConfigProblem.test.tsx:108`：壞值時三個鈕顯示 off，點擊會重寫。

### 5.3 `host-config-parse.ts` 解析 `relay`

解析函式是 `readRelay`（`spa/src/lib/host-config-parse.ts:262`）與 `parseRelay`（`:284`）。
- 三個 key 為 false：照收，沒問題（`:269-273` 只檢查是否為 boolean）。測試 `host-config-parse.test.ts:211`、`:221`。
- key 缺少：用預設 true，包含 `member_auto`（`:267`）。測試 `:216`（缺少的開關預設為開）。
- key 是 null、字串、數字等非 boolean：整個值判成壞掉，三個都顯示 off 並帶 `problem: {kind:'relay'}`（`:270-271`、`:290-291`）。測試 `:221-227` 與 `:229-239`。
- 未知 key：整個值判壞掉（`:264-265`）。
- 所以釘死後 daemon 必須繼續輸出三個 key；`member_auto` 缺少時 App 會顯示成開，與釘死目標矛盾。`MarshalJSON` 在 false 時會輸出，目前沒問題。但 GET 的 `emptyFor` 常數（`hc/relay.go:64`）不含 `member_auto`，從未寫過 relay 的主機 App 會顯示三個都開，除非那條路徑也改。

### 5.4 其他讀三個開關的 SPA 非測試程式

沒有任何程式讀 `selfSolo`、`selfLead`、`memberAuto`（camelCase）。讀 snake_case 的位置：
- `spa/src/lib/host-config-api.ts:23-26`（型別）、`:104-107`（`wireItems`）。
- `spa/src/lib/host-config-parse.ts:229`、`:267`、`:291`。
- `spa/src/stores/useHostConfigStore.ts:63`（`DEFAULT_RELAY_SWITCHES`，三個都 true）、`:78`、`:307`（缺少時用預設）。
- `spa/src/components/hosts/RelaySection.tsx:73`、`:120-140`。
- 語系：`locales/en.json:1871`、`:1877-1880`；`locales/zh-TW.json:1871`、`:1877-1880`。
- 不是主機開關但字串相同：`spa/src/lib/team/compaction-api.ts:6` 的 `reason?: 'self_relay' | 'member_auto'`，這是 compaction 的 reason，不是開關。

## 6. 跨主機事實的未知種類

### 6.1 接收端行為

`handleTeamFact`（`team/facts_handler.go:36`）收到不認得的 `kind`：
- 回 HTTP 400，錯誤碼 `unsupported_kind`（`facts_handler.go:78-80`，常數 `team.ErrCommandUnsupportedKind`，`internal/team/wire_command.go:31`）。
- 不儲存：註解在 `:70-76`，原因是「可能是之後版本才會套用的種類，存了拒絕會讓升級後重送的事實遺失」。測試 `team/facts_handler_test.go:130` 的 `TestFacts_AnUnsupportedKindIsNotStoredSoAResendAfterTheUpgradeCompletes`。
- 順序：先判斷 `to_host_id`，不符就回 409 `wrong_host`（會儲存，`:74-77`）；才判斷 kind。所以「丟掉並回成功」不是現況。
- 「認得」的清單有兩份，要同步改：
  - `factKindApplied`（`facts_handler.go:131-137`）。
  - 對外公告的 `teamFactKinds`（`internal/module/peers/team_caps.go:23-25`），包含 `FactRelayAsk`。
  - 儲存層的 `applyFactIn` switch（`team/facts_recv_store.go:106-121`）。如果只在儲存層拿掉 `relay_ask` 的 case，`default` 會回 `ErrCommandUnsupported`（`:121`）。handler 只處理 `ErrCommandIDConflict`（`:90`），其他錯誤走 `:93` 的 500 `errStorage`，結果是送出端當成暫時失敗而無限重試。只要 `factKindApplied` 先擋住，這條不可達。

### 6.2 送出端是否重試

送出端是 facts pump（`team/facts_outbox.go` 的 `factOutbox`，泛用邏輯在 `team/outbox_pump.go`）。
- 送出前先看對方的 capabilities：`!g.Announces(caps, e.Kind)`（`outbox_pump.go:277-290`）。`factOutbox.Announces`（`facts_outbox.go:76`）檢查 `FactKinds` 是否包含該 kind。
  - 未公告時，若 `DropIfUnannounced(kind)` 為真就直接丟掉（`dropUnannounced`，`outbox_pump.go:344-363`，標成 `factDropped`）。
  - `dropIfUnannounced`（`team/relay_moved.go:114`）對 `moved` 與 `relay_ask` 為真。所以 `relay_ask` 在對方不再公告時會被丟棄，不是重試。測試 `team/relay_ask_remote_test.go:196` 的 `TestRemoteAskPump_ADowngradedLeadHostDropsItAndNeverHoldsTheQueue`。
  - 其他 kind（`ended`、`registered`、`spawn_failed`、`relay_failed`）未公告時是 backoff 保留，不丟。測試 `team/facts_gate_test.go:19`。
- 如果對方（capabilities 快取過期）回 `unsupported_kind`，送出端會重試：`outbox_pump.go:299-309` 清掉該主機的 caps 快取，呼叫 `backoff(e, 0, "the host refused ... as unsupported; held")`，不當成永久拒絕。下一輪重讀 capabilities，如果已不公告，再走 `dropUnannounced` 丟掉（`relay_ask`）。
- 退避：`pumpBackoff`（`outbox_pump.go:154`）30 秒起算、倍增、上限 10 分鐘，沒有次數上限（`facts_gate_test.go` 註解寫 no limit on holding）。
- 其他永久拒絕（`ClassRefused` 與 `ClassWrongHost`）：`factOutbox.Settle`（`facts_outbox.go:120-129`）標為 `factDropped`。但 `unsupported_kind` 在 `Settle` 之前就被攔下（`:299`）。
- 還有 `Stale`（`facts_outbox.go:86-102`）：`relay_ask` 的 ask 不再 open 或視窗已過時，不送。
- 結論：只把 `FactRelayAsk` 從 `factKindApplied` 與 `teamFactKinds` 一起拿掉，且發送端仍是新版（會讀 capabilities），行為是丟棄。如果只拿掉其一，行為會是 backoff 重試或 500。spec §5 寫的「接收端要丟掉而不是重試」，現況其實是靠送出端依公告丟掉，接收端本身是回 400，沒有「丟掉並回成功」的路徑，這點與 spec 的措辭不同。

## 我沒查到或不確定的

- 釘死的實作位置：spec 要三件事（`RelaySwitches()` 回 false、GET 回 false、PUT 存 false）。我沒確認 spec 預期是改 `RelaySwitches()` 本身，還是另加包裝；`emptyFor` 常數、`readRelay`、`normalizeRelay` 的 PUT 回應（`hc/relay.go:172`）是否也要改，我沒看到明說。
- 釘死後 `RelaySwitches()` 對「儲存值壞掉」要不要仍回 error（現在 `relay_member_auto_test.go:75` 與 `relay_quota_test.go:44` 測這個），spec 沒寫。
- 靜默清除 `session_pauses` 與三張附表要不要通知被暫停的 session，spec 沒寫。現有函式都會寫通知到 `pause_outbox`。
- person 專用的完整路徑（begin → claim → written → cleared → done）有沒有單一 Go 測試或 mod 測試，我沒找到，不代表不存在。
- 兩台 App 實際連上釘死後 daemon 時，`GET /api/hostconfig` 的 `relay` 輸出，我只從程式推論，沒實際執行。
- `GET /api/team/unattended` 的 `quotas` 列與 root 計算（spec §4.3）、`internal/core/info_handler_test.go` 的能力清單，我沒讀。
- 前面「5.1」中 `locked` 的確切行號是約略位置（`RelaySection.tsx` 在 `:128` 附近），我沒再核對。
- 清單裡數字（11 個測試檔、7 與 14 處引用）是我用 `rg` 輸出手算的，沒有二次核對。

這份報告沒有改檔，也沒有跑任何測試。風險：第 6 組「丟棄而非重試」的結論依賴送出端在發送前讀 capabilities，若計畫要讓第 1 期就拿掉 `relay_ask`，請先確認新舊版本混跑時的行為。
