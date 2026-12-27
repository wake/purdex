# 自動接力退場第 6 期：daemon 刪「暫停」（A5）

spec：`docs/specs/2026-12-27-auto-relay-retirement-spec.md`（§2.2 的 A5、§3.2、§4、§5、§6、§7）。
基準：main `1c8a44a78`（1.0.0-alpha.811）。行號都是這個基準的；`internal/module/team` 簡稱 `team/`。

## 0 使用者看到什麼

沒有變化。暫停從 808 起在正式環境進不去（三個開關與額度規則固定為關，沒有 person token 的 `begin` 回 409 `self_relay_off`），兩台主機的暫停是 0 筆。這一期拿掉的是走不到的程式。

## 1 lead 的決定

| # | 決定 | 理由 |
|---|---|---|
| D1 | **拆七張**（spec 原本寫兩張）：6a-1～6a-5、6b-1、6b-2。每張 ≤ 20 檔（整檔刪除也算一檔），下面每張的估計都留了至少兩檔的餘裕 | 暫停專屬的正式檔 17 個、測試 14 個，加上要改的留下來的檔，共約 60 檔 |
| D2 | **第一張就讓殘留的暫停列不再擋訊息**：6a-1 拿掉 team 模組對 peers 關卡的註冊（`module.go:480`）。之後 `session_pauses` 裡不管有什麼列，訊息都照送 | 殘留資料會讓一個對話「比今天更糟」的只有這道關卡。先拔掉它，後面幾張刪「解除」的程式時，就不會出現「解除不掉、又還在擋訊息」的中間狀態（codex F2）。殘留資料其餘還會做的事列在 §4.1，都是今天就有的行為。正式環境進不了暫停，所以拿掉註冊沒有行為差別；沒有人註冊時 `peers.paused()` 回 false（`internal/module/peers/pause_gate.go:44-48`） |
| D3 | **刪除方向固定**：team 模組裡的呼叫端 → team 模組的核心檔 → peers 關卡、推播、共用型別。不能反過來 | team 模組 import `peersmod.PauseGateKey`、`FlowSender`、`team.PauseNotifier`；peers 與 push 不 import team 模組 |
| D4 | **兩個能力名都在 6a-1 拿掉**：`team.pause.v1`、`relay.unanswered.v1` | ≤810 的 App 與 iOS 0.6.99 都是「主機列出能力才讀、才顯示」（App：`git show 9a7add014:spa/src/lib/team/paused-refresh.ts:11-13,25-28`；iOS：`App/Sources/Approvals/Pause.swift:5-6`）。能力名先消失，它們就不打那兩條路由 |
| D5 | **開機的解除步驟跟著它呼叫的程式一起消失**，不另外補 `DELETE`：「申請沒回」的在 6a-2、其餘在 6a-4 | 有 D2 之後，還原舊備份帶回來的暫停列不擋訊息，其餘的作用見 §4.1。spec §3.2 說「不能直接把表清空」是為了叫醒 mod 的 `pausedLatch`，810 的 mod 已經沒有它 |
| D6 | **手動 `/relay` 在 6a-4 改**：拿掉 `personResume`、`afterPersonResume`（`relay_person.go:24-41`）。`beginPerson` 改呼叫 `CreateSelfRelayApproved`，`CreateSelfRelayApprovedThen` 沒人用就刪。**`closeSelfRelayApprovedThen` 與它的 `then` 參數要留**：`personApproveOpen` 用它在同一個交易裡寫 `reportRelayIn`（`relay_person.go:86-99`）。除了「順手結束暫停」之外，回應、寫入的列、公告的事件都不變 | spec §2.1「手動 `/relay` 行為不變」。整期風險最高的一處 |
| D7 | **跨主機的 `team.lead_paused`／`team.lead_resumed` 在 6b-1 兩邊同時拿掉**：接收端的接受清單（`commands_handler.go:91`）與對外公告的清單（`internal/module/peers/team_caps.go:18`）同一張 PR | 舊的發送端送之前會看對方公告，沒公告就丟掉（`outbox_commands.go:73-79`）。自己佇列裡殘留的這兩種命令，拿掉 `leadNoticeKind` 後會被當一般命令送出，對方回 400，pump 把它結案、不會卡住後面的命令（`outbox_pump.go:309`）；6b-1 用測試釘住 |
| D8 | **這兩個欄位的型別留到第 10 期**（daemon 這期起不讀不寫）：`team.Approval.UnansweredAt`（CLI `cmd/pdx/relay.go:555` 的 `--return-unanswered` 還在讀）、`RelayBeginRequest.ReaskID`（CLI 的 `--reask`） | 第 5 期 L4 的同一個做法 |
| D9 | **A6（`/relay off` 的 daemon 側）不在這期**：`session_prefs.self_relay_paused`、`ErrSelfRelayPaused`、hello 的 `self_relay: "paused"`、`handleRelaySelf`、`relay_begin.go:95` 的 409。它們也叫 paused，但不是 A5。spec §6 第 10 期收 | 同一批字眼，容易誤刪 |
| D10 | **資料**：四張表（`session_pauses`、`pause_outbox`、`pause_bounces`、`pause_release_tokens`）與兩個 `unanswered_at` 欄位留在既有的 DB，不遷移、不 DROP。建表與遷移跟最後一個讀寫它們的程式同一張刪：兩個 `unanswered_at` 的 `ensureColumn` 在 6a-2，四張表的建表與兩個遷移在 6a-5 | spec §5。新建的 DB 不會有這些表與欄位，所以刪的那一張要確認非測試程式裡已經沒有任何一句 SQL 提到它們 |
| D11 | **共用型別與常數最後一次清**：`internal/team/wire_pause.go` 整檔與 `wire_relay.go`、`wire_relay_member.go` 裡跟著沒用的欄位與常數，都在 6b-2。前面幾張只拿掉使用它們的程式，不動這三個檔 | 少動三個檔，每張都省檔數；沒人用的匯出常數不影響編譯與 lint |
| D12 | **測試輔助**：6a-1 新增 `team/helpers_test.go`，把 `pause_enter_test.go:20-80`、`pause_resume_test.go:16-60`、`pause_release_test.go:18-30` 裡被別的測試檔用到的輔助原樣搬進去；之後每張刪掉不再有人用的。`disablePauseEntry` 在 6a-3 變成空函式，留到第 7 期（四個額度測試檔只靠它沾到暫停，第 7 期整檔刪） | 測試檔互相借輔助，不先搬，刪任何一個檔都會讓別的檔編譯不過（codex F1） |
| D13 | **新測試集中在一個新檔 `team/pause_retired_test.go`**，6a-1 建立、每張往裡加。需要殘留列的測試自己用 SQL 建舊表、種資料（`CREATE TABLE IF NOT EXISTS`），不靠會被刪的輔助，所以 6a-5 刪建表之後不用改 | 每張只多算一檔 |
| D14 | `pause_release_test.go` 在 6a-1 整檔刪（後半測 reask 的 `begin`，那段程式 6a-3 才刪） | 那些測試從解除路由起頭，路由沒了就跑不起來；reask 的 `begin` 要先有解除權杖，正式環境沒有 |
| D15 | 推播的閒置文案（第 5 期 L6，`internal/push/content.go:146-159,207-221`）在 6b-1 刪 | spec §6；它不引用任何別的要刪的東西，放哪張都能編譯 |
| D16 | iOS App（另一個 repo）的暫停、額度、接力卡畫面不在這期：它看能力名，daemon 拿掉後自然不顯示。之後另外收 | D4 |

## 2 七張的內容

「刪」是整檔刪除。檔數是從清單算的估計，動手前用 `git grep` 再核一次；**超過 20 檔就停下來回報**，不要硬擠。每張的第一個動作是刪完先確認編譯得過（含測試檔）。

### 6a-1 外露面：路由、能力名、關卡註冊（約 17 檔）

- 刪：`team/pause_release.go`；測試 `pause_handler_test.go`、`pause_release_test.go`、`pause_release_unanswered_test.go`。
- 改：`team/pause_handler.go`（拿掉 `handlePausedGet`；`pauseEntryEnabled`／`pauseEntryOn` 先留）、`team/module.go`（`:603-604` 兩條路由、`:480` 關卡註冊）、`team/pause_store.go:368-373`（`pauseGate` 轉接型別；`PauseVerdict` 留到 6a-5）、`team/store.go`（`Close.AfterWon` `:612-614,690-691`、`afterAskDeny` `:107-108`，確認沒有別的使用者才刪）、`internal/core/info_handler.go:65,68`、`cmd/pdx/device_scope.go:62-65`。
- 測試：`relay_ask_accept_test.go`（用 `releasePaused` 的那條）、`pause_remote_notice_test.go:168`（人按解除的子案例）、`pause_verdict_test.go:220-245`（經 registry 取關卡的那條）、`device_scope_test.go`、`info_handler_test.go`；新增 `helpers_test.go`（D12）、`pause_retired_test.go`（D13）。
- 新測試（先紅）：兩條路由回 404；`/api/info` 沒有那兩個能力名；裝置權杖的白名單沒有那兩列；模組啟動後 registry 裡沒有 `peersmod.PauseGateKey`。

### 6a-2 「申請沒回」的暫停（約 18 檔）

- 刪：`team/pause_unanswered.go`、`pause_unanswered_store.go`、`relay_ask_unanswered.go`。
- 改：`store.go`（`:751` 的 `leaveUnansweredIn`；`:411,428` 的 SELECT 與 Scan 拿掉 `unanswered_at`，Go 欄位留著，D8；`:230-232,386-388` 兩個 `ensureColumn`，D10）、`sweeper.go:105-112,175`、`relay_handler.go:164-172`（hello 不再填 `waiting`；型別欄位 6b-2 才刪）、`relay_ask_store.go:31-64,83`、`relay_member_store.go:98-115`（留 `UPDATE relay_asks SET state='accepted'`）、`relay_member.go:200`、`boot.go:116`、`module.go:792-794`。
- 測試：`pause_unanswered_test.go`（只留 `TestMigratePauseCauses_RebuildsAnOldTableKeepsRows`、`TestOpenStore_TheEarliestPauseSchemaOpensAndKeepsItsRows` 兩條，遷移還在；其餘刪）、`boot_retired_test.go`（含 `TestRelayAsks_UnansweredAtColumnOnAnOldTable`）、`relay_ask_accept_test.go`（這個檔裡跟暫停有關的前置與斷言在這張清完，後面不再碰）、`relay_handler_test.go`、`relay_person_test.go`（只動到「經沒回應的卡」的斷言）、`helpers_test.go`、`pause_retired_test.go`。
- 新測試（先紅）：
  1. 假開關全開、一張 90% 以上的 `self_relay` 卡過了期限：sweeper 當一般逾時處理（卡 `timeout`、op `cancelled{timeout}`），`session_pauses` 沒有新列。
  2. hello 的原始回應沒有 `waiting`。
  3. 舊 DB（`approval_requests` 與 `relay_asks` 帶著 `unanswered_at` 欄位、其中一張開著的卡這欄不是 0）：開得起來，卡照常讀得到、關得掉。

### 6a-3 「額度用完」的入口與重問（約 18 檔）

- 刪：`team/pause_enter_store.go`、`pause_member_store.go`、`pause_held.go`、`pause_handler.go`（只剩 `pauseEntryOn`）、`pause_release_store.go`；測試 `pause_enter_test.go`、`pause_member_test.go`。
- 改：`store_unattended.go:41-101`（`CreateSelfRelayOrPause` 的 `plan` 參數與 `:65` 那句拿寫鎖的 SQL；整段都在 `plan != nil` 的分支裡）、`unattended.go:221-246,313-315,362-371`、`relay_begin.go:38-41,178-195,226-238,354-362`（reask 整段；請求欄位的型別留著，D8）、`relay_member.go:187-188,252-265,281-286,308-314`、`relay_member_store.go:69`、`relay_forwarded.go:60-61`。
- 測試：`relay_person_test.go`（`enablePauseEntry` 那一處）、`pause_outbox_test.go`（經真的入口進暫停的那條改成種資料）、`pause_remote_notice_test.go`（lead 主機「進入暫停時發通知」的測試刪掉，`:21-160` 一帶；接收端與 pump 的留到 6b-1）、`helpers_test.go`（`enablePauseEntry` 刪、`disablePauseEntry` 變空函式）、`pause_retired_test.go`。
- 前後都要綠、而且不准改的測試：四個額度測試檔裡帶 `disablePauseEntry` 的那些（`rq1b_test.go:96,308,426`、`rq2a_test.go:180`、`rq2b_test.go:34,102,125,151,169,182`、`relay_timeouts_test.go:44`）。它們測的就是這張之後唯一的行為：額度用完時開一張等人核准的卡。
- 新測試（先紅）：
  1. 假開關全開、無人值守、額度規則開、額度用完的 `begin`，**不呼叫** `disablePauseEntry`：開出等人核准的卡，不回 409 `paused_no_quota`，`session_pauses` 沒有新列。lead 命令 member 接力、池額度 0，同樣走舊路。
  2. 假開關全開、帶 `reask_id`（合法 UUID）又沒有 person token 的 `begin`：開出一張普通的卡，payload 沒有 `reask`、`reask_id`；用真的 hostconfig 時回 409 `self_relay_off`。

### 6a-4 最後的呼叫端：手動 `/relay`、開機、開關、sweeper、roster（約 17 檔）

- 改：`relay_person.go`（D6）、`store_unattended.go`（`CreateSelfRelayApprovedThen`）、`boot.go:19-20,82-84,140`（`"pauses"` 步驟與 `retireAutoRelay` 的第 3 步）、`unattended_handler.go:151`、`sweeper.go:57`、`roster.go:108-110,137,154,185-190`、`internal/team/wire_roster.go:39-41`（`RosterSession.Paused`）；`pause_resume.go` 裡因此沒人呼叫、被 lint 擋的函式一起刪。
- 測試：`relay_person_test.go`、`boot_test.go`（開機順序）、`boot_retired_test.go`（含 `:123,127` 讀 roster `Paused` 的斷言；這兩個檔把 `seedPause`、`f.pauses()` 的前置與斷言都拿掉，6a-5 就不用再碰）、`pause_resume_test.go`（經 sweeper、開機、開關進來的刪掉；直接呼叫 store 的留到 6a-5）、`internal/team/wire_roster_test.go`、`internal/team/wire_pause_test.go:25-28`（兩個帶 `Paused` 的 roster 案例）、`helpers_test.go`、`pause_retired_test.go`。
- `relay_person_test.go`：16 條裡 5 條是暫停專屬，刪（`TestPersonRelay_ReleasesThePauseWithoutAReask`、`_APauseThatCannotEndWritesNoRelay`、`_ThePausesAndTheRelayAreOneTransaction`、`_OverACardThePausesEndAndNoReaskIsSent`、`TestPerson_TheTableForgetsSpentAndExpiredTokens`）；其餘只拿掉暫停的前置與斷言，**每一條原本驗的手動 `/relay` 行為都要留著**。PR 說明逐條列出改了什麼。
- 新測試（先紅）：DB 裡有一筆殘留的 `session_pauses` 列（D13 的做法）：手動 `/relay` 照常 201、op `claimed`、公告 closed，那一列原封不動；開著一張卡時的手動 `/relay`（`personApproveOpen`）同樣；開機成功、那一列還在；roster 的原始 JSON 沒有 `paused`。

### 6a-5 核心檔：恢復、outbox、退回暫存、store（約 15 檔）

- 刪：`team/pause_resume.go`、`pause_resume_store.go`、`pause_store.go`（含建表與兩個遷移，D10）、`pause_outbox.go`；測試 `pause_outbox_test.go`、`pause_resume_test.go`、`pause_store_test.go`、`pause_verdict_test.go`、`pause_unanswered_test.go`。
- 改：`module.go`（`:125-126,162-173` 的欄位、`:477-479` 的初始化、`:690` 的 goroutine）、`store.go`（`:46-52` 的測試縫、`:370-384` 呼叫建表與遷移的地方）。
- 測試：`relay_retired_hostconfig_test.go`（`f.pauses()` 的「沒有暫停」斷言拿掉）、`pause_remote_notice_test.go`（lead 主機「恢復時發通知」的測試刪掉）、`helpers_test.go`、`pause_retired_test.go`。
- 新測試（先紅）：新建的 team.db 沒有那四張表；帶著最早版本那四張表與資料的舊 DB 開得起來、資料原封不動。
- 這張拿掉一個 goroutine（`runPauseOutbox`）與 module 的鎖欄位：PR 層加跑 `go-race ./internal/module/team/`。
- 這張之後，`pause_lead_notice.go`、peers 關卡、push 的 `NotifyPause`、`wire_pause.go` 都沒有呼叫端，但還在。

### 6b-1 跨主機的 `lead_paused` 通知、閒置推播文案（約 15 檔）

- 刪：`team/pause_lead_notice.go`；測試 `pause_remote_notice_test.go`。
- 改：`commands_store.go:62-63,235-236`、`commands_handler.go:91`、`outbox_commands.go:58-79`、`outbox_store.go:33-36`、`remote_notice_pump.go:39,77-80`（只有這兩個 case；整檔與 `lead_notice.go` 都不是暫停的，留著）、`internal/team/wire_command.go:22-25`、`internal/module/peers/team_caps.go:18`、`store.go`（`leadNotice`、`afterLeadNotice`）、`module.go:560`、`internal/push/content.go`（D15）。
- 測試：`team_caps_test.go`、`internal/push/content_test.go`、`pause_retired_test.go`。
- 新測試（先紅）：
  1. 收到 `team.lead_paused` 的命令回 400 `unsupported_kind`、不寫 `remote_notices`；對外公告的種類清單沒有這兩種。
  2. 自己的 `team_commands` 裡有一筆殘留的 pending `team.lead_paused`（用 SQL 種），後面排著同一台主機的另一筆命令：對方回 400 後殘留那筆被結案，下一筆照常送出（取代 `pause_remote_notice_test.go:187` 那條）。

### 6b-2 投遞關卡、推播、共用型別、CLI 退出碼（約 16 檔）

- 刪：`internal/module/peers/pause_gate.go`、`internal/module/push/pause_push.go`、`internal/team/wire_pause.go`；測試 `pause_refuse_test.go`、`pause_push_test.go`、`wire_pause_test.go`。
- 改：`internal/module/peers/send.go:545,609-623`、`deliver_local.go:77-90`、`sender.go:42-70,103-107`（`SendFlow`、`flowOnly`、`FlowSenderKey` 沒有別的使用者才刪，先 `rg`）、`internal/peers/wire.go:207,663-664`、`internal/module/push/module.go:256`、`internal/team/wire_relay.go`（`SelfRelayPayload.Reason`／`Reask`／`ReaskID`、`RelayWaiting`、`UnansweredDeadlineMs`、hello 的 `Waiting`、`RelayReasonPausedNoQuota`；`RelayBeginRequest.ReaskID` 留著，D8）、`internal/team/wire_relay_member.go:128-130,144`（第 4 期留下的兩個死常數）、`cmd/pdx/relay.go:61-62`（退出碼表裡 `ErrPausedNoQuota`、`ErrMemberPausedNoQuota` 兩列；`ErrSelfRelayPaused` 是 A6，留著）。
- 測試：`cmd/pdx/relay_member_cmd_test.go`（`TestRelayCmd_MemberPausedNoQuotaExit13NoOpNoPoll` 刪、`TestRelayCmd_RefusalsExit13CodeLast` 拿掉兩列）；peers 的送出測試加一條。
- 新測試：沒有任何關卡服務時，本機送出與遠端投遞都照常送達（刪掉關卡程式後仍然綠）。

## 3 每一張都要做的（spec §7）

1. **孤兒檢查**：PR 說明列出這張刪掉的符號，逐一 `rg -n` 全 repo（含 `spa/`、`cmd/pdx/plugin/`）是 0 筆；留到後面幾張的要寫明是哪一張。別誤刪同名不同物：`querier`（只有暫停用）可刪，`dbtxq` 不可；`cutRunes` 在 `cmd/pdx/task_view.go` 與 `internal/push/content.go` 各有自己的一份；`remote_notice_pump.go`、`lead_notice.go` 不是暫停的。
2. **三條要留的路前後都綠**：手動 `/relay`（`relay_person_test.go`）、lead 命令 member 接力含 `--wait`、`pdx kill --handoff`。
3. **PR 層**：改到的套件各一次 `pdx test go-pkg`（至少 `./internal/module/team/ ./internal/team/`；動到 peers、push、core、`cmd/pdx` 就加上）＋ `pdx test lint`；6a-5 加 `go-race ./internal/module/team/`。不跑整套 Go、SPA、mod。
4. **mutation**：每張至少一條，打在「這張改到、而且要留下來」的程式上（例：6a-3 把留下的「額度用完開卡」改成直接核准；6a-4 讓 `beginPerson` 不公告 closed），一次一條，前後 `git status --short` 為空。
5. **review**：每張 PR 跑 R1＋攻擊方＋critic。整檔刪除的檔不必逐行讀，但攻擊方要查被刪的測試有沒有帶走「保留行為」的唯一測試。

## 4 相容

| 情況 | 結果 |
|---|---|
| ≤810 的 App、iOS 0.6.99 配新 daemon | 能力名沒了就不打那兩條路由（D4）；就算打了，非 2xx 是顯示錯誤或維持原畫面，不會壞。roster 少了 `paused`：兩邊都當成沒有暫停 |
| 811 的 App 配新 daemon | 811 已經不讀暫停的任何東西 |
| ≤809 的 mod 配新 daemon | 帶 `reask_id` 的 `begin` 在正式環境回 409 `self_relay_off`（跟沒帶一樣）；hello 沒有 `waiting`（本來就是 omitempty） |
| 兩台 daemon 版本不同的那幾分鐘（mlab 先升、air26 後升） | 舊的一方不會送 `team.lead_paused`（它進不了暫停）；真的送了，新的一方沒公告，舊發送端會丟掉（D7） |
| 還原一份帶著暫停列的舊備份 | 6a-1 起那些列不再擋訊息（D2）。開機的解除在它呼叫的程式刪掉前照舊做（D5）；之後那些列留在 DB、沒有人讀 |

### 4.1 殘留資料還會做什麼

只在「還原一份舊備份」時才會有殘留資料（兩台現在都是 0 列，§5）。下面每一項都是今天（811）就有的行為，不是拆順序造成的；刪掉對應程式的那一張之後就沒有了。

| 殘留資料 | 6a-1 之後還會做什麼 | 到哪一張為止 |
|---|---|---|
| `session_pauses` | roster 帶 `paused`：811 的 App 不讀；≤810 的 App 與 iOS 可能顯示「被擋下」，解除按鈕會得到 404。6a-2 起「申請沒回」的那種開機不再解除，所以 6a-2 到 6a-4 之間這個顯示會一直留著（只影響舊版畫面） | 6a-4 |
| `pause_outbox` | outbox 迴圈把還沒送的通知、推播、reask 控制訊息送出去，每筆最多試 30 次。810 的 mod 會吞掉 reask、不做事 | 6a-5 |
| `pause_release_tokens` | 還沒過期的權杖（壽命 24 小時）可以讓帶 `reask_id` 的 `begin` 不看開關、開出一張要人核准的卡（`relay_begin.go:175-238`）。那張卡過期後：6a-2 之前會讓對話進「申請沒回」的暫停，6a-2 起是一般逾時 | 6a-3 |
| `pause_bounces` | 只在解除暫停時被讀出來當退回清單 | 6a-5 |

## 5 資料現況與未核對

12-27 傍晚（兩台都是 811）唯讀查過：mlab 與 air26 的 `session_pauses`、`pause_outbox`、`pause_bounces`、`pause_release_tokens` 都是 0 列；沒有帶 `unanswered_at` 的開著的卡或申請；兩台的 `team_commands` 裡沒有任何一筆 `team.lead_paused`／`team.lead_resumed`（不論狀態）。

還沒核對的：

- ≤809 的 mod 是否讀 hello 的 `waiting`（沒有翻舊版原始碼；欄位是 omitempty，正式環境不會出現）。
- 每張的檔數與增減行數是估的。
- 「編譯得過」是讀引用推出來的，還沒有實際編譯；測試檔之間借用輔助的關係只查了 §1 D12 列的那些符號。

## 6 codex 審閱

第一輪（`task-my5rqqec-sljgas`，gpt-5.6-sol，12-27）：D6（手動 `/relay`）、能力名與相容表、A6 的界線、6a-3 留下的行為四點核對無問題；五條 finding 全部採納。

| # | 內容 | 處理 |
|---|---|---|
| F1 critical 0.99 | `pause_remote_notice_test.go` 用到 6a-1、6a-3 要刪的檔裡定義的輔助，那兩張編譯不過 | D12：輔助先搬到 `helpers_test.go`；那個檔在 6a-1、6a-3、6a-5 各刪掉對應的測試，6b-1 整檔刪 |
| F2 critical 0.99 | 6a-2 刪掉「申請沒回」的解除之後，到 6a-4 之前，舊備份裡這種暫停列解除不掉，而關卡還在擋訊息（`ResumeScope.where()` 只解除 quota／lead，`pause_resume_store.go:29-41`） | D2：關卡的註冊提前到 6a-1 拿掉，殘留列從那時起沒有作用。沒有採用 codex 建議的「解除延到 6a-4」，因為那會讓後面那張超過檔數，而且手動 `/relay` 脫鉤也有同一個問題 |
| F3 important 0.99 | 6a-2 實算 21 檔 | 重問移到 6a-3、能力名移到 6a-1、型別清理移到 6b-2（D11） |
| F4 important 0.96 | 6a-4 照 D6 做完至少 21 檔；`closeSelfRelayApprovedThen` 的 `then` 不能刪 | 拆成 6a-4（呼叫端）與 6a-5（核心檔）；D6 寫明要留的那個 |
| F5 important 0.94 | 6b-1 沒有測自己佇列裡殘留的 `team.lead_paused`，而且會刪掉唯一相近的測試 | 6b-1 新測試第 2 條 |

第二輪（增量，`task-my5s81ac-pmwrit`）：七張的檔數都沒有超過 20；D10 的 SQL 清除順序、6a-2 與 6a-3 的符號引用核對無問題；兩條 finding 採納。之後沒有再送第三輪：改動是把一句話收窄、把 roster 從 6a-5 搬到 6a-4，引用關係我自己用 `rg` 核過（讀 roster `Paused` 的只有 `roster.go:137,154`、`wire_pause_test.go:25-28`、`boot_retired_test.go:123,127` 與 6a-1 就刪掉的 `pause_handler_test.go`）。

| # | 內容 | 處理 |
|---|---|---|
| G1 critical 0.99 | D2 說「殘留列沒有作用」說得太滿：有效的解除權杖仍能讓 `begin` 開卡、`pause_outbox` 的迴圈仍會送出殘留的通知、roster 仍帶 `paused` | D2 改成只主張「不再擋訊息」；其餘列在 §4.1，都是今天就有的行為。roster 的 `paused` 提前到 6a-4（跟開機的解除同一張拿掉） |
| G2 critical 1.00 | 6a-5 拿掉 `RosterSession.Paused` 後，留到 6b-2 的 `internal/team/wire_pause_test.go:25-28` 編譯不過 | 那兩個案例跟著 roster 在 6a-4 拿掉 |
