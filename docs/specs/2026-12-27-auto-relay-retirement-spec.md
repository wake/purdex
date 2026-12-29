# 自動接力退場 spec

日期：2026-12-27。來源：orca 研究後的定案「自動接力正式拆掉；lead 命令 member 接力、手動 `/relay`、壓縮後的 recap 保留」（`docs/research/2026-12-21-orca-study/24-background-compaction.md` §7）。程式盤點在 `docs/research/2026-12-27-auto-relay-inventory.md`（基準 `431709a10`，行號以它為準）。

## 1 背景

2026-11-07 起兩台主機（mlab、air26）把自動接力的三個開關全關，壓縮改由 mod 依門檻觸發。從那天起，「系統自己發起」的接力沒有再執行過，但程式都還在：非測試約 7,700 行、測試約 15,000 行，分佈在 daemon 的 team 模組、CLI、mod 與 App。

2026-12-27 在兩台主機上讀到的現況：

| | mlab | air26 |
|---|---|---|
| `relay.self_solo`／`self_lead`／`member_auto` | 全是 false | 全是 false |
| 無人值守 | 關 | 關 |
| 等待核准、已自動核准的卡 | 0 | 0 |
| 暫停中的 session | 0 | 0 |
| 進行中的接力 | 1（10-21 留下的跨主機 member 接力，與這次無關） | 0 |

所以這次退場**在兩台主機上不改變任何現有行為**，是把已經不會執行的程式拿掉。

## 2 範圍

### 2.1 留下來，行為不變

- 使用者自己打的 `/relay`（person token 那條路）。它本來就不看主機開關、不看 `/relay off`、不扣額度（`internal/module/team/relay_begin.go` 的 `case person`）。
- lead 命令 member 接力：`pdx relay <ref> [--wait]`，含跨主機（forwarded、moved）與 `session_lineage`。唯一的差別在無人值守開著、而且額度規則也開著的主機：原本這個指令會扣 lead 的 member 池額度，額度用完時暫停那位 member 或開一張卡等使用者核准（`relay_member.go` 的 `memberRelayGate`）。這一段是額度的一部分（§2.2），釘死後不再發生，指令直接生效，跟今天無人值守關著時一樣。
- `pdx kill <ref> --handoff`，含重用剛寫好的交接檔與分頁上的交接標記（`relay_fresh_half` 表、`relay.fresh` 事件、`HalfHandoffMark`）。
- 壓縮控制（`pdx compact`、mod 依門檻觸發、閒置壓縮開關）與壓縮後的 recap。
- 無人值守開關本體、開關日誌，以及它與接力無關的三個用途：開著時拒絕 agent 自己的 lead／adopt 申請、拒絕 agent 的 spawn 資源卡、影響守門員的巡檢間隔。
- 接力 prompt 的編輯器（`prompt_write`／`prompt_fix`／`prompt_seed`）、`relay.spawn_resource_check`。
- `GET /api/info` 的 `relays_active` 與 `pdx setup` 的守門。

### 2.2 拆掉

| 代號 | 內容 |
|---|---|
| A1 | 對話自己在門檻、閒置時發起的接力（含閒置逾時後的半接力、被拒後的重問）與它的核准卡 |
| A2 | member 在 70% 向 lead 申請接力：申請、5 分鐘倒數、`pdx relay <ref> --deny`、最後一次沒回的處理 |
| A3 | `member_auto` 管的四種通知與攔截：70% 用量通知、閒置通知、閒置壓縮攔截、「已自動壓縮」通知 |
| A4 | 無人值守對接力的自動核准、每條對話鏈的接力額度、member 池額度、`member_relay` 核准卡 |
| A5 | 暫停整套：額度用完的暫停、lead 連帶暫停、申請沒回的暫停、暫停期間訊息的暫存與退回、解除按鈕 |
| A6 | `/relay off`、`/relay on`、`/relay status`（逐 session 的自動接力開關） |
| A7 | 設定：`relay.self_solo`、`relay.self_lead`、`relay.member_auto`、`relay_quota` 的規則開關，與 App 上對應的切換鈕、額度步進器、暫停清單 |

### 2.3 不在這次範圍

- 資料表不 `DROP`。停止讀寫的表與欄位留在 DB 裡（§5）。
- App 裡 `relay-quota` 這個名字（store、旗標 `quotaSupport`）不改，改名另開 issue。能力名 `team.relay_quota.v1` 原本也不改；12-28 改為分家（§4.3），因為 iOS 的額度區塊也掛在它上面。
- mlab 上 10-21 留下的那筆跨主機 member 接力：它走的是留下來的程式，另外處理。
- 壓縮相關的新功能（例如 member 被壓縮時通知 lead）。A3 的通知在兩台主機上本來就是關的，拿掉後行為不變；之後想要再當成獨立功能做。

## 3 做法：先釘死，再刪除

分兩步，理由是刪除量大、要拆成很多張 PR，每一張都必須單獨安全：

1. **釘死（第 1 期）**：daemon 讀這幾個開關的地方一律當成「關」，不看存的值。這一張合併後，§2.2 的每一條路徑都保證不會被執行，不論之後有沒有人在舊 App 上切開關、或把舊的設定還原回來。
2. **刪除（第 2 期起）**：把已經保證不會執行的程式分區拿掉。每一張只刪檔案、刪呼叫點、刪測試，不加新邏輯；順序互相獨立，除了 §6 列出的幾個先後關係。

### 3.1 第 1 期要釘死的地方

釘死做在 `internal/module/hostconfig`，因為 team 模組讀開關只有這一個入口（`m.switches.RelaySwitches()` 五處、`RelayQuotaRule()` 一處）。hostconfig 裡有三條各自獨立的路徑，三條都要改：

| 路徑 | 釘死後 |
|---|---|
| `RelaySwitches()`（team 模組讀的） | `self_solo`、`self_lead`、`member_auto` 永遠是 false，不論存的值；`spawn_resource_check` 照舊讀存的值；存的值壞掉時照舊回錯誤。第 10 期起這個函式不變，但 team 模組的 hello、`begin`（有沒有 person token 都一樣）、lead 與一般對話的壓縮設定不再讀它，設定列壞掉時這三樣照常；還在讀它的只剩 `member_auto`（member 的壓縮設定）與 `spawn_resource_check`，兩者讀不到時的行為照舊。第 11 期起 member 的壓縮設定也不再讀 `member_auto`，讀它的只剩 `spawn_resource_check`；三個欄位在第 11 期的最後一張從這個函式的回傳型別拿掉 |
| `GET /api/hostconfig` 的 `relay`（`readRelay`，以及從沒寫過時的常數 `relaySwitchesJSON`） | 三個 key 都輸出，值都是 false。從沒寫過的主機也要輸出 `member_auto:false`：App 遇到缺少的 key 會當成「開」。第 11 期的 11-4 起三個 key 不再輸出，從沒寫過的主機回 `{}` |
| `PUT /api/hostconfig/relay`（`normalizeRelay`） | 照舊接受這三個 key（舊 App 會送）與型別檢查，存成 false，回應也是 false；prompt 與 `spawn_resource_check` 照舊。11-4 起照舊接受與檢查型別，但不再存、也不再回應 |
| `relay_quota` 的規則開關（`RelayQuotaRule()`、GET、PUT，都經過 `relayQuotaOf`） | 讀到的一律是 false；PUT 驗證照舊，存成 false |
| `PUT /api/team/relay-quota`（每條對話鏈的額度數字） | 第 1 期不動（規則關著，數字沒有人讀）；在刪額度那一期拿掉 |

team 模組的測試用假的開關讀取器，所以它們證明不了釘死有效，也不會因為釘死而變紅；被刪掉之前繼續測「開關開著時」的程式。釘死的測試寫在 hostconfig（真的模組），另加一條把真的 hostconfig 接上 team 模組的測試：`PUT` 三個都 true 之後，沒有 person token 的 `begin` 仍回 409 `self_relay_off`。

釘死之後自動成立的事（由測試證明，不另外寫程式）：

- `POST /api/relay/begin` 沒有 person token 時回 409 `self_relay_off`（今天兩台主機就是這樣）。
- `POST /api/relay/ask` 回 409（`member_auto` 關時今天的回應）。
- lead 的 `pdx relay <ref>` 不扣池額度、不產生 `member_relay` 卡、不暫停 member（額度規則關時今天的行為）；無人值守開著、DB 裡存的規則是開的時候也一樣。
- 無人值守開著時也不會自動核准任何接力（沒有卡會被建立）。
- `pdx compact` 與 `pdx team` 的 COMPACT 欄不再出現「接力」這個值（`compaction.go` 的 `Managed` 恆為 true）。

### 3.2 第 1 期的一次性清理

daemon 啟動時做一次，冪等，之後每次啟動都是空操作。放在開機步驟表（`internal/module/team/boot.go` 的 `bootSteps`）裡，排在 `roster baseline` 之後、`relay` 之前，不是 fatal：一定要在 `unattended` 那一步之前，否則無人值守開著的主機會先把還原回來的卡自動核准。依這個順序做：

1. 還開著的 member 申請（`relay_asks`）全部關掉。（第 11 期的 11-1 起不再做這一步：已經沒有程式讀這張表，舊列留在原狀。第 2 步照舊。）
2. 還開著的 `self_relay`／`member_relay` 核准卡關成取消（走現有的關卡流程，對應的、停在 `awaiting_approval` 的接力會跟著取消）。
3. 還在暫停的對話全部解除，走現有的解除流程（`pause_resume.go` 的 `resumePauses`，全部）：被解除的對話收到「已恢復」的通知與暫停期間被退回的訊息清單，roster 重新公告。**不能直接把表清空**：對話的 mod 自己記著「我被暫停了」，要收到 daemon 的 reask 才會放開，放開之前它不會依門檻觸發壓縮（`register.js` 的 `pausedLatch`）；開機時 roster 的基準也已經帶著暫停狀態。無人值守關著的主機，開機最後一步本來就會做這件事；這裡補的是無人值守開著的主機。因為「最後一次申請沒回」而暫停的，在第 1、2 步關掉申請與卡的時候就跟著解除了。

兩台主機現在這些都是 0 筆。寫這段是為了「把舊的 DB 備份還原到新 daemon」這種情況：沒有清理的話，一筆停在等待核准的接力會永遠算進 `relays_active`，擋住 `pdx setup` 與那個 session 之後的接力。

## 4 相容

### 4.1 舊 mod 配新 daemon

跑很久的對話會一直用舊的 mod，直到重啟。釘死後 daemon 對舊 mod 的每個呼叫都要給它今天已經會處理的回應，**不能變成 404**（舊 mod 遇到沒看過的錯誤不會記「問過了」，每個回合結束都會再問一次）：

| 舊 mod 的呼叫 | daemon 的回應 | 保留到 |
|---|---|---|
| `pdx relay hello` | 自動接力狀態 `off`、沒有攔截旗標（釘死後自動成立）。**閒置分鐘數與門檻第 1 期照舊給**，跟今天兩台主機一樣：舊 mod 的閒置計時器到期後問一次 `begin`，拿到 409 `self_relay_off`。第 5 期刪閒置半接力時才拿掉，那之後舊 mod 會把它當成不支援閒置接力的 daemon，計時器不再啟動 | 一直 |
| `pdx relay begin`（沒有 person token） | 409 `self_relay_off`；非手動的 member 是 409 `member_relay_is_leads`，正在被移除的手動 member 是 409 `relay_unsupported` | 一直（這也是之後的正式行為） |
| `pdx relay ask` | 409 `relay_unsupported`（今天 `member_auto` 關時對 member 的回應；舊 mod 把它記成「問過了」，要再漲 10 個百分點才會再問）。不是 member 的照舊 409 `not_member` | 刪 A2 之後再留一版，然後拿掉子指令與路由 |
| `pdx relay self`（`/relay off` 等） | 回固定的「off」 | 同上 |
| `pdx relay compacted` | 照舊收下（壓縮後丟掉過期的交接檔那一小段要留） | 一直 |

### 4.2 新 mod 配舊 daemon

新 mod 不再發起任何接力，但要繼續做三件事：`hello` 回報有進行中的接力時接回去、收 lead 的控制訊息、**吞掉舊 daemon 可能送來的 `reask` 控制訊息**（不吞的話那行字會進到模型的 context）。mod 的協定版本不往下改（手動 `/relay` 要 ≥4、lead 命令要 ≥2、`--handoff` 要 ≥8）。

### 4.3 App 與 daemon

- **舊 App 配新 daemon**：`GET /api/hostconfig` 的 `relay` 繼續輸出三個 key（值是 false），因為 App 遇到缺少的 key 會當成「開」（§3.1）。（12-29 更正：原文寫「少了 key 會判成壞掉」，與程式不符；會判壞的是**多了**不認得的 key，即 #3970。）等兩台 App 都不再讀它們之後，最後一期才從輸出拿掉。
- **root 的來源不變**：task groups 用的 session root 今天掛在額度資料上（`GET /api/team/unattended` 回應裡的 `quotas` 列，能力名 `team.relay_quota.v1`）。這次保留這個回應欄位與 root 的計算，只拿掉額度的寫入、扣減與規則；額度數字欄位輸出固定值。App 端只刪額度的畫面，不動 root 的讀取。
- **能力名分家（12-28 追加，第 7 期 plan D2）**：`team.relay_quota.v1` 同時管 iOS 的額度區塊（主機沒宣告就整塊不顯示）與 SPA 的 root。第 7 期先新增只代表 root 的 `team.session_roots.v1`，App 的能力探測改成新舊任一個有就算支援，這一張單獨先出一版；之後在額度第一次失效的那一張拿掉 `team.relay_quota.v1`，至少晚一版出。
- **能力名**：`team.pause.v1`、`relay.unanswered.v1` 在刪掉對應功能的那一期一起拿掉（App 看不到就不畫）；`relay.unattended.v1`、`relay.half.v1`、`team.decision_log.v1`、`team.person.v1` 留著。`internal/core/info_handler_test.go` 釘住整份清單，要同步改。

## 5 資料

| 項目 | 處理 |
|---|---|
| `relay_asks`、`relay_quotas`（額度欄位）、`session_pauses` 與三張附表、`session_prefs.self_relay_paused`、`mod_hello.idle_intercept`、`team_members.notice_armed`、`approval_requests.unanswered_at` | 停止讀寫，表與欄位留著，不遷移。`relay_asks` 在 11-1 之後的新資料庫不再建立 |
| `relay_quotas` 裡 root 的計算 | 留（§4.3） |
| `relay_ops.mode` | 欄位留；`half` 只有自動路徑會寫，之後不會再出現；`handoff` 照舊 |
| `relay_fresh_half` | 留（`--handoff` 用） |
| `approval_requests` 裡舊的 `self_relay`／`member_relay` 列 | 留；決定紀錄還會列出來，kind 常數要留。`self_relay` 這個 kind 手動 `/relay` 還在寫（直接寫成已核准） |
| host config 的 `relay` 列 | 舊列帶著三個 key：讀的時候忽略其值，寫的時候存成 false；最後一期才從形狀裡拿掉，那時讀取要容忍舊列還帶著它們：照舊驗型別、丟掉值，下一次寫入時才從那一列消失 |
| host config 的 `relay_quota` 列 | 留在 DB，不再讀 |
| 跨主機的 `team.lead_paused`／`team.lead_resumed` 命令 | 跟下一列的 `relay_ask` 同一個道理：接收端的接受清單與對外公告的清單要在同一張 PR 一起拿掉。舊的發送端看到對方沒公告就把它丟掉；只拿掉接受清單會讓命令被 400 擋住、佇列卡住 |
| 跨主機排隊中的 `relay_ask` 事實 | 現在的行為：接收端對不認得的種類回 400 `unsupported_kind` 而且不存；送出端發現對方不再公告 `relay_ask` 就把它丟掉（其他種類是退避後重試）。所以刪 A2 時，`relay_ask` 要**同時**從接收端認得的清單（`factKindApplied`）與對外公告的清單（`teamFactKinds`）拿掉；只拿掉一邊會變成無限重試或 500 |

## 6 分期

一期一張 PR，≤800 行（程式加測試）或 ≤20 檔。刪除的 PR 行數大，靠檔數成立。

| 期 | 內容 | 先後 |
|---|---|---|
| 1 | **釘死**（daemon）：§3.1、§3.2，加上「釘死後自動成立」的那五條測試 | 最先 |
| 2 | **App 拿掉切換鈕**：設定頁的三個切換鈕（prompt 編輯器留著）。與第 1 期同一版出，免得出現切了會彈回去的按鈕。額度規則在 App 上沒有切換鈕，不用處理。主機存的接力設定格式壞掉時，原本靠「切換任一開關」重寫；改成 prompt 編輯器的「儲存」在這個情況下不必先改字就能按，提示文字跟著改 | 與 1 同版 |
| 3 | **mod**：刪門檻觸發、member 申請、閒置計時、半接力、重問、閒置攔截、`/relay off｜on｜status`；`pdx-team` 技能文件改成只講手動 `/relay` 與 lead 命令 | 1 之後 |
| 4 | **daemon 刪 A2、A3**：member 申請、四種通知與攔截、`--deny`、`pdx team` 的倒數 | 1 之後 |
| 5 | **daemon 刪 A1 的閒置與半接力**（`--handoff` 共用的部分留）。`reask_id` 的重問與 hello 的 `waiting` 屬於暫停，在 6a 刪；推播的閒置文案跟 6b 的推播一起刪 | 4 之後 |
| 6a-1～6a-5、6b-1、6b-2 | **daemon 刪 A5 暫停**。盤點後約 60 檔，拆七張：6a-1 兩條路由、`team.pause.v1` 與 `relay.unanswered.v1`、team 模組對訊息投遞關卡的註冊（從這張起，殘留的暫停列不再擋訊息）；6a-2「申請沒回」的暫停（含 hello 的 `waiting`）；6a-3「額度用完」的暫停入口與重問；6a-4 最後的呼叫端（手動 `/relay` 裡順手結束暫停的那段、開機的解除步驟、開關與 sweeper、roster 的 `paused`）；6a-5 核心檔（恢復、outbox、退回暫存、store、建表）；6b-1 跨主機的 `team.lead_paused`／`team.lead_resumed` 與閒置推播文案；6b-2 peers 的投遞關卡、推播、共用型別、CLI 退出碼。team 模組的核心一定先於 peers 關卡與推播刪（反過來編譯不過）。細節見 `docs/plans/2026-12-27-auto-relay-retirement-phase6-plan.md` | 4、5 之後 |
| 7 | **daemon 刪 A4**：額度、池額度、`member_relay`、無人值守的接力自動核准；root 的計算留著 | 6b 之後 |
| 7b | **daemon 刪 A1 的門檻卡**：`begin` 沒有 person token 時開 `self_relay` 卡的那一段與等核准的後續、hello 的門檻數字。排在 6、7 之後，因為暫停與額度的測試都拿這條 `begin` 當入口（35 個測試檔），先刪入口等於先改寫一批馬上要刪的測試 | 7 之後 |
| 8 | **App 刪核准卡**：`self_relay`／`member_relay`／沒回的分支 | 1 之後 |
| 9a、9b | **App 刪額度與暫停畫面**；`useUnattendedStore` 只瘦身不刪（它還放了別的能力旗標） | 1 之後 |
| 10 | **CLI 收尾**：`pdx relay ask`／`self`、沒有用的旗標、`device_scope.go` 剩下的一條（額度那條第 7 期已拿掉）。拆三張，細節見 `docs/plans/2026-12-29-auto-relay-retirement-phase10-plan.md`。A6 的 daemon 側也在這期（`POST` 逐 session 開關的 handler、`session_prefs.self_relay_paused` 的讀寫、hello 的 `self_relay: "paused"`、`begin` 對它回的 409）：它跟 `pdx relay self` 是同一條路，第 6 期不動它 | 3、4 之後一版，且在 5、6、7b 之後 |
| 11 | **設定形狀與文字**：host config 的三個 key 從形狀拿掉（容忍舊列）、`Managed` 的判斷簡化、語系檔掃一次剩下沒人用的 key、專案文件、`relay_asks` 的程式、舊 mod 相容的收尾。拆五張、分兩版，細節見 `docs/plans/2026-12-29-auto-relay-retirement-phase11-plan.md` | 最後 |

語系 key 跟著最後一個用它的畫面，在同一張 PR 刪（兩份語系檔一起）；第 11 期只掃漏掉的。

第 3 期改到 mod，那一版部署要跑 `pdx setup`。

## 7 每一張刪除 PR 都要做的檢查

- **孤兒掛載**（777 的教訓）：刪元件前列出誰掛它；刪掉後，外殼（`TitleBar`、`TeamPanelRow`、`ApprovalDialogHost`、`UnattendedPanel`、`TeamSettingsBlock`、設定頁的 `RelaySection`）各自的測試要還在、還會過。沒有外殼測試的先補一條再刪。
- **同名但無關的不要碰**：`internal/terminal/relay.go`（終端機的 WebSocket 轉送）、`internal/quota` 與 `spa/src/lib/quota`（方案用量）、`HandoffConfirmDialog`（終端機 ↔ worker 的切換）、語系裡 `unattended.roots.*`／`hostroots.*`／`cap.*`。
- **留下來的三條路各有一條端到端測試在刪除前後都通過**：手動 `/relay`、lead 命令 member 接力（含 `--wait`）、`pdx kill --handoff`。這三條測試在第 1 期先確認存在，沒有就補。
- **編譯與參照**：刪掉的符號在整個 repo 搜不到（含 mod 的 JS、App 的 TS、語系 key）。

## 8 測試

- 第 1 期：hostconfig 的三條路徑各一組（存 true 也讀到 false；從沒寫過的主機 `GET` 三個 key 都在且是 false；`PUT` true 存成 false）；`spawn_resource_check` 與 prompt 不受影響；真的 hostconfig 接上 team 模組的那一條；真的 hostconfig 接上 team 模組的那幾條（`begin`、`hello`、無人值守開著時 lead 的指令）；一次性清理（有殘留時清掉、無人值守開著也不會先被核准、被暫停的對話收到解除通知且 roster 不再標示暫停、第二次啟動不動、開機步驟順序的測試同步改）。§3.1 其餘幾條與 §4.1 的回應現有測試都已涵蓋（用假的讀取器），計畫裡逐條點名，不重寫。
- 第 3 期：mod 不再發起（門檻、閒置、70% 都不會呼叫 `begin`／`ask`）；手動 `/relay`、lead 的控制訊息、壓縮觸發照舊；舊 daemon 送來的 `reask` 被吞掉。
- 刪除的各期：照 §7；測試分層照專案規定（只跑改到的套件，`-race` 只在改到鎖或 goroutine 時跑）。

## 9 待使用者決定

1. **純刪除的 PR 要不要比照純搬移，減輕 codex review。** 第 4 期起約 10 張都是「只刪不加」。照現在的規定每張要跑 R1 與 R2 兩段，合計約 40 次 codex。建議：只刪不加的 PR 只跑 R1 一輪，加上 §7 的檢查；有加邏輯的（第 1、3、11 期）照完整流程。決定前先照完整流程做。
