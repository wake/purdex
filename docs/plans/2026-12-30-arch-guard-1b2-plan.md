# 架構守門 1b-2：實作計畫

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** SPA 不准再多出繞過共用包裝的 `fetch(...)`，也不准在 `lib/storage/` 以外再多用 `localStorage`。

**Architecture:** 先把 TS 原始碼裡不是程式碼的部分換成空白（`codeOnly`），再用識別字比對來數。兩支規則加進 1a 的規則表，鍵是檔案路徑。不加 Node 入口。

**Tech Stack:** Go 1.26 標準庫。

**Spec:** `docs/specs/2026-12-29-arch-guard-spec.md` §5.3、§5.4

## Global Constraints

- 程式全部在 `internal/archguard/*_test.go`，只用標準庫。`runGuard`、收緊與放寬的公式都不改。
- 兩支規則的 `limit` 與 `floor` 都是 0，只看 `spa/src/` 底下 `isProduction` 的檔，`.go` 除外。
- 不改 `spa/` 的任何檔。
- 整張 PR 在 800 行以內。

## 已驗證

丟棄式原型（`~/.local/share/purdex-lead/arch-guard/proto-ts.go.txt`）和真的 TypeScript parser 比過 `spa/src` 全部 2,579 個檔（含測試檔），兩支規則的每檔數字都相同。實作可以照它的邏輯寫，但要整理過；原型寫在計畫審查之前，和下面的規則不同時以下面為準。

## Review Focus

- 正規表示式裡有引號、反引號或 `//`，後面同一行與後面幾行的呼叫仍要算到（Task 1）。
- `${}` 裡再有樣板字串、物件字面值的大括號，出來之後狀態要對（Task 1）。
- 除號、`</div>`、`<br />` 不能當成正規表示式的開頭（Task 1）。
- `cond ? fetch(a) : b` 是呼叫，`fetch(a): Promise<void>` 是定義（Task 2）。
- 前處理看不懂的檔是紅，不是 0（Task 1、2）。

---

### Task 1: TS 前處理

**Files:** Create `internal/archguard/tscode_test.go`、`internal/archguard/tscode_cases_test.go`

**Interfaces — Produces:**

```go
// codeOnly blanks comments, strings, regular expressions and template text, keeping every newline and the length.
// It fails when a template or a block comment never ends.
func codeOnly(src []byte) ([]byte, error)
```

規則：

- 註解、樣板的文字換成空白。字串、正規表示式與整個樣板也換成空白，但最後一個位元組（樣板是收尾的反引號）留 `"`，後面的 `/` 才看得出前面是一個值。
- 一般字串與正規表示式遇到換行就結束。反斜線跳過下一個位元組；在字串與樣板裡可以是換行（合法的續行），在正規表示式裡不行。
- `${` 與對應的 `}` 之間是程式碼，用堆疊記每一層的大括號深度。
- `/` 要當正規表示式，兩項都要成立：前一個有意義的字元是 `( , = : [ ! & | ? { ; + - * % ~ ^` 之一、`=>`、檔頭，或前一個字是 `return`、`typeof`、`case`、`in`、`of`、`delete`、`void`、`throw`、`new`、`instanceof`、`do`、`else`、`yield`、`await`；`++`、`--` 與緊接在值後面的 `!`（非空斷言，可以連續）例外，算除號；`.` 後面的關鍵字是屬性名，不算關鍵字；同一行有收尾（`[...]` 裡的 `/` 不算收尾）。否則是除號。

- [ ] **Step 1: 寫失敗的測試** `TestCodeOnly`。每一列的輸入用 `HIT` 標出該留下的、`MISS` 標出該消失的（有些列只有 `HIT`），檢查輸出裡 `HIT` 的次數和輸入相同、沒有 `MISS`、長度與每個換行的位置都沒變：

| 案例 | 輸入（`⏎` 是換行） |
|---|---|
| 註解 | `a // MISS⏎HIT /* MISS⏎MISS */ HIT` |
| 字串裡的註解符號 | `f("// MISS", '/* MISS', HIT)` |
| 字串裡的跳脫引號 | `f('MISS\'MISS', "\\", HIT)` |
| 正規表示式裡有引號、反引號 | ``s.replace(/['"`]MISS/g, HIT)⏎HIT`` |
| 正規表示式裡有 `//` | `x = /https?:\/\/[//]MISS/.test(HIT)` |
| `>` 開頭的正規表示式 | `s.replace(/>'MISS/g, HIT)` |
| `return` 與 `=>` 後的正規表示式 | `return /'MISS/.test(HIT)`、`(s) => /'MISS/.test(HIT)` |
| 除號 | `a / HIT / b`、`f(x) / HIT / 2`、`x = "MISS" / HIT / 2`、``x = `MISS` / HIT / 2``、`x = /MISS/ / HIT / 2` |
| 字串續行 | `'MISS\⏎MISS'; HIT` |
| JSX 標籤 | `<b>x</b>; HIT; <br />; HIT; </i>` |
| JSX 文字的撇號 | `<p>don't MISS</p>⏎HIT` |
| 樣板 | `` `MISS ${HIT} MISS` HIT `` |
| 巢狀樣板與物件 | `` `MISS ${f({a: `MISS ${HIT} MISS`}, HIT)} MISS` HIT `` |
| 樣板裡的跳脫 | `` `MISS \` \${MISS}` HIT `` |
| 檔尾沒有換行的註解 | `HIT // MISS` |

`TestCodeOnlyUnterminated`：`` `abc ``、`` `${a ``、`/* abc` 都回錯誤。另加一條：輸入結尾剛好是反斜線的 `` `abc\ ``、`'abc\`、`x = /abc\` 不 panic，長度不變（樣板那個回錯誤）。

- [ ] **Step 2:** `pdx test go-pkg -- ./internal/archguard/`，預期編譯失敗。
- [ ] **Step 3: 實作。**
- [ ] **Step 4:** 同一個指令，預期通過。
- [ ] **Step 5:** Commit：`feat(archguard): TS 原始碼的前處理`

### Task 2: 兩支規則與 baseline

**Files:** Create `internal/archguard/rules_spa_test.go`、`internal/archguard/rules_spa_cases_test.go`、`internal/archguard/baseline/spa-bare-fetch.txt`、`internal/archguard/baseline/spa-bare-localstorage.txt`；Modify `internal/archguard/rules_test.go`（`rules` 加兩筆）

**Interfaces**
- Consumes：Task 1 的 `codeOnly`；既有的 `rule`、`sourceFile`、`isProduction`、`rules`、測試用的 `wantCounts`。
- Produces：`var spaBareFetch, spaBareLocalStorage rule`

| 規則 | `name` | `unit` | `advice` |
|---|---|---|---|
| `spaBareFetch` | `spa-bare-fetch` | `處直接呼叫 fetch` | `改用 hostFetch、pinnedHostFetch（lib/host-api.ts）或 nexFetch（lib/nex/nex-api.ts）` |
| `spaBareLocalStorage` | `spa-bare-localstorage` | `次 localStorage` | `改用 lib/storage/ 的儲存層` |

- [ ] **Step 1: 寫失敗的測試**，直接餵 `[]sourceFile` 給 `count`：

`TestSpaBareFetch`，每一列一個檔：
- 算 1：`await fetch(u)`、`fetch (u)`、`fetch⏎(u)`、`window.fetch(u)`、`globalThis.fetch(u)`、`self.fetch(u)`、`[...fetch(u)]`、`[...window.fetch(u)]`、`ok ? fetch(a) : b`、`ok ? await fetch(a) : b`、`ok ? window.fetch(a) : b`、`ok ? () => fetch(a) : b`、`fetch(u)⏎{ refresh() }`、`{ a: fetch(u) }`、`` `${await fetch(u)}` ``、`if (await fetch(u)) {}`。
- 算 0：`x.fetch(u)`、`x.window.fetch(u)`、`refetch(u)`、`$fetch(u)`、`fetchAll(u)`、`const f = fetch`、`typeof fetch`、`function fetch(u) {}`、`const o = { async fetch(id) {} }`、`const o = { fetch(id) {} }`、`const o = { fetch(id): Promise<void> {} }`、`interface A { fetch(id: string): void }`、前一行沒有分號的 `interface A {⏎a: string⏎fetch(id: string): void⏎}`、同樣但前一行是 `a: Promise<void>`、註解與字串裡的。
- 範圍：`spa/src/a.test.ts`、`spa/src/__tests__/a.ts`、`electron/a.ts`、`spa/src/a.go` 都不算。

`TestSpaBareLocalStorage`：`localStorage.getItem(k)`、`window.localStorage`、`typeof localStorage` 各算 1，同一行兩次算 2；`sessionStorage`、`localStorageKey`、`myLocalStorage`、`_localStorage`、註解與字串裡的不算；`spa/src/lib/storage/a.ts` 不算，`spa/src/lib/storage-backup/a.ts` 要算。

`TestSpaRulesUnreadable`：含關鍵字、樣板沒收尾的檔，兩支規則的 `count` 都回錯誤，訊息含檔案路徑。

`TestSpaRulesRegistered`：從正式的 `rules` 挑出名稱以 `spa-` 開頭的（要正好兩支），假 repo 的兩支 baseline 都是空檔、各有一處違規 → `runGuard` 兩條紅，訊息各含規則名與檔案路徑。少註冊任何一支都要失敗。

- [ ] **Step 2:** `pdx test go-pkg -- ./internal/archguard/`，預期編譯失敗。
- [ ] **Step 3: 實作。** 先用 `bytes.Contains` 篩掉沒有關鍵字的檔再 `codeOnly`。`fetch` 要是完整的識別字（`$`、`_` 也是識別字的一部分），後面隔空白接 `(`。
  - 前面是 `.`（不是 `...`）：再前面是 `window`、`globalThis`、`self`，而且它自己前面不是 `.`（`...` 可以），就直接算 1，不再做下面的定義判斷；否則不算。
  - 前面是 `function`：不算。
  - 找到對應的右括號，同一行接著 `{`：是定義，不算（換行後才 `{` 的是另一個區塊，要算）。
  - 後面接 `:`（可以隔換行）：看 `fetch` 前面。是一個字時，那個字不在 Task 1 的關鍵字裡才是定義；不是字時，那個字元是 `{ , ; } > ] ) "` 之一（`=>` 除外）才是定義。其他都是三元運算子裡的呼叫，要算。
- [ ] **Step 4: 產生 baseline**：`pdx test arch-guard-tighten`。
  - 既有的 baseline 若跟著變動，用 `git checkout --` 還原：收緊是 lead 在 bump 做的事。若因別的規則紅而什麼都沒寫，停下來回報。
  - 和 `~/.local/share/purdex-lead/arch-guard/ts-truth-prod.txt`（欄位：路徑、fetch 數、localStorage 數）逐檔核對。預期 `spa-bare-fetch` 13 行共 20，`spa-bare-localstorage` 17 行共 46。後者的參考檔要先去掉 `spa/src/lib/storage/`。
- [ ] **Step 5:** `pdx test arch-guard`，預期通過；回報套件總秒數與加規則前的差。
- [ ] **Step 6:** Commit：`feat(archguard): spa-bare-fetch 與 spa-bare-localstorage`

## PR 層

```sh
pdx test arch-guard
pdx test go-changed ./internal/archguard/
pdx test lint
```

改壞法一次一條：正規表示式一律當除號；`${` 不推堆疊；字串可以跨行；不看 `window.` 前面的 `.`；三元運算子當成定義；`codeOnly` 的錯誤吞掉；`rules` 少註冊一支；`lib/storage/` 的排除少了結尾的 `/`。

PR 開好後，主 session 用正式的程式再跟 TypeScript parser 比一次全部 `spa/src`（腳本不進 repo）。`[ready]` 附上這兩支規則會擋到哪些開著的 PR。
