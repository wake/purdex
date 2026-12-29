# 架構守門 1d：實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 不准再多出叫 `helpers`、`utils`、`misc` 的檔或目錄。

**Architecture:** 在 1a 的規則表加一支規則，只看路徑、不看內容。

**Tech Stack:** Go 1.26 標準庫。

**Spec:** `docs/specs/2026-12-29-arch-guard-spec.md` §5.6

## Global Constraints

- 程式放 `internal/archguard/*_test.go`，只用標準庫。`runGuard` 與公式不改；不改任何既有檔名。
- `limit` 與 `floor` 都是 0，只看 `isProduction` 的檔。

## Review Focus

- 目錄名模糊時，鍵是目錄，裡面有幾個檔都只算 1（Task 1）。
- 切詞不能誤中只是含有這些字母的詞，例如 `utility`、`helpful`（Task 1）。

---

### Task 1: `vague-names`

**Files:** Create `internal/archguard/rules_names_test.go`、`internal/archguard/rules_names_cases_test.go`、`internal/archguard/baseline/vague-names.txt`；Modify `internal/archguard/rules_test.go`（`rules` 加一筆）

**Interfaces**
- Consumes：`rule`、`sourceFile`、`isProduction`、`rules`、`wantCounts`、`fakeRepo`、`writeFile`、`wantMsgs`。
- Produces：`var vagueNames rule`，`name` 是 `vague-names`，`unit` 是 `個模糊的命名`，`advice` 是 `檔名或目錄名改成說得出內容的詞，不要用 helper、util、misc`。

做法：對每個非測試檔，走過路徑的每一段；那一段切詞後有命中，就把到那一段為止的路徑設為 1。切詞：先在「小寫或數字接大寫」與「大寫接（大寫加小寫）」之間斷開，再照 `-`、`_`、`.` 切，轉小寫比對。

- [ ] **Step 1: 寫失敗的測試**

`TestVagueNames`，直接餵 `[]sourceFile` 給 `count`：
- 各算 1，鍵是檔案：`internal/a/helpers.go`、`internal/a/x_util.go`、`spa/src/url-utils.ts`、`spa/src/hostUtils.ts`、`spa/src/URLUtils.ts`、`spa/src/a.misc.ts`、`electron/misc.ts`。
- 鍵是目錄：`spa/src/lib/utils/a.ts` 與 `spa/src/lib/utils/b.ts` → 只有 `spa/src/lib/utils` 是 1；`internal/utils/helpers.go` → `internal/utils` 與 `internal/utils/helpers.go` 各 1。
- 不算：`internal/proxyhelper/a.go`、`spa/src/utility.ts`、`spa/src/helpful.ts`、`spa/src/utils2d.ts`、`internal/a/helpers_test.go`、`spa/src/a.test-helpers.ts`、`internal/atest/helpers.go`、`spa/src/__fixtures__/utils/a.ts`、`spa/src/lib/test-utils.ts`。

`TestVagueNamesRegistered`：從正式的 `rules` 找出 `vague-names`（找不到就失敗），假 repo 放空的 baseline 與一個 `internal/x/helpers.go` → 一條紅，訊息含規則名與路徑。

- [ ] **Step 2:** `pdx test go-pkg -- ./internal/archguard/`，預期編譯失敗。
- [ ] **Step 3: 實作。**
- [ ] **Step 4: 產生 baseline**：`pdx test arch-guard-tighten`。既有的 baseline 若跟著變動，用 `git checkout --` 還原。預期 `vague-names.txt` 正好是這 10 行，上限都是 1：`internal/module/fleet/helpers.go`、`internal/module/peers/helpers.go`、`internal/peers/proxyhelper/helper.go`、`spa/src/components/approval-dialog-helpers.ts`、`spa/src/components/tab-icon-helpers.ts`、`spa/src/lib/host-utils.ts`、`spa/src/lib/pane-utils.ts`、`spa/src/lib/route-utils.ts`、`spa/src/lib/url-utils.ts`、`spa/src/stores/path-cache/path-utils.ts`。不同就停下來回報。
- [ ] **Step 5:** `pdx test arch-guard`，預期通過。
- [ ] **Step 6:** Commit：`feat(archguard): vague-names`

## PR 層

```sh
pdx test arch-guard
pdx test go-changed ./internal/archguard/
pdx test lint
```

改壞法：只看檔名不看目錄；目錄命中時鍵用檔案；不切駝峰；不切連續大寫；用包含比對取代整詞比對；不看 `isProduction`；不註冊。
