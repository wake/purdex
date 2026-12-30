# Codex 對話 P3a 計畫：Codex 正規化器與黃金檔

- 規格：`docs/specs/2026-12-30-codex-conversation-spec.md` 的 P3a 節
- 目標：新套件 `internal/convmodel/cxnorm`，把 Codex 的 rollout 檔變成 `convmodel.Conversation`，並附黃金檔
- 性質：沒有人呼叫它（註冊在 P3b），所以上線後行為不變。Claude 的輸出逐位元組不變
- 一個 task 一個 commit；由 sonnet subagent 依序實作

## layla 的裁定（2026-12-30）

三件事都同意，其餘各點與兩個影響畫面的選擇（第 2、10 點）也同意。附帶的條件：

- **A**：沒有任何新邏輯或順手修改；PR 說明附改名表與逐宣告比對的結果；`ccnorm` 的測試只改函式名（審查後補：有兩支測試直接用常數 `maxSummaryRunes`，常數名也得跟著改）。layla 會自己重跑比對再放行。
- **B、C 的拆點**：估計超過 800 行就直接拆，不必再問。B 拆成 B1｜B2＋B3，C 拆成 C1｜C2＋C3。
- **D**：測試資料不計入 20 檔上限。PR 層多跑 `spa-related`、`tsc-force`、eslint。
- **`TestRollouts_Local`**：條件寫在 D3。

以下三節是當時的提案與理由。

### 1. 拆成四張 PR

一張放不下（上限 800 行、20 檔）。前一張合併後才開下一張。

| PR | 內容 | 正式碼 | 測試 | 檔數 |
|---|---|---|---|---|
| A | 純搬移：`ccnorm` 的截斷與深拷貝函式移到 `convmodel` 並匯出 | 搬約 450 | 0 | 約 15 |
| B | `cxnorm` 骨架：讀列、回合、用量、設定、文字類項目 | 約 400 | 約 350 | 約 8 |
| C | `cxnorm` 步驟：指令、改檔、MCP、搜尋、圖片、subagent | 約 380 | 約 380 | 約 8 |
| D | 黃金檔、兩個來源共用 MANIFEST、README | 約 20 | 約 250 | 手寫約 8，另有測試資料約 32 |

- A 的 diff 會超過 800 行（搬走與搬入各約 450），但沒有新邏輯。照規矩不派 codex，以逐宣告比對與 618 檔擷取零差異證明。匯出要改名（`capText` → `CapText`），所以不是純位元組相同：先對舊碼套同一份改名表，再逐宣告比對。
- D 的測試資料約 32 個小檔（8 案 × 4 檔），`expected.json` 是產生的。測試資料不計入 20 檔上限（已同意）。
- 不搬的話，`cxnorm` 要抄約 400 行截斷與拷貝程式，兩份之後會各自走樣。

### 2. 不做洗資料器（規格已改）

| | |
|---|---|
| 規格原文 | 「洗資料器比照 `ccnorm/scrub`，由 `cxnorm.ReadFields` 決定保留哪些欄位。……所有自由文字都換成合成文字」 |
| 新文 | 「黃金檔一律依量測到的形狀手寫合成，不從真的對話檔產生。另有一支只在本機、給了目錄才跑的測試，拿真的 rollout 檔驗證正規化器，只輸出筆數」 |

理由：自由文字全部換掉之後，洗過的檔和手寫的檔只差在列的順序與組合，而那些已經量測過（433 檔）。洗資料器本身連測試約 450 行，還多一條真實內容進 repo 的路。真檔驗證改由本機測試做，涵蓋的是全部 433 檔，不是挑出來的幾份；TUI 取樣後也直接用它核對。

### 3. 改 SPA 的一支測試

`spa/src/lib/conversations/turn-row.test.ts` 要求 MANIFEST 的案例和 iOS 產生的 `turn-rows.json` 完全相同，加入 Codex 案例就會紅。D 把它改成只比 `source` 是 `cc-transcript` 的案例，斷言的內容不變。不動 SPA 的正式碼。**iOS 若有同樣的比對，釘新版時也要照改**，寫進 README。

## 量測補充

433 檔，只看形狀：

- `task_*` 的 `started_at`／`completed_at` 是 10 位數的**秒**，與 `duration_ms` 相符（428／428）。item 的 `*_at_ms` 是 13 位數的毫秒。
- `token_count` 有 55 筆重複送同一份累計值，加總 `last_token_usage` 會多算。相鄰兩筆的 `total_token_usage` 相減，其餘 3694 筆都等於 `last`；每個檔的第一筆 `total` 等於 `last`（subagent 檔也是）；沒有累計變小的。
- `CommandExecution.duration` 有 231 筆和 item 的起訖時間差超過 50 ms，兩者是不同的東西。
- 額度的 `limit_id` 每檔只有一種。
- 最大的檔 5.4 MB，用 `encoding/json` 解碼即可，不必搬 `ccnorm` 的快速切割。

## 規格沒寫死、這裡定下的

1. **回合的起訖時間**用該列的 `timestamp`（毫秒），不用 `task_*` 的秒。只有 `resets_at` 要秒換毫秒。
2. **回合沒有結束列**：後面又開了新回合，或 session 已經不在，都算 `interrupted`。Codex 結束回合一定寫 `task_complete` 或 `turn_aborted`，沒有就是行程中途停掉。這點和 Claude 不同（Claude 關閉時算 `done`），寫進 README。session 恢復時最後一個回合回到 `running`。遲到的結束列照樣更新原本那個回合。

   回合的 `outcome` 與 `ended_at` 一律由狀態推導，不分散在各列改：

   | 狀態 | 結果 |
   |---|---|
   | 有結束列 | 照結束列；重複的結束列以後到的為準 |
   | 沒有結束列，是最後一個回合，而且 session 還在 | `running`，沒有 `ended_at` |
   | 沒有結束列的其他情形 | `interrupted`，`ended_at` 是這個回合最後一列的時間 |

   - `ended_at` 早於 `started_at` 時取 `started_at`。
   - `task_*` 沒有 `turn_id`：略過並計數。項目沒有 `turn_id`：歸到最後一個回合，沒有回合就略過並計數。
   - 同一個 `turn_id` 再次 `task_started`（包括回合已由項目先補建）：不開新回合，只把 `started_at` 往前調，不往後。
3. **回合的輸出 token** 用累計差：第一筆或累計變小時加 `last`，否則加差額；記在目前最後一個回合。
4. **額度**：兩個視窗都空的那一筆不清掉上一次的值。`info` 是 null 時同樣保留上一次的 context。
5. **`cost_usd` 與 `at` 不填**，在 `cxnorm` 註明：rollout 沒有費用；`at` 每筆都變，會讓標頭一直重送。
6. **`capabilities` 不填**。能力表由 P3b 的 provider 提供，黃金檔因此沒有這個欄位，P3b 也不必再改黃金檔。README 註明。
7. **字串上限**：`model`、`effort`、`settings` 三個字串與錯誤的 `kind` 各 256 bytes；錯誤訊息 4 KB。額度最多就是 `primary`、`secondary` 兩筆。
8. **列舉值帶資料時**（`approval_policy: {"granular": …}`、`codex_error_info: {"http_connection_failed": …}`）取它的鍵名。
9. **`denied` 的 `denial`** 填 `declined`，照 Codex 的字。不填 `user-rejected`：原始碼註明有些不是使用者拒絕的也標成 `declined`。SPA 對不認得的值一律顯示「已拒絕」。
10. **subagent 一個動作一步，狀態跟著 agent 走**。同一個 agent 的動作常跨回合，合成一步會讓後面回合看不到它：

    | `kind` | 做什麼 |
    |---|---|
    | `started` | 新的一步，`state: running` |
    | `interacted` | 新的一步，`state` 用這個 agent 目前已知的狀態；不知道就不填 |
    | `completed`、`interrupted` | 不加步驟，把這個 agent 所有步驟的 `state` 改成 `done`／`interrupted`。前面沒有它的步驟時才自己成一步 |

    步驟自己的 `status` 是 `done`（動作已經做完）。
11. **`CollabAgentToolCall`**：`status` 的 `interrupted` → `denied`、`denial: interrupted`。剛好一個 `receiver_thread_ids` 才填 `subagent.agent_id`，狀態不推測（本機 59 筆都沒有對象）。
12. **多檔 diff 的行數分配**：從行數少的檔開始給，給完 400 行為止，輸出仍依路徑排序。否則排在前面的一個大檔會讓其他檔都沒有內容。順序固定：定路徑 → 依路徑排序 → 留前 50 檔 → 只在留下的檔之間分行數，行數相同的依路徑。先分再裁會讓總行數不到 400，過不了 `Validate`。
13. **改名**：`path` 用新路徑，舊路徑放在 `input`。同一步裡只要有路徑撞名，這一步所有改名都用舊路徑：舊路徑是 Codex 變更表的鍵，本來就不重複。逐筆退回不夠，例如 `a→b`、`b→c` 再加改 `c`。路徑不截短；空的或超過 4 KB 的那一檔略過並計數。
14. **搜尋結果的內文不放進 `output`**，只放查詢字串、網址或樣式。
15. **`compacted` 列的摘要不讀**，只顯示壓縮過。
16. **項目的 id 是整個對話唯一**：同一個 id 再出現時更新原本那一筆，位置不動，就算這次帶的 `turn_id` 不同。
17. **工具輸入**都經過 `CapInput`。結果解不回 JSON 物件時（例如數值是 `1e999`）改成 `{}` 並標 `input_truncated`。這件事在 `cxnorm` 做，不改 `CapInput`，Claude 的輸出才不會變。

## 不能變的事

- `ccnorm` 的行為、既有 Claude 案例的檔案與 sha256、`convfeed`、`conversation` 模組。
- 既有測試的斷言不改；A 只跟著改函式名，D 只把案例清單限定在自己的來源。
- `cxnorm` 只依賴標準庫與 `convmodel`，由 `imports_test.go` 守住。

## PR A：共用的截斷與深拷貝

新檔 `internal/convmodel/cap.go`、`clone.go`；`ccnorm` 的呼叫點改名。

- `cap.go`：整份 `input.go`；`output.go` 的 `countLines`、`capOutput`、`headEnd`、`tailStart`；`user.go` 的 `capText`；`kinds.go` 的 `oneLine` 與 `maxSummaryRunes`；`diff.go` 的 `scanLines` 與 `maxDiffLine`；`system.go` 的 `marshalNoEscape`。
- `clone.go`：`cloneTurn`、`cloneItems`、`cloneItem`、`cloneStep`；`idOf` 併入 `ccnorm.ItemID` 的位置不動，另把本體移成 `Item.ID()`。
- 只匯出兩邊會用到的：`CapText`、`CapOutput`、`CapInput`、`CountLines`、`ScanLines`、`OneLine`、`MarshalNoEscape`、`CloneTurn`、`Item.ID`、`MaxDiffLine`、`MaxSummaryRunes`（`ccnorm` 有兩支測試直接用它）。
- 改名表除了函式名，還有常數名，以及搬進 `convmodel` 後拿掉的 `convmodel.` 前綴。`ccnorm` 的測試只套這份表。

驗證：逐宣告比對（套改名表後相同）、`go-pkg ./internal/convmodel/...`、lint、arch-guard、618 檔零差異。

## PR B：骨架與文字類項目

檔案：`cxnorm/normalizer.go`（介面、讀列、回合）、`rows.go`（列的型別、寬鬆數值）、`usage.go`、`text.go`；測試各一；`clone.go` 補 `Diffs`；`imports_test.go` 納入 `cxnorm`（含子目錄）。介面的編譯斷言與 `quota.KindOf` 的對照放在外部測試套件 `cxnorm_test`，正式碼不匯入 `convfeed`、`quota`。

**Task B1：讀列與回合**。實作 `convfeed.Normalizer` 全部方法。`Segment` 不做事（Codex 不分檔），`MarkInterrupted` 回 nil（唯讀 provider 不套用），`HiddenQueued` 是 0。解碼用 `encoding/json` 的結構：個別欄位型別不符（`UnmarshalTypeError`）只丟那個欄位，不丟整列。

測試：

- 介面符合 `convfeed.Normalizer`；重播、`ErrGap`、`Skip`、壞 JSON、超過 8 MB 的行，行為與 `ccnorm` 相同。
- 回合：完成、錯誤（字串與帶資料的 `codex_error_info`）、中斷、`budget_limited` 是 `failed`、沒有結束列、遲到的結束列、`SetLive` 來回。
- 首列不是 `session_meta`，或 `history_mode` 不是 `paginated`：全部略過並計數，回合是空的。
- `ordinal` 小於 `subagent_history_start_ordinal` 的列略過：門檻前放合法、本來會產生輸出、id 不與後面重複的項目，斷言 id 沒出現、計數正確；第二筆 `session_meta` 不影響。
- 項目落在已結束的回合：歸回原回合，結果不變。回合不存在：開新的。
- 拿同一份輸入逐列餵與一次餵完，最後的 `Conversation()` 相同。
- `Change` 逐列核對 `(TurnID, ItemID, Offset)`：每餵一列就比較前後的 `Conversation()`，有變的回合與項目都要在回報裡。另外點名四種：開新回合讓前一個變成 `interrupted`、遲到的結束列回報原回合、`output_tokens` 變動回報回合、`SetLive` 的 offset 是 -1。`SetLive` 重複設同一個值，或回合已有結束列時，沒有回報。
- 亂序：上面第 2 點的表與三條規則逐一測；項目先到、`task_started` 後到；`SetLive(true)` 清掉暫定的 `ended_at`。
- 同一件事同時有 `response_item` 與 `item_completed`、兩者 id 不同：只出現一筆；`response_item` 裡 `role=user` 的環境說明不出現。
- 同一個 `item.id` 帶不同 `turn_id`：更新原本那一筆。

**Task B2：用量與設定**

- `window` 是 0 或缺少而 token 數是正的：斷言 `Percent == nil`；`1e999`、字串、負數都當作沒有。整份輸出要能通過 `json.Marshal`。
- `kind` 對照 `quota.KindOf`，分鐘數從 0 掃到 50000。
- `resets_at` 變成毫秒；兩個視窗、只有一個、都沒有。
- 重複的 `token_count` 不重複計算；累計變小時不出現負數。
- 超長的 `model`、`effort`、`settings` 被截到 256 bytes，且不切斷 UTF-8。
- 先留著舊的 `Header()` 與 `Settings()`，再餵一列讓 `Percent`、每筆額度與 `ResetsAt` 都改變：新值確實更新，舊值逐欄不變。`info` 是 null 保留 context、兩個視窗都空保留額度，各自測一段序列。沒有值時是 nil，不是空物件或長度 0 的陣列。
- 不出現 `cost_usd`、`at`。

**Task B3：文字類項目**：`UserMessage`、`AgentMessage`、`Reasoning`、`Plan`、`ContextCompaction`。

- `commentary` 是 `progress`；多段文字接起來；空白訊息略過並計數；超過 64 KB 截斷。
- 圖片只留型別與大小，不留資料。
- 思考沒有文字也要出現，帶時長。
- 不認得的項目略過並計數；計數的種類有上限。沒有 `id` 的項目略過；`id` 重複時更新原本那一筆。
- `CloneTurn` 深拷貝 `Diffs`：改拷貝的 hunk 內容，原本的不變。

## PR C：步驟

檔案：`cxnorm/steps.go`、`filechange.go`、`subagent.go`；測試各一。

**Task C1：指令與工具**

| 項目 | `kind`／`tool` | 內容 |
|---|---|---|
| `CommandExecution` | `execute`／`exec_command` | `["zsh","-lc",x]` 取 `x`，其他形狀用空白接起來。輸出取 `aggregated_output`，保留尾端。時長用 `duration`，沒有才用起訖時間 |
| `McpToolCall` | `other`／`mcp__<server>__<tool>` | 參數不是物件時是 `{}`；沒有 `result` 時輸出 `error.message` |
| `DynamicToolCall` | `other`／工具名 | 同上，讀 `content_items`、`error` |
| `WebSearch`、`Extension` 的 `web.search` | `search`／`web_search` | 摘要依序取查詢字串、網址、樣式；`search.where` 是 `web` |
| `ImageView` | `read`／`view_image` | 路徑 |
| `ImageGeneration` | `other`／`image_generation` | 修訂後的提示；不帶圖片資料 |

測試：每一種各一例；狀態對照表的每一格（含 MCP 的 `inProgress`）；輸出超過 16 KB；每一種步驟的輸入都是物件，字串過長、總長過長、巢狀過深都標 `input_truncated`，參數含 `1e999` 時通過 `Validate`；`exit_code` 是 0 時也要出現；`Extension` 的其他種類略過並計數。

**Task C2：改檔**

- 新增、刪除、修改、改名各一例，增減行數與 hunk 正確，`exact` 是 true；新增的有 `created`。
- 一檔用 `diff`；兩檔用 `diffs`；51 檔是 50 筆加 `omitted_diffs: 1`。
- 三個檔合計超過 400 行：總數剛好 400，小檔完整，`Validate` 通過。
- 超過 50 檔而且總行數超過 400：留下的檔合計剛好 400，`Validate` 通過。行數相同的檔依路徑分配。
- 改名撞到另一個檔時路徑不重複，包括 `a→b`、`b→c` 加改 `c`。空的或壞的 `unified_diff` 不會 panic。
- 拒絕與失敗時輸出是 `stderr`。

**Task C3：subagent**：上面第 10、11 點的表逐格測。`started`、`interacted`、`completed` 跨兩個回合時，兩步的狀態都變成 `done`，而且兩步都有 `Change`；`completed` 之後的 `interacted` 不會讓它回到 `running`。兩步的 `Change` 在結束那一列當下就要回報，各帶自己的回合；先前交出去的 `Conversation()` 不變。同一個 `item.id` 重送之後再完成，更新到的仍是對的步驟。

每個 task 的測試最後都呼叫 `Validate()`。C 另加一支隨機測試：把合法的列任意刪改、打散後餵進去，不 panic，`Validate` 與 `json.Marshal` 都通過。

## PR D：黃金檔

**拆成兩張（D 開工後改，layla 同意）**：D1 是黃金檔測試、第一個案例 `codex-conversation`、README，以及兩個長度上限；D2 是其餘案例、README 的已知限制與 `TestRollouts_Local`。手寫的（程式、測試、README、`input`、`facts`）計入 800 行，產生的（`expected.json`、MANIFEST）不計。

**Task D1：兩個來源共用 MANIFEST**。`ccnorm` 目錄裡既有的黃金檔測試依案例的 `source` 選正規化器：`TestGolden`、`TestFacts`、sha256 核對與 `-update` 是同一套，一次處理兩種來源。案例名一律以 `codex-` 開頭，避免撞名（兩邊都有 `compact`）。原本寫的是兩個套件各有一套、各自只重建自己的案例；外部測試套件不能共用測試碼，那樣要抄或搬約 325 行，所以改掉（layla 同意）。代價是只跑 `cxnorm` 不會跑到黃金檔，要跑 `./internal/convmodel/...`。

- **長度上限**（layla 追加，各一個 commit）：`cxnorm` 的 `turn_id`、項目 id、`agent_thread_id` 超過 256 bytes 就略過那一列並計數；`ccnorm` 略過原因的鍵截到 256 bytes。
- 只看 `cc-transcript` 的是 `TestFixtures_CoverRuleShapes` 與 `TestScrubber_KeepsEveryReadField`，經由同一個取案例的函式。掃整棵目錄的 stdout 與 plugin listing 兩支守門測試維持掃全部；Codex 案例若被它們的 Claude 專用規則擋下，才限定來源，並在 PR 說明寫出來。
- `spa/.../turn-row.test.ts` 在這個 task 就限定來源，排在第一批 Codex 案例之前，否則 D2 的 commit 會紅。

`TestFixtures_NoPrivateData` 掃整個目錄，自動涵蓋新檔。

**Task D2：案例**，放在 `testdata/conversation/v1/codex-rollout/<case>/`，全部手寫合成：

| 案例 | 內容 |
|---|---|
| `codex-conversation` | 兩個回合的訊息、進度、思考、用量、設定、額度 |
| `codex-commands` | 成功、失敗、拒絕、輸出過長 |
| `codex-edits` | 單檔、多檔（add／delete／update／改名）、拒絕、超過 400 行 |
| `codex-turn-ends` | 中斷、錯誤、`budget_limited`、沒有結束列 |
| `codex-subagent` | subagent 檔的前段複本，以及 `started`／`interacted`／`completed` |
| `codex-tools` | MCP、動態工具、網路搜尋、看圖 |
| `codex-compact` | 壓縮、計畫、不認得的項目 |
| `codex-legacy` | `legacy` 檔，回合是空的 |

`facts.json` 沿用同一格式，由讀 `input.jsonl` 寫成，不看正規化器的輸出。`TestFacts` 拿 facts 對正規化器的輸出斷言（D1 起涵蓋兩種來源）；不然 `expected.json` 只是拿同一支程式的輸出比自己。

**Task D3：說明與真檔驗證**

- README：Codex 案例進來了，App 要重新釘版；既有案例的 sha256 沒變；上面第 2、6 點；iOS 的同一種比對要限定來源，以及 Codex 案例目前沒有 iOS 的 turn-rows 對照。
- `TestRollouts_Local`：平行讀完目錄裡全部的檔，檢查 `Validate`、`json.Marshal`、項目筆數與原檔相符。
  - 只在給了 `PDX_CODEX_ROLLOUTS=<目錄>` 時跑，沒給就 skip，發版閘門不會跑到。
  - 只印檔案序號與各原因的筆數，不印路徑、內容，也不印 `Validate` 的錯誤字串（裡面有 id 與輸入片段）。
  - 印出讀到幾個檔；讀到 0 個就失敗（wwd 可能把它排到沒有這些檔的主機）。
  - 每個檔各自 recover，panic 時只印序號與 panic 的型別，不印訊息與堆疊。
  - 不寫任何暫存檔。跑一次，PR 說明只貼筆數。
- `turn_context` 只有 `permission_profile` 時（D1 審查第 1 條，layla 裁定）：一個單元測試，其他設定照常、沒有 `sandbox`、不計為壞列；README 已知限制寫一行。
- 黃金檔不得含真的對話文字、路徑、帳號、email、session id、專案或客戶名稱。

## 驗證

| 階段 | 做法 |
|---|---|
| 每個 task | `pdx test go-pkg ./internal/convmodel/...` |
| 每張 PR 前，已併入最新 main | `checks.sh`：lint、arch-guard、`go-pkg` 六組、`go-race`、618 檔擷取零差異 |
| D 另加 | `git diff` 確認 `cc-transcript/` 沒有變動，MANIFEST 只有新增；`spa-related`、`tsc-force`、eslint；提交前再搜尋一次私人資料 |

mutation，一次一條，前後 `git status --short` 為空：

- 輸出 token 改成加總 `last` → B2 紅。
- `percent` 不檢查 `window` → B2 紅。
- 用量改成原地更新 → B2 的「留著舊標頭」紅。
- 拿掉 `Diffs` 的深拷貝 → B3 紅。
- 行數改成每檔各 400 → C2 紅。
- `completed` 只更新最後一步 → C3 紅。
- 拿掉繼承列的略過 → B1 與 `codex-subagent` 紅。

## Codex 審查

`task-my9eylsw-m7apps`（gpt-6.2-sol），12 條都是 important、confidence 0.97 以上，逐條核對後全部採納，沒有推翻既有裁定。

| 條 | 修在哪裡 |
|---|---|
| 1 `maxSummaryRunes` 漏匯出、`convmodel.` 前綴 | PR A |
| 2 斷言與 `quota` 不得進正式碼 | PR B 開頭 |
| 3 `Change` 逐列核對 | B1 |
| 4 亂序回合 | 第 2 點、B1 |
| 5 兩份紀錄重複、id 跨回合 | 第 16 點、B1 |
| 6 舊標頭逐欄不變 | B2 |
| 7 工具輸入的上限與 `1e999` | 第 17 點、C1 |
| 8 多檔順序與撞名 | 第 12、13 點、C2 |
| 9 subagent 重送 | C3 |
| 10、11 MANIFEST 的其他讀者、facts 斷言 | D1、D2 |
| 12 mutation 的觀測點 | B1、B2 |

## 已知的限制

- 落盤的 `aggregated_output` 在 0.180.0 已先被 Codex 截到 64 KB，`total_bytes` 是截過之後的大小。
- `status: in_progress` 的完成項目會一直顯示進行中。本機沒有樣本。
- `thread_rolled_back` 只計數，不收回已顯示的回合。本機沒有樣本，也沒確認 0.180.0 還會不會寫。
- 新增、刪除、改名、拒絕、動態工具、`ImageGeneration`、`Plan`、壓縮在本機沒有樣本，欄位依 `rust-v0.180.0` 的原始碼；使用者訊息裡圖片的欄位名原始碼沒有抓到，是推測，實作前先核對。

## 留給 P3b

- 能力表與 `capabilities` 由 provider 填。
- resolver 要在建立正規化器之前就擋掉 `legacy`；`cxnorm` 對它只回空的對話，不回錯誤。
- 合併前用 `TestRollouts_Local` 核對真的 TUI 檔。
