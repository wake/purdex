# 架構守門 1b-1：實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 測試裡的 `time.Sleep` 與各套件自己抄的回應函式不准再增加；同時提供共用的回應函式讓新套件用。

**Architecture:** 在 1a 的規則表加兩支規則，都用 `go/parser` 數，鍵是套件目錄。共用的 `internal/httpx` 只有兩個函式，既有的 26 份都不動。

**Tech Stack:** Go 1.26 標準庫（`go/parser`、`go/ast`）、testify 不用。

**Spec:** `docs/specs/2026-12-29-arch-guard-spec.md` §5.2、§5.5

## Global Constraints

- 規則程式全部在 `internal/archguard/*_test.go`，只用標準庫。`runGuard`、收緊與放寬的公式都不改。
- 兩支規則沒列出的鍵上限都是 0，`floor` 是 0。
- 禁止再抄的名稱：`writeJSON`、`writeJSONStatus`、`writeJSONError`、`writeErr`、`writeError`。
- 不改任何既有的回應函式或既有的 `time.Sleep`。
- 整張 PR 在 800 行以內。

## Review Focus

- 只有註解或字串裡出現 `time.Sleep(`、`func writeJSON(`：不算（Task 2）。
- 第一個參數不是 `http.ResponseWriter` 的同名函式，例如 `internal/wwd/jobscmd` 的 `writeJSON(w io.Writer, …)`：不算（Task 2）。
- 方法形式的定義，例如 `func (m *Module) writeJSON(w http.ResponseWriter, …)`：要算（Task 2）。
- 有語法錯誤的 Go 檔：紅，並指出是哪個檔，不能當成 0（Task 2）。
- `WriteJSON` 收到無法編碼的值：狀態碼照送、不 panic（Task 1）。

---

### Task 1: `internal/httpx`

**Files:** Create `internal/httpx/httpx.go`、`internal/httpx/httpx_test.go`

**Interfaces — Produces:**

```go
// Package httpx holds the JSON responses every module writes the same way.
func WriteJSON(w http.ResponseWriter, status int, v any)
func WriteError(w http.ResponseWriter, status int, code, detail string)
```

- [ ] **Step 1: 寫失敗的測試**（`httptest.NewRecorder`）

| 呼叫 | 狀態碼 | body（完整比對） |
|---|---|---|
| `WriteJSON(w, 201, map[string]int{"a": 1})` | 201 | `{"a":1}` 加換行 |
| `WriteError(w, 404, "not_found", "no such job")` | 404 | `{"error":"not_found","detail":"no such job"}` 加換行 |
| `WriteError(w, 409, "busy", "")` | 409 | `{"error":"busy"}` 加換行 |
| `WriteJSON(w, 200, make(chan int))` | 200 | 空 |

每一列的 `Content-Type` 都是 `application/json`。另外一條：呼叫前先設 `Cache-Control: no-store`，呼叫後還在。

- [ ] **Step 2:** `pdx test go-pkg -- ./internal/httpx/`，預期編譯失敗。
- [ ] **Step 3: 實作。** `WriteJSON` 設 `Content-Type`、`WriteHeader(status)`、`json.NewEncoder(w).Encode(v)`；編碼錯誤忽略，因為標頭已經送出。`WriteError` 用一個 `error`、`detail,omitempty` 的 struct 呼叫 `WriteJSON`。
- [ ] **Step 4:** 同一個指令，預期通過。
- [ ] **Step 5:** Commit：`feat(httpx): 共用的 JSON 回應函式`

### Task 2: 兩支規則與 baseline

**Files:** Create `internal/archguard/rules_go_test.go`、`internal/archguard/rules_go_cases_test.go`、`internal/archguard/baseline/go-test-sleep.txt`、`internal/archguard/baseline/go-response-helper.txt`；Modify `internal/archguard/rules_test.go`（`rules` 加兩筆）、規格

**Interfaces**
- Consumes：1a 的 `rule`、`sourceFile`、`isProduction`、`rules`。
- Produces：`var goTestSleep, goResponseHelper rule`

| 規則 | `name` | `unit` | `advice` |
|---|---|---|---|
| `goTestSleep` | `go-test-sleep` | `處 time.Sleep` | `改成等條件成立（channel，或輪詢到逾時），不要睡固定時間` |
| `goResponseHelper` | `go-response-helper` | `個自己寫的回應函式` | `改用 internal/httpx 的 WriteJSON 或 WriteError` |

- [ ] **Step 1: 寫失敗的測試**，直接餵 `[]sourceFile` 給 `count`：

`TestGoTestSleep`：
- `internal/a/x_test.go` 兩處、`internal/a/y_test.go` 一處 → `internal/a` 是 3。
- `internal/a/x.go`（非測試檔）裡的不算；註解與字串裡的不算；`clock.Sleep(1)` 不算。
- 沒有任何 `time.Sleep` 的套件不出現在結果裡。

`TestGoResponseHelper`：
- 五個名稱各一個函式 → 5；方法形式也算；`(w http.ResponseWriter, v any)` 這種參數較少的也算。
- 不算：`writeJSON(w io.Writer, v any)`、`WriteJSON(w http.ResponseWriter, …)`、`jsonError(w http.ResponseWriter, …)`、沒有參數的 `writeErr()`、`_test.go` 裡的定義、註解與字串裡的。

兩支規則各一條：含有關鍵字但語法錯誤的檔 → `count` 回錯誤，訊息含檔案路徑。

`fakeRepo` 的既有案例用真的 `rules`，加了規則後會因缺 baseline 而紅。改成這些案例只傳 `[]rule{fileLines}`，不要替它們補 baseline；`TestArchGuard` 仍用 `rules`。

- [ ] **Step 2:** `pdx test go-pkg -- ./internal/archguard/`，預期編譯失敗。
- [ ] **Step 3: 實作。** 先用 `bytes.Contains` 篩掉沒有 `time.Sleep`／`http.ResponseWriter` 的檔，再 `parser.ParseFile`；全 repo 都解析會多花好幾秒。鍵用 `path.Dir`。
- [ ] **Step 4: 產生 baseline**：`pdx test arch-guard-tighten`。核對總數：`time.Sleep` 規格量到 670 處、68 個目錄；回應函式用 `rg` 另外數一次。和規格不同時先查清楚是 main 變了還是數法不同。`file-lines.txt` 不該有變動。
- [ ] **Step 5:** `pdx test arch-guard`，預期通過；看掃描以外多花幾秒。
- [ ] **Step 6: 規格 §4 第 2 點**加一項：收緊只由 lead 在 bump 的工作樹跑一次，不支援兩個程序同時對同一個工作樹收緊。
- [ ] **Step 7:** Commit：`feat(archguard): go-test-sleep 與 go-response-helper`

## PR 層

```sh
pdx test arch-guard
pdx test go-changed ./internal/archguard/ ./internal/httpx/
pdx test lint
```

改壞法一次一條：`WriteError` 永遠帶 `detail`；`goTestSleep` 改數所有檔；`goResponseHelper` 不看第一個參數的型別；不數方法；解析錯誤當成 0。

`[ready]` 附上這兩支規則會擋到哪些開著的 PR。
