# 自動接力退場第 10 期：CLI 收尾與逐 session 開關（A6）

spec：`docs/specs/2026-12-27-auto-relay-retirement-spec.md`（§2.2 的 A6，§4.1，§5，§6，§7）。
基準：main `1c9b982b4`（822 之後，含 #4298）。行號都是這個基準的，`internal/module/team` 簡稱 `team/`。

## 0 使用者看到什麼

App、iOS、`/relay`、`pdx relay <ref>`、`pdx kill --handoff` 都沒有變化。看得到的只有下面幾處：

| 在哪裡 | 變化 | 哪一張 |
|---|---|---|
| `pdx relay ask`、`pdx relay self` | 變成不認得的子指令，結束碼 2 | 10-1 |
| `POST /api/relay/ask`、`POST /api/relay/self` | 路由拿掉，404；手機的 token 會先被白名單擋下，回 403 | 10-1 |
| 主機的接力設定列壞掉（JSON 格式不對）時 | 手動 `/relay`、hello、lead 與一般對話的壓縮設定照常運作。現在這三樣會因為讀不到開關而失敗（D3） | 10-2 |
| `pdx relay hello／begin／compacted` 的七個舊旗標 | 變成不認得的旗標，結束碼 2（清單見 10-3） | 10-3 |

## 1 決定

layla 在 12-29 看過切張與 D 項，全部同意；D3、D7、D8 附帶的條件已寫進本文。

| # | 決定 | 理由 |
|---|---|---|
| D1 | **拆三張**：10-1 兩個子指令與路由；10-2 A6 的狀態；10-3 舊旗標與欄位。三張依序做 | 三張都動 `cmd/pdx/relay.go`、`internal/team/wire_relay.go`，平行會衝突。合成兩張會超過 20 檔 |
| D2 | **hello 的 `self_relay` 欄位留著，固定輸出 `"off"`**；沒有 person token 的 `begin`，因為「不准自己接力」而拒絕的只剩兩種 409：非手動的 member 是 `member_relay_is_leads`，其餘是 `self_relay_off`。正在被移除的手動 member 在判斷 token 之前就回 409 `relay_unsupported`，這條不變 | spec §4.1 寫明這些回應「一直」保留（那一列原本只寫 `self_relay_off`，同一個 PR 補齊另外兩種）。釘死後正式環境本來就只會得到這兩種 |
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

- 刪：`cmd/pdx/relay_ask_cmd_test.go`（整檔，含只測 `RelayAskUntil` 的那一條）；`team/member_auto_test.go` 的 `postAsk`、`wantNothingWrittenOrSent` 與兩條 ask 測試；`team/relay_ask_remote_test.go` 的 `remoteAskFixture`（唯一的呼叫端跟著刪了）；`team/relay_role_test.go` 的 `self` helper 與 `TestRelaySelf_OnOffInAMemberIsRefusedStatusSaysMember`。同檔還有兩處呼叫 `f.self`，要一起拿掉才編譯得過：`TestRelayHello_LeadReadsTheLeadSwitch` 最後的 `off` 步驟（`:133`）、`TestRelayRole_StoreErrorIs500` 的 `self` 迴圈（`:228-231`）；後者的 hello 與 `begin` 兩個 500 斷言要留。
- 改：`cmd/pdx/relay_test.go`、`cmd/pdx/device_scope_test.go:73`、`internal/team/wire_relay_contract_test.go`、`team/relay_handler_test.go`、`team/release_handler_test.go`、`team/unattended_test.go`，只拿掉 `self` 的步驟與「暫停」的案例。含 `cmd/pdx/relay_test.go:99-100` 假 daemon 的 `RelaySelfResponse`、`wire_relay_contract_test.go:126-127` 的兩列。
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
- `team/relay_begin.go:56-91`：改讀 `relayRole`；手動 member 那一支裡的第二次 `RelaySwitches()`（`:68-77`）一起刪。順序不變：手動的 member 先過 `manualMemberAllowed`；有 person token 就往下走；非手動的 member 回 `member_relay_is_leads`；其餘回 `self_relay_off`。`:128` 在 `createMu` 內的第二次角色檢查不動。
- `team/compaction.go:46,91-92`：D3、D4。`member_auto` 那一支不動。
- `team/relay_store_prefs.go`：整檔刪。`team/relay_store.go:69-73`：建表語句。
- `internal/team/wire_relay.go`：`ErrSelfRelayPaused`；`SelfRelay` 欄位的註解改成「一直是 off」。
- `cmd/pdx/relay.go:60`：拒絕碼對照表的那一列。

測試檔：`cmd/pdx/relay_test.go`、`internal/team/wire_relay_contract_test.go`、`team/` 的 `relay_handler_test.go`、`relay_role_test.go`、`release_handler_test.go`、`relay_person_test.go`、`manual_member_relay_test.go`、`relay_store_test.go`、`compaction_handler_test.go`、`modread_compaction_test.go`、`unattended_test.go`、`relay_retired_hostconfig_test.go`。

- 開關開著時 hello 回 `on` 的斷言改成 `off`；`release_handler_test.go` 的四格矩陣縮成一格。
- 刪：測暫停儲存、暫停時壓縮、member 暫停被忽略、lead 讀 `self_lead` 的那幾條，以及 `TestCompactionView_SelfRelayOnIsNotManaged`。
- `TestCompactionGet_RelayStateErrorIs500` 也用「開關讀不到」當錯誤來源：改名 `TestCompactionGet_RoleErrorIs500`，改成角色讀不到，仍要 500。
- `TestModReader_CompactionErrorLeavesItNilAndTheRestIntact` 用「開關讀不到」當錯誤來源，lead 不再讀開關，所以刪掉。同樣的結果由隔壁兩條守著：主機的壓縮設定列讀不到、member 的開關讀不到。
- 新增（先紅後綠，D3）：`TestRetiredHostConfig_ABrokenRelayRowStopsNothing`，放在 `relay_retired_hostconfig_test.go`，**接真的 hostconfig**，不用假讀取器。做法：開關、prompt、壓縮三個讀取器都換成同一個真的 hostconfig；用 SQL 直接把 `{"member_auto":"no"}` 寫進它的 `host_config.db`（`PUT` 會擋掉壞的值）；先斷言 `RelaySwitches()` 真的回錯誤，再逐項斷言：
  - 帶 token 的手動 `/relay` 回 201，一般對話與 member 各一次。
  - 沒有 token 的 `begin`：一般對話、手動的 member 是 409 `self_relay_off`，非手動的 member 是 409 `member_relay_is_leads`，都不是 500。
  - hello 回 200 `off`。
  - lead 的壓縮設定經 `ModTeamRead` 讀得到；一般對話的 App `GET` 回 200。
  - 照舊的部分：member 經 `ModTeamRead` 不給；member 的 App `GET` 回 200、`managed` 是 true。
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

- `TestRetiredHostConfig_AnOlderModsIdleBeginIsRefused` 改成直接送原始 JSON，帶著 `reason`、`idle_minutes`、`half`、`reask_id`，照舊要 409 `self_relay_off`。這條守住「請求帶著不認得的欄位不會變成 400」。`TestPauseRetired_AReaskIdIsIgnored` 的後半（沒有 token）由它取代；**前半要留**，改成原始 JSON 送 `reask_id` 加有效的 person token，斷言不動（201、核准內容沒有重問標記、舊 token 那一列沒被用掉）。
- `TestRelayCmd_BeginHalfAndReuseReachTheWire` 只拿掉 `--half`，`--reuse` 的部分要留。
- `TestRelayCmd_WaitReturnUnanswered` 改成：帶著旗標也一路等到 `approved`，結束碼 0（D8）。
- 新增（先紅後綠）：usage 表逐一加上這七個旗標，要求結束碼 2、沒有送出請求。
- 新增 `TestRelayCmd_AnOlderModsManualRelayArgvIsAccepted`：把 `431709a10` 的 mod 在手動 `/relay` 與 lead 命令這兩條路會送的參數原樣列成表，逐一送進 CLI，都不能是結束碼 2。內容是 `begin --self … --manual --person`（有、沒有 `--reuse`）、`wait <id> --return-unanswered`、`seen`、`claim`、`lock`、`unlock`、`report`、`fresh --stale`、`compacted --trigger auto|manual|idle`。daemon 那一側由 `TestPersonRelay_*` 守著，不另外做整條路的混版測試。
- `compacted --trigger idle` 的正向測試已經有獨立的一條（`cmd/pdx/relay_test.go:623`），不可跟著 `--intercepted` 的兩條刪掉。

**舊行程檢查（10-3）**：兩台主機的對話行程都要在 810 部署之後才啟動。≤ 809 的 mod 若還留著先前快取的 `idle_intercept`，hello 會一直帶 `--idle-intercept`，得到結束碼 2 就清不掉快取，而且會繼續攔下 member 的閒置壓縮。查兩次：

1. 合併前由做這張的 member 查，結果寫在 PR 說明。
2. **部署時由 lead 在重啟 daemon 之前再查，這一次才算數**，因為 CLI 是部署時才換的。

有「對話」早於 12-28 00:00（810 在 12-27 15:18 出版）就先不出 10-3，處理掉那個對話再說；「橋接」是瀏覽器擴充，不必管。兩條都是唯讀，只印啟動時間與種類，不印參數：

```sh
# mlab
ps -axo lstart=,command= | awk '$6 ~ /(^|\/)claude$/ {print $1,$2,$3,$4,$5, (/--chrome-native-host/ ? "橋接" : "對話")}'
# air26
ssh air26 "ps -axo lstart=,command= | awk '\$6 ~ /(^|\\/)claude\$/ {print \$1,\$2,\$3,\$4,\$5, (/--chrome-native-host/ ? \"橋接\" : \"對話\")}'"
```

`mod_hello.idle_intercept` 欄位與它的遷移（`team/store.go:340`）照 spec §5 留著。

## 3 每一張都要做的

照第 7 期 plan §3 的六條（孤兒檢查、三條路前後都綠、PR 層、mutation、review、測試檔自查）。這一期的差別：

- **PR 層**：`./internal/module/team/` 整包用 `pdx test --json --adhoc -- go test -json -timeout 30m`，其餘用 `pdx test go-pkg`，分兩個 job（10 分鐘上限），兩組就是 `team` 兩個套件的反向相依：A 組 `./internal/team/ ./cmd/pdx/ ./internal/core` 加 `./internal/module/` 下的 `peers fleet jobnotify resources watch hostconfig`；B 組 `./cmd/pdx/daemonclient ./cmd/pdx/plugin` 加 `./internal/module/` 下的 `agent conversation dialogue modevents nex push session`。動工前用 `go list` 重列一次直接引用者。刪路由要連反向相依一起跑（#4266 的教訓）。另外 `pdx test lint`。SPA 沒有改，不跑。
- **mutation**：10-1 把 `ask` 的 case 接回一個空函式，usage 測試要紅；10-2 讓 `begin` 在開關讀不到時回 500，新測試要紅；10-3 拿掉 `--return-unanswered` 的解析，D8 的測試要紅。一次一條，前後 `git status --short` 為空。
- **review**：R1、攻擊方、critic，`gpt-6.2-sol`。10-2 的攻擊重點是 `relay_begin.go` 的拒絕順序。
- **部署前（只有 10-3）**：重啟 daemon 之前再跑一次 §2 10-3 的舊行程檢查，查到就不出這張。

## 4 相容

| 情況 | 結果 |
|---|---|
| ≤ 809 的 mod 還活著 | 它在 context 到 70% 時會跑 `pdx relay ask`。10-1 之後得到結束碼 2，它不會記成「問過了」，所以之後每個回合結束都多跑一次 `pdx`，不寫資料、不擋對話。spec §4.1 要求「再留一版才拿掉」：ask 的固定回應在 810 出版，到 822 已隔多版。810 與 822 都改了 mod、部署都要跑 `pdx setup`，而 `pdx setup` 會重載每個對話的 mod |
| 同一種舊 mod 的 `/relay off｜on｜status` | 顯示指令失敗。開關本來就沒有作用 |
| ≤ 809 的 mod 跑手動 `/relay` | 照舊。begin 帶的是留著的旗標；接著的 `wait --return-unanswered` 也照收（D8） |
| ≤ 809 的 mod 帶其他被刪的旗標 | 要先收過 daemon 的值才會帶：`--idle-intercept`、`--intercepted` 要 hello 給過 `idle_intercept`；`--reason idle`、`--half` 要給過閒置分鐘數；`--reask` 要收過重問。daemon 都已經不送，但 mod 會把收過的值留在記憶體裡，所以還要確認沒有那麼舊的行程活著（§2 10-3 的舊行程檢查）。12-29 兩台都沒有 |
| CLI 與 daemon 版本不同 | 同一台主機上是同一個執行檔，只有重啟那幾秒會不同。舊 CLI 的 `--intercepted` 在那幾秒送到新 daemon，會被當成真的壓縮而丟掉舊交接檔；前提同樣是舊 mod 還活著，由 §2 10-3 的舊行程檢查擋住。請求帶著不認得的欄位時 daemon 會忽略（`team/handler.go:34` 的 `decodeBody` 沒有開嚴格模式） |
| iOS（`76b8d6b`） | 沒有呼叫 `relay/self`、`relay/ask`；`unansweredAt` 是可選的。12-29 在 air26 唯讀 grep |
| SPA | 正式碼不讀 `relay_ask_until`、`unanswered_at` |
| 跨主機 | 沒有種類變動。`relay_ask` 事實在第 4 期已經不收、不公告 |

## 5 資料現況

12-29 在兩台正式 team.db 唯讀查詢：

| 查詢 | mlab | air26 |
|---|---|---|
| `session_prefs` 裡 `self_relay_paused = 1` 的列 | 0 | 0 |
| 最近一次 hello 的協定版本 | 9 | 9 |

協定版本 9 在第 3 期前後沒有變，所以它證明不了對話用的是哪一份 mod。所以改看行程的啟動時間，mod 是行程啟動時載入的。12-29 用 `ps` 看到的對話行程，mlab 14 個全在 12-28 22:44 之後啟動，air26 一個在 12-29 01:09 啟動，都晚於 810。lead 的部署紀錄：810 在 12-27 15:18 切版，兩台的 daemon 與 `pdx setup` 在那之後做，air26 的 App 15:31 更新完；811 同一天 18:22 切版，18:34 兩台 App 更新完。所以 12-27 晚上兩台都在 810 以上，12-28 00:00 之後啟動的對話載到的一定是 810 之後的 mod。air26 另有一個 12-26 20:14 的 `claude --chrome-native-host`，它是瀏覽器擴充的橋接，不是對話。這份 plan 的前一版把它誤算成對話。

兩台主機已安裝的 mod（`~/.config/pdx/cc-plugin/purdex`，12-29 08:14～08:15 安裝）：`register.js`、`member.js` 的 SHA-1 兩台都和 repo 相同（`d37992c2…`、`ad922d1c…`）。用 §2 10-1 的同一個樣式搜 `*.js` 與 `*.md`，兩台都只有 `register.js:59` 的註解。

## 6 第 11 期的入口清單

這一期查到、留給第 11 期的東西。行號是 `1c9b982b4` 的，動工前重找一次。

| 項目 | 位置 |
|---|---|
| `relay_asks` 的表與關閉 | `team/relay_ask_store.go:9-60`；開機步驟 `team/boot.go:19,100-111`；`askMu` 在 `team/module.go:171-172` |
| 接力時把開著的申請標成 `accepted` | `team/commands_relay_store.go:84`、`team/relay_member_store.go:78` |
| 申請的狀態常數與 `RelayAskHoldS` | `internal/team/wire_relay_member.go:92,104-114` |
| `FactRelayAsk` 與丟棄規則 | `internal/team/wire_fact.go:16`、`team/facts_outbox.go:85`、`team/relay_moved.go:107-114`；`TeamFact` 只給它用的四個欄位 `internal/team/wire_fact.go:50-54` |
| `resumed` 的拒絕。**有前提**：沒有 ≤ 809 的 mod 活著才能拿掉，否則 `cancelled --error resumed` 會被當成一般理由收下 | `team/relay_report.go:60,171-173`、`cmd/pdx/relay.go:641`、`internal/team/wire_relay.go:56` |
| `wait --return-unanswered`（D8）。**有前提**：同上，否則會重現 D8 說的卡 15 分鐘 | `cmd/pdx/relay.go` 的 `runRelayWait` |
| `Managed` 與「接力」文字（D4） | `team/compaction.go:62-93`、`team/relay_handler.go:52-78`（`memberAutoOn`）、`internal/team/wire_compaction.go:13-14`、`cmd/pdx/compact_cmd.go:115-118,149`、`spa/src/lib/team/compaction-api.ts:6`、`spa/src/components/team/CompactionLine.tsx:63`、兩份語系檔的 `compaction.unmanaged.*`（`:1870-1871`） |
| hostconfig 的過期註解（還寫著 team 模組讀不到開關時會拒絕接力並回 503） | `internal/module/hostconfig/relay.go:223-228` |
| mod 的過期註解 | `cmd/pdx/plugin/purdex/hooks/register.js:59` |

兩個順序上的限制，第 11 期的 plan 要寫進驗收：

- **`FactRelayAsk` 的丟棄規則不能先拿掉。** 從舊備份還原的 DB 可能還排著一筆 `relay_ask`；沒有丟棄規則，它會卡在佇列最前面，後面的 `ended` 送不出去。`TestRemoteAskPump_ALeftoverRelayAskIsDroppedAndEndedStillGoes` 守著這件事。要拿掉，就得先決定舊佇列怎麼清。
- **`relay_asks` 不再建表時，`retireAutoRelay` 只刪關閉申請那一半**，取消舊 `self_relay`／`member_relay` 卡的那一半（`team/boot.go:114-130`）要留。直接讀寫這張表的測試要一起改：`boot_retired_test.go`、`relay_ask_accept_test.go`、`pause_retired_test.go`、`commands_relay_test.go`。

前幾期留給第 11 期的另見：第 7 期 plan 的 D5、D7、D9，第 8、9 期 plan 的 D4、D5。

## 7 進度

每張 PR 合併就更新一次。

- 12-29：切張與 D 項 lead 已同意；三點裁定（D3、D7、D8）與兩項補充（10-1 孤兒檢查、10-2 拒絕順序）都已寫進本文（`35203d933`）。
- 12-29：codex 審過一輪，`task-my82b4p4-uz8x5b`（`gpt-6.2-sol`，審 `c628eca7f`）；九條的處置在 §8。前一個 job `task-my826ucy-y8911z` 因接力中斷，沒有結論。
- 12-29：處置 lead 已同意；依 lead 的補充，舊行程檢查改成合併前與部署前各查一次。
- 12-29：plan 已合併（#4301，main `d277205b7`）。
- 10-1：已合併（#4303，main `48f5d8bb0`）；18 檔，與 §2 相同。
- 10-2：已合併（#4305，main `6d59233e9`）；19 檔，與 §2 相同。
- 10-3：進行中，分支 `auto-relay-p10-3`；重數是 11 檔，與 §2 相同。合併前的舊行程檢查（12-29）：mlab 13 個對話最早 12-28 22:44，air26 一個對話 12-29 01:09，都晚於界線；air26 另一個是瀏覽器橋接。

## 8 codex plan review 的處置

九條，沒有 critical，confidence 都在 0.96 以上。每條都對照過程式碼。codex 另外確認了三張的檔數（18、19、11）、四個拒絕分支的測試都釘住自己那一支、D8 對舊 mod 的手動 `/relay` 足夠。

| # | 嚴重性 | 內容 | 判定 | 處置 |
|---|---|---|---|---|
| 1 | important | 10-1 漏寫 `relay_role_test.go` 另外兩處 `f.self`，照做編譯不過 | 成立 | §2 10-1 補上；檔案已在清單內，檔數不變 |
| 2 | important | spec 第 10 期的順序欄沒寫第 5、6、7b 期是前提 | 成立 | spec §6 補上 |
| 3 | important | D2 的「只剩兩種 409」漏了 `relay_unsupported`；spec §4.1 只寫 `self_relay_off` | 成立 | D2 改寫，spec §4.1 補齊。行為沒有變 |
| 4 | important | 設定列壞掉的測試只驗了一部分 | 成立 | §2 10-2 補成逐項清單 |
| 5 | important | 舊 mod 可能留著快取的 `idle_intercept`，10-3 之後清不掉 | 成立，但現在兩台都沒有這種行程 | §2 10-3 加舊行程檢查，合併前與部署前各一次；§4、§5 改寫 |
| 6 | important | 沒有舊 mod 配新 CLI 的測試；第 11 期拿掉旗標沒寫前提 | 部分成立 | 加一條舊參數表的 CLI 測試；§6 寫上前提。不做整條路的混版測試 |
| 7 | important | 取代 `reask_id` 測試會丟掉成功路徑的驗證 | 成立 | §2 10-3 改成保留前半 |
| 8 | minor | `--trigger idle` 沒有獨立的 CLI 正向測試 | 不成立，已有 `cmd/pdx/relay_test.go:623` | §2 10-3 註明那條不可刪 |
| 9 | important | 第 11 期清單漏了依賴與前提 | 成立 | §6 補欄位、兩個前提、兩個順序限制 |
