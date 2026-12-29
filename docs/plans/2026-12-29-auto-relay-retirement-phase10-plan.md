# 自動接力退場第 10 期：CLI 收尾與逐 session 開關（A6）

spec：`docs/specs/2026-12-27-auto-relay-retirement-spec.md`（§2.2 的 A6，§4.1，§5，§6，§7）。
基準：main `1c9b982b4`（822 之後，含 #4298）。行號都是這個基準的，`internal/module/team` 簡稱 `team/`。

## 0 使用者看到什麼

App、iOS、`/relay`、`pdx relay <ref>`、`pdx kill --handoff` 都沒有變化。看得到的只有下面幾處：

| 在哪裡 | 變化 | 哪一張 |
|---|---|---|
| `pdx relay ask`、`pdx relay self` | 變成不認得的子指令，結束碼 2 | 10-1 |
| `POST /api/relay/ask`、`POST /api/relay/self` | 路由拿掉，404 | 10-1 |
| 主機的接力設定列壞掉（JSON 格式不對）時 | 手動 `/relay`、hello、lead 與一般對話的壓縮設定照常運作。現在這三樣會因為讀不到開關而失敗（D3） | 10-2 |
| `pdx relay hello／begin／compacted` 的七個舊旗標 | 變成不認得的旗標，結束碼 2（清單見 10-3） | 10-3 |

## 1 決定

layla 在 12-29 看過切張與 D 項，全部同意；D3、D7、D8 附帶的條件已寫進本文。

| # | 決定 | 理由 |
|---|---|---|
| D1 | **拆三張**：10-1 兩個子指令與路由；10-2 A6 的狀態；10-3 舊旗標與欄位。三張依序做 | 三張都動 `cmd/pdx/relay.go`、`internal/team/wire_relay.go`，平行會衝突。合成兩張會超過 20 檔 |
| D2 | **hello 的 `self_relay` 欄位留著，固定輸出 `"off"`**；沒有 person token 的 `begin` 只剩兩種 409：非手動的 member 是 `member_relay_is_leads`，其餘是 `self_relay_off` | spec §4.1 寫明這兩個回應「一直」保留。釘死後正式環境本來就只會得到這兩種 |
| D3 | **team 模組不再讀 `self_solo`、`self_lead`**，`selfRelayState` 整個刪，三個呼叫端（hello、`begin`、`compaction.go:46`）改用既有的 `relayRole` | 值已固定是 false，讀它只剩一個作用：設定列壞掉時讓三條路失敗。`relayRole` 讀不到時照舊回 500 |
| D4 | `compaction.go:91-92` 的 `state == "on"` 分支隨 D3 刪掉；常數 `CompactionReasonSelfRelay`、`pdx compact` 的「接力」文字、SPA 的 `reason` 與語系 key **留給第 11 期** | 分支的輸入沒了，留著編譯不過。常數牽涉 CLI 與 SPA，跟 `Managed` 簡化一起做才完整 |
| D5 | `session_prefs` 表留在既有 DB，不 DROP、不遷移；建表語句（`team/relay_store.go:69-73`）跟讀寫一起刪，新 DB 不會有這張表 | spec §5；第 7 期 D8 對 `relay_quotas` 的同一做法 |
| D6 | **`pdx relay compacted --trigger idle` 要留**，`compactedLater` 的 `'idle'` 也不動 | 第 3 期 plan 寫它「走不到」，但 `register.js:1733` 對主對話放行的壓縮，會把引擎給的 `e.trigger` 原樣交給 `compactedLater`（`:1269-1271`），`:1317` 接受 `idle`。拿掉 CLI 這一側，真的發生閒置壓縮時舊交接檔不會被標成過期 |
| D7 | 這幾樣**不在這期，列進第 11 期**：`relay_asks` 的表、開機清理、兩處 `accepted` 的 SQL，以及狀態常數與 `RelayAskHoldS`；`FactRelayAsk` 與它的丟棄規則；`resumed` 的拒絕（`team/relay_report.go:60`、`cmd/pdx/relay.go:641`） | 前兩項還在處理舊 DB 與舊佇列的殘留；`resumed` 的拒絕是擋舊值的檢查，不是死碼 |
| D8 | **`pdx relay wait` 留著；`--return-unanswered` 改成「收下但不作用」，第 11 期再拿掉** | `wait` 不是死碼：手動 `/relay` 開成之後，mod 一律經 `waitLoop`（`register.js:1075`）拿到 `approved` 才開始寫交接檔。≤ 809 的 mod 呼叫它時固定帶 `--return-unanswered`；旗標變成不認得的話，`wait` 回結束碼 2，舊 mod 當成 `unavailable` 放掉這次接力，而 daemon 的 op 停在 `claimed`，要等 15 分鐘的停滯規則才收掉。多留一行就能避免 |

**D3 改到 spec §3.1 的一格**（表格第一列 `RelaySwitches()`，spec 在同一個 PR 改）：

- 原文：「`self_solo`、`self_lead`、`member_auto` 永遠是 false，不論存的值；`spawn_resource_check` 照舊讀存的值；存的值壞掉時照舊回錯誤」
- 新文：原文整句保留，後面加上「第 10 期起這個函式不變，但 team 模組的 hello、`begin`（有沒有 person token 都一樣）、lead 與一般對話的壓縮設定不再讀它，設定列壞掉時這三樣照常；還在讀它的只剩 `member_auto`（member 的壓縮設定）與 `spawn_resource_check`，兩者讀不到時的行為照舊」
- 「行為照舊」指的是：member 的壓縮設定，mod 來讀時整份不給（mod 沿用上一次的值），App 來讀時當成 `member_auto` 關著；`spawn_resource_check` 當成關著。

## 2 切張

| 張 | 內容 | 正式檔 | 測試檔 | 合計 | 動到 mod | 先後 |
|---|---|---|---|---|---|---|
| 10-1 | 刪 `pdx relay ask`、`pdx relay self`、兩條路由與手機白名單 | 8 | 10 | 18 | 否 | 最先 |
| 10-2 | 刪 A6 的狀態：`selfRelayState`、`session_prefs` 的讀寫、`self_relay_paused` | 7 | 12 | 19 | 否 | 10-1 之後 |
| 10-3 | 刪七個舊旗標與它們的線上欄位 | 5 | 6 | 11 | 否 | 10-2 之後 |

三張都不動 mod、SPA、Electron：部署不需要 `pdx setup`，也不用為它們打包 App。

檔數是照符號 `git grep` 列出來的，不是估計。動工前在當時的 main 重數一次；10-1、10-2 若超過 20，先回報 lead 再拆。

### 10-1 刪兩個子指令與路由

正式檔：

- `cmd/pdx/relay.go`：用法的兩行（`:31`、`:33`）、`switch` 的兩個 case、`runRelayAsk`、`runRelaySelf`、`relayRefusalCodes` 的 `ErrNotMember`（接力的路由裡只有 `relay_ask.go:51` 會回它）。
- `cmd/pdx/device_scope.go:60`：`POST /api/relay/self`。spec 寫「兩條」，另一條（`PUT /api/team/relay-quota`）在 7-3b 已經拿掉。
- `team/module.go:603,605`：兩條路由。
- `team/relay_ask.go`：整檔刪。
- `team/relay_handler.go`：`handleRelaySelf`。
- `internal/team/wire_relay.go`：`RelaySelfRequest`、`RelaySelfResponse`。
- `internal/team/wire_relay_member.go`：`RelayAskRequest/Response`、`RelayDenyRequest/Response`、`ErrNoOpenAsk`、`MinMemberAskModVersion`、`RelayAskExpired`、`RelayAskWithdrawDenied`、`RelayAskWithdrawCompacted`、`RelayAskWithdrawMemberLeft`。後面這幾個除了定義之外沒有任何引用。
- `internal/team/wire_team.go:219-220`：`Member.RelayAskUntil`，daemon 已經不寫；SPA 與 iOS 都搜不到它。

測試檔：

- 刪：`cmd/pdx/relay_ask_cmd_test.go`（整檔，含只測 `RelayAskUntil` 的那一條）；`team/member_auto_test.go` 的 `postAsk`、`wantNothingWrittenOrSent` 與兩條 ask 測試；`team/relay_ask_remote_test.go` 的 `remoteAskFixture`（唯一的呼叫端跟著刪了）；`team/relay_role_test.go` 的 `self` helper 與 `TestRelaySelf_OnOffInAMemberIsRefusedStatusSaysMember`。
- 改：`cmd/pdx/relay_test.go`、`cmd/pdx/device_scope_test.go:73`、`internal/team/wire_relay_contract_test.go`、`team/relay_handler_test.go`、`team/release_handler_test.go`、`team/unattended_test.go`，只拿掉 `self` 的步驟與「暫停」的案例。
- 新增（先紅後綠）：`cmd/pdx/relay_test.go` 的 usage 表加 `{"ask", …}`、`{"self", "off", "--session", "s"}`，要求結束碼 2、沒有送出任何請求。它同時守住「`ask`、`self` 不會被當成 `pdx relay <ref>` 的對象」。

孤兒檢查：mod 的正式碼沒有任何地方呼叫 `relay ask`、`relay self` 或 `--deny`，只剩測試斷言它們不出現。指令與結果：

```
git grep -nE "'relay', *'(ask|self)'|relay (ask|self)|--deny" origin/main -- cmd/pdx/plugin ':!*.test.ts' ':!*_test.go'
→ 只有 register.js:59 的一行註解
```

兩台主機上已安裝的 mod 也查過，見 §5。那行註解留到第 11 期跟其他 mod 改動一起改，免得這一版為了註解要跑 `pdx setup`。

### 10-2 刪 A6 的狀態

正式檔：

- `team/relay_handler.go`：刪 `selfRelayState`；hello 改讀 `relayRole`，`SelfRelay` 固定 `"off"`。
- `team/relay_begin.go:56-91`：改讀 `relayRole`。順序不變：手動的 member 先過 `manualMemberAllowed`；有 person token 就往下走；非手動的 member 回 `member_relay_is_leads`；其餘回 `self_relay_off`。`:128` 在 `createMu` 內的第二次角色檢查不動。
- `team/compaction.go:46,91-92`：D3、D4。`member_auto` 那一支不動。
- `team/relay_store_prefs.go`：整檔刪。`team/relay_store.go:69-73`：建表語句。
- `internal/team/wire_relay.go`：`ErrSelfRelayPaused`；`SelfRelay` 欄位的註解改成「一直是 off」。
- `cmd/pdx/relay.go:60`：拒絕碼對照表的那一列。

測試檔：`cmd/pdx/relay_test.go`、`internal/team/wire_relay_contract_test.go`、`team/` 的 `relay_handler_test.go`、`relay_role_test.go`、`release_handler_test.go`、`relay_person_test.go`、`manual_member_relay_test.go`、`relay_store_test.go`、`compaction_handler_test.go`、`modread_compaction_test.go`、`unattended_test.go`、`relay_retired_hostconfig_test.go`。

- 開關開著時 hello 回 `on` 的斷言改成 `off`；`release_handler_test.go` 的四格矩陣縮成一格。
- 刪：測暫停儲存、暫停時壓縮、member 暫停被忽略、lead 讀 `self_lead` 的那幾條，以及 `TestCompactionView_SelfRelayOnIsNotManaged`。
- `TestModReader_CompactionErrorLeavesItNilAndTheRestIntact` 用「開關讀不到」當錯誤來源，lead 不再讀開關，所以刪掉。同樣的結果由隔壁兩條守著：主機的壓縮設定列讀不到、member 的開關讀不到。
- 新增（先紅後綠，D3）：`TestRetiredHostConfig_ABrokenRelayRowStopsNothing`，放在 `relay_retired_hostconfig_test.go`，**接真的 hostconfig**，不用假讀取器。做法：開關、prompt、壓縮三個讀取器都換成同一個真的 hostconfig；用 SQL 直接把 `{"member_auto":"no"}` 寫進它的 `host_config.db`（`PUT` 會擋掉壞的值）；先斷言 `RelaySwitches()` 真的回錯誤，再斷言手動 `/relay` 回 201、hello 回 200 `off`、lead 的壓縮設定經 `ModTeamRead` 讀得到；最後斷言 member 的那一份照舊不給。
- **`begin` 的拒絕順序**，四個分支各有一條測試釘住「是這個分支，不是下一個」。四條都已存在，不必新增；10-2 只拿掉它們對開關的迴圈，斷言不動：

| 分支 | 期望 | 測試 |
|---|---|---|
| 手動的 member，沒有 token | 409 `self_relay_off`，不是 `member_relay_is_leads` | `TestRelayBegin_WithoutAPersonTokenIsSelfRelayOffAndWritesNothing` 的「a member's manual one」；正在被移除的 member 回 `relay_unsupported`：`TestManualBegin_AKillingMemberIsRefused` |
| 有 person token | 201，不是任何一種 409 | 一般對話：`TestPersonRelay_BeginIsApprovedAtOnce`；member：`TestPersonRelay_AMemberIsApproved_AndOneBeingKilledIsRefused` |
| 非手動的 member | 409 `member_relay_is_leads`，不是 `self_relay_off` | `TestRelayBegin_MemberIsRefused` |
| 其餘 | 409 `self_relay_off`，不寫資料 | `TestRelayBegin_WithoutAPersonTokenIsSelfRelayOffAndWritesNothing` 的其他三個案例 |

- 新增：新 DB 沒有 `session_prefs`；帶著一列 `self_relay_paused = 1` 的舊 DB 開得起來、那一列原封不動、手動 `/relay` 照樣開成。沿用 `quota_test.go` 的 `hasTable`。

### 10-3 刪舊旗標與欄位

| 旗標 | 線上欄位 |
|---|---|
| `hello --idle-intercept` | `RelayHelloRequest.IdleIntercept`、`RelayHelloResponse.IdleIntercept` |
| `begin --reason`、`--idle-minutes`、`--half` | `RelayBeginRequest.Reason`、`IdleMinutes`、`Half`，常數 `RelayBeginReasonIdle` |
| `begin --reask` | `RelayBeginRequest.ReaskID` |
| `compacted --intercepted`（連同只搭配它的 `--period`） | `RelayCompactedRequest.Intercepted`、`Period`，`RelayCompactedResponse.Route`，`InterceptRoute*`、`IdleInterceptMembers`、`MinIdleInterceptModVersion`、`IdleInterceptNoticeFmt` |

另外，`wait --return-unanswered` 照舊解析但不作用（D8），`team.Approval.UnansweredAt` 刪掉。那一行加註解：`shortcut: ≤ 809 的 mod 手動 /relay 會帶，直接刪會讓 op 卡 15 分鐘；第 11 期拿掉`。

上表的旗標，現在的 mod 一個都不帶（`register.js:200,572-573,999,1075,1320`）。留著的旗標：`begin` 的 `--self --session --used --window --manual --person --reuse`、`compacted` 的 `--session --trigger auto|manual|idle`（D6）、`wait` 的 `--wait`。

正式檔：`cmd/pdx/relay.go`、`internal/team/wire.go`、`wire_relay.go`、`wire_relay_member.go`、`team/compacted.go`（`Intercepted` 那一段）。

測試檔：`cmd/pdx/relay_test.go`、`internal/team/wire_relay_contract_test.go`、`team/` 的 `compacted_test.go`、`pause_retired_test.go`、`relay_retired_hostconfig_test.go`、`member_auto_test.go`。

- `TestRetiredHostConfig_AnOlderModsIdleBeginIsRefused` 改成直接送原始 JSON，帶著 `reason`、`idle_minutes`、`half`、`reask_id`，照舊要 409 `self_relay_off`。這條守住「請求帶著不認得的欄位不會變成 400」。`TestPauseRetired_AReaskIdIsIgnored` 由它取代。
- `TestRelayCmd_BeginHalfAndReuseReachTheWire` 只拿掉 `--half`，`--reuse` 的部分要留。
- `TestRelayCmd_WaitReturnUnanswered` 改成：帶著旗標也一路等到 `approved`，結束碼 0（D8）。
- 新增（先紅後綠）：usage 表逐一加上這七個旗標，要求結束碼 2、沒有送出請求。

`mod_hello.idle_intercept` 欄位與它的遷移（`team/store.go:340`）照 spec §5 留著。

## 3 每一張都要做的

照第 7 期 plan §3 的六條（孤兒檢查、三條路前後都綠、PR 層、mutation、review、測試檔自查）。這一期的差別：

- **PR 層**：`./internal/module/team/` 整包用 `pdx test --json --adhoc -- go test -json -timeout 30m`，其餘用 `pdx test go-pkg`：`./internal/team/ ./cmd/pdx/` 加上當時 `go list -test` 列出的反向相依。刪路由要連反向相依一起跑（#4266 的教訓）。另外 `pdx test lint`。SPA 沒有改，不跑。
- **mutation**：10-1 把 `ask` 的 case 接回一個空函式，usage 測試要紅；10-2 讓 `begin` 在開關讀不到時回 500，新測試要紅；10-3 拿掉 `--return-unanswered` 的解析，D8 的測試要紅。一次一條，前後 `git status --short` 為空。
- **review**：R1、攻擊方、critic，`gpt-6.2-sol`。10-2 的攻擊重點是 `relay_begin.go` 的拒絕順序。

## 4 相容

| 情況 | 結果 |
|---|---|
| ≤ 809 的 mod 還活著 | 它在 context 到 70% 時會跑 `pdx relay ask`。10-1 之後得到結束碼 2，它不會記成「問過了」，所以之後每個回合結束都多跑一次 `pdx`，不寫資料、不擋對話。spec §4.1 要求「再留一版才拿掉」：ask 的固定回應在 810 出版，到 822 已隔多版。810 與 822 都改了 mod、部署都要跑 `pdx setup`，而 `pdx setup` 會重載每個對話的 mod |
| 同一種舊 mod 的 `/relay off｜on｜status` | 顯示指令失敗。開關本來就沒有作用 |
| ≤ 809 的 mod 跑手動 `/relay` | 照舊。begin 帶的是留著的旗標；接著的 `wait --return-unanswered` 也照收（D8） |
| ≤ 809 的 mod 帶其他被刪的旗標 | 走不到。`--idle-intercept`、`--intercepted` 要 hello 先回 `idle_intercept`；`--reason idle`、`--half` 要 hello 先給閒置分鐘數；`--reask` 要 daemon 先送重問。這三樣 daemon 都已經不送 |
| CLI 與 daemon 版本不同 | 同一台主機上是同一個執行檔，只有重啟那幾秒會不同。請求帶著不認得的欄位時 daemon 會忽略（`team/handler.go:34` 的 `decodeBody` 沒有開嚴格模式） |
| iOS（`76b8d6b`） | 沒有呼叫 `relay/self`、`relay/ask`；`unansweredAt` 是可選的。12-29 在 air26 唯讀 grep |
| SPA | 正式碼不讀 `relay_ask_until`、`unanswered_at` |
| 跨主機 | 沒有種類變動。`relay_ask` 事實在第 4 期已經不收、不公告 |

## 5 資料現況

12-29 在兩台正式 team.db 唯讀查詢：

| 查詢 | mlab | air26 |
|---|---|---|
| `session_prefs` 裡 `self_relay_paused = 1` 的列 | 0 | 0 |
| 最近一次 hello 的協定版本 | 9 | 9 |

協定版本 9 在第 3 期前後沒有變，所以它證明不了對話用的是哪一份 mod。旁證是行程的啟動時間：同一時間用 `ps` 看到的 `claude` 行程，mlab 14 個全在 12-28 22:44 之後啟動；air26 兩個，其中一個是 12-26 20:14 啟動的，早於 810，靠之後的 `pdx setup` 重載。

兩台主機已安裝的 mod（`~/.config/pdx/cc-plugin/purdex`，12-29 08:14～08:15 安裝）：`register.js`、`member.js` 的 SHA-1 兩台都和 repo 相同（`d37992c2…`、`ad922d1c…`）。用 §2 10-1 的同一個樣式搜 `*.js` 與 `*.md`，兩台都只有 `register.js:59` 的註解。

## 6 第 11 期的入口清單

這一期查到、留給第 11 期的東西。行號是 `1c9b982b4` 的，動工前重找一次。

| 項目 | 位置 |
|---|---|
| `relay_asks` 的表與關閉 | `team/relay_ask_store.go:9-60`；開機步驟 `team/boot.go:19,100-111`；`askMu` 在 `team/module.go:171-172` |
| 接力時把開著的申請標成 `accepted` | `team/commands_relay_store.go:84`、`team/relay_member_store.go:78` |
| 申請的狀態常數與 `RelayAskHoldS` | `internal/team/wire_relay_member.go:92,104-114` |
| `FactRelayAsk` 與丟棄規則 | `internal/team/wire_fact.go:16`、`team/facts_outbox.go:85`、`team/relay_moved.go:107-114` |
| `resumed` 的拒絕 | `team/relay_report.go:60,171-173`、`cmd/pdx/relay.go:641`、`internal/team/wire_relay.go:56` |
| `wait --return-unanswered`（D8） | `cmd/pdx/relay.go` 的 `runRelayWait` |
| `Managed` 與「接力」文字（D4） | `team/compaction.go:62-93`、`team/relay_handler.go:52-78`（`memberAutoOn`）、`internal/team/wire_compaction.go:13-14`、`cmd/pdx/compact_cmd.go:115-118,149`、`spa/src/lib/team/compaction-api.ts:6`、`spa/src/components/team/CompactionLine.tsx:63`、兩份語系檔的 `compaction.unmanaged.*`（`:1870-1871`） |
| mod 的過期註解 | `cmd/pdx/plugin/purdex/hooks/register.js:59` |

前幾期留給第 11 期的另見：第 7 期 plan 的 D5、D7、D9，第 8、9 期 plan 的 D4、D5。

## 7 進度

每張 PR 合併就更新一次。

- 12-29：切張與 D 項 lead 已同意；三點裁定（D3、D7、D8）與兩項補充（10-1 孤兒檢查、10-2 拒絕順序）都已寫進本文（`35203d933`）。
- 12-29：plan 已送 codex 審一輪，`task-my826ucy-y8911z`（`gpt-6.2-sol`，審 `35203d933`）。結果存到 `~/.local/share/purdex-lead/auto-relay-retirement/p10-files/plan-review.out`；那個檔是空的就用 `codex-companion.mjs result <job>` 重讀。
- 下一步：結論與處置給 lead 看 → 開 plan 的文件 PR、報 head 等放行 → 才開 10-1。
- 10-1、10-2、10-3：未開始。
