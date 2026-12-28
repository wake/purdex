# 自動接力退場第 7 期：daemon 刪額度（A4）與門檻卡（7b，A1）

spec：`docs/specs/2026-12-27-auto-relay-retirement-spec.md`（§2.2 的 A1、A4，§3.2，§4，§5，§6，§7）。
基準：main `b64cc5c87`（1.0.0-alpha.815 前）。行號都是這個基準的，`internal/module/team` 簡稱 `team/`。
唯讀盤點：`~/.local/share/purdex-lead/auto-relay-retirement/p7-inventory.md`，內有逐檔、逐符號的引用關係。這份 plan 與盤點不一致時，以 plan 為準。

## 0 使用者看到什麼

從 808 起，額度、池額度、`member_relay` 卡、無人值守的接力自動核准與門檻卡在正式環境都已經走不到：三個開關與額度規則固定為關，沒有 person token 的 `begin` 回 409 `self_relay_off`。這一期拿掉的是這些走不到的程式，外加下面幾處看得到的變化：

| 在哪裡 | 變化 | 哪一張 |
|---|---|---|
| iOS 的額度區塊 | 不再顯示。它掛在能力名 `team.relay_quota.v1` 上，主機不宣告就整塊不出現（D2） | 7-1a |
| `pdx team` 表頭 | 「relay quota: 自己 N 次 · member 池 N 次」這一行拿掉；`pdx team --json` 少 `lead_relay_quota` 等三個 key（D3） | 7-3a、7-3b |
| `pdx relay <ref> --wait` 的 stderr | 「等待核准：member 額度用完（無人值守）」與等待核准逾時的 exit 11 拿掉（D4） | 7-3b |
| 無人值守面板 | 沒有變化。額度列的格式不變，數字固定是 0，App 第 9 期起就不顯示；「你不在時核准了什麼」照舊列出歷史列（D5） | — |

## 1 lead 的決定

layla 在 12-28 看過 D 項並裁定。iOS 的查證是她在 air26 的 purdex-ios（HEAD `76b8d6b`）唯讀 grep 做的；正式 DB 的查詢見 §5。

| # | 決定 | 理由 |
|---|---|---|
| D1 | **拆 14 張**（原本 11 張；7b-1b 在 12-28 再拆成 7b-1b-1、7b-1b-2；7-2b 實數 28 檔，12-28 拆成 7-2b-1、7-2b-2；7-3a 再拆成 7-3a-1、7-3a-2）：7-0、7-1a、7-1b、7-2a、7-2b-1、7-2b-2、7-3a-1、7-3a-2、7-3b、7b-0a、7b-0b、7b-1a、7b-1b-1、7b-1b-2。每張 ≤ 20 檔，整檔刪除也算一檔，估計都留了至少兩檔的餘裕 | 盤點：第 7 期正式檔約 25 個、測試檔約 35 個；7b 正式檔約 10 個、以「沒有 token 的 `begin`」為入口的測試檔約 30 個 |
| D2 | **能力名一分為二**。7-0 新增 `team.session_roots.v1`，只表示「`GET /api/team/unattended` 會列出每個 session 的 root」；SPA 把能力轉成旗標的那一處（`unattended-support.ts:46`，`quotaSupport`；`root-cache.ts:135` 的 `rootsSupported()` 只讀這個旗標）改成新舊名任一個有就算支援。7-1a 拿掉 `team.relay_quota.v1` 的宣告。**7-0 要先單獨出一版（排進 816），7-1a 至少晚一版才能出** | `team.relay_quota.v1` 現在同時管 iOS 的額度區塊（`QuotaCenter.swift:53,129,159`）與 SPA task groups 的 root（`root-cache.ts:132`、`session-roots-lifecycle.ts`、`useUnattendedStore.ts:16`）。直接拿掉，SPA 的 root 會消失；不拿掉，iOS 會一直顯示一個改了沒作用、之後還會打到 404 的區塊。舊 App 的 SPA 只認舊名字，所以兩步之間要隔一版。spec §2.3、§4.3 原本寫「能力名不改」，這是 layla 12-28 的裁定，**spec 在這份 plan 的同一個 PR 改寫**（§2.3、§4.3），改成本條的兩步做法 |
| D3 | `TeamView.lead_relay_quota`、`Member.relay_quota`、`RosterSession.relay_quota` 三個欄位全刪，`pdx team` 表頭那一行也拿掉 | SPA 與 mod 的正式碼不讀這三個欄位；iOS 不讀 `lead_relay_quota`，roster 的 `relay_quota` 用 `decodeIfPresent`（`Quota.swift:162`），少了不會壞 |
| D4 | `cmd/pdx/relay_member_cmd.go` 的 `awaitingApprovalLine`（`:85`）、`--wait` 逾時時仍在等待核准的 exit 11 分支（`:121-123`）、`relayStateNote` 的等待核准（`:195`）都拿掉。`pdx-team` 技能文件（`cmd/pdx/plugin/purdex/skills/pdx-team/SKILL.md:42`）的「10 denied, 11 timed out」跟著改 | 7-1a 之後 member 的 op 不會停在 `awaiting_approval`；舊 DB 留下的，開機清理會取消（D9）。技能文件屬於 mod，集中在 7-3b 這一張改，那一版部署要跑 `pdx setup` |
| D5 | `UnattendedView` 留 `quotas`，形狀不變，每列的 `self_left`、`member_pool_left`、`rev` 固定輸出 0；拿掉 `held`、`swept`、`pending`；留 `approved` 與 `since`（`ListAutoApproved`），到第 11 期再處理 | SPA 的 `parseSessionQuotas` 少一個欄位就整批丟掉（`relay-quota-wire.ts:20`），root 也就沒了。SPA 不讀 `held`；iOS 遇到 `held` 不存在時當成沒有這個區塊（`Quota.swift:76-80`）；`swept`、`pending` 對 SPA 是可選的（`unattended-api.ts:76-78`）。`approved` 有 SPA 在讀（`UnattendedPanel.tsx:111`），兩台合計還有 34 筆歷史列 |
| D6 | 以下路由與事件拿掉：`PUT /api/team/relay-quota`、`team.relay_quota` 事件、`GET /api/hostconfig` 的 `relayQuota`、`PUT /api/hostconfig/relay_quota`；手機白名單（`cmd/pdx/device_scope.go:59`）同步拿掉 | SPA 沒有呼叫端，收到這個事件會忽略（有相容測試）。iOS 會呼叫 PUT、會讀這個事件，但只在宣告了 `team.relay_quota.v1` 時才會（D2）；7-1a 起不宣告，這兩條路就不會再被打到 |
| D7 | 推播的 `self_relay`、`member_relay` 文案與分支（`internal/push/content.go`）這一期不碰，列進第 11 期 | spec 的期別都沒點名。`self_relay` 這個 kind 手動 `/relay` 還在寫，而且是直接寫成已核准；iOS 可能依 category 顯示 |
| D8 | **資料**：`relay_quotas` 表與欄位留在既有 DB，不遷移、不 DROP。root 的計算改成只讀 `session_lineage`。建表與 `migrateRelayQuotaRev`（`relay_store.go:63-70`、`migrate.go:279-290`、`store.go:276-279`）跟最後一個讀它的程式同一張刪（7-3a），之後新建的 DB 不會有這張表。hostconfig 的 `relay_quota` 列留在 DB，不再讀。`approval_requests` 裡舊的 `self_relay`、`member_relay` 列留著，決定紀錄與 kind 常數也留著 | spec §5；第 6 期 D10 的做法。刪的那一張要確認：非測試程式已經沒有任何一句 SQL 提到 `relay_quotas` |
| D9 | **「卡關閉 → op 跟著取消」這一整套這一期都留著，到第 11 期**。範圍是 `closeMemberRelay`（`member_relay_store.go:76-111`）、`kindOf`、`lockApproval`、`opOfRowIn`、`moveOpWithRowIn`、`closeWhere` 的 member_relay 分支（`store.go:644-650`）、`afterClose`（`relay_close.go:23-54`）、`closedRowReport`、`reconcileAwaitingOp`、`relay_report.go:104-132,356-370`。第 7 期與 7b 只刪「開卡、核准、扣額度」 | spec §3.2 的開機清理 `retireAutoRelay`（`boot.go:109-135`）每次開機都跑而且冪等，它就靠這一套取消舊卡與連帶的 op。刪掉的話，還原一份舊備份時，op 會永遠停在 `awaiting_approval` 並算進 `relays_active`，擋住 `pdx setup`，這正是 §3.2 要防的。`boot_retired_test.go`、`pause_retired_test.go` 守著它 |
| D10 | `member_relay.go:139-141`（開機時對 `requested` 的 member op 重送控制訊息）屬於「lead 命令 member 接力」，要留。7-1b 整檔刪之前先搬進 `relay_report.go` 的 `reconcileRelays`，並補一條獨立的守護測試 | 目前只有 `rq2a_test.go:356` 的第 4 段在守它，而那個檔在 7-1b 會被刪掉或縮小 |
| D11 | 無人值守的每秒重試（`sweeper.go` 的 `unattendedRetry`）在 7-2a 只拿掉自動核准那一半，拒絕 lead／adopt／agent spawn 卡的那一半照舊；`openAutoApprovable` 的判斷式改成 `unattendedRefusableRow`（lead／adopt，或 agent 的 spawn 卡；7-2a R1：只看 `UnattendedRefusable` 會漏掉 spawn 卡） | spec §2.1：無人值守開關本體與它三個非接力用途要留，守門員巡檢的時序不能變 |
| D12 | **沒有跨主機專屬的種類要收**。`team_caps` 的兩張清單與 `factKindApplied` 裡都沒有額度、池或卡片的種類，所以不用比照第 6 期 D7 同一張拿掉兩邊。唯一碰到跨主機的是遠端 member 的 op：原本被池的 gate 留在 `awaiting_approval`、核准後才排 `relay` 命令；7-1a 之後一律是 `forwarded`，而且立刻排命令。命令格式不變，新舊 lead 主機與 member 主機怎麼搭都相容 | `internal/module/peers/team_caps.go:16-25`、`team/facts_handler.go:126`、`relay_member_store.go:72-74,153-167` |
| D13 | **舊 mod**：沒有 token 的 `begin` 照舊回 409 `self_relay_off`；手動的 member 也回 409 `self_relay_off`，非手動的 member 回 409 `member_relay_is_leads`。7b 只拿掉 hello 的 `threshold`、`min_growth`。`selfRelayState`、`RelaySwitches()` 的檢查與 hello 的 `self_relay` 是 A6，第 10 期才動，7b-1b 簡化 `relay_begin.go:56-92` 時不能拿掉 | spec §4.1、§6。舊 mod 讀這兩個數字時有 `> 0` 才用的守門（`431709a10:cmd/pdx/plugin/purdex/hooks/register.js:270-271`），沒有就用自己的預設（`:60-61`） |
| D14 | **7b 先改測試，再刪程式**。7b-0a、7b-0b 只動測試：把「沒有 token 的 `begin`」入口換成 person 路徑（`personOpened`、`beginPerson`），拿掉緊接著的 `decide` 步驟。這兩張改完，在現有 daemon 上就要綠。7b-1a、7b-1b 才刪正式碼，並刪只測卡片本身的測試（盤點 §2.3 的 (b) 類） | spec §6 7b 的理由：約 30 個測試檔拿這條 `begin` 當入口。先刪入口，等於要在同一張裡改寫一批測試，那一張會超過 20 檔，也看不出哪些測試是改寫、哪些是刪除 |
| D15 | 第 6 期留給這一期的兩樣：`helpers_test.go` 的 `disablePauseEntry` 在 7-2b 刪，那時它的六個呼叫檔都已經改完；`autoApprovableRow`（含第 6 期依 A-1 保留的重問排除）在 7-2a 跟自動核准一起刪，因為沒有自動核准就沒有需要排除的對象 | 第 6 期 D12；6a-3 A-1 與 6b-2 的保留理由，都建立在「自動核准還在」 |
| D16 | 第 6 期留下的註解在 7-3a 順手改：`internal/team/wire.go:196-198` 的 `DeadlineAt = UnansweredDeadlineMs`、「the session is paused (cause relay_unanswered)」 | layla 12-28：下一張動到那個檔時改 |
| D17 | `make lint` 只有 gofmt 與 go vet（`Makefile:31-36`），沒有 unused。沒有呼叫者的未匯出函式照樣同一張刪，靠 `git grep` 列在 PR 說明裡，不能靠 lint 擋 | 第 6 期的 brief 誤以為 lint 會擋 unused |

## 2 切張

順序由編譯決定。若先刪 `quota.go` 的 helper，`relay_member.go:258`、`unattended.go:221` 會編譯不過。7b 動到的測試檔與 7-x 重疊，所以排在第 7 期之後。

| 張 | 內容 | 正式檔 | 測試檔 | 合計（估） | 行數（估） | 動到 mod | 先後 |
|---|---|---|---|---|---|---|---|
| 7-0 | 新能力名 `team.session_roots.v1`；SPA 的能力探測認新舊任一個 | 4（含 SPA 2） | 3 | ≈7 | +80／−10 | 否 | 最先，單獨進 816 |
| 7-1a | 刪 member 池的 gate；拿掉 `team.relay_quota.v1` 的宣告 | 5 | 10 | ≈15 | −450 | 否 | 7-0 出版後的下一版 |
| 7-1b | 刪 `member_relay` 的核准、重查、sweeper 與守門；搬 `requested` 重送 | 9 | 6 | ≈15 | −700 | 否 | 7-1a 之後 |
| 7-2a | 刪無人值守對接力的自動核准 | 7 | 11 | 19 | −900 | 否 | 7-1b 之後 |
| 7-2b-1 | 刪自己額度的扣減與 held；刪 `Close.Auto`、`daemonClose`（從 7-2a 搬來） | 8 | 7 | 15 | −300 | 否 | 7-2a 之後 |
| 7-2b-2 | 刪額度規則的讀取；刪 `disablePauseEntry`、`quotaWorld`、`rq1b_test.go` | 3 | 12 | ≈15 | −400 | 否 | 7-2b-1 之後 |
| 7-3a（拆成 7-3a-1、7-3a-2，見該節） | 刪額度的 PUT、事件、儲存與三個數字欄位；root 只讀 `session_lineage`；刪 `relay_quotas` 建表與遷移 | 9 | 6 | ≈15 | −600 | 否 | 7-2b 之後 |
| 7-3b | 刪 hostconfig `relay_quota`、CLI 的額度與等待核准文字、手機白名單；改技能文件 | 8 | 8 | ≈16 | −400 | **是**（`SKILL.md`） | 7-3a 之後 |
| 7b-0a | 測試入口換成 person 路徑（前半） | 0 | ≤18 | ≤18 | ±600 | 否 | 7-3b 之後 |
| 7b-0b | 測試入口換成 person 路徑（後半） | 0 | ≤18 | ≤18 | ±600 | 否 | 7b-0a 之後 |
| 7b-1a | 刪 hello 的門檻數字 | 2 | 6 | ≈8 | −60 | 否 | 7b-0b 之後（與 7b-1b 互相獨立） |
| 7b-1b-1 | 刪卡片專屬的測試，其餘改走 person 路徑或直接塞舊卡；補兩條守護（只動測試） | 0 | ≈18 | ≈19（含這份 plan） | +200／−600 | 否 | 7b-1a 之後 |
| 7b-1b-2 | 刪 `begin` 的非 person 路徑、`personApproveOpen`；舊卡的核准改成取消 | 9 | ≈3 | ≈12 | −250 | 否 | 7b-1b-1 之後 |

行數超過 800 的幾張，都是以刪除為主，依 spec §6「刪除的 PR 靠檔數成立」。

### 7-0 新能力名（SPA＋daemon）

- **daemon**：在 `internal/core/info_handler.go` 新增 `team.session_roots.v1`，掛在 `team.relay_quota.v1` 的旁邊，兩個並存。它宣告的是「`GET /api/team/unattended` 的 `quotas` 列帶著每個 live session 的 root」。`team.relay_quota.v1` 在這一張不動。
- **SPA**：
  - `spa/src/lib/team/types.ts:367` 旁邊加常數 `SESSION_ROOTS_CAPABILITY`。
  - **`spa/src/lib/team/unattended-support.ts:46`**：`setQuotaSupport` 改成 `listed.includes(SESSION_ROOTS_CAPABILITY) || listed.includes(RELAY_QUOTA_CAPABILITY)`。這是把 `/api/info` 轉成旗標的唯一一處；`root-cache.ts:135` 的 `rootsSupported()`、`session-roots-lifecycle.ts` 都只讀 `quotaSupport` 這個旗標（基準上 `git grep quotaSupport -- spa/src ':!*.test.*'` 只有 `root-cache.ts:135` 一個讀者），所以不用改。
  - 旗標名 `quotaSupport` 與 App 裡 `relay-quota` 的名字不改（spec §2.3：改名另開 issue）；`root-cache.ts:2,132`、`session-roots-lifecycle.ts:2`、`useUnattendedStore.ts:16` 的註解補上新名字。
- **測試**：
  - `info_handler_test.go:420` 的整份清單加上新名字。
  - 加一條真模組註冊 → `GET /api/info` 的測試：新名字出現、舊名字也還在。
  - `unattended-support.test.ts`：`:145` 的對照表旁加兩條——只有 `team.session_roots.v1` 時 `quotaSupport` 是 `yes`；只有 `team.relay_quota.v1`（舊主機）時也是 `yes`；兩個都沒有時是 `no`。
  - `root-cache.test.ts` 加一條端到端：探測只回新名字時 `rootsSupported()` 為 true。
- **spec**：§2.3、§4.3 的「能力名不改」已在 plan PR 改寫成 D2（這一張不再動 spec）。
- **PR 層**：
  - SPA：`npx vitest related --run <改到的檔>`＋`tsc -b`（在 mserv）。
  - Go：`./internal/core/` 的 go-pkg＋lint。

### 7-1a 刪 member 池的 gate；拿掉 `team.relay_quota.v1`

- **正式碼**：
  - `team/relay_member.go`：刪 `memberRelayGate`（`:251-307`）、`errLeadChanged`（`:248-249`）、`handleRelayCreate` 的 `spent`／`held` 與它們的分支（`:171-205`）。
  - `team/relay_forwarded.go`：刪 `:50-52,57,72-80`；`forwardEnqueuerFor`（`:121-129`）若沒有別的呼叫者，在 7-1b 隨 `ForwardAwaitingOp` 一起刪。
  - `team/relay_member_store.go`：刪 `MemberRelayGate`、`gate` 參數與 `needs`（`:15-18,26,35,39,66-72`），連帶回傳的 `bool`。
  - `team/module.go`：刪 `afterPoolSpend`、`afterMemberRowInsert`（`:201-202`）。
  - `internal/core/info_handler.go:59`：拿掉 `team.relay_quota.v1`。
- **測試**：
  - `rq2b_test.go` 刪；其中 `TestRelayCreate_ReplayInEveryState`（`:124`）測 lead 命令的重播語意，改成不靠 pool 的前置後，搬進 `relay_member_test.go`。
  - `relay_forwarded_test.go`：刪 `:91,114,143` 三條用 `qrule` 的。`:91,114` 裡「op 與命令一起寫，失敗時兩邊都不留」若不靠 pool 仍有意義，拆出來留。
  - `CreateMemberRelayOp`、`CreateRemoteMemberRelayOp` 的呼叫端跟著簽名改：`relay_member_test.go`、`host_scope_test.go`、`kill_claim_test.go`、`relay_ask_accept_test.go`。
  - `pause_retired_test.go:158`（`TestPauseRetired_AnExhaustedQuotaOpensACardNotAPause`）的 `member_relay` 子案例刪掉，`self_relay` 子案例到 7-2b 才刪。
  - `relay_retired_hostconfig_test.go:89`（`LeadRelayOfARemoteMemberIsNotGated`）要留，只拿掉 `qrule` 的前置。
  - `info_handler_test.go:420` 的清單拿掉舊名字。
  - **新守護測試**：真模組的 `/api/info` 沒有 `team.relay_quota.v1`、有 `team.session_roots.v1`。
  - **新測試（先紅）**：無人值守開著、DB 存的額度規則開著、池是 0 時，lead 的 `pdx relay <ref>` 照樣直接開出 `requested` 的 op，不開卡、不扣池；遠端 member 的 op 直接是 `forwarded`，而且排出了 `relay` 命令。
- **出版限制**：要比 7-0 晚至少一版（D2）。

### 7-1b 刪 `member_relay` 的核准；搬 `requested` 重送

- **正式碼**：
  - 先把 `member_relay.go:139-141` 搬進 `relay_report.go:376` 附近的 `reconcileRelays`（D10），然後整檔刪 `member_relay.go`。
  - `reconcileRelays` 的另一個 member arm（12-28 lead 同意）：停在 `awaiting_approval` 的 member op 一律回報 `cancelled{abandoned}`，**不讀它的卡**，卡被核准過也一樣，不再轉 `requested` 或 forward。`retireAutoRelay` 先跑，已在同一個交易裡取消 open 的卡與 op；這裡剩下的只會來自還原的舊備份。不讀卡，就不會因為一次讀取失敗而讓 op 留下來算進 `relays_active`（7-1b 的 review）；若那張卡因 retire 失敗還開著，它之後關閉時 `moveOpWithRowIn` 不動已不在 awaiting 的 op。
  - `member_relay_store.go`：刪 `recheckMemberRelayIn`、`CloseMemberRelayApproved`、`spendPoolIn`、`CancelMemberRelayIfGone`，以及 recheck 用的兩個常數。D9 列的那些留著。
  - `relay_member_store.go`：刪 `forwardAwaitingOpIn`、`ForwardAwaitingOp`；同一張刪 `relay_forwarded.go` 的 `forwardEnqueuerFor`。
  - `store.go`：刪 `Close.Forward`（`:574`）。
  - `unattended.go`：`approve` 的 `case team.KindMemberRelay`（`:45-46`）改成取消那張卡（op 由 `closeMemberRelay` 在同一個交易裡跟著取消），回 409 `unsupported_kind`；`afterApproved` 的 `:107-112` 刪掉。人點舊卡的「核准」原本會走到 `closeMemberRelay` 的拒絕而回 500。
  - `sweeper.go`：刪 `:108-118`。
  - `relay_report.go:84-90`、`relay_claim.go:61-67` 的 awaiting 守門**留著**；`relay_store_report.go` 的 `relayTransitionOK` member 分支改成 awaiting 只能轉 `cancelled`。原本寫「刪」，7-1b 的 R1 指出刪了之後，還原舊備份留下的 awaiting member op 可以被直接 claim（`TestClaim_IsIdempotentAndCarriesTheLead` 釘著）。
  - `internal/team/wire_relay_member.go`：刪 `MemberRelayPayload`（`:88-98`），並順手刪第 4 期留下、沒有呼叫者的死常數 `UnattendedAskAcceptedFmt` 等（`:117-131`），刪前先 `git grep`。
- **測試**：
  - `rq2a_test.go`：刪盤點 §2.1 列的那些；`TestRelayTransitionOK_PerKindMatrix` 改成 member 的 awaiting 只能轉 cancelled；`TestMemberRelay_ClosesMoveTheOpInTheSameTransaction`（`:237`）留著（D9）；`TestMemberRelay_BootRepairsAndResendsControl`（`:356`）的第 4 段搬出來，成為新的獨立守護測試。
  - `relay_forwarded_card_test.go` 刪。其中 `TestForwardedUnpair_ALateMovedDoesNotReviveTheOp`（`:284`）若測的是 forwarded op 與 unpair，就搬進 `relay_forwarded_test.go`。
  - 跟著改：`outbox_kick_test.go:125`、`wire_relay_contract_test.go`、`boot_retired_test.go`（只動引用被刪符號的地方，取消舊卡的斷言要留）。
- **新守護測試**：開機時 `requested` 的 member op 重送控制訊息（D10）。基底上綠，搬移之後也要綠。

### 7-2a 刪無人值守對接力的自動核准

- **正式碼**：
  - `unattended.go`：刪 `unattendedGrant`、`beginApproved`、`autoApprove`、`rememberRefusal`、`forgetRefusal`、`forgetClosedRefusals`、`autoApprovableRow`；`approve` 的 self_relay 分支在 7b-1b 才刪（D14）。`sweepUnattended` 只留拒絕的那一半（`:370-379`），刪 `:380-387` 與 `approved`／`pending` 的回傳。`reconcileUnattended` 改成只看 `unattendedRefusableRow`（D11）。
  - `relay_begin.go`：只改 `:206-212`，拿掉 `beginApproved` 的呼叫；`exhausted` 到 7-2b 才拿掉。
  - `sweeper.go`：刪 `:147` 的 `notAutoApprovedN`，`:161` 的 `openAutoApprovable` 判斷式改成只看拒絕（D11）。
  - `module.go`：刪 `notAutoApproved`、`notAutoApprovedN`、`beforeAutoApprove`（`:118-124,214,375-377`）；`openAutoApprovable` 改名 `openRefusable`，只看 `unattendedRefusableRow`（D11）。
  - `daemonClose`、`Close.Auto` 這張留著（只剩測試在用），7-2b 一起刪；原本列在這張，搬過去是因為 7-2a 改完是 24 檔。
  - `unattended_handler.go`：刪 `Swept`、`Pending` 的計數。
  - `internal/team/wire_unattended.go`：刪 `AutoApprovable`、`Swept`、`Pending`；`UnattendedLeadMaxMembers` 若只剩測試在用，也一起刪。
- **測試**：
  - `unattended_test.go`：刪盤點 §2.2 列的自動核准專屬測試；`TestSweepUnattended_ApprovesOpenSelfRelayRefusesLeadLeavesHookKinds` 拆開，保留「拒絕 lead」與「不碰 hook」兩段。三個非接力用途的 8 條要留，逐條列在 PR 說明。
  - `unattended_handler_test.go`：用 `f.begin` 造自動核准列的那幾條，改成直接用 SQL 寫一筆 `decided_by.kind=unattended` 的舊列，驗證 `approved` 照舊列出（D5）。開關本體的那些要留。
  - `approval_events_push_test.go:46` 刪。
  - `sweeper_cadence_test.go:70-74` 改成用 lead 卡當觸發條件。
  - `pause_retired_test.go` 的 `TestPauseRetired_ALeftoverReaskCardIsNeverAutoApproved` 刪：沒有自動核准了。改成一條新的守護測試：無人值守開著時，舊的 `self_relay` 卡（含帶重問標記的那種）照舊 open，不會被核准。
  - `wire_unattended_test.go:114-124` 改成只驗 `UnattendedRefusable`。
  - `store_unattended_test.go` 的 `TestListAutoApproved_*` 留（D5）。
- **新測試（先紅）**：無人值守開著、DB 存的規則開著時，一張 open 的 `self_relay` 卡（含帶重問標記的）經過開機、tick、切換開關，三條路都沒被核准。原本以為基底上不會紅；實際上基底會核准它（自動核准不看額度規則），所以是真的先紅。
- **實作時多做的**（7-2a 實作）：`rq1b_test.go` 只刪依賴自動核准的測試，整檔刪仍在 7-2b；另外刪 `TestBoot_AnExpiredLeaseIsExtendedBeforeTheUnattendedSweepLooksAtIt`（它守的是租約寬限排在自動核准之前）、`TestReuse_UnattendedBeginCarriesTheFile`、`TestManualUnattended_ASoloSessionIsStillApprovedAtBegin`；`approval_events_push_test.go` 那條不刪，改名成 `…APersonsLeadApprovedAtCreatePushesNothing`，因為它也守著 person 的 lead 在建立時直接核准不推播。

### 7-2b 刪自己額度的扣減、held 與規則讀取（拆成 7-2b-1、7-2b-2）

7-2b 照下列清單加上所有引用者實數是 28 檔，拆成兩張，各自都能編譯。唯一的相依是 `withQuotaRule` 會呼叫 `quotaRuleOn`，所以 `withQuotaRule` 在第一張刪。

- **7-2b-1（扣減與 held）**：`Close.Auto`、`SpendQuota`、`SpentOut`、`decidedByOf` 的 `Auto` 分支、`daemonClose`、`withQuotaRule`、`spendSelfQuotaIn`、`team_store.go` 的扣減與 `ErrManualMemberNeedsPerson`、`markSpent`、`takeSpent`、`announceSpend`、`spent`；`holdForQuota`、`unhold`、`fillHeld`、`heldMu`、`heldQuota`、wire 的 `Held`、`relay_begin.go` 的 `exhausted`。`rq1b_test.go` 只刪驗扣減與 held 的測試。新測試放在 `relay_person_test.go`。
- **7-2b-2（規則讀取）**：`quotaRuleOn`、`quotaRule`、`quotaRuleErr`、`qrule`、`ErrQuotaExhausted`、`module.go` 對 `hostconfig.RelayQuotaKey` 的讀取、`quotaWorld`、`disablePauseEntry`，`rq1b_test.go` 整檔刪（`fakeQuotaRule`、`setQuota`、`selfLeft` 先搬走；`rowState` 在 `remote_kill_test.go`，不必搬）。
- 下面點名的 `relay_timeouts_test.go`、`relay_ask_accept_test.go`、`remote_members_test.go` 實際沒有引用被刪的符號，兩張都不改。
- 7-2b-2 另外刪 `Close.UnexpiredAt`：原本只有 `autoApprove` 會設成非 0，7-2a 之後只剩 `adopt_store.go`、`team_store.go` 原樣傳遞，`closeRowIn` 對應的 SQL 條件也成了死碼（layla 的 7-2b-1 review）。`rowState` 其實在 `rq1b_test.go`，跟 `selfLeft`、`setQuota` 一起搬進 `helpers_test.go`。

下面是原本的整張清單，保留給兩張對照：

- **正式碼**：
  - `quota.go`：刪 `ErrQuotaExhausted`、`spendSelfQuotaIn`、`quotaRuleOn`、`withQuotaRule`、`holdForQuota`、`unhold`、`fillHeld`、`markSpent`、`takeSpent`、`announceSpend`。
  - `team_store.go`：刪 `:316-322` 的扣減。
  - `relay_begin.go`：刪 `:234-236` 的 `holdForQuota` 與 `exhausted`。
  - `unattended.go`：刪 `markSpent`、`takeSpent` 的殘留（`:40-42,107-108`）。
  - `module.go`：刪 `quotaRuleErr`、`quotaRule`、`heldMu`、`heldQuota`、`spent`，以及 `:508-512` 對 `hostconfig.RelayQuotaKey` 的讀取；`announceClosed:778` 的 `m.unhold` 也刪。
  - `unattended_handler.go`：刪 `fillHeld` 的兩處呼叫。
  - `internal/team/wire_unattended.go`：刪 `Held`。
  - `store.go`：刪 `Close.SpendQuota`、`SpentOut`；從 7-2a 搬來：刪 `Close.Auto`，連帶 `decidedByOf` 的 `Auto` 分支。`ErrReservedDecider` 與 `handler_decide.go:36` 要留，用來拒絕偽造的 `kind=unattended`。
  - `unattended.go`：從 7-2a 搬來，刪 `daemonClose`。`team_store.go` 的 `ErrManualMemberNeedsPerson` 那段只對 `Auto` 生效，一起刪。
- **測試**：
  - `rq1b_test.go` 整檔刪（它的 `fakeQuotaRule`、`setQuota`、`rowState`、`selfLeft` 有別的測試檔在用，先搬走）。
  - 從 7-2a 搬來：`reserved_decider_test.go` 的 `TestDaemonClose_IsAuto`、`TestStoreClose_AutoIsRecordedAsUnattended…` 刪，其他三條改成直接塞舊列；`store_unattended_test.go`、`remote_members_test.go` 裡用 `Auto` 造舊列的地方改成 SQL。
  - `helpers_test.go`：刪 `disablePauseEntry`、`quotaWorld`（D15）。
  - `handler_test.go:409,521,530`：刪 `qrule` 欄位與註冊。
  - 跟著改：`manual_member_relay_test.go:227`、`relay_report_test.go:279`、`boot_retired_test.go:55`、`relay_half_test.go`、`relay_timeouts_test.go:43`（這條刪）、`relay_ask_accept_test.go`、`pause_retired_test.go:158` 剩下的 `self_relay` 子案例。
  - `relay_person_test.go:96`（`TestPersonRelay_UnattendedWithNoQuotaStillApprovedAndSpendsNothing`）要留，它證明手動 `/relay` 不看額度。改成不靠 `quotaWorld`，用 SQL 種一筆額度 0 的 `relay_quotas` 列。
- **新測試（先紅）**：DB 裡有一筆 `self_left=0` 的額度列、無人值守開著時，手動 `/relay` 照常回 201，而且那一列原封不動。用 mutation 證明它守得住：在基底把 `closeSelfRelayApprovedIn` 改成無條件扣額度，這條會紅。

### 7-3a 刪額度的 PUT、事件、儲存與數字欄位

12-28 拆成兩張，原因是原清單加上漏列的四個檔會超過 20 檔：
- **7-3a-1（三個數字欄位與讀它們的一方，12 檔）**：`Member.relay_quota`、`RosterSession.relay_quota`、`lead_relay_quota` 與讀它們的地方，以及 `pdx team` 表頭那一行（D3、D16）。檔：`internal/team/wire_roster.go`、`wire_team.go`、`wire.go`、`internal/module/team/roster.go`、`team_handler.go`、`cmd/pdx/team_show_cmd.go`；測試 `wire_roster_test.go`、`wire_team_test.go`、`wire_adopt_test.go`、`wire_quota_test.go`、`internal/module/team/quota_test.go`、`cmd/pdx/adopt_cmd_test.go`。`quotaLine` 與 `adopt_cmd_test.go:220-235` 因此在這張刪掉，7-3b 不用再刪。
- **7-3a-2（PUT、事件、`relay_quotas` 的讀寫、建表與遷移，約 13 檔）**：`quota.go`、`quota_handler.go`、`module.go`、`relay_store.go`、`migrate.go`、`store.go`、`wire_quota.go`；測試 `quota_test.go`、`helpers_test.go`、`relay_person_test.go`、`rq2a_test.go`、`wire_quota_test.go`、`cmd/pdx/relay_quota_guard_test.go`（只拿掉路由引用）、`cmd/pdx/device_scope_test.go`（`TestDeviceScope_RealDaemonRoutes` 的可到達清單與 `TestDeviceAllowed_ExactSet` 拿掉 `PUT /api/team/relay-quota`），以及 `cmd/pdx/device_scope.go:59` 的白名單項（路由刪了，`TestDeviceAllowed_EveryEntryIsARegisteredPattern` 會紅，所以從 7-3b 提前到這張）。實數 16 檔（含 plan）。
- **7-3a-2 的 PR 說明要寫清楚**：已經有 `relay_quotas` 表的資料庫開起來，表與資料都不動、root 照算；全新的資料庫不再建這張表。並附用舊資料庫開起來的測試（下方新測試第 2 條）。
- 補列原本漏掉的四個檔：`cmd/pdx/team_show_cmd.go`、`internal/team/wire_adopt_test.go`（都在 7-3a-1）、`internal/module/team/rq2a_test.go`（7-3a-2）、`cmd/pdx/adopt_cmd_test.go`（7-3a-1）。

- **正式碼**：
  - `quota_handler.go`：刪 `handleRelayQuotaPut`、`quotaInRange`、`pendingLineage`、`broadcastRelayQuota`、`relayQuotaOf`。`fillQuotas` 留著，`RelayQuota` 填零值。
  - `quota.go`：刪 `quotaRow`、`quotaOfRootIn`、`RelayQuotaOf`、`SetRelayQuota`、`KnownSession`、`ProcessOfSession`。`RelayQuotasOf` 改成只讀 `session_lineage` 算 root，不再讀 `relay_quotas`（實作時改名為 `RootsOf(sids)`，只回 root，不回數字）。`chainRootIn` 若只剩 `TestChainRootIn_*` 在用，就連同那三條測試一起刪。
  - `module.go`：刪路由 `:623`、`quotaMu`、`afterQuotaSet`。
  - `roster.go`：刪 `:104-107,132,148`。
  - `team_handler.go`：刪 `:60-64,159`。
  - `internal/team/wire_quota.go`：刪 `RelayQuotaRoute`、`RelayQuotaEventType`、`MaxRelayQuota`、`RelayQuotaPutRequest`、`RelayQuotaView`、`RelayQuotaEventValue`；`RelayQuota`、`SessionQuota` 留著，JSON 形狀不變。
  - `internal/team/wire_roster.go:37-38`、`wire_team.go:207-209,300-302`：刪那三個欄位（D3）。
  - `internal/team/wire.go:196-198`：改註解（D16）。
  - `relay_store.go:63-70`、`migrate.go:279-290`、`store.go:276-279`：刪建表與遷移（D8）。
- **測試**：
  - `quota_test.go`：PUT、事件、rev、遷移的那些刪掉。root 的那幾條（盤點 §2.1）改成驗「數字固定 0、`rev` 0」，並保留 root 的 null／`[]` 語意。
  - 跟著改：`wire_quota_test.go`、`wire_roster_test.go`、`wire_team_test.go`。
- **新測試（先紅）**：
  1. 新建的 team.db 沒有 `relay_quotas` 表。
  2. 帶著舊 `relay_quotas` 表與資料的 DB 開得起來，資料原封不動，而且 root 照算。
  3. `GET /api/team/unattended` 的每一列 `quotas` 都是 `self_left=0`、`member_pool_left=0`、`rev=0`，root 正確。
  4. roster 與 `GET /api/team` 的原始 JSON 沒有 `relay_quota`、`lead_relay_quota`。
- **收尾檢查**：非測試程式沒有任何 SQL 提到 `relay_quotas`（D8）。

### 7-3b 刪 hostconfig `relay_quota`、CLI 文字與白名單；改技能文件

- **正式碼**：
  - `internal/module/hostconfig/relay_quota.go` 整檔刪；`handler.go:90-91,111`、`module.go:60-61,92`、`read.go:108` 同步改。
  - （`cmd/pdx/device_scope.go:59` 的 `PUT /api/team/relay-quota` 已在 7-3a-2 刪掉；這張若白名單還有 hostconfig `relay_quota` 的項目再刪。）
  - （`team_show_cmd.go` 的 `quotaLine` 已在 7-3a-1 刪掉。）
  - `cmd/pdx/relay_member_cmd.go:43,85,97-99,120-123,194-195`（D4）。
- **mod**：`cmd/pdx/plugin/purdex/skills/pdx-team/SKILL.md:42` 把「10 denied, 11 timed out」改成這一期之後實際會有的退出碼。改之前先讀 `relay_member_cmd.go` 刪完之後的 `--wait` 對應表，照實寫；`cmd/pdx/plugin` 的 `embed_test.go` 若釘著技能文件的內容，同步改。**PR 說明第一行寫「這張動到 mod，出版要跑 `pdx setup`」。**
- **CLAUDE.md 與 docs**：`git grep -n -i -E "relay quota|額度|relay_quota|member 池"` 掃 `CLAUDE.md`、`AGENTS.md`、`docs/*.md`（不含 `docs/plans`、`docs/specs`、`docs/research`），有提到這一期刪掉的行為就改。基準上沒有命中，做的時候再掃一次。
- **測試**：
  - `hostconfig/relay_quota_test.go` 刪；`relay_pin_test.go:75-107` 刪那一條。
  - 跟著改：`handler_test.go`、`handler_read_test.go`。
  - `cmd/pdx/relay_quota_guard_test.go` 整檔刪。
  - 跟著改：`device_scope_test.go:127`（:73 已在 7-3a-2 改掉）、`relay_member_cmd_test.go:222`（`adopt_cmd_test.go` 已在 7-3a-1 改掉）。
- **新測試（先紅）**：`pdx team` 的輸出沒有「relay quota」這一行；`pdx relay <ref> --wait` 遇到 `awaiting_approval` 的 op 不印等待核准的那行字。後者要先查清楚：刪掉之後，這個狀態改走哪一條路，照實斷言。

### 7b-0a、7b-0b 測試入口換成 person 路徑（只動測試）

- **範圍**：盤點 §2.3 的 (a) 類，也就是只是需要一個 self op 當前置的測試。入口換成 `personOpened`／`beginPerson`，拿掉緊接著的 `f.decide(id,"approve")`。這類測試的 op 會直接是 `claimed`、卡直接是 approved，斷言要照實改，不能放寬。
- **分張**：照檔名字母順序切成兩張，每張 ≤ 18 檔。
- **不動 (b) 類**：只測卡片本身的測試，例如 `awaiting_approval`、deny／timeout 後 op 跟著取消、人點核准後 claim、reuse 卡，這兩張都不動，留給 7b-1b 刪。
- **每張的 PR 層**：改到的測試在基底上都綠；正式碼零改動，`git diff --stat` 只有 `_test.go`。
- **守護**：`relay_retired_hostconfig_test.go:44,129` 的「沒有 token 的 `begin` 回 409 `self_relay_off`」不能被改成 person 路徑，D13 要靠它。

### 7b-1a 刪 hello 的門檻數字

- **正式碼**：
  - `relay_handler.go:148-151`：刪 `Threshold`、`MinGrowth`；`SelfRelay` 留著（D13）。
  - `internal/team/wire_relay.go`：刪 `RelayThresholdPct`、`RelayMinGrowth`（`:74-75`），hello 的 `Threshold`、`MinGrowth`（`:157-158`），以及 `RelayLastAskPct`（`:123-125`）。
- **測試**：改掉釘著 hello 門檻數字的測試：`relay_retired_hostconfig_test.go:121-125`、`member_auto_test.go:34`、`relay_handler_test.go:201`、`cmd/pdx/relay_test.go:55`、`wire_relay_contract_test.go:120-121`、`wire_relay_test.go`（若有）。
- **新測試（先紅）**：hello 的原始 JSON 沒有 `threshold`、`min_growth`，但仍有 `self_relay`。

### 7b-1b 刪 `begin` 的非 person 路徑（12-28 盤點後改寫，拆成 7b-1b-1、7b-1b-2）

**盤點（基準 main `32de0e9c4`）推翻原文的地方**，lead 已核對並裁定：

1. `reuseStillFreshIn`、`selfRelayMemberIn`、`ErrReuseStale` **不能刪**。`closeSelfRelayApprovedIn`（`team_store.go:300,304`）在用，人打 `/relay` 的 `CreateSelfRelayApproved`（`store_unattended.go:51`）靠它，在交易內擋下「member 正在被關閉」與「reuse 的交接檔剛過期」。
2. 只刪 `approve` 的 self_relay 分支，舊卡會掉到 `default: closeAs`，照樣核准，還少了上面兩道檢查。改成比照 member_relay：取消卡片，op 照 D9 跟著取消，回 409 `unsupported_kind`。
3. 原文沒寫「沒有 token、也沒有進行中 op」的 `begin` 要回什麼。改成：三個 409（D13）之後，其餘沒有 token 的一律在同一個 switch 回 409 `self_relay_off`，有進行中的 op 時也一樣。正式環境的開關讀出來固定是關，本來就在前一格回這個碼，mod 看到的不變。
4. `ErrManualMemberNeedsPerson` 在 main 上已經不存在。
5. 新測試 1（開機取消舊卡與 op）不會先紅：`boot_retired_test.go` 的測試已經守著它，當守護留下。
6. `afterOpenCheck` 留著：person 路徑的 `ErrRelayOpOpen` 分支與 createMu 內的重查，靠這個接縫測。
7. 檔數約 28，超過上限，拆成兩張，先測試、後正式碼。

**7b-1b-1（只動 `_test.go` 與這份 plan，約 18 個測試檔）**：在現有 daemon 上要綠。

- 刪只測卡片本身的測試（盤點 §2.3 的 (b) 類），逐條列在 PR 說明，寫明各自測的是哪一條已退場的路。
- D9 的守護改成直接在 store 塞一張舊版留下的 open 卡與 awaiting op；其餘以沒有 token 的 `begin` 當入口的，改走 person 路徑。
- 補兩條純 store 的守護：person＋reuse 在交易內過期、person＋member 在交易內變成 killing。兩者都要失敗，而且什麼都沒寫。
- `release_handler_test.go` 裡斷言 201 的那一列依賴新行為，留給 7b-1b-2。

**7b-1b-2（正式碼約 9 檔＋測試約 3 檔）**：

- `relay_begin.go`：switch 加第 3 點的那一格；刪 `personApproveOpen` 的呼叫與沒有 token 的開卡段。D13 的三個 409、`ContextUsage`／model／effort、`reconcileAwaitingOp` 都留著。
- `relay_person.go`：刪 `personApproveOpen`。
- `team_store.go`、`store.go`：刪 `CloseSelfRelayApproved`、`closeSelfRelayApprovedThen`；簡化 `closeSelfRelayApprovedIn` 的 member 取消寫入，連同 `beforeMemberCancelOp`（唯一的呼叫端遇到 member 一律 rollback）。7b-1b-1 補的兩條守護在簡化前後都要綠。
- `unattended.go`、`handler_decide.go`、`person_requests.go`：第 2 點，`approve` 的 `memberCancelled` 回傳值與 `ErrReuseStale` 的分支跟著刪。
- `relay_fresh.go`：刪 `reuseCardWaiting` 與它的呼叫。
- `module.go`：刪 `afterPersonCardRead`。
- D9 列的「卡關閉 → op」那一套都留著。
- 新測試（先紅）：有一張舊的 open `self_relay` 卡時，人打 `/relay` 回 409 `relay_open`，不再代為核准（使用者看得到的變化，lead 已確認）；按舊卡的「核准」會取消卡片與 op，回 409 `unsupported_kind`；開關開著、沒有 token 的 `begin` 回 409 `self_relay_off`，不開卡。

## 3 每一張都要做的（spec §7）

1. **孤兒檢查**：PR 說明列出這張刪掉的符號，逐一 `rg -n` 全 repo（含 `spa/`、`cmd/pdx/plugin/`），要是 0 筆；留給後面幾張的要寫明是哪一張。lint 不擋 unused（D17）。
2. **三條要留的路前後都綠**：
   - 手動 `/relay`：`relay_person_test.go`、`manual_member_relay_test.go`；
   - lead 命令 member 接力：`relay_member_test.go`、`relay_forwarded_test.go`、`relay_moved_test.go`，以及 `./cmd/pdx/` 的 `TestRelayCmd_Wait*`、`TestRunLeadCmd_WaitFlagSetsWaitS`；
   - 壓縮後的 recap：`compacted_test.go`、`compaction_handler_test.go`，以及 `./cmd/pdx/` 的 compact 測試。
   - 另外 `pdx kill --handoff`（`relay_handoff_test.go`、`TestKillCmd_Handoff*`）與無人值守三個非接力用途（`unattended_test.go` 保留的 8 條、`spawn_resources_test.go`、`person_requests_test.go`）也前後各跑一次。
   - 每張的 PR 說明列出這幾批的 job id，刪前一組、刪後一組。
3. **PR 層**：改到的套件各跑一次 `pdx test go-pkg`，至少 `./internal/module/team/ ./internal/team/`；動到 hostconfig、core、push、peers、`cmd/pdx` 就加上。另外跑 `pdx test lint`。7-0 另跑 SPA 的 related＋tsc。改到 mod 的 7-3b 加跑 `go test ./cmd/pdx/plugin/`。要跑 go-race 時先告訴 lead。不跑整套。
4. **mutation**：每張至少一條，打在「這張改到、而且要留下來」的程式上，一次一條，前後 `git status --short` 為空。
5. **review**：每張跑 R1、攻擊方、critic。整檔刪除的檔不必逐行讀，但攻擊方要查被刪的測試有沒有帶走「保留行為」的唯一測試。
6. **改測試檔只拿掉引用被刪符號的部分**，其他一行都不動。做完後對每個改過的測試檔跑 `git diff origin/main -- <檔>` 自查。6b-1 曾誤刪約 180 行無關的回歸測試。

## 4 相容

| 情況 | 結果 |
|---|---|
| 7-0 之前的 App（SPA 只認 `team.relay_quota.v1`）配 7-1a 之後的 daemon | root 會讀不到，task groups 顯示不出 root。所以 7-1a 要比 7-0 晚至少一版（D2）。兩台 App 每版跟著 daemon 一起升（12-21 起的慣例） |
| iOS 配 7-1a 之後的 daemon | 主機不宣告 `team.relay_quota.v1`，iOS 整個額度區塊不顯示，也不會再呼叫 PUT（D2、D6） |
| ≤ 815 的 mod 配新 daemon | 沒有 token 的 `begin` 照舊回 409（D13）；hello 少了 `threshold`、`min_growth` 時，舊 mod 用自己的預設，而它反正不會再發起接力 |
| 兩台 daemon 版本不同的那幾分鐘 | 沒有額度專屬的跨主機種類（D12）。遠端 member 的 `relay` 命令格式不變 |
| 還原一份帶著 open 卡或 `awaiting_approval` op 的舊備份 | 開機清理照舊取消它們（D9）。這一期不動那一套 |
| 還原一份帶著 `relay_quotas` 列的舊備份 | 7-3a 之前：數字不再有人讀或寫（規則已釘死）。7-3a 之後：表留著、沒有人讀，root 照算 |

## 5 資料現況

layla 12-28 在兩台正式 team.db 上唯讀查詢，815 部署前：

| 查詢 | mlab | air26 |
|---|---|---|
| open 的 `self_relay`／`member_relay` 卡 | 0 | 0 |
| `relay_ops` 停在 `awaiting_approval` | 0 | 0 |
| `relay_quotas` 列數 | 11 | 0 |
| `decided_by.kind=unattended` 的歷史列 | 33（self_relay 26、lead 5、adopt 2） | 1（self_relay 1） |
| host_config 的 `relay_quota` | `{"rule":true}`，revision 1 | 沒有這一列 |

`relay_quotas` 的 11 列與 host_config 的那一列都留在 DB（D8）。歷史列由 `approved` 照舊列出（D5）。

## 6 codex review

plan review：`task-my66qi1c-8hb3lk`（gpt-5.6-sol，帶 spec，基準 `3c91380c1`）。

| # | finding | severity／confidence | 處理 |
|---|---|---|---|
| 1 | 7-0 漏了把 `/api/info` 轉成 `quotaSupport` 的 `unattended-support.ts:46`，只改 root-cache 等三處的話，7-1a 拿掉舊名字後 root 照樣消失 | critical／0.99 | 同意。7-0 改成只動 `unattended-support.ts:46` 這一處（`rootsSupported()` 只讀這個旗標），並加探測層與 root-cache 的測試（§2 7-0、D2） |
| 2 | 能力名分家與 spec §2.3、§4.3「能力名不改」衝突，plan 沒先改 spec | important／1.00 | 同意。spec 在這份 plan 的同一個 PR 改寫 §2.3、§4.3（layla 12-28 的裁定） |
| 3 | 7b-1 估 19 檔，實際至少 22 檔 | important／0.98 | 同意。拆成 7b-1a（hello 門檻數字，≈8 檔）與 7b-1b（`begin` 非 person 路徑，≈19 檔），7b-1b 動工前再數一次 |
