# 架構守門第一期 1a：實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 一個只准變好、不准變差的檢查：掃原始碼，和 repo 裡的 baseline 比，檔案變大就紅。

**Architecture:** 一個只有 `_test.go` 的 Go 套件 `internal/archguard`。純函式負責 baseline 的讀寫與判定；掃描、git、寫檔各自一個檔；一條測試對真的 repo 跑，那一條就是守門。規則是一張表，1a 只有 `file-lines`，1b～1d 往表裡加。

**Tech Stack:** Go 1.26 標準庫、git CLI、`pdx test`（wwd）。

**Spec:** `docs/specs/2026-12-29-arch-guard-spec.md`（本計畫只做 §3、§4、§5.1）。

## Global Constraints

- 程式全部放在 `internal/archguard/*_test.go`，只用標準庫，不改 `go.mod`。
- 計數不依賴 git；只有「和 merge-base 比」用 git，而且是 `exec.Command("git", …)`，只讀。
- 掃描根目錄：`cmd`、`internal`、`spa/src`、`electron`；副檔名 `.go`、`.ts`、`.tsx`、`.js`、`.mjs`；跳過目錄 `node_modules`、`testdata`、`vendor`、`dist`、`out`。
- 新檔門檻：Go 800、TS 500、TSX 400、JS 800（`.mjs` 同 JS）。行數是換行數，同 `wc -l`。
- baseline 在 `internal/archguard/baseline/<規則>.txt`，一行一筆 `鍵<TAB>上限[<TAB>理由]`，照鍵的位元組順序排。
- 給人看的訊息用繁體中文；程式註解照 repo 慣例用英文，只寫程式看不出來的原因。
- 掃描時間只印出、不讓測試變紅。
- 不修任何既有的大檔，不改 `CLAUDE.md`、`VERSION`、`CHANGELOG.md`。
- 測試分層：開發中 `pdx test go-pkg -- ./internal/archguard/`；不跑 `go test ./...`。

## 規格定稿後補的規則

都已寫進規格 §3.3，這裡是實作要照的版本：

1. **比「實際上限」。** 實際上限＝`max(那一行的數字, 門檻)`，沒有那一行就是門檻。所以低於門檻的行沒有作用，寫了或刪掉都不算放寬。
2. **沿用舊理由不算寫了理由。** 某行在 merge-base 上已有理由，之後再調高但理由一字未改，照樣紅；補上這次的 PR 編號就過。否則一次豁免等於永久豁免。
3. **「可以收緊」和收緊用同一條公式。** 收緊後不會變的行就不提示，例如 700 行的 TS 檔上限 800。
4. **只有兩種情況跳過 merge-base 比對**：掃描根目錄沒有 `.git`（用 `os.Lstat` 看，不讓 git 往上找到別的 repo），或沒有 `origin/main`。其他 git 失敗一律紅，包括淺層 clone 找不到共同祖先。
5. **merge-base 上的 baseline 格式有錯時，讀得懂的行照樣比**，並印說明。所以修格式的 PR 過得了，但不能順便調高。
6. **`-update` 寫檔前，也拿要寫的內容和 merge-base 比。** 刪掉 baseline 重建來放寬，當場就紅，不會寫下去。
7. **紅的訊息最多三行，每條各自一個子測試。** `pdx test` 對每個失敗的測試只顯示前三行；全部寫在同一個測試裡，第二條以後就看不到。提示（可以收緊、豁免、跳過的原因、秒數）只在完整 log 裡，豁免另外看得到 PR 的 diff。

**PR review 之後的改動**（以規格為準）：merge-base 比對只在 `-compare`／`-update` 時做，`runGuard` 多一個 `compare` 參數；讀檔改成並行；baseline 先寫暫存檔再改名；檔名含控制字元判紅；baseline 目錄加 `.gitattributes`。

## Review Focus

- 路徑含空白：以 tab 分欄，鍵原樣保留（Task 1）。
- baseline 被編輯器存成 CRLF、或最後一行沒有換行：前者紅並說明原因，後者照常接受（Task 1）。
- worktree 沒有 `origin/main`、沒有 `.git`，或位在別的 repo 底下：跳過比對並說明，超過上限照樣紅；淺層 clone 之類的 git 錯誤則是紅（Task 2）。
- 刪掉 baseline 再重建，想藉此放寬：紅，不寫檔（Task 2）。
- 掃描目錄被改名或搬走：紅，不能把「沒掃到」當成「沒問題」（Task 2）。

## 門檻附近的檔（給 lead 參考，不影響實作）

現在在門檻以下、差距 10% 以內的檔：Go 4 個、TS 11 個、TSX 4 個、JS 0 個。

## 檔案

| 檔 | 責任 |
|---|---|
| `internal/archguard/baseline_test.go` | baseline 的格式：解析、輸出 |
| `internal/archguard/ratchet_test.go` | 判定：超過上限、收緊、放寬 |
| `internal/archguard/ratchet_cases_test.go` | 上面兩個檔的測試 |
| `internal/archguard/scan_test.go` | 列檔、讀檔、哪些算非測試檔 |
| `internal/archguard/mergebase_test.go` | 從 merge-base 讀 baseline |
| `internal/archguard/rules_test.go` | 規則表；`file-lines` |
| `internal/archguard/guard_test.go` | `-update` 旗標、流程、守門本身 `TestArchGuard` |
| `internal/archguard/guard_cases_test.go` | 用臨時目錄的假 repo 測整個流程 |
| `internal/archguard/baseline/file-lines.txt` | 產生的 baseline |
| `.wwd/tasks.toml` | 兩個 `local` task |

---

### Task 1: baseline 與判定（純函式）

**Files:** Create `baseline_test.go`、`ratchet_test.go`、`ratchet_cases_test.go`（都在 `internal/archguard/`）

**Interfaces — Produces:**

```go
type entry struct {
	key    string
	cap    int
	reason string // "" when the line has none
}
func parseBaseline(data []byte) ([]entry, error) // the error names the first bad line; the entries it could read are returned with it (a duplicate keeps the lower cap)
func formatBaseline(entries []entry) []byte      // sorts by key; every line ends in \n

type rule struct {
	name   string                 // also the baseline's file name
	unit   string                 // "行"
	advice string                 // what to do when it is red, one sentence
	limit  func(key string) int   // the cap of a key the baseline does not list
	floor  int                    // tightening never goes below this
	count  func(files []sourceFile) (map[string]int, error)
}
type sourceFile struct {
	path string // slash-separated, relative to the repo root
	data []byte
}

func overCap(r rule, entries []entry, counts map[string]int) []string  // red messages, by key
func tighten(r rule, entries []entry, counts map[string]int) []entry
func generate(r rule, counts map[string]int) []entry                   // baseline of a new rule
func loosened(r rule, base, head []entry, counts map[string]int) (red, notes []string)
```

公式（鍵不在 `counts` 裡時實況是 0）：

- `tighten`：實況 ≤ `limit(key)` 就刪行；否則上限改成 `min(舊上限, max(實況, floor))`。理由照留。
- `generate`：每個實況 > `limit(key)` 的鍵，上限是 `max(實況, floor)`，沒有理由。
- `overCap` 與 `loosened` 都用實際上限（補充 1）。`loosened`比兩邊：head 較高時，理由是空的或和 base 那一行相同就紅，否則是 note。

- [ ] **Step 1: 寫失敗的測試**（`ratchet_cases_test.go`，表格式）。測試用的規則：`limit` 是 `.go` 800、`.ts` 500，其他 0；`floor` 800。

`TestParseBaseline`：

| 輸入 | 結果 |
|---|---|
| 空檔 | 0 筆，沒有錯誤 |
| `"a b.go\t900\nc.go\t870\t#1 原因\n"` | 2 筆，第一筆的鍵是 `a b.go`，第二筆理由是 `#1 原因` |
| `"a.go\t900"`（沒有結尾換行） | 1 筆 |
| `"a.go\t900\t \n"` | 理由是 `""` |
| `"a.go\t900\r\n"` | 錯誤，訊息含 `第 1 行` 與 `CRLF` |
| 空白行、只有鍵、四欄、鍵是空的 | 錯誤，含行號 |
| 上限是 `x`、`-1`、`0`、`+5`、`007` | 錯誤，含行號 |
| `b.go` 在 `a.go` 前 | 錯誤，訊息含 `排序` |
| `a.go` 出現兩次 | 錯誤，訊息含 `重複` |
| 三行，中間那行壞掉 | 錯誤，同時回傳另外兩筆 |

`TestFormatBaselineRoundTrip`：未排序的三筆（一筆有理由）→ 輸出已排序；再解析得到相同的三筆；空的清單輸出 0 bytes。

`TestOverCap`：

| baseline | 實況 | 結果 |
|---|---|---|
| `a.go 870` | 870 | 沒有紅 |
| `a.go 870` | 878 | 1 條，同時含 `a.go`、`878`、`870`、`多 8 行` |
| 無 | `new.ts` 500 | 沒有紅 |
| `new.ts 450` | 490 | 沒有紅（門檻 500） |
| 無 | `new.ts` 501 | 1 條，並含可以直接貼上的 `new.ts\t501\t` |
| `gone.go 900` | 無 | 沒有紅 |

`TestTighten`：

| 舊 | 實況 | 新 |
|---|---|---|
| `a.go 900` | 850 | `a.go 850` |
| `a.go 900` | 800 | 刪行 |
| `a.go 900` | 950 | `a.go 900`（不調高） |
| `a.ts 900` | 600 | `a.ts 800`（floor） |
| `a.ts 800` | 700 | 不變 |
| `a.ts 700 理由` | 650 | `a.ts 700 理由`（floor 不得把上限調高） |
| `a.go 900 理由` | 850 | `a.go 850 理由` |
| `gone.go 900` | 無 | 刪行 |
| 無 | `a.go` 900 | 還是空的（不新增） |

每一列再對結果收緊一次，要得到相同的結果。

`TestGenerate`：`a.go` 801 → 801；`b.go` 800 → 不列；`c.ts` 501 → 800；`d.ts` 900 → 900。

`TestLoosened`：

| merge-base | head | 結果 |
|---|---|---|
| `a.go 870` | `a.go 878` | 紅 |
| `a.go 870` | `a.go 878 #1 原因`，實況 878 | note |
| 同上 | 同上，實況 860 | note，含 `高 18` |
| `a.go 870 #1 原因` | `a.go 878 #1 原因` | 紅 |
| `a.go 870 #1 原因` | `a.go 878 #1 原因；#2 再加` | note |
| 無 | `n.ts 510` | 紅 |
| `n.ts 450` | 刪行 | 沒有紅，也沒有 note |
| `a.go 870 #1 原因` | 同一行，另加 `b.go 900 #2 原因` | 只有 `b.go` 的 note |
| 無 | `n.ts 500` | 沒有紅，也沒有 note |
| `a.go 870` | `a.go 850`，或刪行 | 沒有紅，也沒有 note |

- [ ] **Step 2:** `pdx test go-pkg -- ./internal/archguard/`，預期編譯失敗（函式未定義）。
- [ ] **Step 3: 實作。** 紅的訊息照規格 §3.3 的三件事：哪個鍵、上限與實況、怎麼辦。共三行，第三行是可以直接貼進 baseline 的內容，理由的位置寫 `<PR 或 issue 編號與原因>`。測試也驗行數 ≤ 3。
- [ ] **Step 4:** 同一個指令，預期通過；`gofmt -l internal/archguard` 沒有輸出。
- [ ] **Step 5:** Commit：`feat(archguard): baseline 讀寫與只准變好的判定`

### Task 2: 掃描、`file-lines`、merge-base 比對、守門本身

**Files:** Create `scan_test.go`、`mergebase_test.go`、`rules_test.go`、`guard_test.go`、`guard_cases_test.go`、`baseline/file-lines.txt`（都在 `internal/archguard/`）

**Interfaces**
- Consumes：Task 1 的全部。
- Produces：

```go
func scan(root string) ([]sourceFile, error) // sorted by path; an error when nothing trustworthy was scanned
func isProduction(path string) bool          // spec §3.1 "非測試檔"

type baseLookup func(ruleName string) (data []byte, exists bool, err error)
func mergeBaseLookup(root string) (lookup baseLookup, skip string) // skip != "" says why there is nothing to compare with

var rules = []rule{fileLines}

type report struct{ red, notes []string }
func runGuard(root string, rules []rule, update bool) report // writes baselines only when update and red is empty
```

- [ ] **Step 1: 寫失敗的測試**（`guard_cases_test.go`）。輔助函式 `fakeRepo(t, files map[string]int) string` 在 `t.TempDir()` 建出四個掃描目錄，`.go`、`.ts`、`.tsx`、`.js` 各至少一個小檔，再照參數加上指定行數的檔。`gitInit(t, root)` 建 repo、提交，並用 `git update-ref refs/remotes/origin/main HEAD` 做出 `origin/main`；環境設 `GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_SYSTEM=/dev/null`，作者由 `-c user.name`／`-c user.email` 給假值。

`TestIsProduction`：

| 結果 | 路徑 |
|---|---|
| 是 | `internal/a/b.go`、`spa/src/lib/latest.ts`、`spa/src/lib/contest-x.ts`、`electron/main.ts`、`electron/test-x.ts`、`cmd/pdx/plugin/purdex/hooks/register.js` |
| 否 | `internal/a/b_test.go`、`internal/gate/gatetest/x.go`、`spa/src/a.test.ts`、`spa/src/a.spec.tsx`、`spa/src/a.test-helpers.ts`、`spa/src/test-setup.ts`、`spa/src/lib/nex/test-cwd.ts`、`spa/src/__tests__/a.ts`、`spa/src/__fixtures__/a.ts`、`spa/src/__mocks__/a.ts`、`spa/src/fixtures/a.ts`、`spa/src/generated/a.ts`、`cmd/pdx/plugin/purdex/hooks/prompts.js` |

`TestScan`：
- 跳過五種目錄（各放一個 `.ts`）；不收 `.md`；符號連結不收；路徑含空白的檔照收；結果已排序、用 `/`。
- 少了 `electron` → 錯誤，訊息含 `electron`。
- 沒有任何 `.tsx` → 錯誤，訊息含 `.tsx`。`.go`、`.ts`、`.js` 同理；`.mjs` 不要求，現在一個都沒有。

`TestFileLines`：內容 `"a\n\nb"` 是 2；測試檔不在結果裡；`.mjs` 的門檻是 800。

`TestRunGuard`（假 repo，用真的 `rules`）：

| 名稱 | 情況 | 結果 |
|---|---|---|
| missing baseline | 沒有 baseline 檔 | 紅，含 `arch-guard-tighten` |
| generate | 有 git 與 `origin/main`，那裡沒有 baseline，有一個超過門檻的檔，`update` | 寫出 baseline，沒有紅；接著不帶 `update` 也沒有紅 |
| over cap, no git | 沒有 `.git`，某檔超過上限 | 紅；note 說明跳過比對 |
| no git, clean | 沒有 `.git`，都在上限內 | 沒有紅；note 說明跳過比對 |
| no origin/main | 有 `.git`，沒有 `origin/main` | 同上一列 |
| inside another repo | 假 repo 是外層 git repo 的子目錄，外層有 `origin/main`，而且那裡同路徑的 baseline 上限較低 | 沒有紅；note 說明沒有 `.git` |
| no common ancestor | `origin/main` 指向另一個沒有共同祖先的 commit | 紅，含 `merge-base` |
| can tighten | 實況低於上限 | 沒有紅；note 含鍵與 `可以收緊`；baseline 檔的內容不變 |
| tighten | 同上，`update` | 檔案已調低；再跑一次 `update`，位元組不變 |
| update refuses | 兩條規則，一條可收緊、另一條超過上限，`update` | 紅；兩個 baseline 檔的位元組都不變 |
| raised | merge-base 有 baseline，head 調高沒寫理由 | 紅 |
| raised with reason | 同上，有寫理由 | 沒有紅；note 含理由 |
| rebuilt | 檔變大、刪掉 baseline、`update` | 紅；沒有產生檔案 |
| rebuilt, same | 刪掉 baseline、檔沒有變大、`update` | 沒有紅；內容與原本相同 |
| renamed | 超過門檻的檔改名，沒加新的行 | 新鍵紅；補上有理由的行後沒有紅，舊鍵的 note 含 `可以收緊` |
| main tightened | 分支把 850 行的檔加到 860（上限 870），綠；main 收緊到 850，分支併入 main | 併入前沒有紅，併入後紅 |
| broken at base | merge-base 上的 baseline 沒有排序，head 已排好 | 沒有紅；note 說明 merge-base 的檔有錯 |
| broken at base, raised | 同上，head 另外把一行調高，沒寫理由 | 紅 |
| malformed | head 的 baseline 沒有排序 | 紅，含檔名與行號 |

「update refuses」的第二條規則在測試裡自己定義（例如用檔案數當計數）。

`TestRunGuardLookupError`：`runGuard` 用的 lookup 回 `err` 時是紅，不是「檔不存在」。做法：把假 repo 裡 merge-base 那個 commit 的 baseline blob 從 `.git/objects` 刪掉，`git ls-tree` 看得到檔、`git show` 失敗。

- [ ] **Step 2:** `pdx test go-pkg -- ./internal/archguard/`，預期編譯失敗。
- [ ] **Step 3: 實作。** 有順序或容易做錯的地方：
  - `runGuard`：掃描 → 讀全部 baseline → 判定全部規則 → 沒有紅而且是 `update` 才寫。掃描失敗就直接回報紅，不往下做。只寫內容有變的檔。
  - `update` 時拿「要寫的內容」和 merge-base 比；平常拿檔案現在的內容比。
  - `mergeBaseLookup`：先 `os.Lstat(root/.git)`，不存在才是「沒有 `.git`」（worktree 的 `.git` 是檔案，不是目錄）；再 `git show-ref --verify --quiet refs/remotes/origin/main`，結束碼 1 才是「沒有 `origin/main`」；最後 `git merge-base HEAD origin/main`，失敗時每次 `lookup` 都回那個錯誤。訊息附 git 的 stderr。
  - `lookup`：先 `git ls-tree --name-only <sha> -- <path>` 看檔在不在，沒有輸出才是 `exists=false`；在的話用 `git show <sha>:<path>` 讀。git 指令失敗要回 `err`，並判為紅，不可以當成檔案不存在。
  - `isProduction` 的 Go 套件看所在目錄名是否以 `test` 結尾；`test-*.ts` 這一條只套用在 `spa/src` 底下。
  - `TestArchGuard`：`root` 是 `../..` 的絕對路徑；`red` 每條一個子測試（`t.Run` 裡 `t.Error`），`notes` 用 `t.Log`；最後印 `掃描 <N> 個檔，<秒> 秒`。旗標是 `flag.Bool("update", false, …)`。
- [ ] **Step 4:** 跑同一個指令，預期只有 `TestArchGuard` 紅，訊息說 baseline 不存在。
- [ ] **Step 5: 產生 baseline。** `go test -count=1 ./internal/archguard/ -run '^TestArchGuard$' -update`，然後核對：
  - 筆數等於現在超過門檻的檔數。規格量到 Go 13、TS 21、TSX 14、JS 2，共 50；不同就先用 `wc -l` 查出是哪個檔，不要直接接受。
  - 沒有任何一行有理由；TS 與 TSX 的上限都 ≥ 800。
- [ ] **Step 6:** `pdx test go-pkg -- ./internal/archguard/`，預期全部通過；看 log 裡的掃描秒數，超過 10 秒就先找原因。
- [ ] **Step 7:** Commit：`feat(archguard): 掃描、file-lines 規則與 merge-base 比對`

### Task 3: wwd task

**Files:** Modify `.wwd/tasks.toml`（接在 `[tasks.go-pkg]` 後面）

**Interfaces — Consumes:** Task 2 的 `-update` 旗標。

- [ ] **Step 1:** 加規格 §3 的 `[tasks.arch-guard]` 與 `[tasks.arch-guard-tighten]`，欄位照抄。前面各一行英文註解：前者說明 `-count=1` 是因為結果取決於整個 repo 的原始碼；後者說明只在出版的 bump PR 跑，會改寫呼叫端工作樹的 baseline。
- [ ] **Step 2:** `pdx test arch-guard`，預期通過，工作樹沒有變動。記下秒數，PR 說明要寫。
- [ ] **Step 3: 實測收緊會寫進工作樹。** 把 `baseline/file-lines.txt` 裡 `internal/module/agent/frame_ops.go` 的上限暫時加 10 並補上理由 `實測`，跑 `pdx test arch-guard-tighten`。預期上限回到原值，理由還在。用 `git checkout -- internal/archguard/baseline/file-lines.txt` 還原，再跑一次 `pdx test arch-guard-tighten`，預期 `git status --short` 只剩 `.wwd/tasks.toml`。
- [ ] **Step 4: 實測會紅。** 在 `internal/module/agent/frame_ops.go` 檔尾加一行註解，跑 `pdx test arch-guard`，預期紅，而且終端看得到那一條的三行訊息，不只在 log 裡；用 `git checkout --` 還原。
- [ ] **Step 5:** Commit：`chore(wwd): arch-guard 與 arch-guard-tighten 兩個 task`

## PR 層

重的 job 一次一件：

```sh
pdx test go-changed ./internal/archguard/ ./internal/wwd/... ./cmd/wwd/ ./cmd/pdx/ ./cmd/pdx/plugin/
pdx test lint
```

改壞法只針對新測試，一次一條，前後 `git status --short` 為空：上限比較改成 `>=`；`tighten` 拿掉 `min`；`loosened` 不比對舊理由；`update` 有紅仍寫檔；git 讀取失敗當成檔不存在；拿掉「某類檔沒掃到」的檢查；拿掉 `.git` 的 `Lstat` 檢查。每一條都要有測試變紅。

PR 說明寫三件事：要跑的指令（`pdx test arch-guard`）、大約幾秒、紅了怎麼辦（含豁免行的寫法）。

**報 `[ready]` 後不合併**，等 lead 宣布的 PR 一起進。`[ready]` 附上當下重算的「開著的 PR 誰會被擋」，以及 main 是不是綠的。
