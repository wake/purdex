# Plan — git 變更檢視第 2 期：daemon 的 file（某個檔案兩側的內容）

Spec：`docs/specs/2026-12-21-git-change-review-spec.md`（§3.3、§3.5～§3.7）。疊在第 1 期（PR #4027）上，一張 PR，三個 task，一個 task 一個 commit，先寫會失敗的測試。
全部在 `internal/module/git/`，加上能力清單與裝置權限兩個測試。不含 docs 控制在 800 行左右，超過就照 task 拆成兩張。

codex 審過一輪（job `task-mxwm22cm-9irwjr`，5 條）。採納 #2～#5；#1（不要把路徑傳給 `ls-tree`）部分駁回：那是 git 自己列出、daemon 記下的路徑，在 `--` 之後且關掉 pathspec 語法；
改列整棵 tree 再比對，大 repo 會撞到 8 MiB 上限。spec §3.5 的句子已寫精確。

## 測試

- 開發中：`pdx test go-pkg ./internal/module/git/`。
- PR 前（併入最新 `origin/main` 之後）：`pdx test go-changed ./internal/module/git/ ./internal/core/ ./cmd/pdx/`、`pdx test go-race ./internal/module/git/`、`pdx test execstat-guard`、`pdx test lint`。
- 用 `t.TempDir()` 裡真的 repo，沿用 `helpers_test.go`。

## Task 1 — 記住最近一次 status

檔案：`module.go`（`runStatus`）。

- `Module.snaps []snapshot`，`snapshot{root, scope, rev string; files map[string]file}`，由 `m.mu` 保護。`runStatus` 成功後放到最後面，同 `(root, scope)` 的舊的拿掉，超過 16 份丟最前面的。存的是值，不與回應共用指標。
- `m.lookup(root, scope, rev, path) (file, bool)`。
- 測試：對不上 `rev`、`scope`、`root`、`path` 任何一個都找不到；第二次 status 蓋掉第一次；第 17 個把第 1 個擠掉；status 失敗不動原本那份。

## Task 2 — 讀兩側

檔案：`file.go`（新）、`status.go`（`readCapped` 改用共用的開檔函式）。

- 原始側 `(r runner) original(ctx, rp, rev string, f file) (data []byte, tooLarge bool, err error)`：
  - 舊 oid 全是 0，或未追蹤 → 空。
  - 狀態是衝突而且沒有舊 oid：`git diff` 不列「內容剛好等於 rev」的衝突檔（實測）。以 `ls-tree -z <rev> -- <path>` 取 oid（環境加 `GIT_LITERAL_PATHSPECS=1`；`path` 用記下的那份，不用請求裡的字串）；沒有輸出或不是 blob → 空。
  - `cat-file -s <oid>` 先看大小，超過 2 MiB → `tooLarge`，不讀內容；否則 `cat-file blob <oid>`。`run` 不必支援 stdin，所以不用 `--batch`；spec §3.3、§3.5 已跟著改。
- 修改側 `readWorktree(root, path string) (data []byte, tooLarge bool, err error)`：
  - 逐層往下：對每個上層元件 `Lstat`，不是目錄（含 symlink）→ 視為不存在；`OpenRoot` 之後用 `os.SameFile` 核對開到的就是剛才看到的那個，擋掉中途被換成 symlink。
  - 最後一段：symlink → `Readlink` 的字串；一般檔案 → `O_RDONLY|O_NONBLOCK` 開檔，同一個 fd 上 `Stat`，與 `Lstat` 的 `os.SameFile`、是一般檔案、大小不超過 2 MiB；其餘型別與不存在 → 空。
  - 只有 symlink、`ENOENT`、`ENOTDIR`、不是目錄的上層元件算「不存在」，回空；上層或檔案本身的權限不足、I/O 等其他錯誤要回錯誤，不可當成空白（否則畫面會說整個檔案被刪了）。
- `kind` 的判定順序：舊或新模式 `160000` → `submodule`（不讀內容）；任一側太大 → `too_large`；任一側前 8,000 bytes 有 NUL 或不是有效 UTF-8 → `binary`；否則 `text`。
- 測試：
  - 修改、新增、刪除、未追蹤、改名（原始側是舊路徑的內容）、`git rm --cached` 後還在的檔案、從子目錄的工作目錄問。
  - 衝突：工作目錄有衝突標記；改回與 HEAD 相同（兩側都是 HEAD 的內容）；檔名像 pathspec（`:(top)x`、`*`）。
  - symlink 的目標改變；檔案變成 symlink；上層目錄在 status 之後被換成指向 `.git` 或 repo 外的 symlink → 空，不洩漏內容；檔案換成 FIFO → 立刻回空，不卡住。
  - 剛好 2 MiB 是 `text`，多 1 byte 是 `too_large`（兩側各一）；NUL → `binary`；第 8,000 byte 之後的 NUL 仍是 `text`；非 UTF-8 → `binary`；submodule。
  - 檔案權限 000、上層目錄權限 000 → 都是錯誤，不是空的。
  - 沿用第 1 期的哨兵測試：`cat-file` 與 `ls-tree` 都不會觸發 repo 自帶的 filter、fsmonitor、textconv。

## Task 3 — 路由、能力、權限

檔案：`handler.go`、`module.go`、`internal/core/info_handler.go` 與它的測試、`cmd/pdx/device_scope_test.go`。

- `GET …/git/file?scope=&root=&rev=&path=`。順序：provider、session id、scope → 查工作目錄 → 取名額 → `openRepo` → `root` 不等於 `rp.root` 回 409 `root_changed` → `lookup` 找不到回 409 `stale_rev` → 讀兩側。`scope` 省略時同 status，是 `uncommitted`。
- 回應 `{path, kind, original, modified}`；非 `text` 時回應裡沒有 `original`、`modified` 這兩個欄位；`text` 時兩個都在，不存在的那側是空字串。
- 能力 `git.file.v1`，無條件宣告；裝置權杖對 status、worktrees、file 三條都回 403，列在同一則測試。
- 測試：成功一則；`root_changed`（同一個對話換到另一個 worktree）；沒問過 status 就問 file、沒有變更的檔案、被忽略的檔案、`.git/config`、`../x`、絕對路徑，全部 `stale_rev`；`bad_scope`；名額用完回 `busy`；期限涵蓋整個請求：`runner.git` 指到每次都慢一點的 script，單一行程不會逾時、加起來會，回 504 `git_timeout`；回應不含 git 的 stderr。

## 合併之後

App 還不用這條（第 3 期）。給第 3 期的提醒：檔名不是有效 UTF-8 的檔案，JSON 帶不回原本的路徑，會一直是 `stale_rev`；App 重抓一次 status 還是 `stale_rev` 就停，不可無限重試。
