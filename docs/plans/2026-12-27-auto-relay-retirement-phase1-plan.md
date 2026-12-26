# 自動接力退場第 1、2 期 plan：釘死，與 App 拿掉切換鈕

spec：`docs/specs/2026-12-27-auto-relay-retirement-spec.md` §3（先釘死再刪除）、§4（相容）、§6 第 1、2 期、§8。查證到的事實：`docs/research/2026-12-27-auto-relay-phase1-facts.md`（下稱「事實」）；全貌：`docs/research/2026-12-27-auto-relay-inventory.md`。

使用者看到的：主機設定頁「接力」區塊少了三個切換鈕（對話自己接力兩個、member 的自動協助一個），prompt 編輯器照舊。其餘沒有變化：兩台主機這三個開關本來就全關。只有一處行為在開關全關的主機上也會不同：無人值守開著時，lead 的 `pdx relay <ref>` 不再扣 member 池額度，直接生效（spec §2.1）。

## PR 切分

| PR | 內容 | 預估 |
|---|---|---|
| P1 | daemon：hostconfig 把三個開關與額度規則釘死成「關」；team 模組開機清一次殘留 | 約 100 行程式＋400 行測試 |
| P2 | App：設定頁拿掉三個切換鈕；壞掉的設定值改由 prompt 編輯器的「儲存」重寫 | 程式淨減約 50 行，測試約 180 行改動 |

P1 與 P2 改的檔案不重疊，各自獨立合併，**同一版出版**：只出 P1 的話，三個切換鈕按了會彈回去。

## 量到的事實（2026-12-27）

- 兩台主機（mlab、air26）的 `relay.self_solo`／`self_lead`／`member_auto` 都是 false；無人值守關；等待核准的卡 0、已自動核准 0、暫停中 0。mlab 的 `relay_quota.rule` 存的是 true（無人值守關著，所以沒有作用），air26 是 false。
- team 模組讀開關只有一個入口：`m.switches.RelaySwitches()`（`relay_handler.go:64`、`:94`、`relay_begin.go:103`、`compaction.go:65`、`spawn_resources.go:39`）與 `RelayQuotaRule()`（`quota.go:269`）。`cmd/` 沒有任何引用。
- hostconfig 有三條各自獨立的路徑都走 `relaySwitchesOf`（`internal/module/hostconfig/relay.go:99`）：`RelaySwitches()`（`:229`）、`readRelay`（GET，`:195`）、`normalizeRelay`（PUT，`:172`）。從沒寫過的 key 另有兩個來源：`DefaultRelaySwitches`（`:49`，三個都 true）與 GET 用的常數 `relaySwitchesJSON`（`:64`，內容是 `{"self_solo":true,"self_lead":true}`，**沒有 `member_auto`**）。
- `member_auto` 只在 false 時才寫進 JSON（`MarshalJSON`，`relay.go:51`）。App 解析時缺少的 key 當成 true（`spa/src/lib/host-config-parse.ts:267`），未知 key 與非 boolean 判成壞掉（`:264-271`）。
- `RelaySwitches` 這個結構還帶 `SpawnResourceCheck`（`relay.go:39`），`spawn_resources.go:39` 在讀，不能跟著釘死。
- team 的測試全部用假的讀取器（`handler_test.go:336-340` 的 `fakeSwitches`、`rq1b_test.go:24` 的 `fakeQuotaRule`），所以 hostconfig 的改動不會讓它們變紅，它們也證明不了釘死有效。
- 開機修正的唯一入口是步驟表 `bootSteps()`（`internal/module/team/boot.go:54-92`）：`relay dir`、`leases`、`roster baseline`、`relay`、`kill recover`、`spawn resume`、`unattended`、`pauses`；順序由 `boot_test.go:13` 的 `wantBootOrder` 釘住。`unattended` 那一步在無人值守開著時會把還開著的卡自動核准（`boot.go:70-79`）。
- 暫停中的對話不收訊息，當下退回給寄件人（`internal/module/peers/deliver_local.go:77-88`）；`pause_outbox` 是通知、`pause_bounces` 只有寄件人與雜湊（`pause_store.go:25-58`）。
- 解除暫停已有現成的流程：`pause_resume.go:17 resumePauses(why, all)`，一個交易刪掉暫停列、排入「已恢復」通知、退回清單與 reask，再喚醒 roster、outbox 與跨主機指令。開機最後一步 `pauses`（`reconcilePauses(true)`）在無人值守**關著**時已經會解除全部；無人值守開著時只解除別的開啟期間留下的。
- 對話的 mod 收到 409 `paused_no_quota` 後自己記著 `pausedLatch`，只有 reask 或新 session 會清掉（`cmd/pdx/plugin/purdex/hooks/register.js:809`、`:886`、`:2139`）；記著的時候它不會依門檻觸發壓縮（`:1528`）。所以暫停列不能靜默刪掉。
- 因為「最後一次申請沒回」而暫停的（`relay_unanswered`）不歸 `resumePauses` 管（`pause_resume_store.go:30-33`）：關掉那筆申請或那張卡時，在同一個交易裡解除（`relay_ask_store.go:165 closeAsksIn` 會呼叫 `endUnansweredPauseIn`）。
- `hello` 的回應無條件帶閒置分鐘數與門檻（`relay_handler.go:150-153`）；攔截旗標只在 `memberAutoOn()` 時才帶（`:154-156`）。兩台主機今天就是「開關全關、閒置數字照給」。
- lead 的 `pdx relay <ref>` 只有一道額度關卡 `relay_member.go:290 memberRelayGate`：無人值守關著或規則關著就直接放行、不扣；兩者都開才扣池額度，額度 0 時暫停 member（本機）或開 `member_relay` 卡（跨主機）。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 三個開關一律讀成關 | `hostconfig/relay.go:relaySwitchesOf`、`DefaultRelaySwitches`、`relaySwitchesJSON` | extend：在這三處改，不加新的包裝層 | `RelaySwitches()`、GET、PUT 三條路徑都經過 `relaySwitchesOf`，改一處三條都生效；另外兩個是「從沒寫過」的預設 | `relay.go:99-116,172-186,195-223,229-242` |
| 額度規則一律讀成關 | `hostconfig/relay_quota.go:relayQuotaOf` | extend：驗證照舊，回傳的 `Rule` 固定 false | `RelayQuotaRule()`、GET、PUT 都經過它 | `relay_quota.go` 全檔 79 行 |
| 把一張開著的卡關成取消，連同它的接力 | `team/module.go:closeAs`（→ `announceClosed` → `afterClose`） | reuse | 開機時已經這樣用（`relay_report.go:366`、`member_relay.go:98`）；它會把對應的、停在 `awaiting_approval` 的接力取消並廣播 | `module.go:767-802`、`relay_close.go:23,60` |
| 找開著的卡 | `team/store.go:ListOpen` | reuse | | `store.go:788` |
| 關掉全部開著的 member 申請 | `team/relay_ask_store.go:closeAsksIn(tx, cond, args, reason, now, text)` | extend：加一個 store 方法，用 `1=1` 呼叫它 | 現成的兩個公開方法都帶條件（單一 session、成員已不在） | `relay_ask_store.go:171,201,219` |
| 解除還在暫停的對話 | `team/pause_resume.go:resumePauses(why, all)` | reuse：`all` 傳 true | 它已經做完整件事（通知、reask、roster、outbox、跨主機）；自己 `DELETE` 會讓 mod 的 `pausedLatch` 與 roster 的基準留在舊狀態 | `pause_resume.go:17-37`、`register.js:1528` |
| 關掉申請之後喚醒 roster 與 outbox | `team/relay_ask_unanswered.go:askAnswered` | reuse | `settleAsks` 批次撤回申請後就是這樣做 | `relay_ask.go:195-212`、`relay_ask_unanswered.go:140-143` |
| 開機時跑一次 | `team/boot.go:bootSteps` | extend：加一步 | 步驟表是開機修正的唯一入口，順序是它的契約 | `boot.go:11,54-92`、`boot_test.go:13` |
| 沒有接力卡的孤兒接力 | `team/relay_close.go:reconcileAwaitingOp`（`relay` 那一步會呼叫） | reuse，不另外寫 | 新的一步排在 `relay` 之前，剩下的孤兒由它收 | `relay_close.go:110`、`relay_report.go:344` |

## 契約（P1 定稿）

`GET /api/hostconfig` 的 `relay.items`：

- 一定有 `self_solo`、`self_lead`、`member_auto` 三個 key，值一定是 `false`。從沒寫過的主機也是。
- `spawn_resource_check`、`prompt_write`、`prompt_fix`、`prompt_seed` 照舊（有值才出現）。

`PUT /api/hostconfig/relay`：

- 接受的 key 與型別檢查不變（非 boolean、`null`、未知 key 照舊 400）。
- 三個開關不論送什麼都存成 false，回應也是 false。其餘欄位照舊存。

`relay_quota.items.rule`：GET 一定是 `false`；PUT 驗證照舊，存成 false。

`RelaySwitches()`、`RelayQuotaRule()`（team 模組讀的）：三個開關與規則一定是 false；`SpawnResourceCheck` 讀存的值；存的值壞掉時照舊回錯誤（team 模組把讀不到當成關，行為與今天相同）。

存在 DB 裡的舊列不主動改寫：讀的時候忽略那三個值，下一次 PUT 才寫成 false。

## Task 1：三個開關釘死（P1，hostconfig）

先寫會紅的測試，放新檔 `internal/module/hostconfig/relay_pin_test.go`：

- 直接往 store 寫一列 `{"self_solo":true,"self_lead":true,"member_auto":true,"spawn_resource_check":true,"prompt_write":"x"}`：`RelaySwitches()` 回三個 false、`SpawnResourceCheck` true；`GET /api/hostconfig` 的 `relay.items` 是三個 false、`spawn_resource_check` true、`prompt_write` 還在。
- 空的 store：`GET` 的 `relay.items` 逐位元等於 `{"self_solo":false,"self_lead":false,"member_auto":false}`；`RelaySwitches()` 回三個 false。
- `PUT` 三個都 true 加一個 prompt：200，回應的 `items` 三個 false、prompt 在；再讀 store 的原始值，三個是 false。
- `PUT {"self_solo":"yes"}`、`{"member_auto":null}`、帶未知 key：照舊 400。

實作（`relay.go`）：

- `DefaultRelaySwitches` 改成零值；`relaySwitchesJSON` 改成 `{"self_solo":false,"self_lead":false,"member_auto":false}`（要與 `json.Marshal(DefaultRelaySwitches)` 逐位元相同，`TestGetHostConfig_RelayDefaultUnchanged` 在比）。
- `relaySwitchesOf`：三個開關的 key 照舊驗證型別，但不寫進結果；`spawn_resource_check` 照舊。函式開頭的註解改寫成「這三個開關已退場，值一律是 false；key 留著是因為舊 App 會送、也會讀」。
- 型別與常數的註解裡「Both default to true」「Default true」這類說法一併改掉。

要跟著改的既有測試（事實 §1.1；改斷言，不刪測試，每一條留下它原本要證明的另一半）：`relay_test.go` 的 `TestRelaySwitches_DefaultsPutAndReader`、`TestInit_RegistersRelaySwitchReader`、`TestGetHostConfig_RelayDefaultUnchanged`、`TestRelayPrompts_DefaultsAndStored`、`TestRelaySwitches_IgnoreABadStoredPrompt`、`TestPutRelay_RestoreDefaultClearsTheKey`、`TestRelaySwitches_SpawnResourceCheck`；`relay_member_auto_test.go` 的 `TestRelayMemberAuto_PutAndStore`、`TestRelayMemberAuto_GetDefaultsAndBadRow`（`TestRelayMemberAuto_ReaderErrorsOnBadStoredValue` 與 `TestRelayMemberAuto_PromptsSurviveAFalsePut` 不用改）；`read_test.go` 的 `TestReadRelay_ABadPromptBodyIsDroppedAlone`、`TestRead_AValidValueReadsAsNormalized` 的 relay 案例；`handler_test.go:25`、`unattended_test.go:309`、`handler_read_test.go:75` 三處比對整包 JSON 的字串。

## Task 2：額度規則釘死（P1，hostconfig）

測試（加在 `relay_pin_test.go`）：store 裡是 `{"rule":true}` 時 `RelayQuotaRule()` 回 false、GET 是 `{"rule":false}`；`PUT {"rule":true}` 回 200，存的是 false；`PUT {"rule":"x"}` 與缺 `rule` 照舊 400；store 裡是壞值時 `RelayQuotaRule()` 照舊回錯誤。

實作：`relayQuotaOf` 驗證完回 `RelayQuotaSwitch{}`。既有測試要改斷言的：`relay_quota_test.go` 的 `TestRelayQuota_DefaultsOffAndRoundTrips`、`TestRelayQuota_AnOlderAppsRelayPutLeavesTheRuleOn`（後者原本證明「舊 App 的 relay PUT 不會動到規則」，改成證明它不會動到 `relay_quota` 這一列存的內容）。

## Task 3：開機清理（P1，team）

`bootSteps()` 在 `roster baseline` 之後、`relay` 之前加一步 `auto relay retired`，不是 fatal。內容依序：

1. 關掉全部開著的申請。照 `settleAsks`（`relay_ask.go:195-212`）的做法：握 `askMu` 呼叫 `store.CloseAllRelayAsks(now)`（新方法：一個交易，用 `closeAsksIn(tx, "1=1", nil, …)`，理由與文字用現成的常數），放開鎖之後，有關掉任何一筆就 `m.askAnswered()` 並記一行 log。
2. 握 `createMu`（與 `unattended` 那一步相同）：`store.ListOpen()` 裡 kind 是 `self_relay` 或 `member_relay` 的，逐張 `m.closeAs(id, Close{State: team.StateCancelled, DecidedAt: now})`。
3. 同一把 `createMu` 之下：`m.resumePauses("auto relay retired", true)`。排在第 1、2 步之後，因為 `relay_unanswered` 的暫停是在關掉申請與卡的時候解除的，剩下的才歸這一步。

`askMu` 與 `createMu` 不同時握。每一步失敗只記 log 並繼續下一步（步驟表對非 fatal 步驟本來就這樣）。三步都沒有東西可做時不寫 log、不廣播。

測試（新檔 `internal/module/team/boot_retired_test.go`，用套件現成的 fixture）：

- 有殘留，**無人值守開著**而且暫停列屬於目前這個開啟期間（這樣最後一步 `pauses` 不會解除它們，解除只能來自新步驟）：一筆開著的申請、一筆「最後一次沒回」的申請加它造成的 `relay_unanswered` 暫停、一張開著的 `self_relay` 卡加它停在 `awaiting_approval` 的接力、一張開著的 `member_relay` 卡加它的接力、一個因額度暫停的 solo 對話（它的 mod 會講 reask）、一位跟著 lead 暫停的 member、一筆退回紀錄。跑開機步驟後：
  - 申請都不再是 open；兩張卡是 cancelled 而不是 approved（證明排在 `unattended` 那一步之前）；兩筆接力是 cancelled；`lead` 與 `hook` 這類別的卡沒被動到。
  - `session_pauses` 與 `pause_bounces` 是 0 列；`pause_outbox` 裡有給那個 solo 對話的「已恢復」通知與一則 reask。
  - roster：用 `rosterBarrier` 等發布完成後，快照裡沒有任何 `paused`，而且送出過一次 `changed`。
- 第二次跑：沒有任何廣播、沒有 log、資料不變。
- 沒有殘留的乾淨 DB：同樣沒有任何廣播與 log。
- `boot_test.go` 的 `wantBootOrder` 加上新步驟名。

## Task 4：真的 hostconfig 接上 team（P1）

放 `internal/module/team/`，照 `relay_prompts_handler_test.go:69` 用真的 `hostconfig.New()` 的做法：真的 hostconfig 模組同時當開關與額度規則的來源。`PUT /api/hostconfig/relay` 三個都 true、`PUT /api/hostconfig/relay_quota` 的 `rule` 是 true 之後：

- 沒有 person token 的 `POST /api/relay/begin` 回 409 `self_relay_off`；
- 帶 person token 的 begin 照舊被核准（手動 `/relay` 不受影響）；
- `POST /api/relay/hello` 回 `self_relay: "off"`、沒有 `idle_intercept`，`idle_minutes` 與 `idle_threshold` 照舊有值（spec §4.1）；
- `compactionView` 的 `Managed` 是 true；
- **無人值守開著、lead 的 member 池額度是 0** 時，lead 對本機 member 與跨主機 member 各下一次接力：接力都停在 `requested`（不是 `awaiting_approval`），沒有 `member_relay` 卡、沒有暫停列、池額度沒有被扣（spec §2.1、§3.1）。fixture 照 `pause_member_test.go:30`、`:120`。

## 釘死後自動成立的事：現有測試逐條點名（不重寫）

| spec §3.1 | 現有測試 |
|---|---|
| 沒有 person token 的 begin 回 409 `self_relay_off` | `relay_handler_test.go:128 TestRelayBegin_Refusals`、`relay_role_test.go:115`、`relay_half_test.go:103`；member 角色回的是 409 `member_relay_is_leads`（`relay_role_test.go:65`），這是原本就有的例外 |
| `relay ask` 對 member 回 409 `relay_unsupported`，舊 mod 記成問過了 | `member_auto_test.go:122`、`:150`、`:233`；CLI `relay_ask_cmd_test.go:61`；mod `relay.test.ts:440-451` |
| lead 的 `pdx relay <ref>` 不扣池額度、不建卡、不暫停 | `rq2b_test.go:33`（rule off）、`pause_member_test.go:93`（rule off）、`rq1b_test.go:63`，都用假的讀取器；「DB 裡存的規則是開的、無人值守開著」由 Task 4 用真的 hostconfig 新寫 |
| `hello` 回 `off`、沒有攔截旗標 | 現有測試用假的讀取器；Task 4 用真的 hostconfig 新寫 |
| 無人值守開著也不自動核准 | `unattended_test.go:237` |
| `Managed` 恆為 true | `compaction_handler_test.go:46`、`modread_compaction_test.go:13` |

留下來的三條路的現有測試（P1 不改它們，合併前要全綠）：手動 `/relay`：`relay_person_test.go:49`、`:120`（每一種開關組合，含全關）；lead 命令：`relay_member_test.go:104`、`relay_claim_test.go:76`、`relay_member_progress_test.go:23`；`--handoff`：`relay_handoff_test.go:163`、`team_cmd_test.go:769`。

## Task 5：App 拿掉三個切換鈕（P2）

- `spa/src/components/hosts/RelaySection.tsx`：拿掉 `self_solo`、`self_lead`、`member_auto` 三個切換鈕與 `member_auto` 的說明文字（`:120-141`）、`toggle`（`:73`）以及只有它們在用的 import。prompt 編輯器、`unsupported` 與離線的顯示照舊。
- **不動**：`lib/host-config-api.ts`、`lib/host-config-parse.ts`、`stores/useHostConfigStore.ts` 的型別與解析（三個 key 還在 daemon 的輸出裡；最後一期才拿掉）。prompt 存檔照舊送整包 `relay`。
- 連同 `hosts.relay.desc` 那一段說明一起拿掉（它講的是「超過 70% 會先申請核准再接力」，自動接力的事）；`saveError`、`pending` 這兩個只有切換鈕在用的 state 跟著拿掉。
- **`relay` 的值壞掉時的修復**（`HostConfigProblemNotice`，`problem.kind === 'relay'`）：現在的提示叫使用者「切換任一開關」重寫。壞掉的值解析出來三段 prompt 都是未設定，所以 prompt 編輯器的「儲存」（要改過字才能按，`RelayPromptEditor.tsx:51`）與「恢復預設」（`:52`）這時都按不了，沒有現成的一鍵修復。做法：
  - `RelayPromptEditor` 加一個選填的 prop `rewrite?: boolean`；它是 true 時，「儲存」在內容沒改的情況下也能按（其餘條件不變：沒鎖、不在忙、內容合法）。`RelaySection` 在 `entry.problems.relay` 存在時傳 true。按下去就是現有的 `savePrompt`：把整列（三個開關、另外兩段 prompt）重寫一次。
  - `host_config.problem.relay` 的文字（兩份語系檔）改成不提開關、不提自我接力，動作改成儲存任一段提示詞。繁中：「此主機儲存的接力設定格式錯誤，暫時當作預設值；儲存任一段提示詞會重新寫入。」
  - 測試：壞掉的值 → 提示出現、第一個編輯器的「儲存」可以按 → 按下後 `saveRelay` 收到完整的一列 → 重新讀到好的值之後提示消失、「儲存」回到要改過字才能按。值沒壞時「儲存」的啟用條件不變（既有測試不改）。
- 語系：`hosts.relay.self_solo`、`self_lead`、`member_auto`、`member_auto_note`、`hosts.relay.desc` 這幾個 key，兩份語系檔一起刪（spec §6：語系 key 跟著最後一個用它的畫面刪）；`locale-completeness.test.ts:132` 對 `hosts.relay.member_auto` 的檢查跟著拿掉。
- 測試：`RelaySection.test.tsx` 裡針對切換鈕的（`:62`、`:74`、`:84`、`:103`、`:112`、`:213`、`:365`）刪掉或改寫成「畫面上沒有這三個鈕」；`:122` 存檔失敗、`:131` 舊 daemon、`:138` 離線這三條改用 prompt 編輯器來觸發，行為要留著。`RelaySection.tab-switch.test.tsx` 不動。`HostConfigProblem.test.tsx:108` 依上一點改寫。`RelayPromptEditor` 的既有測試加 `rewrite` 的兩條（true 時沒改字也能存；鎖住時仍不能）。
- 孤兒掛載檢查：`RelaySection` 只由 `lib/register-modules/index.tsx` 掛。確認有一條測試證明設定頁仍然畫出這個區塊與 prompt 編輯器；沒有就補一條。

## 檢查

- P1：`go test ./internal/module/hostconfig/ ./internal/module/team/`、`make lint`。沒有新的 `exec.Command`、沒有改到鎖的用法（新步驟只是拿既有的 `createMu`），不跑 `-race` 全套；`boot_retired_test.go` 單獨用 `-race` 跑一次。
- P2：`vitest related` 改到的檔、十個 guard 測試、`tsc-force`、eslint。
- 兩張都對新寫的測試做突變：P1 至少「拿掉 `relaySwitchesOf` 的釘死」「`DefaultRelaySwitches` 改回 true」「`relaySwitchesJSON` 少掉 `member_auto`」「`relayQuotaOf` 回原值」「新步驟移到 `unattended` 之後」「三步各拿掉一步」；P2 至少「留下任一個切換鈕」。

## 已知限制

- team 模組裡「開關開著時」的程式與測試這兩張都還在（測試用假的讀取器），從第 3 期起分區刪。
- App 的接力額度步進器與暫停清單還在畫面上（無人值守面板、team 設定），數字不再有任何作用；第 9 期刪。
- DB 裡存著 true 的舊列不會被改寫，直到下一次 PUT。
- `memberAutoOn` 在沒有讀取器時回 true（`relay_handler.go:55-57`）：正式環境一定有讀取器，這條路徑只有測試會走到，隨第 4 期一起刪。
- 舊 mod 的閒置計時器照舊會到期並問一次 `begin`（拿到 409 `self_relay_off`），跟今天一樣；第 5 期才停。
- 開機清理解除暫停時，被解除的對話會收到一則「已恢復」的通知，它的 mod 接著會再問一次接力並拿到 409。兩台主機現在沒有暫停中的對話，實際上不會發生。

## codex 審閱（`task-my4p45em-mzeloo`，帶 spec 一輪）

六條都有程式行號，逐條對過程式後全部處理：

| # | 意見 | 處理 |
|---|---|---|
| 1 | 「lead 的指令行為不變」與「不再扣池額度」互相矛盾；沒有用真的 hostconfig 測 | spec §2.1 寫明這一處差別；Task 4 加無人值守開著、池額度 0 的本機與跨主機兩個案例 |
| 2 | 清掉暫停列之後 roster 的基準還帶著 `paused` | 改用 `resumePauses`（它會喚醒 roster）；Task 3 的測試查 roster 快照與 `changed` |
| 3 | 靜默清空會讓 mod 的 `pausedLatch` 留著，擋住它依門檻觸發壓縮 | 同上：`resumePauses` 會排入 reask。不再新增 `ClearPauses` |
| 4 | spec §4.1 寫 `hello` 不再給閒置分鐘數，plan 沒做也沒測 | 改 spec：閒置數字第 1 期照舊給（跟今天兩台一樣），第 5 期才拿掉；Task 4 加 `hello` 的斷言 |
| 5 | 拿掉切換鈕後，壞掉的設定值沒有按得到的修復動作，提示文字還叫人切換開關 | Task 5 寫成明確的做法（`rewrite` prop、提示文字、測試） |
| 6 | P2 刪語系 key，spec 把語系清理排在第 11 期 | 改 spec：語系 key 跟著最後一個用它的畫面刪，第 11 期只掃漏掉的 |

## 不做

- mod 的任何改動（第 3 期；這兩張不需要 `pdx setup`）。
- 刪任何 team 模組的檔案、路由、能力名、CLI 子指令。
- 從 wire 形狀拿掉三個 key、`relay_quota` 的 PUT、`team.relay_quota.v1`。
- 清掉 mlab 上 10-21 留下的那筆跨主機 member 接力。
