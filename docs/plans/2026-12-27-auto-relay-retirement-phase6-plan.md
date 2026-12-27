# 自動接力退場第 6 期：daemon 刪「暫停」（A5）

spec：`docs/specs/2026-12-27-auto-relay-retirement-spec.md`（§2.2 的 A5、§3.2、§4、§5、§6、§7）。
基準：main `1c8a44a78`（1.0.0-alpha.811）。行號都是這個基準的；`internal/module/team` 簡稱 `team/`。

## 0 使用者看到什麼

沒有變化。暫停從 808 起在正式環境進不去（三個開關與額度規則固定為關，沒有 person token 的 `begin` 回 409 `self_relay_off`），兩台主機 12-27 的暫停是 0 筆。這一期拿掉的是走不到的程式。

## 1 lead 的決定

| # | 決定 | 理由 |
|---|---|---|
| D1 | **拆六張**，不是 spec 原本寫的兩張：6a-1、6a-2、6a-3、6a-4、6b-1、6b-2。順序是葉子 → 核心 → 外層，每張 ≤ 20 檔（整檔刪除也算一檔）。6a-4 超過就把「手動 `/relay` 與開機」獨立成 6a-5 | 暫停專屬的正式檔 17 個、測試 14 個，加上要改的留下來的檔，共約 60 檔 |
| D2 | **outbox 與退回暫存跟核心同一張刪（6a-4）**，不放 6b | `pause_outbox.go:130` 呼叫 `FinishReaskOutbox`（在 `pause_resume_store.go`）；`pause_bounces` 的寫入就在核心檔 `pause_store.go` 的 `PauseVerdict` |
| D3 | **方向固定是「team 模組的核心先刪，peers 關卡、推播、wire 型別最後刪」**，不能反過來 | team 模組直接 import `peersmod.PauseGateKey`、`FlowSender`、`team.PauseNotifier`；peers 與 push 只被 team 透過 registry 的字串 key 反向呼叫，沒有 import team 模組。沒有人註冊關卡時 `peers.paused()` 回 false（`internal/module/peers/pause_gate.go:44-48`），訊息照送 |
| D4 | **能力名跟著路由走**：`team.pause.v1` 在 6a-1 與兩條路由同一張拿掉；`relay.unanswered.v1` 在 6a-2 拿掉 | ≤810 的 App 與 iOS 0.6.99 都是「主機列出 `team.pause.v1` 才讀、才顯示」（App：`git show 9a7add014:spa/src/lib/team/paused-refresh.ts:11-13,25-28`；iOS：`App/Sources/Approvals/Pause.swift:5-6`）。能力名先消失，它們就不打那兩條路由 |
| D5 | **開機的解除保護留到 6a-4 才拿掉**：`boot.go` 的 `"pauses"` 步驟與 `retireAutoRelay` 的第 3 步（`resumePauses`）在 6a-1～6a-3 都留著，6a-4 與關卡的註冊（`module.go:480`）同一張刪。之後不加任何 `DELETE` | 6a-4 之後沒有程式讀那四張表：還原舊備份帶回來的暫停列不會擋訊息（沒有關卡）、不會出現在 roster。spec §3.2 說「不能直接把表清空」是為了叫醒 mod 的 `pausedLatch`，810 的 mod 已經沒有它 |
| D6 | **手動 `/relay` 在 6a-4 改**：拿掉 `personResume`、`afterPersonResume`（`relay_person.go:24-41`）與它們的三個呼叫點；store 的 `then` 參數若只剩這一個使用者就一起拿掉。除了「順手結束暫停」之外，回應、寫入的列、公告的事件都不變 | spec §2.1「手動 `/relay` 行為不變」。這是整期風險最高的一處，見 §4 的 6a-4 |
| D7 | **跨主機的 `team.lead_paused`／`team.lead_resumed` 在 6b-1 兩邊同時拿掉**：接收端的接受清單（`commands_handler.go:91`）與對外公告的清單（`internal/module/peers/team_caps.go:18`）同一張 PR | 舊的發送端送這兩種之前會看對方公告，沒公告就丟掉（`outbox_commands.go:73-79`）。只拿掉接受清單會讓對方送來的被 400 擋住、佇列卡住。spec §5 只寫了 `relay_ask`，這次補上 |
| D8 | **這三個欄位的型別留到第 10 期**（daemon 這期起不讀不寫）：`team.Approval.UnansweredAt`（CLI `cmd/pdx/relay.go:555` 的 `--return-unanswered` 還在讀）、`RelayBeginRequest.ReaskID`（CLI 的 `--reask`）、CLI 的退出碼表 | 第 5 期 L4 的同一個做法 |
| D9 | **A6（`/relay off` 的 daemon 側）不在這期**：`session_prefs.self_relay_paused`、`ErrSelfRelayPaused`、hello 的 `self_relay: "paused"`、`handleRelaySelf`、`relay_begin.go:95` 的 409。它們也叫 paused，但不是 A5。spec §6 第 10 期補一句由它收 | 同一批字眼，容易誤刪 |
| D10 | **資料表**：四張表（`session_pauses`、`pause_outbox`、`pause_bounces`、`pause_release_tokens`）與 `approval_requests.unanswered_at`、`relay_asks.unanswered_at` 欄位都留在既有的 DB，不遷移、不 DROP。建表與兩個遷移（`store.go:370-384`、`pause_store.go:24-110`）在 6b-2 刪：新建的 DB 沒有這四張表，那時 repo 裡不能再有任何一句 SQL 提到它們 | spec §5 |
| D11 | **測試輔助**：6a-1 新增 `team/helpers_test.go`，把還有人用的 `beginRaw`、`opCount`、`modHello` 搬進去；6a-3 在裡面留一個空的 `disablePauseEntry`，第 7 期整檔刪額度測試時一起刪 | 四個額度測試檔（`rq1b`、`rq2a`、`rq2b`、`relay_timeouts`）只靠這個函式沾到暫停，第 7 期就要整檔刪，不值得現在改 |
| D12 | `pause_release_test.go` 在 6a-1 整檔刪（它後半測 reask 的 `begin`，6a-2 才刪那段程式） | 拆檔只為了留一段馬上要刪的測試 |
| D13 | 推播的閒置文案（第 5 期 L6，`internal/push/content.go:146-159,207-221`）在 6b-2 刪 | spec §6 |
| D14 | iOS App（另一個 repo）的暫停、額度、接力卡畫面不在這期：它看能力名，daemon 拿掉後自然不顯示。之後另外收 | 上面 D4 |

## 2 六張的內容

每張的「刪」是整檔刪除。檔數是從清單算的估計，實作前用 `git grep` 再核一次；超過 20 檔就停下來回報，不要硬擠。

### 6a-1 路由與 `team.pause.v1`（約 13 檔）

- 刪：`team/pause_release.go`；測試 `pause_handler_test.go`、`pause_release_test.go`、`pause_release_unanswered_test.go`。
- 改：`team/pause_handler.go`（拿掉 `handlePausedGet`，`pauseEntryEnabled`／`pauseEntryOn` 先留）、`team/module.go:603-604`（兩條路由）、`internal/core/info_handler.go:65`、`cmd/pdx/device_scope.go:62-65`、`internal/team/wire_pause.go`（路由常數、`PausedView`、`PausedSession`、`PauseReleaseRequest`／`Response`、`ErrNotPaused`）；測試 `relay_ask_accept_test.go`（用到 `releasePaused`／`appRelease` 的兩條）、`device_scope_test.go`、`info_handler_test.go`、`wire_pause_test.go`；新增 `team/helpers_test.go`（D11）。
- 跟著沒人用的也刪：`releaseOne`、`releaseCard`、`Close.AfterWon`（`store.go:612-614,690-691`）、`Store.afterAskDeny`（`store.go:107-108`）、`OpenUnansweredCardOf` 若只剩這裡用。
- 新測試（先紅）：`GET /api/team/paused` 與 `POST /api/team/paused/{id}/release` 回 404；`/api/info` 不再列 `team.pause.v1`（改釘住清單的那條）；裝置權杖的白名單沒有那兩列。

### 6a-2 「申請沒回」的暫停與重問（約 20 檔）

- 刪：`team/pause_unanswered.go`、`pause_unanswered_store.go`、`pause_release_store.go`、`relay_ask_unanswered.go`；測試 `pause_unanswered_test.go`。
- 改：`store.go`（`:751` 的 `leaveUnansweredIn`；`:411,428` 的 SELECT 與 Scan 拿掉 `unanswered_at`，型別欄位留著，D8）、`sweeper.go:105-112,175`、`relay_begin.go:38-41,178-195,226-238,354-362`（reask 整段）、`relay_handler.go:164-172`（hello 的 `waiting`）、`relay_ask_store.go:31-64,83`、`relay_member_store.go:98-115`（留 `UPDATE relay_asks SET state='accepted'`）、`relay_member.go:200`、`boot.go:116`、`module.go:792-794`、`unattended.go:362-371`、`internal/team/wire_relay.go`（`SelfRelayPayload.Reason`／`Reask`／`ReaskID`、`RelayWaiting`、`UnansweredDeadlineMs`、hello 的 `Waiting`）、`internal/core/info_handler.go:68`（`relay.unanswered.v1`）；測試 `boot_retired_test.go`、`relay_ask_accept_test.go`、`relay_handler_test.go`、`info_handler_test.go`。
- 新測試（先紅）：
  1. 假開關全開、一張 90% 以上的 `self_relay` 卡過了期限：sweeper 把它當一般逾時處理（卡 `timeout`、op `cancelled{timeout}`），`session_pauses` 沒有新列。
  2. 假開關全開、帶 `reask_id`（合法 UUID）又沒有 person token 的 `begin`：開出一張普通的卡，payload 沒有 `reask`、`reask_id`；用真的 hostconfig 時回 409 `self_relay_off`。
  3. hello 的原始回應沒有 `waiting`。
- 這張之後，`pause_resume*` 裡發 reask 的那段、`PauseTokenTTLMs` 暫時沒人用，6a-4 刪。

### 6a-3 「額度用完」的暫停入口（約 19 檔）

- 刪：`team/pause_enter_store.go`、`pause_member_store.go`、`pause_held.go`、`pause_handler.go`（只剩 `pauseEntryOn`，整檔刪）；測試 `pause_enter_test.go`、`pause_member_test.go`。
- 改：`store_unattended.go:41-101`（`CreateSelfRelayOrPause` 的 `plan` 參數與 `:65` 那句拿寫鎖的 SQL 一起拿掉；它只在 `plan != nil` 的分支裡，留下的路徑不受影響）、`unattended.go:221-246,313-315`、`relay_member.go:187-188,252-265,281-286,308-314`、`relay_member_store.go:69`、`relay_forwarded.go:60-61`、`internal/team/wire_pause.go`／`wire_relay.go`（`ErrPausedNoQuota`、`ErrMemberPausedNoQuota`、`RelayReasonPausedNoQuota`；CLI 退出碼表引用的常數照 D8 留到第 10 期）；測試 `relay_person_test.go`（只改前置）、`relay_retired_hostconfig_test.go`、`boot_retired_test.go`、`cmd/pdx/relay_member_cmd_test.go`、`helpers_test.go`（空的 `disablePauseEntry`）。
- 前後都要綠、而且不准改的測試：四個額度測試檔裡帶 `disablePauseEntry` 的那些（`rq1b_test.go:96,308,426`、`rq2a_test.go:180`、`rq2b_test.go:34,102,125,151,169,182`、`relay_timeouts_test.go:44`）。它們測的就是「暫停入口關著」的行為，也就是這張之後唯一的行為：額度用完時開一張等人核准的卡。
- 新測試（先紅）：假開關全開、無人值守、額度規則開、額度用完的 `begin`，**不呼叫** `disablePauseEntry`：開出等人核准的卡，不回 409 `paused_no_quota`，`session_pauses` 沒有新列。lead 命令 member 接力、池額度 0，同樣走舊路。

### 6a-4 恢復、outbox、暫存、store、roster、開機、手動 `/relay`（約 20～22 檔）

- 刪：`team/pause_resume.go`、`pause_resume_store.go`、`pause_store.go`（建表與遷移那段搬到 `store.go` 暫留，6b-2 才刪，D10）、`pause_outbox.go`；測試 `pause_outbox_test.go`、`pause_resume_test.go`、`pause_store_test.go`、`pause_verdict_test.go`。
- 改：`module.go`（`:125-126,162-173` 的欄位、`:477-480` 的初始化與關卡註冊、`:690` 的 goroutine）、`store.go:46-52`（測試縫）、`roster.go:108-110,137,154,185-190`、`internal/team/wire_roster.go:39-41`（`RosterSession.Paused`）、`relay_person.go`（D6）、`unattended_handler.go:151`、`sweeper.go:57`、`boot.go:19-20,82-84,140`；測試 `boot_test.go`（開機順序）、`boot_retired_test.go`、`relay_person_test.go`、`wire_roster_test.go`。
- `relay_person_test.go`：16 條裡 5 條是暫停專屬，刪（`TestPersonRelay_ReleasesThePauseWithoutAReask`、`_APauseThatCannotEndWritesNoRelay`、`_ThePausesAndTheRelayAreOneTransaction`、`_OverACardThePausesEndAndNoReaskIsSent`、`TestPerson_TheTableForgetsSpentAndExpiredTokens`）；其餘只拿掉暫停的前置與斷言，**每一條原本驗的手動 `/relay` 行為都要留著**。PR 說明逐條列出改了什麼。
- 新測試（先紅）：
  1. 開機之後沒有人註冊 `peersmod.PauseGateKey`。
  2. DB 裡有一筆殘留的 `session_pauses` 列（用 SQL 種）：手動 `/relay` 照常 201、op `claimed`、那一列原封不動；roster 的原始 JSON 沒有 `paused`；開機成功。
- 這張改到 goroutine（`runPauseOutbox`）與 module 的鎖欄位：PR 層加跑 `go-race ./internal/module/team/`。
- 這張之後，`pause_lead_notice.go`、`wire_pause.go` 剩下的、peers 關卡、push 的 `NotifyPause` 都沒有呼叫端，但還在。

### 6b-1 跨主機的 `lead_paused` 通知（約 12 檔）

- 刪：`team/pause_lead_notice.go`；測試 `pause_remote_notice_test.go`。
- 改：`commands_store.go:62-63,235-236`、`commands_handler.go:91`、`outbox_commands.go:58-79`、`outbox_store.go:33-36`、`remote_notice_pump.go:39,77-80`（只有這兩個 case；整檔與 `lead_notice.go` 都不是暫停的，留著）、`internal/team/wire_command.go:22-25`、`internal/module/peers/team_caps.go:18`、`store.go`（`leadNotice`、`afterLeadNotice`）、`module.go:560`；測試 `team_caps_test.go`。
- 先查再決定：發送端自己 `team_commands` 裡若殘留這兩種 pending 列，拿掉 `leadNoticeKind` 之後會被當一般命令送出。讀 pump 對 400 `unsupported_kind` 的處理：會卡住同一台主機後面的命令，就在 `retireAutoRelay` 加一句刪掉這兩種 pending 列並附測試；不會卡就不加，在 PR 說明寫出處。
- 新測試（先紅）：收到 `team.lead_paused` 的命令回 400 `unsupported_kind`、不寫 `remote_notices`；對外公告的種類清單沒有這兩種。

### 6b-2 投遞關卡、推播、閒置文案、wire、建表（約 15 檔）

- 刪：`internal/module/peers/pause_gate.go`、`internal/module/push/pause_push.go`、`internal/team/wire_pause.go`；測試 `pause_refuse_test.go`、`pause_push_test.go`、`wire_pause_test.go`。
- 改：`internal/module/peers/send.go:545,609-623`、`deliver_local.go:77-90`、`sender.go:42-70,103-107`（`SendFlow`、`flowOnly`、`FlowSenderKey` 沒有別的使用者才刪，先 `rg`）、`internal/peers/wire.go:207,663-664`、`internal/module/push/module.go:256`、`internal/push/content.go`、`content_test.go`、`store.go:370-384`（建表與遷移，D10）、`internal/team/wire_relay_member.go:128-130,144`（第 4 期留下的兩個死常數）。
- 新測試：送給一個在 `session_pauses` 有殘留列的 session 的訊息照常送達（這條在 6a-4 之後就該是綠的，這張確認刪掉關卡程式後還是綠）。
- 這張改到 peers 的送出路徑但不動並行：不必 `-race`。

## 3 每一張都要做的（spec §7）

1. **孤兒檢查**：PR 說明列出這張刪掉的符號，逐一 `rg -n` 全 repo（含 `spa/`、`cmd/pdx/plugin/`）是 0 筆；留到後面幾張的要寫明是哪一張。別誤刪同名不同物：`querier`（只有暫停用）可刪，`dbtxq` 不可；`cutRunes` 在 `cmd/pdx/task_view.go` 與 `internal/push/content.go` 各有自己的一份；`remote_notice_pump.go`、`lead_notice.go` 不是暫停的。
2. **三條要留的路前後都綠**：手動 `/relay`（`relay_person_test.go`）、lead 命令 member 接力含 `--wait`、`pdx kill --handoff`。
3. **PR 層**：改到的套件各一次 `pdx test go-pkg`（至少 `./internal/module/team/ ./internal/team/`；動到 peers、push、core、`cmd/pdx` 就加上）＋ `pdx test lint`；6a-4 加 `go-race ./internal/module/team/`。不跑整套 Go、SPA、mod。
4. **mutation**：每張至少一條，打在「這張改到、而且要留下來」的程式上（例：6a-3 把留下的「額度用完開卡」改成直接核准；6a-4 讓 `beginPerson` 不公告 closed），一次一條，前後 `git status --short` 為空。
5. **review**：plan 這份由 lead 送 codex 審過一輪；每張 PR 跑 R1＋攻擊方＋critic。

## 4 相容

| 情況 | 結果 |
|---|---|
| ≤810 的 App、iOS 0.6.99 配新 daemon | 能力名沒了就不打那兩條路由（D4）；就算打了，非 2xx 是顯示錯誤或維持原畫面，不會壞。roster 少了 `paused`：兩邊都當成沒有暫停 |
| 811 的 App 配新 daemon | 811 已經不讀暫停的任何東西 |
| ≤809 的 mod 配新 daemon | 帶 `reask_id` 的 `begin` 在正式環境回 409 `self_relay_off`（跟沒帶一樣）；hello 沒有 `waiting`（本來就是 omitempty） |
| 兩台 daemon 版本不同的那幾分鐘（mlab 先升、air26 後升） | 舊的一方不會送 `team.lead_paused`（它進不了暫停）；真的送了，新的一方沒公告，舊發送端會丟掉（D7） |
| 還原一份帶著暫停列的舊備份 | 6a-3 之前：開機照舊解除。6a-4 之後：那些列沒有人讀（D5） |

## 5 資料現況與未核對

12-27 傍晚（兩台都是 811）唯讀查過：mlab 與 air26 的 `session_pauses`、`pause_outbox`、`pause_bounces`、`pause_release_tokens` 都是 0 列；沒有帶 `unanswered_at` 的開著的卡或申請；兩台的 `team_commands` 裡沒有任何一筆 `team.lead_paused`／`team.lead_resumed`（不論狀態）。

還沒核對的：


- ≤809 的 mod 是否讀 hello 的 `waiting`（沒有翻舊版原始碼；欄位是 omitempty，正式環境不會出現）。
- 每張的檔數與增減行數是估的。
- 「編譯得過」的結論是讀引用推出來的，還沒有實際編譯；每張的第一個動作是確認刪完能編譯。

## 6 codex 審閱

（送審後填）
