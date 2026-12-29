# Codex 對話 P1 計畫：provider 查表

- 規格：`docs/specs/2026-12-30-codex-conversation-spec.md` 的 P1 節
- 性質：只動 daemon，Claude 的行為與輸出不變
- 分兩張 PR，各自做位元組比對與 R1、R2；P1a 合併後，P1b 併入 main 再開：
  - **P1a**：Task 1、2（共用型別、`Normalizer` 介面與工廠），約 8 個程式檔、200 行
  - **P1b**：Task 3（`conversation` 查表、其他 provider 的唯讀隔離），約 10 個程式檔

## 不能變的事

- 既有測試的斷言不改。只為了編譯跟著改的呼叫點：`refresh` 多一個參數（`ws_test.go`、`ws_stages_test.go` 共四處）；`Stats` 不在介面裡，`entry_test.go`、`fingerprint_test.go` 各一處先轉回 `*ccnorm.Normalizer`。
- 檢查順序不變：provider → session id → 查詢參數 → 快取 → 找檔。被拒絕的請求不碰快取也不找檔。
- 測試會在建立模組後換掉 `m.cache`、改 `m.resolver` 的欄位，所以 Claude 那一筆在每次查表時才讀這兩個欄位，不在建構時存下來。

## Task 0：留下改動前的輸出（已完成）

基準與測試原始碼在 `~/.local/share/purdex-lead/codex-normalizer/`（`capture-before/` 618 個檔、`zz_capture_test.go.txt`）。擷取兩次相同；把 `http.go` 的一個 `claude` 改錯，有 252 個檔不同。有效與過期的 `after` 都取自同一次執行的游標，`around` 取自各案例真的存在的 item，搜尋用固定時鐘。

沒涵蓋、靠既有測試守的：有 mod 時的能力表、execution backend、背景工作、predecessor、stages、`subagents` 成功讀取、WebSocket 的 `after=` 續傳與 `header`／`reset`／`capabilities`／`approval` frame。

在改任何程式之前，於基準 commit 寫一支暫時的測試（不提交），對 `testdata/conversation/v1/cc-transcript/*/input.jsonl` 每個案例取：

- HTTP：快照、`before=`、`around=`、`after=`（有效與過期各一）、`prompts`、`search`
- WebSocket：第一個快照 frame、補上一列之後的增量 frame
- `live` 為真與假各一次

把 epoch 換成固定字串，寫到 scratchpad 的 `before/`。P1a 與 P1b 完成後各在新的程式上再跑一次寫到 `after/`，`diff -r` 必須沒有差異，結論寫進各自的 PR 說明。

不提交的理由：逐位元組的快照會讓之後每次合理的模型改動都要重產，而既有的黃金檔與 HTTP 測試已經長期守著內容。

# P1a

## Task 1：`convmodel` 收下共用型別

- 新檔 `internal/convmodel/feed.go`：`Change`、`Queued`、`ErrGap`，連同原註解搬過去。
- `ccnorm/normalizer.go`、`ccnorm/queue.go`：改成 `type Change = convmodel.Change`、`type Queued = convmodel.Queued`、`var ErrGap = convmodel.ErrGap`。`QueuedUser` 等常數與 `ItemID` 留在 `ccnorm`。
- 測試：既有的 `ccnorm` 與 `convmodel` 測試全過，`TestImportBoundary` 不改。

## Task 2：`convfeed` 接受不同的正規化器

先寫測試（`cache_test.go`）：

1. `CacheOptions.New` 給一個假的正規化器，`Acquire` 後 `Refresh` 一份檔，確認列餵進了假的那個，並收到正確的 session id。
2. 檔案被換掉而重新開始時，工廠再被呼叫一次。
3. 假的正規化器回 `convmodel.ErrGap` 時，從頭重讀一次。
4. 假的正規化器更新既有 item 並回報 `Change`，增量裡看得到那個 item。

再實作：

- `entry.go`：定義 `Normalizer` 介面；`norm` 欄位改成介面；`Entry` 存工廠，`newEpoch` 用它建立。`NewEntry(sessionID)` 保留並固定用 `ccnorm`；新增未匯出的 `newEntry(sessionID, newNorm)`。
- `cache.go`：`CacheOptions.New func(sessionID string) Normalizer`，零值是 `ccnorm`；`Acquire` 用 `newEntry`。
- `var _ Normalizer = (*ccnorm.Normalizer)(nil)`。

# P1b

## Task 3：`conversation` 查表

先寫測試（新檔 `provider_test.go`）。註冊一個假的第二個 provider，自己的快取、找檔與能力表：

1. 同一個 session id 向兩家各取快照，內容各自正確，`key.provider` 與 `provider` 各自正確。
2. 一家的快取滿了且全部使用中，另一家照常回應。
3. 假 provider 的能力表原樣出現在 HTTP 與 WebSocket 快照；對話是活的、又沒有 mod 時，也沒有 `send`。更新 frame 只在 `send`、`interrupt`、`answer_question`、`send_now` 改變時送出，所以測試讓假 provider 改 `send` 來證明走的是它自己的能力表。
4. 假 provider 的 `submit`、`interrupt`、`subagents` 回 404 `provider_unsupported`。
5. 沒註冊的 provider 在每一條路由都回 404 `provider_unsupported`，即使 session id 不合法；沒有找檔，快取是空的。
6. `LastTurns`、`TurnsFrom` 對沒註冊的 provider 回 `ErrUnsupportedProvider`，對假 provider 讀得到回合。
7. `Start` 之後每家的快取都會被清理，`Stop` 等全部結束才返回；`Stop` 之後重新 `Start`，兩家仍都會被清理。清理間隔加進既有的測試調整值，以 `Cache.Len` 觀察，不呼叫 `Acquire`（它自己會清理）。
8. **唯讀隔離**：同一個 session id，Claude 這邊放好 stage、送件紀錄、predecessor、mod 中斷、背景工作、待核准與執行體；假 provider 的 HTTP 快照、增量與 WebSocket 都看不到任何一項，Claude 的 stage 也不因假 provider 的讀取而前進。
9. 只開著假 provider 的 WebSocket 時，`HoldResponder` 沒有被呼叫。
10. WebSocket 持有來源、超過重新找檔的期限後，再次呼叫的是假 provider 自己的 `resolve`；燈號也來自它自己的 `light`。

再實作：

- 新檔 `provider.go`：規格的 `provider` 型別與 `m.provider(name)`。`"claude"` 由 `m.cache`、`m.resolver.Resolve`、`m.capabilitiesFor`、`m.light` 組成；其他名稱查 `m.others map[string]provider`，P1 沒有任何一筆。
- `http.go`：`handleSnapshot` 查表；`snapshotBody` 多收 provider 名稱，取代兩處寫死的字串；`refresh`、`refreshPath`、`refreshOnce` 多收 provider。
- `ws.go`：`handleWS` 查表；`wsConn` 持有 provider；定期重新找檔、兩處能力表與快照都用它。
- `http.go`、`ws.go`：`readOnly` 時略過規格列出的狀態。判斷集中在取得這些狀態的地方，不散在輸出端。
- `prompts.go`、`search.go`、`turns.go`：查表。
- `typed_recall.go`：固定用 `claude` 那一筆。
- `module.go`：`Start` 為每個快取各跑一個清理迴圈，全部結束才算停止。迴圈都在現有那一個 goroutine 之內等待，`generation` 與 `running` 的語意不變。
- `submit.go` 的 `capsForEntry` 改收 provider；`sendTarget` 的 `claude` 判斷與 `subagent.go` 都不改。

# 驗證與提交

## 驗證

| 階段 | 指令 |
|---|---|
| 每個 task | `pdx test go-pkg` 跑該 task 改到的套件 |
| PR 前，已併入最新 main | `go-pkg`：`convmodel/...`、`convfeed`、`conversation`、`dialogue`、`nex`、`git`；`go-race`：`convfeed`、`conversation`；`lint`；`arch-guard` |
| 位元組比對 | Task 0 的 `before/` 與 `after/` |

mutation，一次一條，前後 `git status --short` 為空。P1a：

- 快取建立 `Entry` 時忽略 `New` → Task 2 的測試要紅。
- `newEpoch` 沿用舊的正規化器 → Task 2 的測試 2、3 要紅。
- `ErrGap` 不重讀 → Task 2 的測試 3 要紅。
- `bump` 不記錄 item 的改動 → Task 2 的測試 4 要紅。

P1b：

- 兩家共用同一個快取 → 測試 1 或 2 要紅。
- WebSocket 的能力表改回 `m.capabilitiesFor` → 測試 3 要紅。
- WebSocket 重新找檔改回 `m.resolver`，或燈號改回 `m.light` → 測試 10 要紅。
- 逐一拿掉每個 `readOnly` 判斷 → 測試 8 或 9 要紅。
- 清理迴圈只跑 Claude 那一個 → 測試 7 要紅。

## 提交

Task 1、2、3 各一個 commit。Task 0 的暫時測試不提交。
