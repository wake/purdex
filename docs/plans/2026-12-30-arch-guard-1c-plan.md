# 架構守門 1c：實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 相容程式碼可以掛上帶日期的 `COMPAT` 標籤，格式寫錯會紅，並且有一份列表看得到哪些已經過期。

**Architecture:** 一個逐行比對的函式加一個測試，重用 1a 的 `scan`。沒有 baseline，不進 `rules`。

**Tech Stack:** Go 1.26 標準庫。

**Spec:** `docs/specs/2026-12-29-arch-guard-spec.md` §5.7

## Global Constraints

- 只新增 `internal/archguard/compat_test.go`、`internal/archguard/compat_cases_test.go`，只用標準庫。既有的檔都不改，`.wwd/tasks.toml` 也不改。
- 過期不紅。

## Review Focus

- 寫錯的標籤要紅，不能默默不在列表裡：漏括號、漏日期、2 月 30 日、沒有刪除條件（Task 1）。
- 區塊註解與 JSX 註解的結尾不能被當成刪除條件（Task 1）。
- `internal/archguard` 以外、名稱相近的目錄不能一起被排除（Task 1）。

---

### Task 1: 格式檢查與列表

**Files:** Create `internal/archguard/compat_test.go`、`internal/archguard/compat_cases_test.go`

**Interfaces**
- Consumes：`sourceFile`、`scan`；測試檔用既有的 `goFile`、`tsFile` 或直接寫 `sourceFile`。
- Produces：

```go
// compatReport lists every COMPAT tag, oldest revisit date first, and the ones that are not in the form of spec §5.7.
func compatReport(files []sourceFile, today string) (list, red []string)
```

規則：
- 跳過路徑以 `internal/archguard/` 開頭的檔。
- 逐行找完整單字 `COMPAT`（`\bCOMPAT\b`；底線也是單字的一部分，緊貼著中文的仍算，中文註解常不加空格）。每出現一次就要從那裡起符合 `COMPAT(<名字>) revisit:<日期> <條件>`，名字是 `[a-z0-9]+(-[a-z0-9]+)*`，日期用 `time.Parse(time.DateOnly, …)` 確認存在，條件到同一行的下一個 `COMPAT`、第一個 `*/` 或行尾為止，去掉前後空白後不能是空的。
- 列表一行是 `<日期>  <名字>  <路徑>:<行號>  <條件>`，日期早於 `today` 的前面加 `已過期 `。照日期、名字、路徑、行號排。`today` 是 `YYYY-MM-DD`，字串比較即可。
- 紅的訊息：`COMPAT 標籤格式不對：<路徑>:<行號>`，第二行 `  寫成：COMPAT(<名字>) revisit:YYYY-MM-DD <什麼時候可以刪>`，第三行說明名字只能用小寫英文、數字與連字號，日期要存在，三項都不能省。

- [ ] **Step 1: 寫失敗的測試**

`TestCompatTags`，`today` 用 `2027-01-15`。輸入的順序和預期相反（日期由新到舊，同名同日的檔案路徑倒著給）。完整比對列表的每一行與順序：
- `// COMPAT(old-relay) revisit:2027-01-14 刪除條件`：已過期。
- 日期剛好是 `2027-01-15`：沒有過期。
- `/* COMPAT(b2) revisit:2027-02-01 when x is gone */` 與 `{/* COMPAT(b2) revisit:2027-02-01 when x is gone */}`：條件都是 `when x is gone`。
- `/* COMPAT(b3) revisit:2027-02-01 when y is gone */ doWork()`：條件是 `when y is gone`。
- 同一行兩個寫對的：各列一行，條件各自分開。
- `這是COMPAT(b4) revisit:2027-02-01 緊貼中文`：要列。
- 同名兩處、同一日期、不同檔：兩行都列，照路徑排。
- 測試檔 `internal/a/x_test.go` 裡的也列。
- 不列也不紅：`FOO_COMPAT`、`COMPAT_FOO`、`compat(x)`、`COMPATIBLE`，以及 `internal/archguard/x_test.go` 裡任何寫法。`internal/archguardx/a.go` 裡寫錯的要紅。

`TestCompatMalformed`，每一列各得一條紅，訊息含路徑與正確行號，而且不在列表裡：
`COMPAT: x`、`COMPAT(x)`、`COMPAT() revisit:2027-01-01 y`、`COMPAT(Old) revisit:2027-01-01 y`、`COMPAT(a-) revisit:2027-01-01 y`、`COMPAT(x) 2027-01-01 y`、`COMPAT(x) revisit:2027-1-1 y`、`COMPAT(x) revisit:2027-02-30 y`、`COMPAT(x) revisit:2027-01-01`、`/* COMPAT(x) revisit:2027-01-01 */`、`{/* COMPAT(x) revisit:2027-01-01 */ }`、`/* COMPAT(x) revisit:2027-01-01 */ doWork()`、條件寫在下一行的 `// COMPAT(x) revisit:2027-01-01⏎// y`（`⏎` 是換行）、`COMPAT (x) revisit:2027-01-01 y`。
另外兩條，都得到一條列表與一條紅：同一行先寫對、再寫錯；同一行第一個缺條件、第二個寫對（`COMPAT(a) revisit:2027-01-01 COMPAT(b) revisit:2027-01-02 y`，列表只有 `b`）。

- [ ] **Step 2:** `pdx test go-pkg -- ./internal/archguard/`，預期編譯失敗。
- [ ] **Step 3: 實作** `compatReport`，以及 `TestCompatReport`：對真的 repo 跑 `scan` 與 `compatReport(files, time.Now().Format(time.DateOnly))`，列表用 `t.Log`，紅的每條各自一個子測試（寫法照 `TestArchGuard`）。列表是空的時印 `沒有 COMPAT 標籤`。
- [ ] **Step 4:** `pdx test arch-guard`，預期通過；回報套件多花幾秒。
- [ ] **Step 5:** Commit：`feat(archguard): COMPAT 標籤的格式檢查與列表`

## PR 層

```sh
pdx test arch-guard
pdx test go-changed ./internal/archguard/
pdx test lint
```

改壞法：條件取到行尾；不檢查日期是否存在；空的條件放行；只認有括號的 `COMPAT(`；`internal/archguard/` 少了結尾的 `/`；過期用 `<=`；不去掉 `*/`；不排序。
