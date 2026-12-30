# Codex 對話 P2 計畫：對話模型的新欄位

- 規格：`docs/specs/2026-12-30-codex-conversation-spec.md` 的 P2 節
- 目標：`convmodel` 多出 Codex 需要的欄位，並讓標頭的用量與設定從正規化器一路送到 HTTP 與 WebSocket
- 性質：只動 daemon，欄位只加不改，沒有值就省略。Claude 的輸出逐位元組不變
- 一張 PR，每個 task 一個 commit；由 sonnet subagent 依序實作

## 預估

| | 檔數 | 新增行 |
|---|---|---|
| 正式碼（`model.go`、`item.go`、`validate.go`、`ccnorm/normalizer.go`、`entry.go`、`http.go`、`wire.go`） | 7 | 約 120 |
| 測試（新檔 3 支；`capabilities_test.go`、`cache_test.go` 各改一處） | 5 | 約 300 |
| 文件（這份計畫、規格、fixtures 的 README、`interface-language.html` 一行） | 4 | 約 230 |
| 合計 | 16 | 約 650，另刪約 20 |

超過 750 行先停下來回報，不自行拆 PR，也不刪斷言。

## 不能變的事

- 既有測試的斷言不改。`cache_test.go` 的 `fakeNorm` 多一個方法，只為了符合介面。
- 不改任何 `expected.json`、`facts.json` 與 `MANIFEST.json`；Codex 的黃金檔由 P3a 加。
- 不動 SPA。新欄位的型別由 P4a 加。
- 新欄位的時間一律是毫秒整數，和模型其他欄位相同。

## 這份計畫定下的細節

規格沒寫死、之後兩期要照著做的：

1. **`settings` 用另一個方法取得**：`Normalizer` 加 `Settings() *convmodel.Settings`，`Header()` 的簽名不動。和既有的 `HiddenQueued()` 是同一種做法，也不必改四個 `ccnorm` 測試的呼叫點。
2. **標頭比較看內容**：`Context` 與 `RateLimits` 帶指標，用 `reflect.DeepEqual` 比，不能用 `==`。`sameUsage` 刪掉。
3. **`Header` 與 `Settings` 交出去的值之後誰都不得再改**，包括指標指到的內容（`Context` 的各欄、`RateLimits` 的陣列、`ResetsAt`），寫進 `Normalizer` 的註解。`Entry` 會留著上一次的值來比較，HTTP 與 WebSocket 又在解鎖後才編碼：原地修改會比不出差異，也會 race。
   沒有值就回 nil，不回空的 `Settings`、`Context` 或長度 0 的 `RateLimits`：前兩者會編成 `{}`，後者會讓 revision 白白加 1。同樣寫進註解。
4. **`rate_limits[].kind`** 沿用 `internal/quota` 的 `Window.Kind`：`5h`、`7d`、`30d`、`other`。不另創名稱。
5. **`conversation.usage` 與 `header.usage` 內容相同**，和現在一樣；`settings` 也兩處都有。
6. **`omitted_diffs` 大於 0 時，`diffs` 一定剛好 50 筆。**
7. **規格修正**：P3b 能力表寫 `usage: rollout`，但 `usage` 是分級值，只有 `none`、`context`、`full`（`capabilities_test.go` 的 `valueSets`）。改成 `full`，因為 context 與額度都有。這張 PR 一起改規格。

## Task 1：`convmodel` 的欄位與驗證

檔案：`internal/convmodel/{model,item,validate}.go`；新測試 `internal/convmodel/agent_fields_test.go`；`capabilities_test.go` 的 `valueSets["source"]` 加 `"rollout"`，它對照的 `docs/pages/interface-language.html` §13 那一行一起加。

```go
// model.go
const MaxStepDiffs = 50 // files one step may list in Diffs

type Settings struct {
	Mode     string `json:"mode,omitempty"`
	Approval string `json:"approval,omitempty"`
	Sandbox  string `json:"sandbox,omitempty"`
}
// Conversation 加：Settings *Settings `json:"settings,omitempty"`

// item.go
type SubagentState string // SubagentRunning "running"、SubagentDone "done"、SubagentFailed "failed"、SubagentInterrupted "interrupted"
// Subagent 加：State SubagentState `json:"state,omitempty"`
// Step 加：Diffs []Diff `json:"diffs,omitempty"`；OmittedDiffs int `json:"omitted_diffs,omitempty"`
```

先寫測試：

1. `TestAgentFields_OmittedWhenEmpty`：沒有設定新欄位的 step、subagent、conversation，JSON 裡沒有 `"diffs"`、`"omitted_diffs"`、`"state"`、`"settings"`。
2. `TestAgentFields_RoundTrip`：填滿後的 JSON 含下列片段，解回來 `reflect.DeepEqual` 相同：
   - `"diffs":[{"path":"a.go","added":1,"removed":0,"exact":true},{"path":"b.go","added":0,"removed":2,"exact":true}]`
   - `"omitted_diffs":3`（另一個 step，附 50 筆 `diffs`，和驗證規則一致）
   - `"subagent":{"agent_id":"ag1","state":"interrupted"}`
   - `"settings":{"mode":"plan","approval":"on-request","sandbox":"read-only"}`
3. `TestValidate_Diffs`，表格測試。接受：2 筆；50 筆且省略 3；合計剛好 400 行、其中一筆 `truncated`；合計 400 行、最後一筆 `truncated` 且沒有 hunk。拒絕，錯誤訊息都含 `diffs`：

   | 情況 | 為什麼拒絕 |
   |---|---|
   | 只有 1 筆 | 一個檔要用 `diff` |
   | 同時有 `diff` | 兩者擇一 |
   | 51 筆 | 超過 `MaxStepDiffs` |
   | 某一筆 `path` 是空的 | 認不出是哪個檔 |
   | 兩筆 `path` 相同 | 一筆是一個檔 |
   | 各筆都沒超過、合計 401 行 | `MaxDiffLines` 是所有檔合計 |
   | 有一筆 `truncated`、合計不到 400 行 | 沒到上限不該截斷 |
   | `omitted_diffs` 是負數；是 1 但只有 49 筆；是 1 但沒有 `diffs` | 見上面第 6 點 |
4. `TestValidate_SubagentState`：四個值與空字串接受，`"paused"` 拒絕，訊息含 `subagent state`。

實作：`validate.go` 加 `validateDiffs(s *Step) error`，由 `validateStep` 呼叫。既有對單一 `diff` 的規則不動。

跑 `pdx test go-pkg ./internal/convmodel/...`。提交：`feat(convmodel): 多檔 diff、subagent 狀態與對話設定`。

## Task 2：從正規化器接到線上

檔案：`internal/convfeed/entry.go`、`internal/convmodel/ccnorm/normalizer.go`、`internal/module/conversation/{http,wire}.go`；`internal/convfeed/cache_test.go`；新測試 `internal/convfeed/header_fields_test.go`、`internal/module/conversation/provider_header_test.go`。

先寫測試。

`header_fields_test.go`，用一個內嵌 `fakeNorm`、可以指定 `usage` 與 `settings` 的替身，每次都回新配置的值：

1. `TestHeader_EachFieldMovesTheRevision`：從同一個起點，一次只改一項：`context.tokens`、`context.window`、`context.percent`、某筆額度的 `percent_used`、`resets_at`、多一筆額度、`settings` 的三個欄位、`settings` 從無到有。每一項都要讓 `Revision()` 剛好加 1，且 `HeaderChangedSince(前一版)` 為真。
2. `TestHeader_EqualValuesDoNotMoveTheRevision`：內容相同、指標不同，`Revision()` 不變。
   另外先留著更新前的 `Header()` 與 `Increment()`，更新後再看，內容仍是舊值。
3. `TestHeader_NewEpochForgetsSettings`：檔案被換掉後，新內容沒有設定時 `Header().Settings` 是 nil。

`provider_header_test.go`，在 `addFake` 的假 provider 換上自訂快取。快取要換在 `e.mod.others["fake"]` 裡（取出、改 `cache`、放回，比照 `provider_test.go` 換 `light` 的寫法），只換 `f.cache` 不會生效；WebSocket 要連 `/ws/conversations/fake/`（`provider_ws_test.go` 已有）。工廠回內嵌 `*ccnorm.Normalizer` 的替身：`Feed` 讀到 `{"type":"test-header","tokens":N,"sandbox":"…"}` 這種列就更新用量或設定，再照樣交給 `ccnorm`（它不認得這種列，會略過）：

4. `TestProviderHeader_UsageAndSettingsReachHTTP`：快照的 `header` 與 `conversation` 都有 `usage.context`、`usage.rate_limits`、`settings`。只補一列用量，`?after=` 的增量 `changes` 是空的、`header.usage.context.tokens` 是新值；再用新的游標、只補一列設定，同樣收得到。兩次的游標都要剛好前進一版：HTTP 增量就算 revision 沒動也會帶目前的 `header`，只看新值測不出漏加。
5. `TestProviderHeader_UsageAndSettingsReachTheWebSocket`：同樣兩次補列，第二次在收到第一個 frame 之後才補，各收到一個 `conversation.header` frame，帶新值，期間沒有 `conversation.changes`。
6. `TestProviderHeader_ClaudeShowsNoNewMembers`：Claude 的快照沒有 `"settings"`、`"context"`、`"rate_limits"`；另外補一列標題，讓 Claude 送出 `conversation.header` frame，整個 `header` 與寫死的 JSON 字串逐位元組相同。擷取比對沒有涵蓋這種 frame。

實作：

- `Normalizer` 加 `Settings() *convmodel.Settings`；`ccnorm` 回 nil。
- `Entry` 與 `convfeed.Header` 各加 `settings`／`Settings`；`refreshHeader` 用 `reflect.DeepEqual` 比用量與設定；`newEpoch` 清掉。
- `http.go`：刪掉 `usageJSON`，`headerJSON.Usage` 改成 `*convmodel.Usage`，加 `Settings`；`headerOf` 與 `snapshotBody` 直接放 `h.Usage`、`h.Settings`，不再逐欄抄。Claude 只填 `model`、`effort`，欄位順序與省略規則相同，位元組不變。
- `wire.go`：`conversationJSON` 加 `Settings`，放在 `Usage` 之後、`Turns` 之前，和 `convmodel.Conversation` 的順序一致。

跑 `pdx test go-pkg ./internal/convmodel/... ./internal/convfeed/ ./internal/module/conversation/`。提交：`feat(conversation): 標頭送出 context 用量、額度與 agent 設定`。

## Task 3：App 要重新釘版的說明

檔案：`testdata/conversation/v1/README.md` 的「Changes the Apps must re-pin for」；規格修正（上面第 7 點）與介面多一個 `Settings()`。

在該節**最上面**加一段「Codex conversations (P2)」，英文，與該檔一致。先講三件事：全部是新增欄位，舊版照舊能讀；Claude 的對話不會出現這些欄位；既有案例的檔案與 sha256 都沒有變，等 Codex 案例進來（P3a）才需要重新釘版，現在可以先照這段寫解碼。接著每個欄位一列，附 JSON 範例與沒有這個欄位時的顯示：

| 欄位 | 範例 | 沒有時 |
|---|---|---|
| `step.diffs`、`step.omitted_diffs` | `"diffs":[{"path":"a.go","added":1,"removed":0,"exact":true,"hunks":[…]},…],"omitted_diffs":3` | 沒有 `diffs` 就讀 `diff`；兩者都沒有就只顯示 `summary`。沒有 `omitted_diffs` 表示檔案都列出來了 |
| `step.subagent.state` | `"subagent":{"agent_id":"…","state":"running"}` | 用步驟自己的 `status`。值有 `running`、`done`、`failed`、`interrupted`，不認得的當作沒有 |
| `conversation.settings`、`header.settings` | `"settings":{"mode":"plan","approval":"on-request","sandbox":"read-only"}` | 不顯示。是 agent 自己的原始字串，三個都可能單獨缺少；不認得的值不顯示 |
| `header.usage.context`（`conversation.usage` 相同） | `"context":{"tokens":41200,"window":258400,"percent":15.9}` | 不顯示。有 `tokens` 與 `window` 而沒有 `percent` 時自己算 |
| `header.usage.rate_limits`（`conversation.usage` 相同） | `"rate_limits":[{"kind":"7d","percent_used":12.5,"resets_at":1791378000000}]` | 不顯示。`kind` 是 `5h`、`7d`、`30d`、`other`；不認得的 `kind` 當成 `other` 顯示，不要拒絕。`resets_at` 是毫秒 |
| `capabilities.source` 的 `rollout` | `"source":"rollout"` | 不適用。不認得的來源照能力表其他欄位判斷，不要拒絕整份對話 |

另寫一句：`header` 會單獨因為用量或設定改變而送出（`conversation.header` frame，或 `changes` 為空的增量），要整個換掉手上的 `header`，不是合併。

驗證：把範例補成完整的 JSON，用一支不提交的測試解進 `convmodel` 並確認欄位都讀得到；`header` 的範例解進 `conversation` 套件的 `headerJSON`，並開 `DisallowUnknownFields`，否則寫錯欄位名也會通過。提交：`docs(conversation): App 要跟著認的 Codex 欄位`。

## 驗證

| 階段 | 做法 |
|---|---|
| 每個 task | 各 task 列的 `pdx test go-pkg` |
| PR 前，已併入最新 main | `go-pkg`：`convmodel/...`、`convfeed`、`conversation`、`dialogue`、`nex`、`git`；`go-race`：`convfeed`、`conversation`；`lint`；`arch-guard` |
| Claude 輸出不變 | 沿用 P1 的擷取與基準，618 檔 `diff -r` 無差異；`git diff --stat` 沒有任何 `expected.json` 或 `MANIFEST.json` |

mutation，一次一條，前後 `git status --short` 為空：

- `refreshHeader` 只比 `model`、`effort`（改動前的樣子）→ Task 2 的 1、4、5 要紅。
- `refreshHeader` 改用指標比較 → Task 2 的 2 要紅。
- `refreshHeader` 不比 `settings` → Task 2 的 1、4、5 要紅。
- `headerOf` 或 `snapshotBody` 漏掉 `settings` → Task 2 的 4 要紅。
- `validateDiffs` 改成逐檔計算行數 → Task 1 的 3 要紅。

## Codex 審查

一輪（`task-my9dob9d-31x17i`），沒有 critical。確認 Claude 的輸出會逐位元組不變、`validateDiffs` 的規則自洽。採納的都已寫進上面各節：交出的值唯讀且沒有值回 nil、測試要驗游標前進、假快取的接法、Claude 的 header frame、`source` 的文件、README 範例的驗證方式。

## 留給後面的

- **P3a**：`cxnorm` 要自己把多檔的行數分配在 400 行內，每次交出新的用量與設定值，不原地改（要有「留著舊值再更新」的測試），並深拷貝 `Diffs`（`ccnorm` 的 `cloneStep` 不含這個欄位，Claude 不會產生）。`resets_at` 在 rollout 裡是秒，要換成毫秒。`kind` 由 `window_minutes` 換算，規則同 `quota.KindOf`；`cxnorm` 只能依賴標準庫與 `convmodel`，所以自己寫，並以測試對照 `quota.KindOf`。
- **P3a 的數值與大小**（PR 審查加入）：`percent` 只在 `window` 大於 0 時才算，非有限的數值一律當作沒有，否則整份 JSON 編碼會失敗；`settings` 的三個字串與額度筆數要有上限，它們在快照裡出現兩次，裁切回合也縮不掉。
- **P4a**：SPA 的型別與顯示。

最近 40 個 Codex 檔的結構量測（只看形狀）：額度只有 `primary` 一個視窗，都是 10080 分鐘（`7d`），`secondary` 都是空的；`collaboration_mode` 有 35 次缺少、5 次存在。所以 `settings.mode` 與任何一筆額度都要當作可能沒有。
