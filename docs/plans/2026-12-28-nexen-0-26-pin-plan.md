# 升到 Nexen v0.26.0，並認得「回合中插話」的事件：實作計畫

- 日期：2026-12-28
- 規格：`docs/specs/2026-12-28-nexen-0-26-pin-spec.md`（以下 §x 指規格的章節）
- 一張 PR（N1），估計 ~260 行／9 檔。每個 task 先寫測試、看它紅、再實作讓它綠，各自一個 commit。

## 測試分層（brief 要附上）

| 層 | 跑什麼 | 指令 |
|---|---|---|
| 開發中（TDD） | 只跑改到的測試檔或套件 | SPA：`pdx test spa-file src/<路徑>.test.ts`（cwd 是 `spa/`）；Go：`pdx test go-pkg ./internal/module/nex/` |
| PR merge 前，Go | 每個 import Nexen 的套件（升 pin 會影響全部），加 lint | `pdx test go-pkg ./cmd/pdx/ ./internal/config/ ./internal/convmodel/ccnorm/ ./internal/module/nex/ ./internal/quota/ ./internal/wwd/worker/jobexec/`＋`pdx test lint` |
| PR merge 前，SPA | 受影響的測試，加型別檢查與 eslint | `pdx test spa-related src/lib/nex/event-reducer.ts src/lib/nex/types.ts`（逾時就改跑 `pdx test spa-full`）＋`pdx test tsc-force`＋`pdx test --adhoc -- pnpm --dir spa run lint` |
| 發版 | 全套 | lead 負責，PR 不跑 |

- 不跑 `go test ./...`、不跑完整 vitest。`-race` 不跑：Purdex 這邊沒有改到鎖或 goroutine，Nexen 自己的 race 測試在它出版時跑過。
- 被 wwd 排隊就照提示等，不要自己加 `&`、不要繞過。同一種 task 一次只排一個。
- 只能 kill 自己起的 pid，禁止 `pkill -f`／`killall`。不在 mlab 起 vite dev server。
- mutation 一次只做一條，前後的 `git status` 都必須是空的，做完一定還原。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 認得新的事件 kind | `spa/src/lib/nex/event-reducer.ts:630-720` 的 per-kind `switch` | extend：加一個 `case` | 所有 lifecycle kind 都在這裡分流 | `:646` `execution.message_accepted`、`:716` `default` |
| 從三個對齊的陣列拿掉一筆 | `event-reducer.ts:310-318` `markTurnStart`（唯一寫入這三個陣列開頭的地方） | new：緊鄰它加一個小函式 `dropTurn(s, i)` | 目前只有「加一筆」與「改一筆」（`stampTurnEnd`），沒有「拿掉一筆」 | `rg -n 'turnStarts\|turnMeta\|turnEnds' spa/src --glob '!*.test.*'`：reducer 之外的讀取端只有 `useWorkerAgentProjection.ts:165-167`、`:188`、`:263`，用的是 `.at(-1)`／`.length`／`.some`，不拿索引當 key、不快取長度；`turns.ts:53` `groupTurns` 每次重算、沒有正式碼呼叫端；`cost-summary.ts`、`sent-history.ts` 只讀 `messages` |
| 事件 kind 的常數寫法 | `event-reducer.ts:227` `PEER_MESSAGE_KIND` | reuse：同樣在檔內宣告常數 | 既有做法 | 同檔 |
| daemon 的事件分類 | `internal/module/nex/projector_bus.go:50-66` `triggerKinds`、`projector_bus_test.go:42` `notRowChanges` | extend | 既有的測試強迫每個新 kind 表態 | `projector_bus_test.go:58-76` |
| 經過真模組讀 capabilities 的測試 | `internal/module/nex/build_config_test.go:108` 起的寫法 | reuse：照抄同一個 harness | 同一條路 | 同檔 `:209`、`:245` |
| send 回應與 capabilities 的型別 | `spa/src/lib/nex/types.ts:241`、`:373-376` | extend | 只加欄位 | 同檔 |
| 找「是不是有未結束的輪」 | `event-reducer.ts:183-185` `hasOpenTurn` | reuse：不改 | 拿掉那一筆之後它自然正確（§4.3） | 同檔 |

## T1 升 pin 與事件分類（Go）

- **先看到紅**：`go get lab.protype.tw/wake/nexen@v0.26.0` 更新 `go.mod`／`go.sum` 之後，直接跑 `pdx test go-pkg ./internal/module/nex/`，`TestProjector_EveryNexenEventKindIsClassified` 會因為兩個新 kind 變紅。這就是這個 task 的紅燈，記下 job id。
- **實作**：
  - `internal/module/nex/projector_bus_test.go:42`：`notRowChanges` 加 `execution.message_steered`、`execution.steer_settled`，各附一句理由（§4.1）。動手前讀 Nexen v0.26.0 的寫入點確認（module cache 在 `$(go env GOMODCACHE)/lab.protype.tw/wake/nexen@v0.26.0/`）：`store/turn_steer.go` 的 `SteerTurn`（`:59-91`）與 `settleSteers`（`:123-142`）各寫了哪些表的哪些欄位，再對照 `store/execution.go` 的 `executionColumns`（`:240` 起）每一欄與每一個相關子查詢，看列表列有沒有哪一欄會跟著變。規格 §4.1 已有初步結論（都不會），要的是逐欄確認。任一個會改到，就改放 `projector_bus.go` 的 `triggerKinds`。回報附 file:line。
  - `projector_bus.go` 上方 `triggerKinds` 的註解若需要，補一句「插話的兩個 kind 為什麼不在這裡」。
- **新測試**（先寫）：`internal/module/nex/build_config_test.go`（或同目錄最貼近的測試檔）加一條：經真模組 `GET /api/nex/v1/capabilities`，`send.steer` 與 `send.steer_now` 都包含 `readonly`、`standard`、`trusted`。這條在升 pin 前是紅的（欄位不存在）；順序上可以先寫它、看到紅，再做 `go get`。
- 編譯或既有測試因 v0.26.0 的 API 變動而壞掉的地方，照 Nexen `CHANGELOG.md` 的 [0.26.0] 修，並在回報裡逐項列出。預期沒有（Purdex 沒用到被移除的 `sandbox.PeerInboundArgs()`）。
- commit：`chore(nex): pin Nexen v0.26.0; the two steer event kinds are classified`。

## T2 reducer 認得 `execution.message_steered`（SPA）

- **先寫測試**：`spa/src/lib/nex/event-reducer.test.ts` 加規格 §6 reducer 的七條，用檔內既有的事件產生方式（找 `message_accepted` 的既有測試照抄）。第 1、2、3、4、6 條在實作前是紅的；第 5、7 條在實作前就是綠的（它們釘住「不要多做」），照實記錄。
- **實作**：`spa/src/lib/nex/event-reducer.ts`：
  - 檔內宣告 `const MESSAGE_STEERED_KIND = 'execution.message_steered'`；
  - 緊鄰 `markTurnStart` 加 `dropTurn(s, i)`：回傳三個陣列各去掉位置 `i` 的新狀態；
  - per-kind `switch` 加 `case MESSAGE_STEERED_KIND`：`const id = str(p, 'turn_id')`；`const i = id ? next.turnEnds.findIndex((e) => e.turnId === id) : -1`；`i >= 0` 就 `dropTurn`；最後照 `default` 設 `summaryStale: true`。
  - `execution.steer_settled` 不加 `case`（照 `default`）。
  - 要確認 `applyTurnRules`（`:548-562`）對這個 kind 不做事：它不是 `TURN_ENDING_KINDS`，也不在設 `turnLive` 的那一行。
- commit：`fix(spa): a message steered into a running turn is not a turn of its own`。

## T3 投影與型別（SPA）

- **先寫測試**：`spa/src/hooks/useWorkerAgentProjection.test.ts` 加規格 §6 投影那一條，**一定要走後備路徑**：用檔內既有的 `listWithoutRow(true)`（清單被截斷、沒有這個 worker 的列）加上有 summary 的 live 狀態（事件序列：A 的 accepted／running、B 的 accepted／steered／settled、A 的 terminal；summary 的 `state` 是 `idle`）。清單有這一列時狀態由 `row.state` 決定，測不到這個修正。在 T2 之前的程式上它是紅的：如果 T2 已經 commit，就用改壞法第 1 條證明它會紅。
- **實作**：`spa/src/lib/nex/types.ts`：`SendResponse` 的 `delivery` 加 `'steered'`，加 `into_turn_id?: string`、`steer_outcome?: string`；capabilities `send` 加 `steer?: string[]`、`steer_now?: string[]`。`event-reducer.ts:95`、`:98` 兩處 `'delivered' | 'queued'` 是這個 pane 自己送出的樂觀狀態，Purdex 還不會送插話，**不改**。
- commit：`feat(spa): the send response and capabilities types know about steer`（測試併在這個 commit）。

## PR 層

見最上面的表。Go 與 SPA 各跑一次，都在最後的 head 上。

## 改壞法

1. `case MESSAGE_STEERED_KIND` 不呼叫 `dropTurn`：§6 第 1、2、3、4、6 條與投影那一條紅。
2. `dropTurn` 的位置改用「最後一筆」而不是照 `turn_id` 找：§6 第 4 條紅。
3. `notRowChanges` 拿掉其中一個 kind：`TestProjector_EveryNexenEventKindIsClassified` 紅。
4. capabilities 測試：把斷言的 profile 改成不存在的值應該紅（確認測試真的讀到回應），做完還原。

這張沒有「決定對誰送訊號、刪哪些檔」的條件。改壞法一次一條、用 `git checkout --` 還原，不寫批次腳本。

## 完成條件

- 最後的 head 上 PR 層全綠，job id 齊全。
- `git diff --stat origin/main...HEAD` ≤ 20 檔、≤ 800 行。
- 回報裡列出：Nexen 寫入點的 file:line 與分類結論、因 v0.26.0 而改的既有程式（若有）、每條改壞法紅的是哪一條測試。
