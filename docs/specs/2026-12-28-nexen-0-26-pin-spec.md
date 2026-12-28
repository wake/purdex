# 升到 Nexen v0.26.0，並認得「回合中插話」的事件

- 日期：2026-12-28
- 計畫：`docs/plans/2026-12-28-nexen-0-26-pin-plan.md`
- 範圍：一張 PR（N1）。`go.mod` 的 Nexen 由 v0.25.0 升到 v0.26.0，加上讓 worker 畫面在「有人對這個 worker 插話」時照常運作所需的最小改動。

## 1. 目標與不做的事

### 目標

1. Purdex 內嵌的 Nexen 升到 v0.26.0（tag `v0.26.0`）。
2. 別的呼叫端對一個 worker 插話（`send` 帶 `mode: "steer"` 或 `"steer_now"`）之後，Purdex 記的「每一輪」紀錄仍然正確：
   - 插進去的訊息不被當成獨立的一輪；
   - 之後每一輪的 `result` 仍記在自己那一輪上；
   - 主機的 worker 清單超過一頁上限、這個 worker 不在清單裡時（狀態改由事件串流推算的那條路），worker 不會在那一輪結束後還顯示成執行中。

### 不做的事

- **Purdex 自己送插話或強制送出的入口**：屬於「deck／chat 送訊不穩」那條線，行為還在等使用者確認。
- **插話結果的畫面提示**（`steer_settled` 的 `canceled`／`unconfirmed`）：這期收到就略過。等 Purdex 自己會送插話時，和入口一起做。
- **指定標題**（worker 列的名稱順序、終端機與 worker 互換時帶標題）：下一張 N2。
- **費用摘要把一輪的多個 `result` 各算一輪**（`spa/src/lib/nex/cost-summary.ts:301-302`）：既有行為，背景 subagent 早就會造成同一輪多個 `result`。不在這張修，另開 issue。

## 2. 現況

Nexen v0.26.0 的契約（Nexen repo `docs/contract/consumer-guide.md` §9.12）：

```
execution.message_accepted   {turn_id: B, text, ...}
execution.message_steered    {turn_id: B, into_turn_id: A, mode: "steer" | "steer_now"}
execution.steer_settled      {turn_id: B, into_turn_id: A, outcome: "read" | "canceled" | "unconfirmed"}
execution.terminal           {turn_id: A, ...}
```

插進去的訊息有自己的 `turn_id`，但不算跑了一輪：不會有它的 `execution.running` 與 `execution.terminal`。`message_accepted` 先提交，`message_steered` 是之後另一個 transaction（Nexen v0.26.0 `store/turn_steer.go:59-91` 的 `SteerTurn`：把那一筆 pending 的 turn 改成 `steered`、寫一列 `turn_steer`、發事件），兩者之間可能夾著別的事件。

Purdex 現在的程式【讀程式】：

- `spa/src/lib/nex/event-reducer.ts:646-653`：`execution.message_accepted` 一律呼叫 `markTurnStart`，在 `turnStarts`／`turnMeta`／`turnEnds` 三個對齊的陣列各加一筆，`outcome` 是 `null`。
- `:716-719`：`execution.message_steered`、`execution.steer_settled` 落到 `default`，只設 `summaryStale`。
- B 那一筆沒有自己的結束事件。`findEndTarget`（`:436-455`）對 `result` 取「最舊的未封口那一筆」：A 封口之後那就是 B，所以下一輪 C 的 `result` 會記到 B 上（B 變成 soft、結果 ok），再下一輪也一樣（B 永遠不會被封口）。C 自己那一筆仍由帶 `turn_id` 的 `execution.terminal` 封口，結果與結束時間是對的，少掉的是 `result` 帶的 `duration_ms`（退回用開始到結束的時間差）。
- 誰讀這三個陣列【讀程式，`rg -n 'turnStarts|turnMeta|turnEnds' spa/src --glob '!*.test.*'`】：reducer 之外只有 `spa/src/hooks/useWorkerAgentProjection.ts`。
  - `:165-167`（`hasOpenTurn`、`lastEndedOutcome`、`hasTurn`）與 `:263`（`stateStamp`）只在「清單被截斷而且沒有這個 worker 的列」的後備路徑（`:157-176`）才用到；清單有這一列時，狀態由 `row.state` 決定（`:136-155`）。
  - `:188` `lastTurnMessages`（最後一則 agent 文字、失敗原因）在串流開著時都會用到，取最後一筆的起點。
  - `groupTurns`（`turns.ts:53`）沒有正式碼呼叫端；`cost-summary.ts`、`sent-history.ts` 只讀 `messages`。
- 所以今天看得到的錯只有一處：走後備路徑的 worker，從 B 被接受起 `hasOpenTurn` 一直是 true，A 結束後仍顯示成執行中，直到下一輪的 `result` 把 B 記成 ok（沒有下一輪就一直是）。清單有這一列的一般情況不受影響。
- daemon：`internal/module/nex/projector_bus_test.go:58-76` 的 `TestProjector_EveryNexenEventKindIsClassified` 要求 `execution.EventKinds` 的每個 kind 都被分類。升 pin 之後兩個新 kind 會讓它變紅，必須決定它們會不會改到列表的一列。
- capabilities 由 daemon 原樣轉送（`/api/nex/v1/capabilities`，`build_config_test.go:108`）。Purdex 沒有用到被移除的 `sandbox.PeerInboundArgs()`。

同一輪有兩個以上的 `result`：reducer 把 `result` 當成「軟」結束，真正封口看 `execution.terminal`（`stampTurnEnd`，`:485-520`）；worker 是否執行中另外看 summary 的 `state`（`worker-agent-status.ts:86`）。背景 subagent 已經會造成這種情況，這張不改這一段，只加一條測試確認插話後的第二個 `result` 不會記到別的輪上。

## 3. 行為（既有 → 新）

| 情況 | 既有 | 新 |
|---|---|---|
| A 正在跑，B 被插進 A | B 另成一筆、沒有自己的結束；走後備路徑的 worker 在 A 結束後仍顯示執行中 | B 不成一筆，泡泡留在 `messages` 的到達位置；A 結束後回到閒置 |
| 上面之後再送一則一般訊息 C | C 的 `result` 記到 B 上（C 少了 `result` 帶的耗時），之後每一輪都一樣 | C 的 `result` 與結束都記在 C 上 |
| A 正在跑、C 已排隊，B 再被插進 A | 同第一列 | B 不成一筆；A、C 兩筆不受影響。B 的泡泡排在 C 的泡泡之後，落在 C 那一筆的範圍裡，和 A 在 C 排隊之後才吐出的輸出一樣（排隊送訊的既有形狀，這張不改） |
| B 被接受之後、被插進去之前，又接受了一則 D（兩個 transaction 之間夾了別的） | 同第一列 | 拿掉的是中間的 B；A、D 兩筆不受影響 |
| `message_steered` 指的 `turn_id` 找不到（重播的窗口從它之後開始） | 無 | 不動任何東西 |
| `steer_settled` | 只設 `summaryStale` | 不變（仍只設 `summaryStale`） |
| 插話沒插進去（Nexen 回 `queued`／`delivered`） | 一般的排隊訊息 | 不變：沒有 `message_steered`，走原本的路 |
| daemon 重啟時還沒交出去的插話 | Nexen 對 B 發 `turn_stalled` | 不變：B 還是一筆未結束的輪，照既有的 `turn_stalled` 處理 |

## 4. 做法

### 4.1 daemon

- `go.mod`／`go.sum`：`lab.protype.tw/wake/nexen v0.26.0`。
- `internal/module/nex/projector_bus.go` 與它的測試：把 `execution.message_steered`、`execution.steer_settled` 分類。預設放進 `notRowChanges`，理由各一句：
  - `message_steered`（`store/turn_steer.go:59-91`）：只改 B 那一筆 turn 的 `state`／`ended_at`／帳號欄位，加一列 `turn_steer`；列表列的 `turn_count` 是 `COUNT(*)`、不看 turn 的狀態（`store/execution.go:245`），「有沒有正在跑的 turn」看的是 `state = 'running'`（`:247`），B 是 pending → steered，兩者都不變；
  - `steer_settled`（`store/turn_steer.go:123-142`）：只改 `turn_steer` 的 `outcome`／`settled_at`。
  實作時要對照 `executionColumns` 的每一欄與每一個相關子查詢再確認一次（不是只看 `executions` 表），結論與 file:line 寫進 PR 說明；任一個確實會改到列表列顯示的欄位，就改放 `triggerKinds`。
- 加一條經過真模組的測試：`GET /api/nex/v1/capabilities` 的 `send.steer` 含 `readonly`、`standard`、`trusted`。它同時證明跑起來的確實是 v0.26.0。

### 4.2 SPA

- `spa/src/lib/nex/event-reducer.ts`：新增 `execution.message_steered` 的處理。找出 `turnEnds` 裡 `turnId` 等於事件 `turn_id` 的那一筆（照 id 找，不是取最後一筆），從三個陣列各拿掉同一個位置。`messages` 不動。找不到就不動。其餘（`summaryStale`）照 `default`。
- `spa/src/lib/nex/types.ts`：`SendResponse.delivery` 加 `'steered'`，加選填的 `into_turn_id`、`steer_outcome`；capabilities 的 `send` 加選填的 `steer`、`steer_now`（字串陣列）。只有型別，沒有新的讀取端。

### 4.3 為什麼是「拿掉那一筆」而不是加一種新狀態

那三個陣列的每一筆代表「跑了一輪」。契約明講插話不算跑了一輪，所以最貼近事實的表示就是沒有那一筆。訊息本身留在 `messages` 的到達位置，由它前面最近的那一筆的範圍涵蓋：通常是 A；C 已排隊時是 C，和 A 的後續輸出落在 C 的範圍是同一個既有形狀。加新狀態則要讓 `hasOpenTurn`、`findEndTarget`、`lastEndedOutcome`、`lastTurnMessages` 每一個都認得它。

## 5. 升上去會看到的（Nexen 這版的四點）與已做的檢查

| Nexen 的變動 | 檢查（2026-12-28，唯讀） |
|---|---|
| 允許清單每一輪啟動前重查 | 兩台的 `repo_roots` 都是整個 Workspace。mlab 現有的閒置 worker 目錄都在範圍內，其中 8 個的目錄已不存在（測試留下的），本來就起不來；air26 沒有閒置 worker |
| 拿檔案當 `cwd` 建立時就 `rejected` | Purdex 建立 worker 時給的是目錄 |
| `confined` 要 claude CLI 2.1.267 以上 | 兩台都是 2.1.358 |
| `confined` 續接會照新的 `CLAUDE.md` | 行為修正，不需要 Purdex 配合 |

資料庫版本不變（v6，多一張表自動建）。原生收訊預設仍關、自動記憶預設仍共用。

## 6. 怎麼測

- reducer（`spa/src/lib/nex/event-reducer.test.ts`）：
  1. A 執行中，B 的 `message_accepted` 後接 `message_steered`：三個陣列回到只有 A；B 的泡泡在 `messages` 裡；A 的 `terminal` 之後 `hasOpenTurn` 是 false。
  2. 接著一般訊息 C（accepted → running → result → terminal）：C 的 `result` 帶的 `duration_ms` 記在 C 上，A 的紀錄不變。
  3. A 執行中、C 已排隊，B 被插進 A：陣列是 A、C；`groupTurns(messages, turnStarts)` 把 B 的泡泡分在 C 的範圍（釘住 §3 第三列的形狀）；之後 A 與 C 各自的結束都記在自己身上。
  4. A 執行中，B 被接受、D 被接受、然後才是 B 的 `message_steered`：陣列是 A、D（拿掉的是中間那一筆）。
  5. `message_steered` 的 `turn_id` 找不到：三個陣列與 `messages` 都不變。
  6. 插話後同一輪出現第二個 `result`，再來才是 A 的 `terminal`：只有 A 一筆，結果是 ok，結束後 `hasOpenTurn` 是 false。
  7. `steer_settled`：三個陣列不變。
- 投影（`spa/src/hooks/useWorkerAgentProjection.test.ts`）：**走後備路徑**（用檔內既有的 `listWithoutRow(true)`：清單被截斷、沒有這個 worker 的列），上面第 1 條的事件序列、summary 的 `state` 是 `idle`，投影出來的狀態不是 `running`。清單有這一列時由 `row.state` 決定，那條路既有的測試不動。
- daemon：`TestProjector_EveryNexenEventKindIsClassified` 在升 pin 後先紅、分類後綠；capabilities 那條新測試。
- 真機：隨 822 出版後，用 haiku 短回合對一個 worker 插話一次（經 daemon 的 `/api/nex/v1/…`），開著它的 worker 分頁，確認插話的訊息出現、結束後狀態回到閒置。

## 7. 風險

1. **v0.26.0 的其他行為變動**：見 §5，已逐項檢查。
2. **事件順序**：`message_accepted` 與 `message_steered` 是兩個 transaction，中間可能夾別的 `message_accepted`。照 `turn_id` 找，所以拿掉的可能是中間那一筆，後面各筆在陣列裡的位置前移一格；§6 第 3、4 條各測一種形狀。
3. **Purdex 之後自己送插話時**，`pendingLocal`／`sendLocked` 的互動要重新看一次。這張沒有送出端，不會走到。
