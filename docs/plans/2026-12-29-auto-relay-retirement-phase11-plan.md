# 自動接力退場第 11 期：申請表、壓縮判斷、設定形狀與舊 mod 相容

spec：`docs/specs/2026-12-27-auto-relay-retirement-spec.md`（§3.1、§4、§5、§6 第 11 期、§7）。
基準：main `4a9836303`（第 10 期全部合併之後）。行號都是這個基準的，`internal/module/team` 簡稱 `team/`，`internal/module/hostconfig` 簡稱 `hostconfig/`。

這是退場的最後一期。做完之後，還留著的東西都寫在 §1 的「不做」與 §6 的「之後」。

## 0 使用者看到什麼

手動 `/relay`、`pdx relay <ref>`、`pdx kill --handoff`、iOS 都沒有變化。看得到的只有下面幾處：

| 在哪裡 | 變化 | 哪一張 |
|---|---|---|
| 主機的接力設定列壞掉時 | member 的對話照常拿到壓縮設定。現在是整份不給，mod 沿用上一次的值（D3） | 11-2 |
| 主機打開 `spawn_resource_check` 之後，App 的接力設定區 | 照常顯示與儲存自訂 prompt。現在會顯示成讀不到（D4） | 11-3 |
| `pdx relay wait --return-unanswered` | 變成不認得的旗標，結束碼 2 | 11-5 |

## 1 決定

layla 在 12-29 同意五張分兩版，也同意「不做」的四項。

| # | 決定 | 理由 |
|---|---|---|
| D1 | **五張**：11-1、11-3 隨 823 出版；11-2、11-5、11-4 一起進 824。11-4 的條件是出版前的 App 檢查通過（兩台 App 都 ≥ 823、啟動時間晚於裝上去的時間），沒過就留到 825 | 11-4 改的是 daemon 給 App 的資料形狀，讓 App 先更新（D5） |
| D2 | `relay_asks` 不 DROP、不遷移；只刪建表語句與讀寫。新資料庫不會有這張表。舊表裡若還有 `open` 的列，會一直停在 `open` | spec §5。做法同第 10 期 D5。刪完之後沒有任何程式讀它 |
| D3 | **member 的壓縮設定也不再讀 `member_auto`**，`strict` 參數留著 | 值從第 1 期起固定是 false，讀它只剩一個作用：設定列壞掉時整份不給。第 10 期已經讓 lead 與一般對話照常，這一張讓 member 一致。改變的只有 mod 的讀取（`strict`）；App 與 CLI 的讀取本來就把讀不到當成關。**主機壓縮預設值是另一列設定，行為不變**：那一列壞掉時，mod 仍然拿不到、App 仍然拿到內建預設值（`team/compaction.go:54-60`） |
| D4 | **11-3 一併修 `spawn_resource_check`**：App 認得它、原樣保留、寫回時帶著 | 修的是 `readRelay`（`host-config-parse.ts:263-288`）用的已知 key 清單 `RELAY_KEYS`（`:229-231`），裡面沒有它。現在主機一打開它，App 就把整列判成讀不到、丟掉自訂 prompt；這時存任何一段 prompt，都是拿這份空的結果整列寫回，**會洗掉其他 prompt 並關掉這個開關**。這是 #3970 列的第一個情況。11-3 出版前不要打開它（lead 會轉告使用者）。#3970 的另一半（遇到其他不認得的 key 仍整列判壞）不在這期，issue 不關 |
| D5 | **11-4 晚一版是保守做法，不是必要條件** | 寫 plan 時查到 spec §4.3 的理由與現況不符：目前的 App 缺 key 時當成「開」，不會判壞（`host-config-parse.ts:267-271`）；畫面上已經沒有這三個開關，寫回去的 `true` daemon 只驗型別就丟掉。所以主機沒有打開 `spawn_resource_check` 時，822 的 App 配 11-4 的 daemon 可以正常用；打開的話會壞，但那是 D4 的既有缺陷，配現在的 daemon 也一樣。lead 12-29 原本決定 11-4 晚一版，同日改裁定：11-4 跟 11-2、11-5 一起進 824，條件見 D1 |
| D6 | **daemon 一直收下這三個 key**，照舊驗型別，值丟掉。11-4 只從輸出與 Go 的形狀拿掉 | 舊資料列還帶著它們，822 以前的 App 也會送。`relayFields` 拒絕不認得的 key（`hostconfig/relay.go:80-92`），所以名字要留在清單裡 |
| D7 | 回應的 `managed` 欄位留著，固定 `true`；`Reason` 欄位刪掉 | 現在的 mod 要求 `managed` 是布林，缺了就把整份壓縮設定丟掉（`hooks/workbook.js:206-209`）。`reason` 是 `omitempty`，沒有人賦值之後本來就不會出現 |
| D8 | `resumed` 不再有專屬規則：`cancelled --error resumed` 當成一般理由收下；`failed --error resumed` 也不再被 CLI 與 daemon 專門擋掉。兩者能不能成立，由 op 的狀態轉移決定，跟其他理由一樣 | 只有 809 以前的 mod 會送。前提由 11-5 的舊行程檢查保證 |

**不做**（定案，之後不再列為待辦）：

| 項目 | 為什麼留 |
|---|---|
| 「卡關閉 → op 跟著取消」整套（第 7 期 D9）與開機時取消舊卡 | 還原舊備份時靠它收掉舊 op；拿掉的話 op 會一直算進 `relays_active`，擋住 `pdx setup` |
| `FactRelayAsk` 的丟棄規則，連同 `TeamFact` 只給它用的四個欄位（`AskID`、`UsedPct`、`Window`、`ExpiresInS`，`internal/team/wire_fact.go:50-54`） | 還原的舊佇列可能排著一筆，沒有規則會卡住後面的 `ended`。欄位要跟規則一起留：佇列裡的舊內容靠它們解析，`AskID` 另有接收端的長度與字元檢查（`team/facts_handler.go:142`） |
| `quotas` 的固定值欄位、`approved`／`since`、App 的自動核准清單（第 7 期 D5、第 8 期 D5） | session root 掛在 `quotas` 上；兩台主機還有歷史列要顯示 |
| 推播的 `self_relay`／`member_relay` 文案（第 7 期 D7） | 跟第一項是同一批舊卡；iOS 也還認得這兩種卡 |

## 2 切張

| 張 | 內容 | 正式檔 | 測試檔 | 合計 | 動到 mod | 先後 | 版 |
|---|---|---|---|---|---|---|---|
| 11-1 | 刪 `relay_asks` 的程式 | 7 | 7 | 14 | 否 | 最先，可與 11-3 平行 | 823 |
| 11-3 | App 不再讀寫三個開關，修 `spawn_resource_check`，刪名冊的 `paused` | 8 | 8 | 16 | 否 | 可與 11-1 平行 | 823 |
| 11-2 | 簡化 `Managed` | 10 | 7 | 17 | 否 | 11-1、11-3 之後 | 824 |
| 11-5 | 舊 mod 相容的收尾、過期的註解與文件 | 8 | 3 | 11 | **是** | 11-2 之後 | 824 |
| 11-4 | daemon 拿掉三個開關的輸出與形狀 | 1 | 13 | 14 | 否 | 最後 | 824（檢查沒過就 825） |

先後的理由：11-1 與 11-2 都動 `team/module.go` 與 `member_auto_test.go`；11-2 與 11-3 都動兩份語系檔；11-4 要等 11-2 把 `member_auto` 的最後兩個讀取端拿掉才編譯得過。11-5 的 `SKILL.md` 講的是 11-2 拿掉的「接力」字樣，所以排在它後面、同一版出。

檔數是照符號搜尋列的，沒有編譯驗證。每張動工前在當時的 main 重數一次，超過 20 先回報 lead。

### 11-1 刪 relay_asks

正式檔：

- `team/relay_ask_store.go`：整檔刪（建表、`closeAsksIn`、`CloseAllRelayAsks`、`closeRelayAsks`）。
- `team/store.go`：執行建表的那一段（`:213-216`）、只給測試用的 `afterAskAccept`（`:98-99`）。
- `team/boot.go:104-113`：關閉申請的那一半。**取消舊卡的那一半與步驟名稱不動。**
- `team/commands_relay_store.go:83-87`、`team/relay_member_store.go:76-86`：把申請標成 `accepted` 的 SQL。
- `team/module.go`：`askMu`，它只保護開機那一段。
- `internal/team/wire_relay_member.go`：`RelayAskHoldS` 與 `RelayAsk*` 狀態常數。

測試檔：

- `relay_ask_accept_test.go` 整檔刪；`commands_relay_test.go` 刪 `TestRelayCmd_AcceptsTheSessionsOpenAsk`；`member_auto_test.go` 刪 `TestMemberAuto_TickLeavesAnOldOpenAskAlone`。
- `boot_retired_test.go`、`pause_retired_test.go`、`facts_handler_test.go`、`relay_ask_remote_test.go`：只拿掉跟這張表有關的部分，卡片與丟棄規則的斷言全部留著。`relay_ask_remote_test.go:30` 的 `queueLeftoverAsk` 用到 `RelayAskHoldS`，改成字面值 300，否則編譯不過。
- **新增三條**，前兩條放 `pause_retired_test.go`：
  - 新資料庫沒有 `relay_asks`。先紅後綠。
  - 舊資料庫帶著這張表與 `open`、`accepted`、`withdrawn` 三列，照樣開得起來，跑過開機步驟之後表結構與三列都不變。寫法比照 `TestPauseRetired_AnOldDatabaseKeepsItsPauseTablesAsTheyWere`：用原始 SQL 建舊表，不靠 `OpenStore`。開機會把 `open` 改成 `withdrawn` 的現行行為會讓它先紅。接著在同一個資料庫上，對那個 session 各開一次本機與跨主機的 lead 接力：op 開得成，`open` 那一列仍然不變。這一段守住兩處 `accepted` 的 SQL 都拿掉了。
  - 跨主機的接力命令寫到一半失敗時，op 與命令紀錄一起回滾，放 `commands_relay_test.go`。現在只有收編命令有這種測試（`commands_store_test.go:331-348`），這張改到同一個交易，所以補上。改之前就是綠的，靠改壞法驗證。
- 新資料庫上的兩種接力由既有測試守著：漏刪任何一句 SQL，都會因為沒有這張表而變紅。

### 11-2 簡化 Managed

正式檔：

- `team/compaction.go:62-73,88-90`：`member_auto` 的讀取與 `Managed = false` 的分支。
- `team/relay_handler.go:52-78`：`memberAutoOn`。`team/module.go`：只給它用的 `memberAutoLog`。
- `team/member_compaction.go:64,158`：錯誤訊息裡的 `switches`。
- `internal/team/wire_compaction.go`：兩個 reason 常數、`Reason` 欄位。`Managed` 旁加一行註解：`shortcut: 固定 true，mod 與 App 都還要求或讀取它；兩者都不讀、而且那一版的 mod 已經是最舊的活行程之後才能拿掉`。
- `cmd/pdx/compact_cmd.go:114-119,147-148`：「接力」的兩段文字。
- `spa/src/lib/team/compaction-api.ts:6`、`spa/src/components/team/CompactionLine.tsx:62-64`、兩份語系檔的 `compaction.unmanaged.*`（`:1870-1871`）。

測試檔：`team/` 的 `compaction_handler_test.go`、`member_auto_test.go`、`member_compaction_test.go`、`modread_compaction_test.go`、`relay_retired_hostconfig_test.go`；`cmd/pdx/compact_cmd_test.go`；`CompactionLine.test.tsx`。

- `modread_compaction_test.go` 的 `MemberWithUnreadableSwitchesGetsNoCompaction` 反轉：開關列讀不到時照樣有壓縮設定。先紅後綠。
- `relay_retired_hostconfig_test.go` 的 member 期望跟著從「沒有」改成「有」。
- 新增一條，用真的 daemon 讀取端、分兩個回應面各驗一次：member 的 HTTP 壓縮設定（`effective`，App 與 CLI 讀）帶 `"managed":true` 而且沒有 `reason`；`modevents` 轉給 mod 的 `compaction`（`internal/module/modevents/module.go:145`）的 `managed` 也是 `true`。後者放在 `modread_compaction_test.go`，不靠假物件。
- 壞掉的「主機壓縮預設值」那一列：mod 拿不到、App 拿到預設值，既有的斷言要留。
- `member_auto_test.go` 裡「member 沒開自動接力時，lead 仍可以接力它」那條要留。

spec §3.1 第一列要同步改（這個文件 PR 就改好，見 §7）。

### 11-3 App 不再讀寫三個開關

正式檔（`spa/src/`）：

- `lib/host-config-parse.ts`：三個 key 改成**認得但忽略**，不進結果，也不驗型別。**不能直接從清單拿掉**：現在的 daemon 還會送它們，拿掉就變成不認得的 key，整列判壞。另外加上 `spawn_resource_check`：是布林就保留，不是布林就判成讀不到，與 daemon 一致。
- `lib/host-config-api.ts`：型別拿掉三欄、加 `spawn_resource_check?`；刪 `wireItems` 裡 `member_auto` 的特例。
- `stores/useHostConfigStore.ts`：預設值改成空物件。
- `lib/team/roster.ts`：刪 `PauseCause`、`PAUSE_CAUSES` 與解析。舊 daemon 送來的 `paused` 要丟掉，不能跟著展開進到結果。
- 兩份語系檔：刪 `relay.half.label_not_cleared`；`var.why` 的說明還提到閒置與達門檻，改掉。
- `components/hosts/RelaySection.tsx`、`components/relay/HalfHandoffMark.tsx`：過期註解。

測試檔：`host-config-parse.test.ts`、`host-config-api.test.ts`、`useHostConfigStore.test.ts`、`HostConfigProblem.test.tsx`、`RelaySection.test.tsx`、`RelaySection.tab-switch.test.tsx`、`roster.test.ts`、`TeamPanel.rowV2.test.tsx`。

要有的測試：

- 收到三個 key（值是 `true`、`false`、甚至不是布林）都不影響其他欄位，也不判壞。
- **#3970 的第一個情況**：設定列是 `spawn_resource_check: true` 加兩段自訂 prompt。App 讀得進來、不判壞；存第三段 prompt 之後，送出去的內容還帶著 `spawn_resource_check: true` 與原本的兩段。放 `RelaySection.test.tsx`，從畫面操作走到送出的內容。先紅後綠。
- 上一條跑兩種 daemon 回應：帶三個 false 的（現在的 daemon）與不帶的（11-4 之後）。
- 存 prompt 時，送出去的內容不含三個 key。先紅後綠。
- 真的不認得的 key 照舊整列判壞。
- 名冊帶著 `paused` 照樣解析成功，結果裡沒有它。

這張先於 11-4 出版沒有問題：三個 key 在 daemon 都是選填，缺了就當 false（`hostconfig/relay.go:102-107`）。

### 11-5 舊 mod 相容的收尾

正式檔與文件：

- `cmd/pdx/relay.go`：`wait` 不再解析 `--return-unanswered`（`:406-407`）；`report` 不再特別擋 `resumed`（`:537-539`）。
- `team/relay_report.go`：`resumed` 的檢查（`:60-69`）與 `refuseResumed`。
- `internal/team/wire_relay.go`：`RelayReasonResumed`。
- `cmd/pdx/plugin/purdex/hooks/register.js:59`：註解還提 `pdx relay self`。常數本身還在用。
- `cmd/pdx/plugin/purdex/skills/pdx-team/SKILL.md:34`：COMPACT 欄的說明拿掉 `接力`。
- `hostconfig/relay.go:223-228`：註解還寫著讀不到開關時會拒絕接力並回 503。
- `docs/testing/self-relay-acceptance.md`：整份在驗門檻自動接力與 `/relay off｜on｜status`，改標為歷史，最上面寫明功能已經退場。
- `docs/testing/member-relay-acceptance.md`：引用上一份的額度與門檻的地方改掉。方法還有用，不刪。

測試檔：`cmd/pdx/relay_test.go`（刪兩條 `resumed`、一條 `wait` 相容；用法表加上 `--return-unanswered` 要結束碼 2，先紅後綠；`cancelled --error resumed` 改成送得出去；舊 mod 參數表的 `wait` 那一列改成不帶旗標，註解改成現在的 mod）、`team/relay_report_test.go`（刪 `resumed` 的專屬拒絕；新增一條用真的 op：進行中的接力收到 `cancelled`、理由 `resumed`，回 200，op 變成 `cancelled`。先紅後綠）、`internal/team/wire_relay_contract_test.go`。

**舊行程檢查做兩次**：合併前由我做、結果寫進 PR；部署時由 lead 在重啟 daemon 之前再做一次，以那次為準。

**部署這一版時**（由 lead 做）：

1. **舊行程檢查。** 要確認沒有 809 以前的 mod 還活著。mod 是行程啟動時載入的，協定版本在第 3 期前後都是 9，分不出來，所以看啟動時間。門檻是 **2026-12-28 00:00**：810 在 12-27 15:18 切版，兩台當天都裝好了，這個時間之後啟動的對話載到的一定是 810 以後的 mod。

   ```sh
   # mlab
   ps -axo lstart=,command= | awk '$6 ~ /(^|\/)claude$/ {print $1,$2,$3,$4,$5, (/--chrome-native-host/ ? "橋接" : "對話")}'
   # air26
   ssh air26 "ps -axo lstart=,command= | awk '\$6 ~ /(^|\\/)claude\$/ {print \$1,\$2,\$3,\$4,\$5, (/--chrome-native-host/ ? \"橋接\" : \"對話\")}'"
   ```

   只看「對話」；「橋接」是瀏覽器擴充。

   `ps` 是用執行檔名稱認的，名字不叫 `claude` 的包裝程式（`team.member_command` 可以自訂）會漏掉。所以再用 pdx 自己的名冊查一次，它不看名稱。`proc_start` 是 UTC，門檻已換算：

   ```sh
   pdx peers --all --json | jq -r '("2026-12-27T16:00:00Z"|fromdate) as $min
     | [.. | objects | select(.agent?.type? == "cc" and .agent.proc_start?)] | unique_by([.host,.agent.pid])
     | (length|tostring)+" 個對話，早於門檻的："+([.[]
         | select((.agent.proc_start|strptime("%a %b %d %H:%M:%S %Y")|mktime) < $min)
         | "\(.host) \(.agent.pid) \(.address)"] | if length==0 then "無" else join("; ") end)'
   ```

   兩種都要沒有早於門檻的對話，**而且兩台主機都要出現在結果裡**（查不到不等於沒有）。有任何一個就先不出 11-5，處理掉那個對話再說。都是唯讀，不印參數。

   查不到的只剩一種：有人用 `--plugin-dir` 指到一份 809 以前的 mod 副本。那是驗收時的臨時做法，影響也只限那個對話自己的手動 `/relay`。
2. **兩台都要跑 `pdx setup --agent cc`**，在 daemon 換成新版之後、`relays_active` 是 0 的時候：

   ```sh
   ~/.config/pdx/bin/pdx setup --agent cc              # mlab
   ssh air26 '~/.config/pdx/bin/pdx setup --agent cc'  # air26
   ```

3. 核對兩台裝好的 mod 跟 repo 相同：

   ```sh
   git show origin/main:cmd/pdx/plugin/purdex/hooks/register.js | shasum
   shasum ~/.config/pdx/cc-plugin/purdex/hooks/register.js
   ssh air26 'shasum ~/.config/pdx/cc-plugin/purdex/hooks/register.js'
   ```

跟 10-3 的檢查是同一條、同一個門檻。10-3 部署時通過的話，這次正常也會通過，但仍要重跑：有人可能 `--resume` 出一直沒關的舊行程。

### 11-4 daemon 拿掉三個開關（824，檢查沒過就 825）

正式檔只有 `hostconfig/relay.go`：

- `RelaySwitches` 拿掉 `SelfSolo`、`SelfLead`、`MemberAuto` 與 `MarshalJSON`。
- 從沒寫過的主機，`GET` 的 `relay.items` 從三個 false 改成 `{}`：改常數 `relaySwitchesJSON`（`:62-64`），這條路走 `emptyFor`，不經過 `readRelay`。
- `relayFields` 的名單不變；`relaySwitchesOf` 照舊驗三個 key 的型別，值丟掉（D6）。

測試檔（13）：`hostconfig/` 的 `relay_test.go`、`relay_member_auto_test.go`、`relay_pin_test.go`、`handler_test.go`、`handler_read_test.go`、`read_test.go`、`unattended_test.go`；`team/` 的 `handler_test.go`（假物件）、`member_auto_test.go`、`compaction_handler_test.go`、`member_compaction_test.go`、`modread_compaction_test.go`、`relay_person_test.go`。

要有的測試：

- 舊資料列帶著三個 key（值是 true）與自訂 prompt：讀得進來，`GET` 不含三個 key，prompt 與 `spawn_resource_check` 都在。先紅後綠。
- 舊 App 寫回時帶著三個 key：200，不是 400；存下來的內容不含它們。先紅後綠。
- 三個 key 的值不是布林：照舊 400。
- 不認得的 key：照舊 400。
- **修訂號衝突先於內容檢查**：舊資料列帶著三個 key，用過期的修訂號送一份內容不合法的寫回，要回 409 而不是 400。409 附的現值不含三個 key，但有 prompt 與 `spawn_resource_check`；存的內容與修訂號都不變。

**824 出版之前的檢查**（由 lead 做）。沒過就把 11-4 留到 825。第一行的版本是 11-3 實際出版的那一版：

```sh
MIN=823
for h in air19 air26; do
  ssh -o ConnectTimeout=8 $h 'f=/Applications/Purdex.app/Contents/Resources/app/out/main/index.mjs
    echo "$(hostname -s) 裝的是 $(grep -ohE "1\.0\.0-alpha\.[0-9]+" $f | sort -u | tr "\n" " ")，裝上去的時間 $(stat -f %Sc $f)"
    p=$(ps -axo lstart=,command=) || { echo "  ps 失敗，沒通過"; exit 0; }
    printf "%s\n" "$p" | grep -E "\.app/Contents/MacOS/Purdex( |\$)" | grep -v "Purdex Helper" | cut -c1-140 | sed "s/^/  App 啟動於 /"' || echo "$h 連不上"
done
```

- **看 `out/main/index.mjs`，不要看 App 的「版本」資訊。** App 內更新只換 `app/` 裡的檔，`CFBundleShortVersionString` 不會變：12-29 兩台實際都是 822，那個欄位卻是 353（air19）與 337（air26）。已開 #4313。
- **時間要用 `%Sc`，不能用 `%Sm`。** 更新包解開後保留打包時的修改時間：12-29 兩台的 `%Sm` 都是 08:37（打包），`%Sc` 是 08:46 與 08:45（裝上去）。用 `%Sm` 的話，在這段空檔啟動的舊版會被當成新版。
- **通過的條件**：兩台裝的都要 ≥ 1.0.0-alpha.$MIN；有在跑的 App，路徑要是 `/Applications/Purdex.app`，而且啟動時間晚於裝上去的時間。啟動時間早於裝上去的時間，代表還在跑舊版，請使用者重開。
- **App 沒開著**（沒有「App 啟動於」那一行）而裝上去的版本 ≥ MIN，算通過。
- **機器連不上**時沿用更新當時的紀錄（lead 12-29 裁定：睡著的機器不會自己換回舊版）。沒有更新紀錄就不算通過。
- **`ps` 失敗不等於 App 沒開**，算沒通過。
- **iOS 不用檢查版本**：沒有任何一版讀這三個 key（§4）。

## 3 每一張都要做的

照第 7 期 plan §3 的六條（孤兒檢查、三條路前後都綠、PR 層、改壞法、review、測試檔自查）。這一期的差別：

- **PR 層**：重的 job 一次只送一件（mlab 是共用的）。同一種 task 在排隊時會被後送的取代，所以前一件跑完再送下一件。

  | 張 | 跑什麼 |
  |---|---|
  | 11-1 | `team/` 整包（adhoc，`-timeout 30m`）、第 10 期 plan §3 的 A 組與 B 組、`lint` |
  | 11-2 | 同 11-1，再加 `spa-full` 與 `tsc-force` |
  | 11-3 | `spa-full`、`tsc-force`、`lint`。改到語系檔，用 `spa-related` 會牽動幾乎全部而逾時 |
  | 11-5 | 同 11-1，再加 `mod-hooks` |
  | 11-4 | `team/` 整包，以及 `go-pkg`：`hostconfig/` 與它的直接引用者（`cmd/pdx`，`internal/module/` 的 `fleet peers resources session watch`）、`lint` |

- **改壞法**（一次一條，前後 `git status --short` 為空）：
  - 11-1：把建表語句加回去，「新資料庫沒有這張表」要紅；把任一句 `accepted` 的 SQL 加回去，舊資料庫那條要紅；讓命令紀錄寫在交易外面，回滾那條要紅。
  - 11-2：讓 member 在開關讀不到時回錯誤，反轉的那條要紅；拿掉 `managed` 的輸出，必要欄位那條要紅。
  - 11-3：把三個 key 從忽略清單拿掉，「收到三個 key 不判壞」要紅。
  - 11-5：把旗標的解析加回去，用法表要紅。
  - 11-4：把三個名字從 `relayFields` 拿掉，「舊資料列」與「舊 App 寫回」兩條都要紅。
- **review**：R1、攻擊方、critic，`gpt-6.2-sol`、effort `low`。攻擊重點：
  - 11-1：開機步驟只少了申請那一半；兩個交易拿掉一句 SQL 之後，失敗回滾還在。
  - 11-2：`strict` 與非 `strict` 的錯誤行為；mod 拿到的 JSON 形狀。
  - 11-3：新 App 配現在的 daemon、現在的 App 配新 daemon，讀與寫四種組合。
  - 11-5：現在的 mod 在手動 `/relay` 與 lead 命令接力會送的每個參數都還收。
  - 11-4：舊資料列、舊 App 寫回、修訂號衝突的順序。
- **平行**：11-1 與 11-3 由 sonnet subagent 在各自的 worktree 實作，我做審查與彙整。放行由 lead 一張一張給。

## 4 相容

| 情況 | 結果 |
|---|---|
| 新 App（11-3）配現在的 daemon | daemon 還會送三個 key，App 忽略。寫回時不帶，daemon 存成 false |
| 新 App（11-3）配新 daemon（11-4） | 兩邊都沒有三個 key，讀寫都正常 |
| 現在的 App（822）配現在的 daemon，主機打開了 `spawn_resource_check` | **壞的**，既有缺陷（D4）：整列判成讀不到，存 prompt 會洗掉其他設定。12-29 mlab 沒有打開 |
| 現在的 App（822）配新 daemon（11-4） | `spawn_resource_check` 關著時正常，開著時同上一列。缺的 key 讀成「開」，但畫面上沒有這三個開關。存 prompt 時會送 `self_solo: true`、`self_lead: true`，daemon 驗完型別就丟掉 |
| 新 App 或新 CLI 配 807 以前的 daemon（808 起三個開關固定為關） | 三個 key 缺席在那裡代表「開」，存 prompt 會把自動接力打開（#4323，Backlog）。11-2 之後，那裡的 member 若開著 `member_auto`，壓縮設定會照數值顯示，看不出「不介入」。兩台主機都在 822，沒有這種 daemon |
| 現在的 mod 配新 daemon（11-2） | `managed` 固定是 `true`，形狀不變 |
| 舊 mod（810 以後）配新 CLI（11-5） | 不會送 `--return-unanswered`，也不會送 `resumed` |
| 809 以前的 mod 配新 CLI（11-5） | 手動 `/relay` 會失敗，op 卡 15 分鐘。由 11-5 的舊行程檢查擋住 |
| 新 daemon 降版回舊 daemon | 舊 daemon 開機時自己建 `relay_asks`；host config 的列缺三個 key，讀成 false |
| 還原舊備份 | 舊卡與它的 op 照舊在開機時取消；`relay_asks` 的舊列沒有人讀 |

**iOS**：12-29 查的是遠端 main `7d8ba96`（0.6.99）。

| 查什麼 | 結論 | 位置 |
|---|---|---|
| host config 的三個 key、`spawn_resource_check` | 不讀，整個 repo 0 筆 | — |
| 讀 `GET /api/hostconfig` 的方式 | 只取專案、命令與快速回覆，三樣都是可選，其他 key 忽略 | `App/Sources/Net/SessionLaunch.swift:7-12`、`App/Sources/Chat/QuickReplies.swift:51-53` |
| 壓縮設定的 `managed` | 不讀 | — |
| 名冊的 `paused` | 讀，缺了當成沒有 | `App/Sources/Approvals/Quota.swift:169` |
| `unanswered_at`（10-3 刪的） | 讀，可選，缺了是 nil | `App/Sources/Approvals/TeamApproval.swift:41,45,63` |
| `self_relay`／`member_relay` | 用來決定卡片的文字與要不要顯示；推播的通知分類是另一個固定值，跟 kind 無關 | `App/Sources/Approvals/TeamApproval.swift:48-60`、`App/Sources/Push/ApprovalAction.swift:10` |

所以 iOS 不會讓 11-4 再延後，這五張也都不需要 iOS 配合。

**另列、不在這五張內（交給做 iOS 的人，不急）**：iOS 的暫停清單、`relay.unanswered.v1` 的重讀、額度的顯示都沒有 daemon 會餵資料了，可以清掉。不清也不會壞，因為主機沒有宣告那些能力。

## 5 資料現況

12-29 在 mlab 唯讀查詢：`relay_asks` 0 列；開著的 `self_relay`／`member_relay` 卡 0 張；host config 的接力列帶著三個 key，都是 false，沒有 `spawn_resource_check`。

air26 這次沒查到（`sqlite3` 唯讀開不了那個檔），不影響做法：有沒有舊列都照 D2、D6 處理，兩種都有測試。

## 6 之後（不在這一期）

- **拿掉 `managed`**。要依序做：先讓 mod（`hooks/workbook.js:206-209`、`register.js` 三處）、CLI、App 都不讀它並出版，跑過 `pdx setup`；`modevents` 的轉送（`internal/module/modevents/module.go:145`、`internal/modevents/handler.go:27-36`）也要一起拿掉；等沒有更舊的 mod 行程與 App 之後，daemon 才停止輸出。
- **iOS 的清理**：見 §4。
- **#3970 的另一半**：App 遇到不認得的 key 仍整列判壞。

## 7 進度

每張 PR 合併就更新一次。

- 12-29：lead 同意五張分兩版與「不做」的四項。
- 這個文件 PR 一併改 spec：§3.1 前三列、§3.2 第 1 步、§4.3 第一條、§5 的兩列、§6 第 11 期那一列。
- 12-29：文件 PR #4314 合併（main `296c2bab8`）。11-1 與 11-3 動工。
- 12-29：11-3 #4318 合併（main `9b879eb0c`）、11-1 #4321 合併（main `a612169bc`）。11-2 動工；測試檔實際動 6 個，`member_compaction_test.go` 沒有引用被刪的東西。
- 12-29：11-1、11-3 隨 823 出版。11-2 開 PR #4327；11-5 動工，疊在 11-2 上。合併前的舊行程檢查通過：mlab 12 個、air26 1 個對話，沒有早於 2026-12-28 00:00 的。
- 12-29：11-2 #4327 合併（main `5d7968145`）。11-5 依 critic 多修一處：卡還開著、op 還在等核准時收到 `failed`，照舊回 409，但不再先關掉那張卡（`team/relay_report.go`，任何理由都一樣）；卡已經核准、op 還沒跟上時，`failed` 照樣成立。`internal/team/wire_compaction.go` 的 `shortcut:` 註解改成英文。
- 12-29：11-5 開 PR #4330。11-4 動工，疊在 11-5 上，是這一期的最後一張；合併前要先通過 §2 11-4 的 App 檢查。
- 12-29：11-5 #4330 合併（main `266a51496`）。11-4 的 App 檢查通過（air26 裝的是 823、App 沒開；air19 連不上，沿用它更新到 823 當時的紀錄），#4331 合併（main `f07d4643b`）。第 11 期五張全部進 main；#4323 關閉（not planned）。
- 12-29：11-2、11-5、11-4 隨 824 出版。部署前再查一次舊行程，部署後兩台重裝外掛。

## 8 codex plan review 的處置

`gpt-6.2-sol`，審的是 `acd9981b1`。九條，沒有 critical，confidence 都在 0.96 以上。每條都對照過程式碼，全部成立並已修改。codex 另外確認：五張的檔數（14、16、17、11、9）、依序都編譯得過、11-1 與 11-3 沒有共同的檔、D5 對缺 key 的說法正確。

| # | 嚴重度 | 內容 | 處置 |
|---|---|---|---|
| 1 | important | 混版結論漏掉「主機已打開 `spawn_resource_check`」 | D4、D5、§4 補上；11-3 的測試跑兩種 daemon 回應 |
| 2 | important | 舊行程檢查只認名稱叫 `claude` 的行程，而且只列部署前一次 | 加一條用 pdx 名冊的檢查；改成合併前與部署前各一次；寫明查不到的情況 |
| 3 | important | App 檢查用檔案的修改時間，可能把舊版當成新版 | 改用 `%Sc`，兩台實測過 |
| 4 | important | 11-1 的新測試沒有走到被改的兩個交易 | 舊資料庫那條加上兩種接力；補跨主機接力的回滾測試 |
| 5 | important | `managed` 漏列 `modevents`；兩種設定列壞掉的行為要分清楚 | D3、11-2 的測試、§6 補上 |
| 6 | important | 修訂號衝突的順序沒有對應的測試 | 11-4 加一條 |
| 7 | minor | `queueLeftoverAsk` 會編譯不過；`TeamFact` 四個欄位沒有交代 | 11-1 寫明；四個欄位列入「不做」 |
| 8 | minor | spec 的 `GET`／`PUT`、開機清理、舊資料沒有寫第 11 期的行為 | spec 補上，並註明是哪一張 |
| 9 | minor | D8 漏講 `failed --error resumed`，也沒有正向測試 | D8 補上；加一條用真的 op 的測試 |
