# 架構守門第一期：規格

日期：2026-12-29。狀態：lead 已過目，2026-12-29 定稿。
來源：`docs/research/2026-12-21-orca-study/11-architecture-comparison.md` §8.2 第一期。
數字量自 `84a6d981c`，另註明者除外。

## 1. 目標

讓幾項已知的劣化停下來：大檔再變大、回應函式再多抄一份、SPA 再繞過共用的 fetch 與儲存層、測試再多靠 `time.Sleep`。
做法是 ratchet：把現狀記成上限，之後只准持平或變好。

**不做**：不修任何既有的檔；不建 CI；不改測試觀；不收編既有的守門測試；第二期以後的東西。

## 2. 現況

### 2.1 指標

| 指標 | 現在 |
|---|---|
| Go 非測試檔超過 800 行 | 13 個（共 1,282），最大 `internal/module/agent/frame_ops.go` 2,776 |
| TS 非測試檔超過 500／800 行 | 21／5 個（共 882），最大 `spa/src/lib/profile/executor.ts` 1,565 |
| TSX 非測試檔超過 400／800 行 | 14／1 個（共 417），最大 `spa/src/components/editor/storage/StoragePane.tsx` 848 |
| JS 正式碼超過 800 行 | 2 個，在 `cmd/pdx/plugin/purdex/hooks/`：`register.js` 1,745、`events.js` 1,282 |
| `writeJSON` | 26 個定義、354 個呼叫、25 個套件；沒有共用的版本 |
| SPA 裸 `fetch` | 20 處、13 檔（`d7ee3db9a`，用 TypeScript parser 數） |
| SPA 裸 `localStorage`（`lib/storage/` 以外） | 46 次、17 檔（同上） |
| Go 測試的 `time.Sleep` | 670 處、68 個套件目錄 |
| 檔名含 helper／util／misc 等 | 非測試 10 個程式檔（`60d58ddaa`，照 §5.6 的切詞與 §3.1 的排除），目錄 0 個 |

近 30 天有 212 張 PR 合併，其中 25 張碰到超過 800 行的檔。最常被改的是 `internal/module/team/module.go`，19 個 commit。

### 2.2 既有的守門測試

Go 約 17 組，SPA 約 10 支，都由各自的 test runner 跑：Go 隨套件被 `go-changed` 帶到，SPA 要另外點名（`vitest related` 跟不到用 `fs` 讀檔的測試）。

**並存，不收編。** 它們用 AST、型別檢查器或 import 邊界判斷「能不能」，這裡是數「有幾個」。搬進來會變弱。

### 2.3 輕量 task 怎麼跑

`.wwd/tasks.toml` 沒有「輕量」欄位，只有 `local = true` 會佔輕名額；其他 task 都排隊佔重名額。
`local` task 在呼叫端的工作樹跑，不送別台。job 紀錄仍有 `snapshot.tree`，放行時照樣能和 head 的 tree 核對。

送到別台的 job，工作區可能沒有 `.git`（`internal/wwd/snapshot/materialize.go:217`）。發版的 `go-all` 會遇到，所以計數不能依賴 git。

### 2.4 掃描時間

丟棄式的 Go 原型讀 5,823 個檔、110 萬行，做完行數、`time.Sleep` 與回應函式定義，三次是 3.7、1.4、4.1 秒（load 約 10）。列檔結果與 `git ls-files` 完全相同。

## 3. 執行器

一個 Go 測試套件 `internal/archguard`，只用標準庫。TS 與 TSX 也由它掃，**SPA 不另設入口**：這幾支規則只需要去掉註解與字串後數識別字，多一個 Node 入口就要兩份比對邏輯，還要求 worktree 裝好 `node_modules`。

```toml
[tasks.arch-guard]
run     = "go test -count=1 -json ./internal/archguard/ -compare"
args    = "none"
local   = true
summary = "go-json"

[tasks.arch-guard-tighten]
run     = "go test -count=1 -json ./internal/archguard/ -update"
args    = "none"
local   = true
summary = "go-json"
```

程式全部放在 `_test.go`：這個套件不會被任何執行檔編進去。

**和 merge-base 的比對只在這兩個 task 做**（`-compare`；`-update` 也含它）。一般的 `go test`，包括 `go-changed` 與發版的 `go-all`，只計數、和 baseline 比，所以結果只取決於檔案內容。原因是 Go 的測試快取不追蹤 git 的 ref，送跑主機的 clone 也可能停在舊的 `origin/main`：在那裡比對，同一份 tree 會時紅時綠。放寬上限因此由 PR 層的 `arch-guard` 把關。

`-count=1` 是必要的：結果取決於整個 repo 的原始碼，不能用測試快取。

### 3.1 掃描範圍

走 `cmd/`、`internal/`、`spa/src/`、`electron/` 四個目錄，讀 `.go`、`.ts`、`.tsx`、`.js`、`.mjs`。跳過 `node_modules`、`testdata`、`vendor`、`dist`、`out`。未追蹤的新檔也算，還沒 commit 就看得到結果。

下面說的「非測試檔」再排除：

- `_test.go`、`*.test.*`、`*.spec.*`、`*.test-helpers.*`，以及 `spa/src` 底下任何目錄的 `test-*.ts`；
- `__tests__`、`__fixtures__`、`__mocks__`、`fixtures`、`generated` 目錄，以及名稱以 `test` 結尾的 Go 套件；
- 產生檔 `cmd/pdx/plugin/purdex/hooks/prompts.js`。

### 3.2 baseline 檔

一支規則一個檔：`internal/archguard/baseline/<規則>.txt`。一行一筆，照鍵的位元組順序排，欄位以 tab 分隔：鍵、上限、理由（可省略）。下面是示意，第三行是有寫理由的豁免：

```
internal/module/agent/frame_ops.go	2776
internal/module/team/module.go	870
spa/src/lib/host-api.ts	1005	#4139 路由重試要在這裡接，拆檔另開 issue
```

沒有列出的鍵，上限是規則的預設值：行數規則是新檔門檻，計數規則是 0。

### 3.3 判定

| 情況 | 結果 |
|---|---|
| 實況大於上限 | **紅** |
| 收緊後會變的行（實況小於上限，或鍵已不存在） | 不紅，只印一行「可以收緊」 |
| 實際上限比 merge-base 高（多一筆或調高），沒有寫理由，或理由和 merge-base 上的一字不差 | **紅** |
| 同上，有寫理由 | 不紅，印出鍵、上限、實況與理由；上限比實況高時一併印出差多少 |
| baseline 檔不存在 | **紅**，提示用 git 還原；新規則才跑 `arch-guard-tighten` 產生 |
| 檔名含 tab 或換行 | **紅**，baseline 的格式記不下 |
| 四個掃描目錄少了任何一個，或某類檔一個都沒掃到 | **紅**，不能把「沒掃到」當成「沒問題」 |
| 格式錯誤、沒有排序、鍵重複 | **紅** |

「實際上限」是 `max(那一行的數字, 門檻)`，沒有那一行就是門檻；低於門檻的行沒有作用。
已有理由的行再調高時，理由要更新（例如補上這次的 PR 編號），否則一次豁免等於永久豁免。

merge-base 是 `git merge-base HEAD origin/main`。merge-base 上還沒有那個 baseline 檔時（規則剛加入），不做「調高」這項檢查。
沒有 `.git` 或沒有 `origin/main` 時也跳過這項，印出說明；計數照做，該紅的照樣紅。用一條測試固定這個行為。
其他 git 失敗（例如淺層 clone 找不到共同祖先）是**紅**。merge-base 上的 baseline 格式有錯時，讀得懂的行照樣比，並印出說明；這樣修格式的 PR 過得了，但不能順便調高。
`-update` 寫檔前也做這項比對，所以刪掉 baseline 重建不能放寬上限。

「上限比實況高」只提示不紅，因為檔案變小的 PR 不改 baseline（§4），之後別張 PR 不該為此變紅；餘裕由 lead 在 bump 收緊時壓回。

紅的訊息要說清楚三件事：哪個鍵、上限與實況、怎麼辦；最多三行，每條各自一個子測試，因為 `pdx test` 對每個失敗的測試只顯示前三行。不紅的提示只在完整 log 裡，豁免另外看得到 PR 的 diff。例如：

```
file-lines: internal/module/team/module.go 有 878 行，上限 870（多 8 行）。
  把新增的部分放到別的檔；真的要放在這裡，就在 internal/archguard/baseline/file-lines.txt 把那一行改成（tab 分隔）：
  internal/module/team/module.go	878	<PR 或 issue 編號與原因>
```

### 3.4 時間

每次執行都印出掃描花了幾秒。主機忙的時候也應該在 10 秒上下；超過就當成要修的問題。不用時間讓測試變紅，否則主機一忙就會假紅。

### 3.5 豁免

只有一種寫法：在 baseline 的那一行改上限、寫理由。不提供程式裡的註解豁免，這樣所有例外都在 PR 的 diff 裡，也集中在同一個地方。
理由寫 PR 或 issue 編號加一句話。**要不要接受由放行的人決定**，測試只保證它看得見。

檔案改名或搬移時，新的鍵沒有上限，同樣走這條，理由寫「改名自 …」。

## 4. 並行規則

**baseline 是上限，不是現況。** 這一點決定了下面全部。

1. **讓數字變好的 PR 不改 baseline。** 沒有人因此變紅，兩張各自改善的 PR 也不會碰到同一個檔。
2. **由 lead 在出版的 bump PR 統一收緊**，在 bump 的工作樹跑：

   ```sh
   pdx test arch-guard-tighten
   ```

   - 只會調低或刪行，不會調高，也不會替既有的 baseline 新增行。baseline 檔不存在時（新規則）才整份產生。
   - 任何一支規則是紅的，就全部不寫，並印出紅在哪裡。
   - 重複執行，結果不變。
   - 收緊只由 lead 在 bump 的工作樹跑一次，不支援兩個程序同時對同一個工作樹收緊。
   - 用 `local` task，不用 `--adhoc`：實測 `local` task 寫的檔留在呼叫端的工作樹（`j_01MB145ZCSKS3R44DF44NJGSA8`，13 秒）；`--adhoc` 要等重名額，等了兩分鐘還沒開始。
3. **main 上的 baseline 比實況寬鬆，不算紅。** 忘了收緊不會擋任何人，代價是兩次出版之間，剛變小的檔可以長回原來的上限；不會比鎖住時更差。
4. **兩張綠的 PR 不會合成紅的 main。** 現在放行就要求落後 main 0，而且合併後的 tree 等於 head 的 tree。後合併的那張併入 main 之後重跑就會看到紅，由它處理。
5. **會動到 baseline 的功能 PR 只有寫豁免的那些。** 只有兩張 PR 同時豁免相鄰的行才會衝突，兩行都留、照順序排好即可。
6. **收緊之後，開著的 PR 可能變紅。** 例如某檔從 870 降到 850 並收緊，另一張 PR 原本加了 10 行。這是對的：它確實讓檔案又變大。處理方式同一般的紅。

萬一 main 還是紅了（有人沒跑就合併）：由造成的那張 PR 的作者補一張修正，不要求其他人順手修；期間其他 PR 若只紅在別人的鍵上，lead 可以放行。

## 5. 規則

### 5.1 `file-lines`：非測試檔行數（1a）

- 鍵是檔案路徑，值是換行數，和 `wc -l` 相同；空行與註解都算。
- 新檔門檻：Go 800、TS 500、TSX 400、JS 800。
- 初始 baseline 列出所有超過門檻的檔，上限是 `max(現在的行數, 800)`。所以超過 800 行的不能再變大；現在在 500～800 行的 TS、400～800 行的 TSX 還可以長到 800。
- 收緊用同一條公式；降到門檻以下就刪掉那一行。
- **「新檔」的判定是「不在 baseline 裡」**，不看 git。所以現在 480 行的 TS 檔長到 510 行也會紅（lead 2026-12-29 同意）。這比「只管新增的檔」嚴一點；否則新檔先以 490 行合併、下一張 PR 就能長到 800，門檻等於沒有。

現在落在門檻以下 10% 以內、很快會撞到的：Go 4 個（最近的是 `internal/module/peers/helpers.go` 769 行）、TS 11 個（`spa/src/stores/useEditorStore.ts` 484 行）、TSX 4 個（`spa/src/components/HostPage.tsx` 396 行）。

JS 是另外加的：掛在 mod 的兩個檔也超過 800 行，沒有理由不管。

### 5.2 `go-test-sleep`：測試裡的 `time.Sleep`（1b）

- 鍵是套件目錄，值是 `_test.go` 裡 `time.Sleep(...)` 的呼叫數，用 `go/parser` 數。
- 以套件為單位，是為了讓拆測試檔、在同套件內搬測試不受影響。
- 只算標準庫的 `time`，改名匯入也算。已知漏網：用 `time.After` 等待、點匯入（`import . "time"`）。
- 已知誤算：檔案有匯入 `time`，同時有同名的區域變數，又呼叫它的 `Sleep`。現在沒有這種寫法；遇到就改變數名。

### 5.3 `spa-bare-fetch`：SPA 直接呼叫 `fetch`（1b）

- 「裸」指 `spa/src` 的非測試檔直接呼叫全域的 `fetch(...)`，含 `window.`、`globalThis.`、`self.`。該用的是 `hostFetch`、`pinnedHostFetch`（`spa/src/lib/host-api.ts`）與 `nexFetch`（`spa/src/lib/nex/nex-api.ts`）。
- 鍵是檔案，值是呼叫數。包裝自己也照列在 baseline 裡，不設特例。
- 先去掉註解與字串，樣板字串裡 `${…}` 的程式碼保留，可以巢狀。正規表示式字面值也去掉。不算：`x.fetch(`、`refetch(` 這類較長的名稱、名為 `fetch` 的方法定義。
- 已知漏網：把 `fetch` 當值傳出去，現在有一處（`spa/src/lib/nex/nex-sse.ts:68`）；`fetch?.(`、`(fetch)(`、`window?.fetch(`、`window['fetch'](` 這些寫法，現在都沒有。
- `/` 是除號還是正規表示式，只看前面一個詞或符號，是近似的判斷。認錯時通常只影響那一行；正規表示式裡剛好有反引號時會影響到後面，多半以「樣板字串沒收尾」報紅。罕見的寫法（例如 `[...await /re/.exec(s)]`、沒有空白的 `a <!/re/`）會認錯，不再逐一處理。
- 已知漏網，前處理的：`if (x) /re/` 這種右括號後面的正規表示式會被當成除號，JSX 屬性值裡的反斜線會被當成跳脫；裡面剛好有引號時，那一行後面的呼叫會漏算。識別字寫成 Unicode 跳脫、CRLF 檔裡用反斜線續行的字串，也會數錯。現在都沒有。
- 已知漏網，三元運算子裡的：`ok ? <T>fetch(u) : b`，角括號的型別斷言會讓它看起來像方法簽章；用 `as` 沒有問題。
- 已知誤算：區域變數或參數剛好叫 `fetch`；名為 `fetch` 的方法把 `{` 寫在下一行；名為 `fetch` 而且標了回傳型別的產生器。現在沒有；遇到就改變數名。
- JSX 的文字內容不特別辨識。文字裡的撇號或 `//` 最多影響到那一行結束；文字裡真的寫出 `fetch(` 會被多算一筆。
- 只處理含有 `fetch` 或 `localStorage` 字樣的檔。這些檔的樣板字串或區塊註解到檔尾都沒收尾，是**紅**並指出哪個檔，不當成 0。通常是 JSX 文字裡有落單的反引號，改寫成 `{'`'}` 即可。
- `electron/` 不管：那裡沒有包裝可用。

### 5.4 `spa-bare-localstorage`（1b）

- 「裸」指 `spa/src/lib/storage/` 以外的非測試檔出現 `localStorage` 這個識別字，前處理同上。
- 鍵是檔案，值是出現次數。`sessionStorage` 不管，只有一個檔在用。

### 5.5 `go-response-helper`：再抄一份回應函式（1b）

- `writeJSON` 真正的問題是 26 個套件各寫一份，不是被呼叫 354 次。**所以數定義，不數呼叫**；數呼叫的話，任何新端點都會被擋。
- 鍵是套件目錄，值是第一個參數為 `http.ResponseWriter`，而且名稱是 `writeJSON`、`writeJSONStatus`、`writeJSONError`、`writeErr`、`writeError` 之一的函式或方法定義數。
- 同一張 PR 加共用的 `internal/httpx`，給新套件用；既有的都不動：

  | 禁止再抄的名稱 | 改用 |
  |---|---|
  | `writeJSON`、`writeJSONStatus` | `httpx.WriteJSON(w http.ResponseWriter, status int, v any)` |
  | `writeErr`、`writeError`、`writeJSONError` | `httpx.WriteError(w http.ResponseWriter, status int, code, detail string)` |

  簽名與 JSON 形狀照現有最多數的寫法：`WriteJSON` 用 `json.NewEncoder(w).Encode(v)`，結尾有換行；`WriteError` 送 `{"error": code, "detail": detail}`，`detail` 是空字串時省略。要 `Cache-Control: no-store` 的，呼叫前自己設。
- `jsonError` 不納入：全 repo 只有 `internal/module/fs` 一份，形狀是 `{"error": 訊息, "code": 代碼}`，共用版本涵蓋不到。

新程式直接用這兩個函式。回應要多帶欄位時，自己定 struct，再呼叫 `WriteJSON`。
既有的不搬；之後要搬時，下面這些**不能直接替換**：
- `conversation.writeJSON` 收的是已經編碼好的 `[]byte`，直接換會變成 Base64 字串。
- `team.writeErr` 多帶 `approval` 欄位。
- `devices`、`notify` 的 `writeError` 在 `detail` 是空字串時仍會送出該欄位。
- `devices`、`notify`、`hosttransfer` 會設 `no-store`，要搬到呼叫端。
- `dialogue`、`internal/module/modevents`、`hostconfig` 編碼失敗時改送 500；`profiles`、`fleet`、`watch`、`team` 編碼失敗時會記 log。
- `peers.writeJSONError` 本來不設 `Content-Type`，換了會多這個標頭。
- 用 `json.Marshal` 的那幾份，結尾沒有換行（`hostconfig` 例外，它自己加了）。

### 5.6 `vague-names`：模糊命名（1d）

- 檔名或目錄名照 `-`、`_`、`.` 與駝峰切詞，任一詞是 `helper`、`helpers`、`util`、`utils`、`misc` 就算一筆。`URLUtils` 切成 `URL`、`Utils`；全小寫連寫的（`proxyhelper`）與接著數字的（`utils2d`）切不開，不算。駝峰只認英文字母。
- 鍵是取了那個名字的檔案或目錄的路徑，值是 1。模糊的目錄只算目錄自己一筆，不連帶算裡面的檔。
- 只管非測試檔。`helpers_test.go` 是 Go 測試常見的寫法，不擋。

### 5.7 `COMPAT` 標籤（1c）

- 寫法：`COMPAT(<名字>) revisit:YYYY-MM-DD <什麼時候可以刪>`，放在註解裡，整個標籤寫在同一行。名字用小寫英文、數字與連字號；同一段相容邏輯散在多處時用同一個名字。例如：

  ```go
  // COMPAT(peer-label) revisit:2027-03-01 所有主機都升到 alpha.800 以後可以刪
  ```

- 掃 §3.1 的四個目錄，測試檔也算；`internal/archguard` 自己除外，它的測試與訊息裡有寫法範例。
- 只要出現完整的大寫單字 `COMPAT`，就必須符合上面的寫法，不分註解、字串或程式碼。這樣漏寫括號的標籤也會被抓到，不會默默不在列表裡。代價是不能拿 `COMPAT` 當識別字，`FOO_COMPAT`、`COMPAT_FOO` 不受影響。
- 已知限制：標籤寫在字串裡時，字串後面的程式碼會被當成刪除條件的一部分，標籤請寫在註解裡；只認 LF 與 CRLF 換行。
- **過期不紅。** 只有格式不合（沒有名字、日期或刪除條件，日期無效）才紅；repo 裡現在一個標籤都沒有，不影響任何人。不需要 baseline，也沒有豁免。
- 列表由同一個套件產生，`pdx test arch-guard` 的完整 log 裡就有，也可以單獨跑 `go test -count=1 ./internal/archguard/ -run TestCompatReport -v`。一行一處，照日期排，所以過期的在最前面，並標出「已過期」。

## 6. 對其他線的影響

開著的 13 張 PR 裡，照盤點當時的內容，會被擋的只有兩張，都是 `file-lines`：

| PR | 檔 | 增減 |
|---|---|---|
| #4134 | `internal/module/agent/frame_ops.go`（2,776 行） | +26 |
| #4139 | `spa/src/lib/host-api.ts`（1,002 行） | +3 |

#4139 與 #4127 另外碰到 `engine.ts`（757 行）與 `register-modules/index.tsx`（441 行），因為上限是 800，不會被擋。1b 的規則對這 13 張的影響還沒逐一算，做 1b 時再列。

**過渡**：宣布之前就開著的 PR，直接用豁免行，理由寫「宣布前已開」，不要求拆檔。

**生效時間有一個要注意的地方**：`internal/archguard` 是一般的 Go 套件，1a 一合併，發版的 `go-all` 就會跑到它。如果那時還沒宣布 PR 層要跑，別人不小心讓檔案變大，會到發版才紅。所以 1a 合併當天由 lead 宣布，宣布的 PR 與 1a 一起進。

出版時多一個動作：bump PR 跑一次 `arch-guard-tighten`。

## 7. 分幾張 PR

| 張 | 內容 | 估計 |
|---|---|---|
| 1a | 執行器、baseline 讀寫與判定、`file-lines`、`arch-guard` task | 約 600 行、8 檔 |
| 1b-1 | `go-test-sleep`、`go-response-helper` 與 `internal/httpx` | 約 300 行 |
| 1b-2 | TS 前處理、`spa-bare-fetch`、`spa-bare-localstorage` | 約 400 行 |
| 1c | `COMPAT` 格式檢查與列表 | 約 200 行 |
| 1d | `vague-names` | 約 100 行 |
| 1e | `AGENTS.md`、三份「已付過代價的坑」；`CLAUDE.md` 的文字另外先送 lead | 文件 |

1e 的一等公民清單裁定不做（lead，2026-12-30）：`CLAUDE.md` 每個 session 都會整份載入，不該再變長，而且它和守門無關。要做另開 issue。

1a 會改 `.wwd/tasks.toml`，要加跑讀它的 Go 測試（`./internal/wwd/...`、`./cmd/wwd/`、`./cmd/pdx/`、`./cmd/pdx/plugin/`）。只加兩個 `local` task，不需要重裝 wwd。

測試用臨時目錄裡的假 repo 驗每一種判定，另有一條對真 repo 跑，那一條就是守門本身。

## 8. lead 的決定（2026-12-29）

1. `go-response-helper` 數定義不數呼叫，與 `internal/httpx` 一起出；禁的每個名稱都要有對應的寫法可用（§5.5）。
2. `file-lines` 對現在在門檻以下的既有檔也套新檔門檻（§5.1）。
3. SPA 不另設入口、mod 的 JS 納入、`time.Sleep` 以套件目錄計數：同意。
