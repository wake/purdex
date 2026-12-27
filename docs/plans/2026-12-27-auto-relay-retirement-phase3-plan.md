# 自動接力退場 第 3 期（mod）實作計畫

- Spec：docs/specs/2026-12-27-auto-relay-retirement-spec.md（§2、§4、§6 第 3 期、§7、§8）
- 盤點：docs/research/2026-12-27-auto-relay-inventory.md（§1.3、§1.6、§4）
- 格式沿用：docs/plans/2026-12-27-auto-relay-retirement-phase1-plan.md
- 前置：第 1 期（#4137）已合併，第 2 期即將合併。這一版部署要跑 `pdx setup`（spec §6）。這句寫在 bump PR 的 CHANGELOG，不寫在本 PR。

下文的簡稱一律指以下路徑：

| 簡稱 | 路徑 |
|---|---|
| register.js | cmd/pdx/plugin/purdex/hooks/register.js |
| events.js | cmd/pdx/plugin/purdex/hooks/events.js |
| member.js | cmd/pdx/plugin/purdex/hooks/member.js |
| relay.test.ts | cmd/pdx/plugin/purdex/hooks/relay.test.ts |
| member.test.ts | cmd/pdx/plugin/purdex/hooks/member.test.ts |
| events.test.ts | cmd/pdx/plugin/purdex/hooks/events.test.ts |
| SKILL.md | cmd/pdx/plugin/purdex/skills/pdx-team/SKILL.md |
| embed_test.go | cmd/pdx/plugin/embed_test.go |
| daemon 事實來源（不改） | internal/module/team/relay_begin.go、relay_person.go、relay_handler.go、relay_store_report.go、compacted.go、kill_handoff.go |

## 0 使用者看到什麼

- context 到了 70%、閒置了 40 分鐘，或聽到 90% 的最後一次申請，mod 都不再發起任何接力或申請。member 也不再向 lead 申請。
- 使用者打 `/relay`（或 `/relay now`），行為和今天完全一樣：立刻接力，不用核准、不扣額度。
- `/relay off`、`/relay on`、`/relay status` 和其他不認得的字，一律只回一行用法說明 `/relay：立刻接力（不需核准、不扣額度）`。不呼叫 pdx，也不改任何狀態。
- lead 的 `pdx relay <ref>`、`pdx kill <ref> --handoff`、壓縮控制和壓縮後的 recap，都和今天一樣。

## 1 範圍與不做的事

**範圍**：只動 mod（hooks 的 JS 與測試）、`pdx-team` 技能文件，以及固定技能字串的 `embed_test.go`。具體刪掉 A1 的 mod 端，也就是門檻觸發、閒置計時和 mod 自己發起的半接力；A2 的 mod 端，也就是 member 申請（`relay ask`）和角色重查；A3 的 mod 端，也就是 member 閒置攔截和 hello 的 `--idle-intercept` 確認；A5 的 mod 端，也就是 paused latch、`reask` 重問、沒回應的卡和 hello 的 `waiting`；還有 `/relay off|on|status`。

**不做的事**：

- daemon、CLI（`pdx relay ask`、`pdx relay self`、`--return-unanswered`、`--half`、`--reason idle`、`--reask`、`--idle-intercept` 這些旗標和 usage 字串都留到第 10 期）、App、語系檔、`prompts.js`（是產生出來的）、`hooks.json`，都不動。
- `VERSION` 留在 `'9'`。它的註解記的是協定歷史，也不動。
- 不加任何新邏輯。唯一保留的最小邏輯是：`reask` 控制訊息仍然要被辨識並吞掉。
- 不改 `pdx team` 的 COMPACT 欄文字（`接力` 那一格屬於第 11 期的 `Managed` 簡化）。
- 不改 `RELAY_UNREACHABLE` 的文字（測試有固定它）。
- 同名但無關的東西不要碰：`ask.js` 和 `events.test.ts:1193` 的 `pdx ask begin` 屬於另一個功能；SPA 的 `HalfHandoffMark` 和語系裡的「已寫好接力檔」是 `--handoff` 要留的部分；SPA 的「接力申請沒有回應」第 9 期才處理。

## 2 逐項刪除清單（register.js，除非另外註明）

### 2.1 常數（59–107）

| 行 | 名稱 | 判定 | 理由 |
|---|---|---|---|
| 59 | `VERSION = '9'` | 留，不動 | 條件 2；daemon 還用 ≥2、≥4 等門檻判斷這個 mod 支援什麼 |
| 60 | `DEFAULT_THRESHOLD` | 刪 | 只有門檻觸發在讀 |
| 61 | `DEFAULT_MIN_GROWTH` | 刪 | 同上 |
| 62 | `REASK_POINTS` | 刪 | 「+10 才再問」的規則 |
| 63 | `UNANSWERED_RETRY_MS` | 刪 | 沒回應的卡 |
| 64 | `LAST_ASK_PCT` | 刪 | 申請階梯 |
| 65 | `IDLE_MINUTES_MAX` | 刪 | 閒置用的環境變數 |
| 66 | `ROLE_RECHECK_MS` | 刪 | `recheckMember` 用的 |
| 67–80 | `MAX_FIX_ROUNDS`、`WAIT_TIMEOUT_MS`、`CALL_TIMEOUT_MS`、`LOCK_TIMEOUT_MS`、`SELF_TIMEOUT_MS`、`PROMPTS_TIMEOUT_MS`、`MAX_BODY_BYTES`、`HOLD_*`、`BEGIN_HOLD_MS`、`RELAY_MOD_RELOADED`、`STEP_MS`、`MAX_RESENDS` | 留 | `SELF_TIMEOUT_MS` 還有 `personToken` 和 `approveOpenCard` 在用 |
| 81 | `MAX_REASKS_SEEN` | 刪 | 不再記 reask 的 id |
| 82–84 | `MAX_CONTROLS`、`MAX_OUTBOX`、`REQUIRED` | 留 | lead 控制訊息、補送和接力檔檢查會用到 |
| 85 | `STATUS_WAITING` | 留 | `/relay` 的短暫 awaiting 還會顯示 |
| 86 | `STATUS_UNANSWERED` | 刪 | 沒回應的卡 |
| 87–90 | `TOAST_WAITING`、`NOTE`、`SKIP_COMPACT`、`RELAY_UNREACHABLE` | 留 | 手動接力和壓縮會用到 |
| 91 | `RELAY_USAGE` | 留，改字 | 改成 `/relay：立刻接力（不需核准、不扣額度）` |
| 92–95 | `RELAY_NO_TOKEN`、`RELAY_CARD_APPROVED`、`RELAY_CARD_GONE`、`RELAY_BUSY` | 留 | `relayNow` 和 `approveOpenCard` 會用到 |
| 96 | `RELAY_HOST_OFF` | 刪（D1） | person begin 拿不到 `self_relay_off` |
| 97 | `RELAY_QUOTA_PAUSED` | 刪（D1） | person begin 拿不到 `paused_no_quota` |
| 98 | `RELAY_PAUSED` | 刪（D1） | 而且這句文字叫使用者打已經不存在的 `/relay on` |
| 99–101 | `RELAY_NO_USAGE`、`RELAY_NOT_STARTED`、`RELAY_MEMBER` | 留 | `beginPerson` 還會回 `member_relay_is_leads` |
| 102 | `SKIP_MEMBER_IDLE` | 刪 | A3 攔截 |
| 103 | `SKIP_IDLE_OFF` | 留 | 條件 5：設定關掉閒置壓縮 |
| 104 | `STATUS_HALF` | 刪 | 只有 mod 自己的半接力寫完才會設 |
| 105 | `toastHalf` | 刪 | 同上 |
| 106–107 | `TOAST_GAVE_UP`、`toastSeedFailed` | 留 | 寫檔失敗和 seed 失敗 |

`import`（54）要拿掉 `backgroundBusy`。56 行從 member.js 匯入的東西全部留著。

### 2.2 `fresh()`（109–165）的欄位

- **留**：`interactive`、`pdx`、`config`、`role`（只有 `teamFacts` 讀它是不是 `'lead'`）、`helloOK`、`helloSeq`、`helloBusy`、`helloRetryMs`、`helloRetryPending`、`gen`、`state`、`begun`、`turnRunning`、`control`、`writeDeferred`、`pending`、`compactFloor`、`compactFloorPending`、`compactEpoch`、`compactBusy`、`half`（新鮮半份，見 §3 條件 4）、`mainTurns`、`teamQueued`、`leadAsk`、`fixRounds`、`writeTurnId`、`seedTurnId`、`outbox`、`held`、`pumping`、`again`。
- **刪**：
  - 門檻和申請：`envThreshold`、`threshold`、`minGrowth`、`roleCheckedAt`、`lastAskPct`、`askEpoch`、`askBusy`、`floor`。
  - 暫停和重問：`latchEpoch`、`pausedLatch`、`reaskSeen`、`reaskPending`。
  - 閒置和攔截：`idleMinutes`、`idleIntercept`、`idleThreshold`、`envIdleMinutes`、`envIdleThreshold`、`idleTimer`、`idleWanted`、`idleAsk`、`idleWithdraw`、`lastTurnDoneAt`。
  - 半接力：`halfBeginning`、`halfStatus`。
  - 不在 `fresh()` 裡、但要一起刪的：`s.noCSPRNGLogged`（732–733，跟著 `maybeBegin` 走）。
  - `s.autoCompactWanted`（2096、1536）屬於壓縮，留。

### 2.3 函式

| 名稱 | 目前的行 | 判定 | 呼叫點變成什麼 |
|---|---|---|---|
| 檔頭註解 | 1–51 | 只改描述 | 刪掉講門檻、member 申請、+10、閒置接力的句子（約 3–4、14–16、22、25–27 行），狀態機那段留著 |
| `resetState` | 178–183 | 留 | 拿掉 `disarmIdle()`，以及 `Object.assign` 裡的 `askEpoch`、`latchEpoch` |
| `stderrCode` | 231–234 | 留 | `begin` 和 `approveOpenCard` 會用 |
| `hello` | 242–294 | 留，刪幾行 | 見下方 hello 的逐行判定 |
| `helloLater` | 298–302 | 留 | — |
| `retryHelloLater` | 310–319 | 留（D8），只改註解 307–309 | daemon 只有收到有回應的 hello 才知道 mod 在、用哪一版協定，lead 命令要 ≥2 |
| `whyOf`（export） | 438–453 | 留 | 刪掉 `case 'idle'`（440–447）和 `case 'threshold'`（449）；`manual`、`lead`、預設的 recovered 留著 |
| `toIdle` | 630–638 | 留 | `Object.assign` 拿掉 `idleAsk`、`idleWithdraw`、`halfBeginning`；刪 636 行的 `drainReask` |
| `recheckMember` | 640–668 | 刪 | 唯一的呼叫在 `ask` 裡 |
| `uuid4` | 670–680 | 刪 | 唯一的呼叫在 `ask` 裡 |
| `maybeAsk` | 682–699 | 刪 | 只有 `maybeBegin` 呼叫 |
| `ask` | 701–718 | 刪 | 只有 `maybeAsk` 呼叫 |
| `maybeBegin` | 720–751 | 刪 | `turn.complete` 2070 和 `onWriteTurnDone` 1924 的呼叫一起刪 |
| `begin` | 753–856 | 留，瘦身 | 見下方 begin 的處理 |
| `reaskBegin` | 858–880 | 刪 | 只有 `takeReask` 和 `drainReask` 呼叫 |
| `takeReask` | 882–890 | 刪 | `session.receive` 1977 改成只吞不做 |
| `drainReask` | 892–899 | 刪 | hello 290、`toIdle` 636、`turn.complete` 2069 一起刪 |
| 過期的註解 | 901–906 | 刪 | 這是 `/lead` 段上方殘留的 `relayNow` 說明，提到門檻 |
| `relayNow` | 1197–1249 | 留 | 刪 1203 的 `disarmIdle()`；1201–1202 註解拿掉「a turn's threshold check」；D1 決定刪 1243–1245 三個 case（掉進預設的「被拒：<code>」）；1242 的 `member_relay_is_leads` 和 1246 的 `relay_open` 留著；1235 的呼叫改成新的 `begin` 簽名 |
| `approveOpenCard` | 1255–1284 | 留，程式一行都不動 | 只有 1251 的註解裡「(a threshold, idle or re-ask card)」可以改成「(a card an older mod or daemon left open)」 |
| `waitLoop` | 1339–1368 | 留 | 1343 改成無條件跳 `TOAST_WAITING`；D2 決定刪 1345–1348 的 `--return-unanswered`；刪 1351 的 `markUnanswered` 呼叫和 1352–1359 的 unanswered 重試分支 |
| `unansweredRow` | 1370–1375 | 刪 | 唯一的呼叫是 1351 |
| `markUnanswered` | 1377–1385 | 刪 | 同上 |
| `settle` | 1387–1402 | 留 | 刪 1396 的 `halfLater` 和 1395 的註解；1400 的 `p.reused` 交給 `reuseWritten` 留著 |
| `startWrite`、`teamFacts`、`claim`、`handoffReused`、`claimLater` | 1406–1446、1450、1462–1501、1505–1514、1516 | 留，不動 | — |
| `maybeAutoCompact` | 1526–1537 | 留 | 只刪 1528 那個 `live` 條件裡的 `&& !s.pausedLatch`（它恆為 true，所以行為不變） |
| `selfCompactHooks.selfCompacted` | 1558–1569 | 留 | 刪 1561（`disarmIdle`）、1562 和 1564（`clearStatus`、`halfStatus`）、1565–1567（`lastAskPct`、`askEpoch`、`askBusy`）；1560、1563、1568 留；D4 決定 1569 的回傳改成 `{ report: … }` |
| `compactedAfter` | 1576–1580 | 留 | 呼叫端不再傳 `trigger`，用預設的 `e.trigger` |
| 閒置接力整段：`disarmIdle`、`armIdle`、`idleLive`、`idleFire`、`withdrawIdle`、`halfLive`、`halfLater` | 1582–1665（函式起點 1586、1595、約 1605、1611、1631、約 1640、1647） | 刪 | `disarmIdle` 共 14 個呼叫點一起刪；`armIdle` 在 hello 281 和 `turn.complete` 2072 |
| `reuseWritten` | 1667–1686 | 留，不動 | — |
| `halfSpent` | 1688–1693 | 留 | 刪 halfStatus 那一行，剩 `s.half = undefined` |
| `dropHalf` | 1695–1706 | 留 | 刪 1699（halfStatus），`--stale` 回報留著 |
| `interceptedLater` | 1707–1724 | 刪 | 唯一的呼叫是 2236 |
| `compactedLater` | 1726–1733 | 留，不動 | 它接受 `'idle'` 這件事變成走不到，但無害，CLI 到第 10 期都還接受 |
| `adoptWaitingLater` | 1777–1804 | 刪 | hello 289；1800 寫 `lastAskPct` 那行跟著一起刪 |
| `recoverLater`、`resumeRecovery`、`recover` | 1806–1896 | 留，不動 | 條件 1 |
| `onWriteTurnDone` | 1898–1951 | 留 | 1903–1909 的 handoff 分支留著；刪 1910–1926 的 half 分支；1904–1905 的註解拿掉「no half … no threshold check」 |
| `onSeedTurnDone` | 1953–1961 | 留 | 刪 1959–1960（`floor`、`lastAskPct`）；D3 決定連 1955 讀用量和 1956 的重新檢查一起刪，函式變成同步 |

**hello 的逐行判定**（242–294）：

- 留：252–254、256、259–261、265、282–288、291–293。
- 刪：
  - 246–248、250（`known` 和 `--idle-intercept`）。刪完之後 argv 固定是 `relay hello --session <sid> --version 9 --agent cc`。
  - 255（`roleCheckedAt`）。
  - 262–264（`lastAskPct` 的重設）。
  - 267–281：`idleIntercept`、確認用的 hello、`threshold`、`min_growth`、閒置的兩個數字、`idleWanted`。
  - 289（`adoptWaitingLater`）。
  - 290（`drainReask`）。

**begin 的處理**（753–856）：

- 新簽名是 `begin($, sid, gen, u, adopted, personToken, noReuse = false)`。呼叫端只剩 1235 和 799。
- 永遠推 `--manual` 和 `--person`，原本的 770–771 合成一行。
- 要刪的：
  - 772–776：`--reask`、`latchEpoch`、`idleMinutes`、`--reason idle`、`--half`。
  - 801、805–807、823：門檻和 `lastAskPct`。
  - 809：`pausedLatch`。
  - 816–822：`idleWithdraw`。
  - pending 裡的 `half`（825）、`idle`（827）、`idlePct`、`idleMinutes`。
- 要改的：
  - 780 的條件拿掉 `!half &&`。
  - 826 的 `reused` 拿掉 `!half &&`。
  - 830 的 `cause` 固定是 `'manual'`。
  - 848 改成 `$.ui.status(STATUS_WAITING)`。
  - 761–767 的註解改寫，810–811 的註解拿掉「threshold caller」。
- 要留的：
  - 777–785 的 reuse 提供。
  - 796–800 的 `reuse_invalid` 重試。
  - 804 的 `s.role = 'member'`：它仍在修正 `teamFacts` 讀的角色快取，留著，只把 805–806 註解裡講申請階梯的半句刪掉。

### 2.4 `register()` 裡的 hook

| hook | 行 | 處理 |
|---|---|---|
| `session.receive` | 1973–1996 | 1975–1979 改成 `if (controlReask(e)) return { consumed: CONSUMED_REASK }`，不再呼叫 `takeReask`。1980–1995 的 op 控制路徑一字不動。1971–1972 的註解補一句「an older daemon's reask is consumed and starts nothing」 |
| `session.start` | 1998–2022 | 刪 2004–2010（讀 `PDX_RELAY_THRESHOLD` 和 `PDX_RELAY_IDLE_*`）。2014 的 `/relay` 註冊：描述改成 `Purdex 接力：立刻接力（不帶參數＝now）`，argumentHint 改成 `now（不帶＝now）` |
| `turn.start` | 2031–2045 | 2034 拿掉 `disarmIdle()`。2043 的 `dropHalf` 留 |
| `turn.complete` | 2047–2080 | 刪 2053（`lastTurnDoneAt`）。2068–2070 改成 `else resumeRecovery($)`。刪 2071–2074（`armIdle`、`idleWanted`）。2063 的 `claimLater`、2064 的 hello 重送、2066–2067、2075 的 `maybeAutoCompact` 都留 |
| `classic.SessionStart` | 2086–2146 | 刪 2090、2116–2117、2136–2142。2100 的 `halfSpent`、2131 的 `dropHalf` 和其餘都留。2123 的註解拿掉「the floor and the +10 re-ask」 |
| `tool.check` Write/Edit | 2148–2156 | 不動 |
| `prompt.submit` | 2175–2213 | 刪 2177–2194（`disarmIdle`、idleAsk 的 hold、`halfBeginning`、`withdrawIdle`），以及 2198。2195–2197、2199–2213 的 hold 留著 |
| `session.compact` | 2222–2257 | 逐行見下 |
| `command.run relay` | 2262–2280 | 只剩三行：讀 action，是 `now` 就 `relayNow`，其他一律回 `{ text: RELAY_USAGE }`。刪 2268–2279，2262–2264 的註解改寫 |

**`session.compact`（2222–2257）逐行**：

| 行 | 內容 | 屬於 | 判定 |
|---|---|---|---|
| 2223–2225 | `idleOff` 的預算，以及 precompute 時回 `SKIP_IDLE_OFF` | 設定關掉閒置壓縮 | 留 |
| 2226 | 非互動、子 agent、precompute 直接放行 | 共用 | 留 |
| 2227 | `s.compactEpoch++` | 壓縮 | 留 |
| 2228 | `disarmIdle()` | 閒置接力 | 刪 |
| 2229–2231 | 註解，以及 `const trigger = … s.idleMinutes > 0 ? 'idle' : e.trigger` | 閒置接力的回報名稱 | 刪（D5）；2242 和 2256 改傳 `e.trigger`，也就是不再傳第四個參數 |
| 2232–2238 | A3：member 的閒置自動壓縮交給 `interceptedLater`，並回 `SKIP_MEMBER_IDLE` | A3 member 閒置攔截 | 刪 |
| 2239 | `if (idleOff && e.trigger === 'auto' && !s.turnRunning) return { skip: SKIP_IDLE_OFF }` | 設定關掉閒置壓縮 | 留，一字不動 |
| 2240–2251 | approved 時跳過自動壓縮；awaiting 時回報 `cancelled{compacted}`；beginning 時回到 idle | 手動接力和壓縮 | 留 |
| 2252 | `dropHalf($, false)` | 新鮮半份 | 留 |
| 2253–2255 | `lastAskPct`、`askEpoch`、`askBusy` | 門檻和申請 | 刪 |
| 2256 | `return compactedAfter(…)` | 壓縮回報 | 留，拿掉 `trigger` 參數 |

### 2.5 events.js 與 member.js

- events.js：
  - 刪 `backgroundBusy`（989–995），它只被 `idleFire` 和 `halfLater` 用。
  - 1027 註解裡的「(idle relay D8 reads it)」拿掉。`ev.background` 留著（300、1008 還在用）。
  - D4：刪 597 的 `if (done.clearStatus) …`，並把 583 註解裡的 `{ clearStatus, report: argv }` 改成 `{ report: argv }`。
  - `compactionPolicy`（703）、`setSelfCompactHooks`（587）、`selfCompact`（592–602 的其餘部分）都不動。
- member.js：程式不動。`REASK_PREFIX` 24、`REASK_RE` 27、`REASK_MAX_TEXT` 28、`CONSUMED_REASK` 29、`controlReask` 32–36 全部留著。22 行的註解可以順手改成「an older daemon's re-ask: consumed so the model never sees it」（可做可不做）。

### 2.6 使用者打 `/relay off` 會怎樣

它會回 `RELAY_USAGE`，也就是 `/relay：立刻接力（不需核准、不扣額度）`。不呼叫任何 pdx，也不碰 `s` 的任何欄位。`/relay on`、`/relay status`、`/relay maybe` 都一樣。

理由有三點。第一，person 那條路本來就不看暫停（`relay_begin.go` 的 `case person`），所以 off 已經沒有任何作用。第二，CLI 的 `pdx relay self` 留到第 10 期，但 mod 不再呼叫它。第三，daemon 端存的 `session_prefs.self_relay_paused` 依 spec §4 已經停止讀寫。

## 3 必須留著、不能動的部分

| 條件 | 留下的東西（檔名:行＋名稱） |
|---|---|
| 1. 撿回進行中的接力 | register.js:288 hello 的 `recoverLater`；`recoverLater` 1818、`resumeRecovery` 1835、`recover` 1855；`turn.complete` 2068 |
| 1. lead 控制訊息 | register.js:1980–1995 `session.receive` 的 op 路徑（`seen`、`s.control`）；`claimLater` 1516；`claim` 1462；`turn.complete` 2063；`toIdle` 630 的交接；member.js 的 `controlOp`、`claimOp` |
| 1. 吞掉 reask | member.js:24–36 `controlReask`、`CONSUMED_REASK`；register.js:1975 改寫後的一行 |
| 2 | register.js:59 `VERSION = '9'` |
| 3. 手動 `/relay` | `relayNow` 1197（只刪 1203，以及 D1 的三個 case）；`approveOpenCard` 1255–1284 一字不動；`personToken`；`begin` 的 `--manual --person`、777–785 的 reuse、796–800；`waitLoop`；`settle`；`startWrite`；寫檔、檢查、修兩輪；`startClear`；seed（`classic.SessionStart` 2099–2121）；`prompt.submit` 2195–2213 的 hold；`tool.check` 2148–2156 |
| 4. `--handoff` | `claim` 1491 的 `op.mode === 'handoff'` 設 `p.handoff`；1498 的 `handoffReused`；`handoffReused` 1505–1514；`onWriteTurnDone` 1903–1909；hello 282–287 的 `fresh_half`；`s.half`；`reuseWritten` 1667；`halfSpent` 1688（1495、2100、1679 三個呼叫點）；`dropHalf` 1695（2043、2131、2252）；`relay fresh --stale` |
| 5. 壓縮控制 | `maybeAutoCompact` 1526（只刪 1528 的一個條件）；`selfCompactHooks` 1541–1570 的 gate、takeAuto、autoLive、autoDone、selfCompacted 其餘部分；events.js 的 `compactionPolicy` 703、`setSelfCompactHooks` 587、`selfCompact` 592–602；`session.compact` 2223–2227、2239–2252、2256；`compactedAfter` 1576、`compactedLater` 1726；`SKIP_IDLE_OFF`、`SKIP_COMPACT`；recap 在 events.js，不動 |

**半接力和 `--handoff` 共用的識別字，逐一判定**：

| 識別字 | 判定 | 理由 |
|---|---|---|
| `s.half` | 留 | daemon 在 `written` 時也會替 handoff 的 op 寫 `relay_fresh_half`（relay_store_report.go:319–331），hello 的 `fresh_half` 會帶回來，而且使用者的 `/relay` 會拿它來重用 |
| hello `fresh_half` 的取用（282–287） | 留 | 同上，舊 mod 留下的列也靠這裡 |
| `begin` 的 `--reuse` 和 `reuse_invalid` 重試 | 留 | `/relay` 遇到新鮮半份時直接接後半（RT-3c） |
| `p.reused`、`reuseWritten` | 留 | 同上 |
| `halfSpent`、`dropHalf` | 留（拿掉 halfStatus 那一行） | claim、`/clear`、新的一輪、壓縮時都要把半份忘掉 |
| `p.handoff`、`handoffReused`、`op.mode === 'handoff'` | 留，不動 | `pdx kill --handoff` 要用 |
| `onWriteTurnDone` 的 handoff 分支 | 留 | 同上 |
| `p.half`（825） | 刪 | 只有帶 `--half` 的 begin，或 daemon 把閒置 begin 答成 half，才會出現（relay_begin.go:282–286）；person begin 兩者都不會 |
| `--half` 旗標、`begin` 的 `half` 參數 | 刪 | 同上 |
| `halfLater`、`halfLive`、`halfBeginning` | 刪 | mod 自己在閒置逾時後發起的半接力 |
| `onWriteTurnDone` 的 half 分支（1910–1926） | 刪 | 同上 |
| `STATUS_HALF`、`toastHalf`、`halfStatus` | 刪 | 只有上面那個分支會設 |
| `clearStatus`（selfCompacted、events.js 583 和 597） | 刪（D4） | 沒有 `halfStatus` 之後它恆為 false |
| `settle` 1396、`waitLoop` 1343 的 `!p.half`、`prompt.submit` 2190、2191、2198 | 刪，或改成無條件 | 只服務 mod 自己的半接力 |

## 4 相容性：新 mod 配舊 daemon

- **hello 回應裡要忽略的欄位**：`threshold`、`min_growth`、`idle_minutes`、`idle_threshold`、`idle_intercept`、`waiting`、`self_relay`。
  **繼續使用的欄位**：`ok`（決定 `helloOK`）、`role`、`fresh_half`、`active_relay`。
- **hello 不再帶 `--idle-intercept`**。第 1 期之前的舊 daemon（`member_auto` 還開著的那種）因為收不到確認，會繼續發舊式的 member 閒置通知給 lead。這只是一則通知，不會造成任何動作。第 1 期之後 `memberAutoOn()` 恆為 false（relay_handler.go:155、notice_idle.go:105），什麼都不會發。
- **`reask` 控制訊息**：照樣被辨識，回 `{ consumed: CONSUMED_REASK }`，模型看不到。不呼叫 `seen`、`claim`、`begin`，到下一個 turn 結束或下一次 hello 時也一樣不做事。daemon 端的暫停在第 1 期已經一次清理掉了（spec §8 第 1 期）。
- **`paused_no_quota`、`self_relay_off`、`self_relay_paused`**：新 mod 只送 person begin（`--manual --person`），`approveOpenCard` 送的也是。`case person` 根本不會走到這三個拒絕。萬一真的出現，也會落到預設的「pdx relay begin 被拒：<code>」。
  person 這條路可能遇到的拒絕是：`member_relay_is_leads`、`relay_open`、`person_token_invalid`、`reuse_invalid`、`relay_unsupported`（relay_person.go:45–64、relay_begin.go:366–377）。
- **壓縮回報的觸發名稱**：一律送 `auto`、`manual`，`plugin` 會被改成 `manual`，不再送 `idle`。compacted.go 對 `idle` 的唯一差別是 A3 通知的文字，而那則通知受 `memberAutoOn` 管，已經關掉。`DeleteFreshHalf` 和 `rosterChanged` 不管哪一種觸發都會做。
- **`MinMemberAskModVersion = 3`**（`asksForItself`，notice_usage.go:87、124、218）：版本 9 會讓 `member_auto` 開著的舊 daemon 以為 mod 自己會申請，於是不發 70% 通知。這只會在「新 `pdx setup`、daemon 還沒重啟、而且是第 1 期之前的 daemon」這種空窗出現。mod 本來就和 daemon 打包在同一個 pdx 執行檔裡，可以接受，寫進「已知限制」。
- **`VERSION` 不能降**：daemon 還用版本號判斷這個 mod 支援什麼，例如 `MinManualRelayModVersion = 4`、`MinMemberRelayModVersion = 2`（internal/team/wire_relay_member.go:71、111）。
- **舊 mod 配新 daemon**（還沒跑 `pdx setup`）：第 1 期已經處理了。門檻 begin 會被拒絕，本期不用管。

## 5 測試

### 5.1 先換起頭的方式

留下的測試大多靠一個 72% 的 turn 結束來發起接力。全部改成 `/relay`，也就是 `relayCmd($, '')`（relay.test.ts:2192）。

- `approvedRelay`（639–647，約 62 處用到）：把 `turn($,'t1')` 換成 `await relayCmd($, '')`，再推進 50 毫秒。
- 用 `rowDaemon`（1587）的 hold 測試（約 33 處）：同樣換掉。「begin 還在路上」的情況就不要 await，例如 1680 一帶。
- 期望值的差異只有三種：
  - begin 的 argv 多了 `--manual --person <PERSON_TOKEN>`。`relayWorld` 會把 `relay person` 的呼叫放進 `f.persons`，不放進 `f.argvs`。
  - 原因句由 `WHY_THRESHOLD` 換成 `使用者手動要求接力`，`PRE_P9A` 的字面值（2266 一帶，15 處）要跟著改。
  - 拿掉 `--return-unanswered` 是 D2，在 Task 3 做。
  - 狀態列 `接力等待核准中` 和那則 toast 都不變。
- `helloCount`（368）在要刪的段落裡，但 904 還要用，搬到 harness 區。
- 先跑一次「只換起頭、程式不動」的版本，跑 mod-hooks：紅的只能是「回到 idle 後，下一個 ≥70% 的 turn 多發一次門檻 begin」。原因是手動 begin 不會設 `lastAskPct`。這些逐條寫進 Task 1 的 commit 訊息，用來證明改測試沒有遮掉退化。

### 5.2 刪掉的測試（照標題刪；行號是段落的大概邊界）

- relay.test.ts：
  - 341–364：門檻 begin、低於門檻、`PDX_RELAY_THRESHOLD`。
  - 366–636：member 申請、角色重查、+10、`self_relay_off`/`paused`、從門檻發起時 daemon 連不上或卡住。
  - 1170：「no begin before hello answers… threshold 90」。
  - 1224：「after /clear nothing is asked until…」。
  - 2195–2218：「/relay status|off|on call pdx relay self…」，裡面的註冊斷言搬去 N10。
  - 2226–2234：「/relay on|off in a member…」。
  - 2240–2253：「/relay runs the installed pdx with --config and an 8 s bound…」。
  - 2710–2719：門檻 begin 不帶 `--manual`。
  - 2857–2868：門檻競速。
  - 3672–4085：IR-2 閒置接力整段。
  - 4178–4422：RT-2c 申請階梯和沒回應的卡。
  - RT-3b T35：4482、4487、4497、4509、4520、4529、4539、4548、4673、4719、4730、4744。
  - `HALF_TOAST`（4428）。
- member.test.ts：
  - 433、447：latch。
  - 474、485、501、514、527、542：reask begin。
  - 590、605、626、647、671：latch、`/clear`、hello 之前的 reask、epoch。
  - 715：沒有暫停的 daemon，begin 開卡。
  - 914、926、935、987、995、1016：攔截的細節。
  - `PAUSED`（421）。`soloWorld` 改成 `memberWorld(on, 'none', () => undefined)`。
- events.test.ts：
  - 1072：「a member's idle compaction stopped by the relay appends nothing」。
  - 1746：「…holds nothing」。

### 5.3 留著、不改的測試

- relay.test.ts：
  - 777–800 一帶的 reloaded 系列。
  - 836：「reloaded at written while a user turn runs」，裡面 `count(begin)+count(ask) = 0` 的斷言照樣成立。
  - 894–925：active_relay 的相容和只撿一次。
  - P5b 和 P9a 的寫檔、修、seed、補送、`--config`。
  - 2675 起的 `nowWorld` 和 `/relay now` 測試。
  - `/team` 和 `/lead`。
- member.test.ts：
  - 95–283：控制訊息和 claim。
  - 307、342。
  - 362–411：壓縮回報。
  - 559、573：reask 的文字解析。
  - 688、697：兩種控制訊息分得開；op 控制和 reask 不混。
  - 708：hello 帶 `--version 9`。
  - 724–792：`parseTeamArgs`。
  - 793–854：RT-3c handoff。
  - 872、882、891、901：不攔截的壓縮情況。
  - 974：hello 重試只有一個計時器。
- events.test.ts：其餘全部，包括 2614–2700 的壓縮控制和 2772 自己的 `idleWorld`（那是閒置壓縮關閉的政策，不是閒置接力）。

### 5.4 要改寫的測試

- relay.test.ts：
  - `approvedRelay` 和 `rowDaemon` 系列，見 §5.1。
  - 851：「a recovery waiting on a running turn is dropped by a /clear」改成「新對話打 `/relay` 會發起」。
  - 1026：只留 hello argv 和 switches，刪 begin 的計數。
  - 1046：兩次 `/relay`，各自有自己的 wait 迴圈。
  - 1111、1145：改用 `/relay`，不 await，並刪 1162–1164 的 +10。
  - 1193：只留 hello 重送的部分，刪 1214、1219 的 begin 計數。
  - 1631：刪 1645–1650 的 +10，標題拿掉「asking again only at +10 points」。
  - 1992：刪 2014–2016，標題拿掉「the next ask needs ≥ threshold again」。
  - 2164：「auto-compact passes through for a member」，拿掉門檻 turn。
  - 2723–2745：拒絕對照表只留 `relay_open`、`member`、unreachable、failure、unknown。
  - 2832–2839：併進 N5。
  - 4093–4134：`whyOf` 的單元測試刪掉 idle 和 threshold 的列，以及 `IDLE_ONLY` 迴圈；4135–4175 的 body 測試裡，預設的原因改成 manual。
  - 4426–4481：`halfWorld`、`halfWriting`、`halfWritten` 換成 `freshWorld`。它就是 `relayWorld` 加上 hello 的 `fresh_half: { op_id: 'half-1', path: HALF_PATH, written_at: 5 }`，再加上 `reuseAnswer`。
  - T36 系列：4559、4572、4585、4598、4606、4617、4629、4648、4661、4706、4754，改成從 `freshWorld` 加 `/relay` 起頭。
  - 4773：改成「`freshWorld` 加上一則 lead 控制，claim 之後下一個 `/relay` 不帶 `--reuse`」（D6），保住 1495 `halfSpent` 的覆蓋。
  - RT-3c 4797–4818：`relayNowReuses` 改用 `freshWorld`。
- member.test.ts：
  - 285、320：用 `$.command.run({ command: 'relay', args: '' })` 起頭，fake 回 person token 和 begin op。
  - 457：改成 N4。
  - 863：改成 N8。
  - 947：改成 N9。
- events.test.ts：
  - 2691：「a relay under way wins」，改成在預設 POLICY 下先 `/relay`，讓狀態停在 awaiting，再來一個超過門檻的 turn 結束，斷言沒有壓縮呼叫。
  - 2809：「a member's own intercept comes first」，改成「舊 daemon 的 `idle_intercept: 1`，member 閒置壓縮在 `idle: false` 下被設定跳過，回 `設定已關閉閒置壓縮`」。
  - 3021：「a pending compact-now does not compact when a relay is starting…」，改成 `/relay` 處於 awaiting 時，compact-now 在 turn 結束被 gate 擋下，斷言同一行 log（D6）。目前沒有別的測試覆蓋這行 log。

### 5.5 新增的測試

新測試放在 relay.test.ts 的尾端，新開一段「---------- auto-relay retirement phase 3: the mod starts nothing ----------」；member 的部分放在 member.test.ts 原本 RT-4 那一段。

| 編號 | 檔案 | 標題（建議） | 斷言 |
|---|---|---|---|
| N1 | relay.test.ts | `phase 3: turn ends at 72, 85 and 95 % begin nothing and ask nothing (solo)` | 舊 daemon 的 hello 帶 `threshold: 70`；三個 turn 結束後，`relay begin`、`relay ask` 都是 0 次，`f.statuses` 是空的 |
| N2 | member.test.ts | `phase 3: a member at 72 and 95 % asks its lead nothing and begins nothing` | 角色是 member；`relay ask`、`relay begin` 都是 0 次 |
| N3 | relay.test.ts | `phase 3: no idle timer: idle_minutes 40 in hello, a 55 % turn end, 120 minutes later nothing was begun` | 沒有 begin、沒有狀態列、沒有 toast；除了 hello 以外沒有任何 relay 呼叫 |
| N4 | member.test.ts | `phase 3: an older daemon's reask is consumed, never reaches the model, and starts nothing` | `receive` 回 `{ consumed: CONSUMED_REASK }`；在 turn 結束、`/clear` 加 hello 之後，`begin`、`seen`、`claim` 都是 0 次；之後打的 prompt 的 context 是 undefined |
| N5 | relay.test.ts | `phase 3: /relay off, on, status and an unknown word answer the usage line and call no pdx` | 文字等於新的 `RELAY_USAGE`；`f.argvs` 和 `f.persons` 都沒變 |
| N6 | relay.test.ts | `phase 3: an older daemon's hello with every retired field still recovers the active relay` | hello 帶 threshold、idle、idle_intercept 和 `active_relay` written；結果出現 `clear`，且沒有 begin |
| N6b | relay.test.ts | `phase 3: hello's waiting is ignored: no awaiting, no status, no wait poll` | `relay wait` 0 次，`f.statuses` 是空的 |
| N7 | member.test.ts | `phase 3: with an older daemon's hello the lead's control is still seen and claimed` | `seen` 1 次、`claim` 1 次 |
| N8 | member.test.ts | `phase 3: an older daemon's idle_intercept 1: a member's idle compaction runs and is reported --trigger auto` | `skip` 是 undefined；`relay compacted --trigger auto`；不帶 `--intercepted` |
| N9 | member.test.ts | `phase 3: hello never carries --idle-intercept (retries included)` | 3 次 hello 都不含 `--idle-intercept` |
| N10 | relay.test.ts | `phase 3: /relay registers as now only` | `[['relay', 'now（不帶＝now）'], …]` |

N6 和 N7 在 Task 1 先寫，刪除前後都要綠（spec §7 的「留下的路刪除前後都通過」）；它們靠 mutation 證明會咬人。其餘新測試在各自的 Task 先寫，必須先紅。

### 5.6 events.test.ts 與 Go 測試

- events.test.ts 會受影響：刪 1072 和 1746，改寫 2691、2809、3021。其他測試的 HELLO 帶著 threshold 欄位無妨。
- `cmd/pdx/plugin/` 的 Go 測試會固定一些要刪的字串，集中在 embed_test.go:723–812 的 `TestSkill_SaysWhatSpec10Requires`：
  - "/relay off"（739）
  - "you never approve it"（766）
  - "**The relay quota is the user's.**"、"you never ask for more quota"、"a lead sees its own in the header of `pdx team`, read-only"（769）
  - 70% 通知的原文（773）
  - 自動壓縮通知的原文（774）
- 738 的 "never approve one" 和 753 的 `/relay` 那句要留在文件裡。796–811 要求 `## Self relay` 這一節保留標題和無人值守的三句話。
- 改法：刪掉上面那 6 筆 `want`，再新增一段反向檢查。技能文件裡不得出現：`/relay off`、`/relay on`、`申請接力`、`--deny`、`relay quota`、`member quota`、`70% of context`、`已自動壓縮`、`閒置，快取快過期`、`asks the user on its own`。不要拿 `70%` 和 `quota` 當反向字，34 行和 23 行還有合法用法。
- 其他 Go 測試不受影響：
  - `TestFiles_HasTheLayoutClaudeLoads`（19–56）
  - `TestHooks_NoEventRegisteredTwiceWithoutMatcher`（368，`turn.complete` 還在）
  - `TestHooks_GateIsSelfContained`（415）
  - `TestHooks_OldestInstalledClaudeCodeLoadsTheModTree`：拿掉 `backgroundBusy` 的 import 只會讓它更安全
  - `prompts_test.go`
  - `skill_pdxtest_test.go`
- `cmd/pdx/relay_test.go` 測的是 CLI 旗標，第 10 期才動，本期不碰。

## 6 技能文件（SKILL.md）

| 行 | 內容 | 判定 |
|---|---|---|
| 3 | description 結尾的「and that self relay is the Purdex mod's job, never the agent's.」 | 改（D7），新草稿見下 |
| 8、17–18、23、31、50、61、63 | 用詞、無人值守、person 命令、adopt、member 的 Never relay yourself、member 上限 | 留 |
| 34 | COMPACT 欄的 `接力` | 不動（第 11 期） |
| 35 | `pdx kill --handoff` | 留，不動（條件 4） |
| 42 | lead 替 member 接力 | 改，草稿見下 |
| 43 | 閒置攔截的通知（A3） | 刪 |
| 44 | member 申請、5 分鐘、`--deny`、最後一次、無人值守自動接受（A2/A4） | 刪 |
| 51 | 「Your Purdex mod asks your lead for a relay by itself at 70%…」 | 刪 |
| 52 | lead 替你接力時，mod 包辦一切 | 留（776 固定了它） |
| 56 | `## Self relay` 標題 | 留（796 固定了它） |
| 58 | Self relay 第一段 | 改，草稿見下 |
| 59 | `/relay off` / `/relay on` / `/relay status` | 刪 |
| 60 | `/relay` | 留第一句，刪「A session paused with `/relay off` … first.」 |
| 62 | 接力額度 | 刪（D7）：第 1 期之後沒有任何東西會扣額度（spec §2.1 第 26、77 行） |

**新段落草稿**：

- 第 3 行 description 的結尾：「…what a lead and a member do, and that a relay is started only by the person (`/relay`) or the lead, never by the agent.」
- 第 42 行（只刪不加）：
  - 刪掉括號裡兩則 daemon 通知。改成「When a member's context runs high (`pdx team` shows CTX), **you decide** whether and when to relay that member: `pdx relay <ref> --wait 9m`, …」，後面照舊。
  - exit 11 改成「11 timed out」。
  - 刪最後一句「A relay waiting for approval is the user's to answer: you never approve it.」。
- 第 58 行：「- **Nothing relays this session on its own**: a relay starts only when the user types `/relay`, or, in a member, when its lead runs `pdx relay <ref>` (or `pdx kill <ref> --handoff`). **You never ask for a relay and never approve one.** When the mod's relay prompt arrives, write the handoff file it names with **one `Write`** (the mod has already put the git state in the prompt; run no other tool, the relay lock refuses them) and answer `HANDOFF-WRITTEN`, nothing else.」
- 第 60 行：「- `/relay` (or `/relay now`) is the user's way to relay early: **you never run it**.」

## 7 孤兒檢查（spec §7）

**範圍是 `cmd/pdx/plugin/purdex/hooks/*.js`，以下必須搜到 0 筆**：

- 函式：`maybeBegin`、`maybeAsk`、`recheckMember`、`uuid4`、`reaskBegin`、`takeReask`、`drainReask`、`armIdle`、`disarmIdle`、`idleFire`、`idleLive`、`withdrawIdle`、`halfLater`、`halfLive`、`interceptedLater`、`adoptWaitingLater`、`unansweredRow`、`markUnanswered`、`backgroundBusy`。
- 欄位：`halfBeginning`、`halfStatus`、`clearStatus`、`pausedLatch`、`latchEpoch`、`lastAskPct`、`askEpoch`、`askBusy`、`reaskSeen`、`reaskPending`、`idleIntercept`、`idleMinutes`、`idleThreshold`、`idleWanted`、`idleAsk`、`idleWithdraw`、`lastTurnDoneAt`、`roleCheckedAt`、`envThreshold`、`minGrowth`、`noCSPRNGLogged`、`s.floor`。
- 常數：`STATUS_HALF`、`toastHalf`、`STATUS_UNANSWERED`、`LAST_ASK_PCT`、`REASK_POINTS`、`IDLE_MINUTES_MAX`、`ROLE_RECHECK_MS`、`UNANSWERED_RETRY_MS`、`MAX_REASKS_SEEN`、`SKIP_MEMBER_IDLE`、`RELAY_HOST_OFF`、`RELAY_PAUSED`、`RELAY_QUOTA_PAUSED`、`DEFAULT_THRESHOLD`、`DEFAULT_MIN_GROWTH`。
- 字串：`--idle-intercept`、`--return-unanswered`、`--reask`、`'--half'`、`'relay', 'self'`、`'relay', 'ask'`、`PDX_RELAY_THRESHOLD`、`PDX_RELAY_IDLE`、`已寫好接力檔`、`member 閒置：已通知 lead 決定`、`/relay off`。

`*.test.ts` 只能在新加的反向斷言裡出現上面這些字，例如 N5 的 `relay self`、N9 的 `--idle-intercept`。

**必須還搜得到（至少 1 筆）**：

- `controlReask`、`CONSUMED_REASK`、`REASK_PREFIX`
- `approveOpenCard`、`relayNow`、`personToken`
- `handoffReused`、`reuseWritten`、`dropHalf`、`halfSpent`、`fresh_half`
- `recoverLater`、`claimLater`
- `maybeAutoCompact`、`selfCompactHooks`、`compactionPolicy`
- `SKIP_IDLE_OFF`、`SKIP_COMPACT`、`compactedLater`
- `VERSION = '9'`、`'--manual'`、`'--person'`、`'--reuse'`

**整個 repo 也必須還在**：SPA 的 `已寫好接力檔`（HalfHandoffMark）、`接力申請沒有回應`（paused-text），這兩個屬於第 9 期。

## 8 Mutation（只針對新測試，每條改完都要變紅，再改回來）

| 編號 | 對新程式做的改動 | 應該變紅的測試 |
|---|---|---|
| M1 | 在 `turn.complete`、state 為 idle 時呼叫 `relayNow($)` | N1、N2 |
| M2 | 在 `turn.complete` 加 `$.clock.after(40 * 60_000, () => relayNow($))` | N3 |
| M3 | `session.receive` 遇到 reask 時改成 `return next(e)` | N4 |
| M4 | `session.receive` 遇到 reask 時順手 `relayNow($)` | N4 |
| M5 | `command.run relay` 遇到 `off` 時呼叫 `pdx relay self off` | N5 |
| M6 | hello 刪掉 288 的 `recoverLater` | N6 |
| M7 | `session.receive` 的 op 路徑拿掉 `claimLater` | N7 |
| M8 | `session.compact` 在 member、auto、沒有 turn 在跑時回 `{ skip: 'x' }` | N8 |
| M9 | hello 的 argv 加上 `--idle-intercept 1` | N9 |
| M10 | `begin` 拿掉 `--reuse` 的提供 | 改寫後的 T36 和 RT-3c（確認保留路徑沒被誤刪） |
| M11 | 刪掉 `session.compact` 2239 的 idleOff 跳過 | 改寫後的 events.test 2809 |
| M12 | hello 開始處理 `h.waiting`，設成 awaiting 並啟動 `waitLoop` | N6b |

## 9 PR 層的指令與規模

- **開發中**（TDD）：
  - `pdx test mod-hooks`：等於 `claude plugin test cmd/pdx/plugin/purdex`，跑整個 mod 目錄，檔案少、跑得快。
  - 改到 embed_test.go 時，加跑 `pdx test go-pkg ./cmd/pdx/plugin/`。
- **merge 前**：
  - `pdx test mod-hooks`
  - `pdx test mod-changed`：等於 `go test ./cmd/pdx/...`；tasks.toml 規定，改了 mod 就要跑整個 cmd/pdx。
  - `pdx test lint`：等於 `make lint`，因為改了 Go 測試檔。
  - 不跑 go-all、spa、tsc。
- **孤兒檢查**：`rg -n '<§7 的名單>' cmd/pdx/plugin/purdex/hooks/*.js` 必須 0 筆；`rg -n` 必須留下的那份名單必須都有。
- **codex review 的 prompt 要附上**：「不要執行 go test ./... 或完整 vitest；要驗證最多只跑受影響的單一套件或測試檔」。
- **規模**：8 個檔（加計畫是 9 個）。刪約 2,300 行，加或改約 450 行。符合「≤20 檔」，不拆 3a/3b。萬一 reviewer 要拆：3a 是 Task 1–4（mod 和測試），3b 是 Task 5（技能文件和 embed_test）。

## 10 Task 切分（TDD 順序，一個 Task 一個 commit）

**Task 0：docs**

- 內容：本計畫。

**Task 1：閒置計時、mod 自己的半接力、member 閒置攔截（A1 閒置與半接力、A3 的 mod 端）**

排在門檻之前：半接力寫完後的那個分支（`onWriteTurnDone` 1910–1926）自己會呼叫 `maybeBegin`（1924），先刪門檻的話這個分支與它的測試會壞（codex plan review，task-my50yfvq-8v7pwp）。這個分支連同那一行呼叫在這裡整段刪掉。

- 先寫 N3、N8、N9，必須是紅的；再寫 N6、N7，必須是綠的（留下的路，刪除前後都要綠）。
- 刪整個閒置段（1582–1665 裡除了留下的函式）、`interceptedLater`、`backgroundBusy`（events.js）。
- 刪 half 的生產端：`--half`、`p.half`、`halfStatus`、`STATUS_HALF`、`toastHalf`、`clearStatus`（D4）、`onWriteTurnDone` 1910–1926 整個 half 分支。
- 刪 `session.compact` 2228–2238（D5）、`prompt.submit` 2177–2194 和 2198 的 `half`、`settle` 1396、`begin` 的 idle 和 half 參數（`maybeBegin`、`reaskBegin`、`relayNow` 三個呼叫端跟著改成過渡的簽名）、hello 的 246–250 和 267–281 裡屬於閒置與攔截的行（**`threshold`、`min_growth` 那兩行留給 Task 2**）、14 個 `disarmIdle` 呼叫點、`whyOf` 的 idle。
- 改寫 freshWorld 系列，刪 §5.2 裡屬於閒置、半接力、攔截的測試。留下的測試這時仍用門檻起頭，不動。
- 完成條件：
  - mod-hooks 全綠。
  - 閒置、半接力、攔截那一批搜到 0。
  - M2、M6、M7、M8、M9、M10、M11 都會變紅。

**Task 2：門檻觸發和 member 申請（A1 門檻、A2 的 mod 端）**

- 先寫 N1、N2，必須是紅的。
- 做 §5.1 的預跑，並記錄結果。
- 刪 `maybeBegin`、`maybeAsk`、`ask`、`recheckMember`、`uuid4`。
- 刪 `threshold`、`minGrowth`、`floor`、`lastAskPct`、`askEpoch`、`askBusy`、`roleCheckedAt`、`envThreshold`，以及它們的常數、環境變數讀取（2004–2007）、hello 的 262–264 和 270–271、`begin` 的 801、805–807、823、`turn.complete` 2070、`onSeedTurnDone` 1959–1960、`classic.SessionStart` 2116–2117 和 2136–2137、`session.compact` 2253–2255、`selfCompacted` 1565–1567、`adoptWaitingLater` 1800、`whyOf` 的 threshold。
- 換掉留下測試的起頭，刪 §5.2 裡屬於門檻的測試。
- 完成條件：
  - mod-hooks 全綠。
  - §7 裡門檻那一批搜到 0。
  - M1 會變紅；M6、M7 仍然會變紅。

**Task 3：reask、paused latch、沒回應的卡**

- 先寫 N4、N6b，必須是紅的。
- 刪 `reaskBegin`、`takeReask`、`drainReask`、`pausedLatch`、`latchEpoch`、`reaskSeen`、`reaskPending`、`MAX_REASKS_SEEN`、`adoptWaitingLater`、`unansweredRow`、`markUnanswered`、`STATUS_UNANSWERED`、`UNANSWERED_RETRY_MS`。
- 刪 `waitLoop` 的 `--return-unanswered`（D2）、`maybeAutoCompact` 1528 的那個條件、`relayNow` 1243–1245 以及常數 96–98（D1）。
- `begin` 換成新簽名。
- `session.receive` 1975 改成只吞。
- 完成條件：
  - 全綠。
  - 這一批搜到 0。
  - `controlReask` 和 `CONSUMED_REASK` 還搜得到。
  - M3、M4、M12 都會變紅。

**Task 4：`/relay off|on|status`**

- 先寫 N5、N10，必須是紅的。
- `command.run relay` 只剩三行；改 `RELAY_USAGE`；改 2014 的註冊文字；刪 §5.2 裡 `/relay self` 的測試。
- 完成條件：
  - 全綠。
  - `'relay', 'self'` 搜到 0。
  - M5 會變紅。

**Task 5：技能文件**

- 先改 embed_test.go：刪 6 筆 `want`，加反向檢查。這時 go-pkg 必須是紅的。
- 再照 §6 改 SKILL.md。
- 完成條件：`pdx test go-pkg ./cmd/pdx/plugin/` 全綠。

**Task 6：收尾**

- 檔頭註解 1–51、各處殘留的註解、events.js 1027、member.js 22（可做可不做）。
- 跑 §7 的兩份清單。
- 跑 §9 merge 前的三個 task。
- 完成條件：三個 task 全綠，孤兒清單符合。

## 11 lead 的決定（2026-12-27）

D1～D9 全部照下面的「建議」做；實作時不用再問。

- **D1**：register.js:1243–1245 的三個 case，以及 96–98 的三句文字，要不要刪？
  - 建議刪。person begin 走不到這三個拒絕（relay_begin.go 的 `case person`），而 `RELAY_PAUSED` 叫使用者打已經不存在的 `/relay on`。
  - 不刪的話，就只是三行走不到的程式。
- **D2**：register.js:1347–1348 的 `--return-unanswered` 要不要拿掉？
  - 建議拿掉。person op 會立刻核准；舊卡在第 1 期已經清掉了。
  - CLI 旗標留到第 10 期，mod 不帶它沒有影響。
- **D3**：register.js:1955 的 `onSeedTurnDone` 要不要不再讀用量？
  - 建議不讀。它只餵 `floor`，而且讀失敗時 `done` 永遠不會回報，拿掉反而少一種失敗。
  - 它會讓時序稍微提前：`done` 不再等用量讀完。
- **D4**：`selfCompacted` 的 `clearStatus`（register.js:1562、1569）和 events.js:583、597 要不要一起拿掉？
  - 建議拿掉，它恆為 false。
  - 不拿的話就改成回 `clearStatus: false`，events.js 不用動。
- **D5**：register.js:2231，壓縮回報要不要不再區分 `idle`？
  - 建議不區分，一律送 `e.trigger`。在新 daemon 上行為不變；在舊 daemon 上只影響已經關掉的 A3 通知文字。
- **D6**：relay.test.ts:4773 和 events.test.ts:3021 要刪還是改寫？
  - 建議改寫，分別保住「claim 會把半份用掉」和「compact-now 會被接力擋下」的覆蓋。
- **D7**：SKILL.md 第 3 行的描述和第 62 行的額度段。
  - 建議第 3 行改、第 62 行刪。第 34 行的 COMPACT 欄不動。
- **D8**：register.js:310–319 的 `retryHelloLater`，建議留著，只改註解。
  - 刪掉的話，一個開機時 daemon 剛好沒起來、之後一直閒置的 member，要等到它的下一個 turn 結束 daemon 才看得到它。在那之前，lead 的命令會失敗。
- **D9**：`/relay off` 只回用法說明（建議）。
  - 替代做法是加一句專用的「已移除」，但這算新常數，不符合「只刪不加」。
- **其他**：register.js:804 的 `s.role = 'member'` 留著（`teamFacts` 讀這個快取），只刪 805–806 註解的後半句。
- **已核對**（lead，2026-12-27）：
  - `claude plugin test` 沒有只跑單一檔的選項（`--help`：跑 dir 底下每個 `*.test.ts`）。開發中與 merge 前都是 `pdx test mod-hooks`。
  - daemon 的 person 分支（`internal/module/team/relay_begin.go:114-127`）排在 member、off、paused 三個拒絕之前，所以 D1 的三個 case 在任何版本的 daemon 上都走不到；`op.Mode = half` 只在 `req.Half` 或閒置原因時設（`:282-284`），person begin 兩者都不帶。
  - mod 以外沒有任何程式替 session 設 `PDX_RELAY_THRESHOLD`／`PDX_RELAY_IDLE_*`；daemon 自己讀的那幾個（`module.go:133`、`notice_usage`、`notice_idle`）是第 4、5 期的範圍。
- **未驗證**（實作第一步先確認，結果寫進 Task 1 的 commit 訊息）：
  - relay.test 的 fake 會不會對 `command.run` hook 套用時間預算；改成不 await 的 `relayCmd` 遇到卡住的 begin 時，可能被它截斷。

## 已知限制

- 「新 `pdx setup`、舊 daemon 還沒重啟、而且是第 1 期之前的 daemon」這種空窗裡，lead 收不到 member 的 70% 通知（`asksForItself`），也會繼續收到舊式的閒置通知。重啟 daemon 之後就消失。
- `compactedLater` 還接受 `'idle'`，但走不到。CLI 到第 10 期都還接受，所以不動。
