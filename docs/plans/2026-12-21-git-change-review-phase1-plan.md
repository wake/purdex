# Plan — git 變更檢視第 1 期：daemon 的 status 與 worktrees

Spec：`docs/specs/2026-12-21-git-change-review-spec.md`（§3.1、§3.2、§3.4～§3.7）。一張 PR，五個 task，一個 task 一個 commit，先寫會失敗的測試。
file 端點（§3.3）是第 2 期，這裡不做。

codex 審過一輪（job `task-mxwkrn66-x4hatd`，10 條）。採納 #1（file 只認最近一次 status 的檔案，spec §3.3）、#3～#10；
#2 部分駁回：repo 只能選用、不能定義 filter 的命令，全域 filter 照常，理由寫進 spec §3.5。

## 測試

- 開發中：`pdx test go-pkg ./internal/module/git/`；Task 1 另跑 `./internal/module/nex/`。
- PR 前（併入最新 `origin/main` 之後）：`pdx test go-changed ./internal/module/git/ ./internal/module/nex/ ./internal/convfeed/ ./internal/core/ ./cmd/pdx/`、
  `pdx test go-race ./internal/module/git/`、`pdx test execstat-guard`、`pdx test lint`。
- git 測試在 `t.TempDir()` 建真的 repo，建置用的 git 帶 `GIT_CONFIG_GLOBAL=/dev/null`、`GIT_CONFIG_NOSYSTEM=1` 與固定的作者身分。解析器一律用真的 git 輸出驗證，不手寫假輸出。

## Task 1 — worker 的 cwd

- `internal/convfeed/exec_owner.go`：`ExecOwner` 加 `Cwd string`。
- `internal/module/nex/conversation_owner.go`：`ownerCacheEntry` 加 `cwd`，`scanOwner` 填 `e.Cwd`，`LiveWorker` 帶出（含快取命中時）。
- 測試：在既有的 `LiveWorker` 測試旁加一則，第一次查與快取命中都有 cwd。

## Task 2 — 執行函式與 repo 定位

檔案：`internal/module/git/run.go`、`repo.go`。

- `type runner struct { git string }`；`func (r runner) run(ctx, tag, dir string, extraEnv []string, args ...string) ([]byte, error)`：照 spec §3.5 組環境與固定參數。
  stdout 上限 8 MiB，超過時取消行程並回 `errOutputLimit` 連同已讀到的內容；stderr 截 500 bytes，只寫 log。
- 錯誤分類：ctx 逾時 → `errTimeout`；`exec.ErrNotFound` → `errNoGit`；其餘非零結束 → `*gitError{exit}`。
- `localFilterEnv(ctx, dir)`：spec §3.5 的 filter 覆寫，回 `GIT_CONFIG_COUNT` 等環境變數。沒有符合項目時 git 結束碼是 1，視為空。名稱可以含點，取第一個與最後一個點之間。
- `openRepo(ctx, cwd) (*repo, error)`：rev-parse ＋路徑邊界（spec §3.1），並一次取好 filter 環境；`repo{root, commonDir, env}`，兩個路徑都解開 symlink。
- 測試：
  - 一般 repo、子目錄、linked worktree（root 是 worktree 自己）、非 repo、cwd 不存在；路徑含空白與中文。
  - `core.worktree` 指到 repo 外 → `errNotRepo`。
  - `filter.evil.clean`、`filter.a.b.process`、`core.fsmonitor`、`diff.external`、`diff.x.textconv` 都設成 `touch <哨兵檔>`，由 runner 直接跑這一期用到的每一種 git 指令（`diff`、`ls-files`、`status`），哨兵檔都不存在；另有對照：把覆寫拿掉時 filter 的哨兵檔會出現（證明測試有效）。
  - 全域設定（`GIT_CONFIG_GLOBAL` 指到暫存檔）裡的 filter 照常執行。
  - 輸出上限與逾時：`runner.git` 指到測試寫的 shell script。
  - 環境裡有 `GIT_DIR`、`GIT_INDEX_FILE` 時不受影響。

## Task 3 — status

檔案：`status.go`、`parse.go`。

- 每筆檔案另存舊模式、新模式與舊 oid（不進 JSON），第 2 期要用。
- `parseDiff([]byte) (files, error)`：讀 `--raw --numstat -z` 的混合輸出。`:` 開頭是 raw 記錄（`R` 多吃一個路徑），否則是 numstat（改名時計數欄的路徑是空的，後面接兩個路徑）。以新路徑合併；`-` 是二進位；`U` 優先於同路徑的其他記錄；`T` 併入 `modified`。截斷的尾巴丟掉不報錯（輸出上限時用）。
- `resolveBase(ctx, repo)`：一次 `for-each-ref`，照 spec §3.2 的順序取第一個；`merge-base`。
- `untracked(ctx, repo)`：`ls-files`，略過 `/` 結尾；行數以 `os.Root` 開一般檔案來數，symlink 算 1 行，二進位標記，套用每檔與合計上限。沒有結尾換行的最後一行也算一行（與 git 一致）。
- `status(ctx, repo, scope) (Status, error)`：組合、排序、截到 1,000。空 tree 的 oid 用 `git hash-object -t tree --stdin` 取得，不寫死（sha256 repo）。
- 測試（表格式，真 repo）：
  - 修改、staged 新增、未追蹤、刪除、改名（含改名後又改內容）、二進位、型別改變、中文與含換行的檔名、空檔、無結尾換行。
  - 同一檔案 staged 之後又改：只有一列，行數是對 HEAD 的合計。
  - 合併衝突 → `conflicted`，只有一列。
  - 還沒有 commit 的 repo：`uncommitted` 正常，`base` → `no_base`。
  - `base`：分支上 2 個 commit＋未提交改動合在一起；基準分支另外前進的 commit 不出現；`origin/HEAD`、只有 `origin/master`、只有本地 `main`、都沒有，各一則。
  - detached HEAD：`branch` 是空字串。被忽略的檔案、內嵌 repo 不出現。使用者設了 `diff.relative=true`、`diff.noprefix`、`diff.mnemonicPrefix` 時結果不變。
  - 1,001 個未追蹤檔 → 1,000 列與 `truncated`。
  - 執行前後 `.git/index` 的 bytes 與 mtime 不變。

## Task 4 — worktrees

檔案：`worktrees.go`。

- 解析 `git worktree list --porcelain -z`；排除 `bare`、`prunable` 與目錄不存在的。
- 排序：目前的第一，其餘依各自 index 檔（`<gitdir>/index`）的 mtime 新到舊，讀不到的排最後。`locked` 帶出。
- `changed`：依這個順序逐一（不並行）`git status --porcelain=v1 -z --untracked-files=normal`，每個 worktree 自己取 filter 環境；5 秒預算；單一失敗是 `null`，不影響其他。改名記錄算一個檔案。
- 快取 30 秒，鍵是 common dir；`current` 在取出時依請求的 root 計算，不進快取；過期的項目在寫入時清掉。
- 測試：四個 worktree（乾淨、有改動、鎖定、目錄被刪）；目前的在第一個，其餘依 index mtime；`locked` 正確；預算用完 → 其餘是 `null`（注入時鐘或預算）；30 秒內第二次查詢沒有新的 git 行程（以 `execstat.Tags()` 的計數驗證）；從另一個 linked worktree 問時命中同一份快取，而且 `current` 與排序正確。

## Task 5 — 模組、路由、能力

檔案：`module.go`、`handler.go`、`cmd/pdx/main.go`、`internal/core/info_handler.go`、`info_handler_test.go`、`cmd/pdx/device_scope_test.go`。

- 模組依賴 `agent`；從 registry 取 `agent.module`（介面只宣告 `ConfirmedOwners`），worker 在請求時才取 `convfeed.ExecOwnerKey`（軟依賴，寫法照 `conversation/exec_owner.go`）。
- 順序：驗證 provider、session id、scope → 查 owner → 取得名額 → 開 repo → 執行。任何驗證失敗時不起 git 行程。
- 名額：容量 2 的 channel，最多等 5 秒；worktrees 也占一個名額。取得名額後建立 10 秒 deadline 的 context，涵蓋這個請求的所有 git 行程。
- 相同 `(root, scope)` 的 status 共用：做法照 `execOwnerCache.do`（自己的 context，不綁第一個呼叫者），不加快取。跟著等的人不占名額。
- 錯誤對照 spec §3.6 的表，一個函式集中轉換。
- `capabilities` 加 `git.status.v1`；`info_handler_test.go` 的完整清單跟著加。
- `device_scope_test.go` 的禁止清單加兩條 git 路由。
- 測試：
  - handler 用假的 owner source：每個錯誤碼一則；多個 owner 取 `LastSeenAt` 最大的；終端機沒有時問 worker；終端機查詢失敗 → 503，且不問 worker。
  - 兩個同時的相同請求只跑一組 git；第一個呼叫者取消，第二個仍拿到結果。名額滿時回 `busy`。每個行程各自不超時、合計超過期限 → `git_timeout`（期限可注入）。
  - 回應與錯誤內容不含 stderr。
  - 真模組註冊：沿用 `realDaemonMux`，兩條路由都由這個模組處理、`/api/info` 有 `git.status.v1`。

## 完成前自查

- 新增的行程全部經過 `execstat`；全模組沒有任何會寫入 repo 的指令。
- diff 行數若超過 800，先看能不能刪，再向 lead 說明（檔案數在 20 以內）。
