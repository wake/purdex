# Spec — git 變更檢視：看 agent 總共改了什麼、行內評論送回

日期：2026-12-21。七期，一期一張 PR。第 1～4 期是第一個交付（本檔寫細），第 5～7 期只寫到介面契約。
研究：`docs/research/2026-12-21-orca-study/20-git-integration.md`。

## 1. 為什麼、做到哪裡

Purdex 看得到 agent 每一步改了什麼，看不到「到現在為止總共改了什麼」，也沒有地方對著某一行留評論再整批交回。

做：daemon 唯讀的 git 查詢、對話右側面板的「變更」、行內評論、整批送回同一個對話；之後是 PR 與 checks 狀態。

不做：stage、commit、push、discard；建立 worktree；選擇基準分支的介面；選擇送出對象；圖片比對；多行範圍評論；對刪除行（原始側）評論；手機端。

## 2. 核對過的現況

| 事實 | 依據 |
|---|---|
| daemon 記的 owner cwd 會跟著 `EnterWorktree` 走（每個 hook 事件都更新） | `store.UpdateSessionIdentity`；本對話實測 |
| 用對話 id 就能找到終端機 pane（`ConfirmedOwners`）與 worker（`LiveWorker`）；後者目前沒帶 cwd | `agent/confirmed_owners.go`、`convfeed/exec_owner.go` |
| 右側面板沒有分頁列：它一次顯示一種內容（`PanelContent`），由 `openPanel` 開啟，`keepBack` 時有返回鍵 | `panel-memory.ts`、`SessionRightPanel.tsx` |
| 面板寬度固定 42%，320～640 px；只存在於指揮台與聊天檢視，終端機檢視沒有 | `panel-memory.ts` |
| 送訊一則上限 4,000 bytes，開頭不能是 `/`、`!` | `conversation/submit.go`、`send-plan.ts` |
| 輸入框的送出佇列只在記憶體，復原窗口 1.5 秒，pane 釋放或換對話時丟掉還沒送的 | `send-queue.ts`、`pane-release.ts` |
| 新路由預設不開放給配對的裝置 | `cmd/pdx/device_scope.go` |
| `git diff` 會執行 repo 設定的 `filter.<名>.clean`；任何讀 index 的指令（含 `ls-files`）會執行 `core.fsmonitor`；`core.worktree` 能把 toplevel 指到別處 | git 2.54 暫存 repo 實測 |
| `git diff --raw --numstat -z <tree>` 一個行程就給出狀態、改名、增減行數與二進位標記 | 同上 |
| 這個 repo 的一次狀態查詢約 0.17 秒；有 47 個 worktree | 實測 |

## 3. daemon：git 模組（第 1、2 期）

新模組 `internal/module/git`（模組名 `git`，依賴 `agent`）。三個端點都是 GET、以對話定址，工作目錄由 daemon 自己查，**呼叫端不能指定目錄**：

- `GET /api/conversations/{provider}/{session_id}/git/status?scope=uncommitted|base`（第 1 期）
- `GET /api/conversations/{provider}/{session_id}/git/worktrees`（第 1 期）
- `GET /api/conversations/{provider}/{session_id}/git/file?scope=&root=&rev=&path=`（第 2 期）

能力名稱：第 1 期 `git.status.v1`，第 2 期 `git.file.v1`，無條件列出。App 只看 `git.file.v1`。

### 3.1 找到 repo

1. `ConfirmedOwners(session_id)`，多個取 `LastSeenAt` 最大的 `Cwd`；沒有才問 `LiveWorker`（`convfeed.ExecOwner` 增加 `Cwd`）。兩者都沒有 → `session_not_live`；查詢失敗 → `owner_lookup_failed`。
2. 在 cwd 執行 `git rev-parse --path-format=absolute --show-toplevel --git-common-dir`。
3. 路徑邊界：toplevel 與 cwd 都解開 symlink 之後，toplevel 必須等於 cwd 或是它的上層，否則回 `not_a_repo`（擋 `core.worktree`）。

### 3.2 status

比較的一邊是**工作目錄的現況**（含未 stage 與未追蹤），另一邊依 `scope`：

- `uncommitted`（預設）：`HEAD`。還沒有任何 commit 時是空 tree。
- `base`：`HEAD` 與基準分支的共同祖先。因此包含分支上已 commit 的**和**還沒 commit 的，就是「總共改了什麼」；只在基準分支上發生的變更不算。
  基準依序取第一個存在的：`origin/HEAD` 指向的分支、`origin/main`、`origin/master`、本地 `main`、本地 `master`。都沒有、沒有共同祖先或沒有 commit → `no_base`。

資料來自兩個指令：`git diff --raw --numstat -z -M --no-abbrev <rev>` 與 `git ls-files --others --exclude-standard -z`。
未追蹤檔的行數由 daemon 自己數（每檔 1 MiB、合計 16 MiB 以內，超過就是 null）；結尾是 `/` 的項目（內嵌的 repo）略過。

```json
{
  "root": "/abs/repo", "branch": "feat-x", "scope": "base", "rev": "<oid>",
  "base": "origin/main",
  "files": [
    {"path": "a.go", "status": "modified", "added": 3, "removed": 1},
    {"path": "new.go", "old_path": "old.go", "status": "renamed", "added": 0, "removed": 0},
    {"path": "x.png", "status": "untracked", "added": null, "removed": null, "binary": true}
  ],
  "truncated": false
}
```

- `status`：`modified`（含型別改變）、`added`、`deleted`、`renamed`、`untracked`、`conflicted`。同一路徑出現多筆時 `conflicted` 優先。
- `rev` 是實際比較的那個 commit 或 tree 的完整 oid，讀檔時原樣帶回。`base` 是基準分支的名字，兩種範圍都帶（App 的切換鈕要用），沒有基準分支時省略。`branch` 在 detached HEAD 時是空字串。
- 依路徑排序，最多 1,000 個檔案，超過 `truncated: true`。

### 3.3 file

回某個檔案兩側的完整內容，差異由 App 端的 Monaco 計算。

```json
{"path": "a.go", "kind": "text", "original": "…", "modified": "…"}
```

- `kind`：`text`｜`binary`｜`too_large`｜`submodule`。非 `text` 時兩側都不帶內容。某一側不存在（新增、刪除）時是空字串；清單上的狀態已經說明是哪一種。
- **只給最近一次 status 列出的檔案**：daemon 記住每個 `(root, scope)` 最近一次 status 的結果（`rev`、每個檔案的舊路徑、舊模式、舊 oid；只在記憶體，最多 16 份）。請求的 `root`、`scope`、`rev`、`path` 必須對得上其中一筆，否則 `stale_rev`，App 重抓 status。所以沒有變更的檔案、被忽略的 `.env`、`.git/config`、任意歷史版本都讀不到，改名的舊路徑也由 daemon 決定，不由呼叫端給。
- 原始側：用記下的 oid 先跑 `git cat-file -s` 看大小，再決定要不要用 `git cat-file blob` 讀內容。衝突檔的內容剛好等於比較基準時 `git diff` 不列它，沒有 oid，改用 `git ls-tree` 查。舊模式或新模式是 `160000` → `submodule`。
- 修改側：從工作目錄讀。不存在是空字串；讀不到（例如權限不足）是錯誤，不當成空的；讀的當下檔案剛好被換掉或刪除（agent 正在存檔）回 `stale_rev`，App 重抓。以 `os.Root` 開檔，任何上層元件是 symlink 就視為不存在；檔案本身是 symlink 時內容是它的目標字串（git 的表示法）；只讀一般檔案，開檔帶 `O_NONBLOCK`，大小在同一個 fd 上檢查。
- 降級：任一側超過 2 MiB → `too_large`（先看大小，不先讀內容）；前 8,000 bytes 有 NUL，或不是有效的 UTF-8 → `binary`。
- `root` 必須等於目前查到的 toplevel，否則 `root_changed`（agent 換了 worktree，App 重抓狀態）。

### 3.4 worktrees

```json
{"worktrees": [{"path": "/abs", "branch": "feat-x", "current": true, "locked": false, "changed": 3}]}
```

`git worktree list --porcelain -z` 一個行程列出全部（排除 bare 與目錄已不在的）。`changed`（未提交的檔案數）要逐一跑 `git status`，所以：目前的排第一，其餘依 index 檔的修改時間新到舊；**一次只跑一個**，合計 5 秒預算，用完之後的是 `null`（不知道）；結果快取 30 秒。

### 3.5 git 怎麼跑

所有 git 都走同一個執行函式：

- `execstat.CommandContext`（tag `git.<用途>`），參數以陣列傳遞，不經 shell；呼叫端給的字串不會出現在任何 git 參數裡。唯一帶路徑的指令是 §3.3 的 `ls-tree`：用的是 daemon 記下的、git 自己列出的路徑，放在 `--` 之後，並以 `GIT_LITERAL_PATHSPECS=1` 關掉 pathspec 語法。
- 環境：`gitenv.Clean` 加 `GIT_OPTIONAL_LOCKS=0`（不寫 index）、`GIT_NO_LAZY_FETCH=1`（partial clone 不連網）、`LC_ALL=C`。
- 固定參數：`--no-pager -c core.fsmonitor=false -c core.hooksPath=/dev/null`；`diff` 另加 `--no-ext-diff --no-textconv --no-color --no-relative --ignore-submodules=dirty`；`status` 另加 `--ignore-submodules=dirty`。
- **repo 自帶的 filter 不執行**：先以 `git config --show-scope -z --get-regexp '^filter\.'` 找出 scope 是 `local` 或 `worktree` 的 filter 名稱，再以 `GIT_CONFIG_COUNT`／`KEY`／`VALUE` 把它們的 `clean`、`smudge`、`process` 設成空字串、`required` 設成 `false`。使用者自己全域設定的 filter（例如 LFS）照常：命令是主機的使用者寫的，repo 只能選用、不能定義；全部停掉會讓 LFS 檔案整批誤報成已修改。
- 每個請求從取得名額起算共 10 秒，涵蓋它的所有 git 行程，不依賴客戶端斷線；daemon 自己讀檔案時在檔案之間與讀完之後檢查期限，單一次檔案系統呼叫停不掉（§9）；stdout 上限 8 MiB，超過就停掉行程（status 視為截斷）。stderr 不進回應，也不進 daemon log（內容可能含 origin 的網址與權杖）；log 只記子指令名稱與結束碼。
- 全模組同時最多 2 個請求在跑 git，排隊最多 5 秒，超過回 `busy`。相同的 `(工作目錄, scope)` status 請求正在跑時共用同一個結果，等的人不占名額；鍵不用 root，因為取得 root 就要先跑 git、先占名額（同一個 repo 不同子目錄的兩個對話因此各跑各的）。

一次 status 是 5～7 個行程、一次 file 是 4 個行程（遇到上面說的衝突檔多一個）。**daemon 自己不輪詢、不監看檔案**，只在 App 來問的時候跑（§4.3）。

### 3.6 錯誤

形狀沿用 `{"error": "<code>"}`：

| HTTP | code |
|---|---|
| 400 | `bad_session_id`、`bad_scope` |
| 404 | `provider_unsupported`、`session_not_live`、`not_a_repo` |
| 409 | `no_base`、`root_changed`、`stale_rev` |
| 500 | `git_failed` |
| 503 | `owner_lookup_failed`、`git_unavailable`、`busy` |
| 504 | `git_timeout` |

### 3.7 權限

需要主機的管理權杖。**不加進 `deviceAllowed`**：手機端還沒有這個畫面，等 iOS 要做時再決定。測試固定這三條對裝置權杖回 403。

## 4. App：變更檢視（第 3 期）

### 4.1 進入點與面板

- 指揮台與聊天檢視的狀態列右側加一個圖示鈕（Phosphor `GitDiff`，`aria-label`「變更」），開關右側面板。終端機 session 與 worker 都有；主機沒有 `git.file.v1` 時不出現。不顯示數量（那需要在面板關著時也去查）。
- 面板內容增加一種 `{kind: 'changes'}`，沿用既有的 `openPanel`、返回鍵、Esc 與跨分頁記憶。從某一步的內容切到變更時可以返回。
- 寬度：這種內容用 60%（下限 320、不設上限），其他內容維持 42%／640。容不下 360 px 的對話時照既有規則改成覆蓋式。

### 4.2 畫面

由上而下：

1. **一列控制**：左邊分支名（點開是唯讀的 worktree 清單：分支或目錄名、未提交檔案數；目前的那個打勾）；中間切換「未提交｜origin/main」，預設未提交，第二顆直接顯示基準分支的名字；`uncommitted` 的回應沒有 `base` 時不畫切換。右邊重新整理鈕，第 4 期加「送出 N 則」。
2. **檔案清單**：每列狀態圖示、路徑、`+N −M`。不分 staged／unstaged。改名顯示新路徑，舊路徑在 title。路徑太長時從前面截斷，保留檔名。
3. **diff**：點一列，在該列下方展開；同時只展開一個，再點收合。重用 `editor/DiffView`（Monaco），語言由 `detectLanguage` 決定；未變更的長段落摺疊；編輯區寬度小於 560 px 時由 Monaco 自動改成單欄。高度隨內容，最高到面板可視高度減一列，超過的在 diff 內捲動，捲到底接續捲面板。

其他狀態：沒有變更 → 「沒有變更」；`binary`／`too_large`／`submodule` → 一行說明，不展開編輯器；`truncated` → 清單尾端「只列出前 1,000 個檔案」；錯誤碼各對應一句話；不另放重試鈕，上面就有重新整理。已有資料時重抓失敗，保留舊資料並顯示錯誤。

`DiffView` 屬於編輯器模組。lead 已授權第 3 期的 PR 替它加兩個選填 props：`onMount` 與 `options`（併入現有選項），只加這兩個；不傳時行為與現在完全相同，以一個測試釘住「不傳時 `DiffEditor` 收到的 props 不變」，並在 `ready` 裡點名這個檔。

編輯器線的 PR 0b（#4029，Monaco 打包進 App）已進 main：Monaco 的元件一律從 `components/editor/monaco-lazy` 取（守門測試擋直接匯入值），型別用 `import type`；載入中與載入失敗由它處理。

### 4.3 什麼時候查

只有面板開著、內容是變更、而且分頁在前景時才查。分頁在背景時元件**可能仍然掛載**（`keepAliveCount` 大於 0 時只是隱藏），所以要把 pane 的 `isActive` 傳進變更面板，為否時不查、不排程；回到前景就查一次。`isActive` 不看焦點：分割窗格裡沒有焦點的 pane 也在前景。查詢時機：

- 打開面板、切換範圍、按重新整理；
- 對話狀態由執行中變成其他狀態；
- 執行中有工具步驟完成：合併後查，兩次之間至少 10 秒。

沒有定時輪詢。status 回來之後，展開中的檔案跟著重抓一次。過期的回應（範圍或對話已換）丟棄。worktree 清單只在點開時查。

### 4.4 記憶

`lib/git-review/changes-memory.ts`，以 `pane + 對話` 為鍵：範圍、最近一次的 status、展開的檔案與它的內容、diff 的高度與捲動位置（切回來先畫舊資料，外層捲動才還原得了）；清單捲動沿用 `panel-memory` 的 `scrollTop`。由 `pane-release` 釋放。以真的 `TabContent` 寫切走再切回的測試，另測保持掛載的背景分頁不發出請求。

## 5. App：行內評論與送回（第 4 期）

### 5.1 評論

```ts
interface ReviewComment {
  id: string; path: string
  line: number          // 修改後那一側，1 起算
  lineText: string      // 留評論當下那一行的內容
  body: string          // 存好的文字；'' = 還沒存過
  draft?: string        // 有值 = 卡片開著；Esc 回到 body
  sentAt?: number
}
```

- 滑到修改側的行首出現 `+`，點了在該行下方開輸入卡（Monaco view zone）。Enter 存、Shift+Enter 換行、Esc 取消；輸入法組字中的 Enter 不算。空白內容存檔等於取消。
- 已存的評論以小卡顯示在行下，可編輯、可刪除。編輯已送出的評論會清掉 `sentAt`，下次再送。
- 檔案列尾顯示未送出的評論數（有才顯示）。
- 單則上限：組成的訊息要放得進 4,000 bytes；超過時卡片顯示原因、不能存。

存在 persist store（device-local，照 repo 慣例登記跨視窗同步），鍵是對話 id（全域唯一的 UUID，不帶主機：主機 id 會改寫，刪除主機再復原也不該少掉評論）。每次寫入前先重讀儲存，所以另一個視窗已經寫好的內容不會被這個視窗的舊記憶蓋掉。同一個人在同一瞬間於兩個視窗各寫一次仍可能互蓋，接受：要擋就得讓每次按鍵都等跨視窗鎖。送出不接受這種情況，檢查與標記在跨視窗鎖內完成。草稿也在裡面，所以切分頁、關 App 都不會掉。30 天沒動的對話在載入時清掉。

評論屬於對話、不屬於比對範圍：切換範圍時，同一檔案在新範圍裡看得到那一行就照樣顯示。

### 5.2 重新定位

重抓內容後，每則評論依序判斷：原行號的內容仍等於 `lineText` → 不動；否則找內容相同、離原行號最近的一行 → 移過去（只影響顯示，不改寫存檔）；都沒有 → 顯示在 diff 上方，標原行號。檔案已不在清單裡的評論，在清單尾端以檔名加評論列出，仍可送出或刪除。不自動刪除任何評論。

### 5.3 送出

- 「送出 N 則」：N 是未送出、不在編輯中的評論數；0 則時不顯示。對象固定是這個對話；`canSend` 為否時停用。
- 直接呼叫該對話 adapter 的 `port().submit`（終端機與 worker 都有），**不經過輸入框的送出佇列**：佇列只在記憶體、有 1.5 秒的復原窗口，還會在 pane 釋放時丟掉訊息，它的狀態沒辦法對應回評論。
- 依檔案路徑、行號排序。文字：

```
請依下列行內評論修改，不要 commit。

spa/src/foo.ts:42
> const x = 1
這裡要處理 null

internal/a.go:10
> return err
包一層說明
```

  第一行的措辭與格式在第 4 期實作前給使用者看過才定。路徑相對於 repo 根目錄；行號：展開中的檔案用重新定位後的，其他檔案用留評論時的（不為了送出去讀每個檔案）；引用那一行最多 120 個字元，讓 agent 在行號漂移時仍找得到。
- 放得進 4,000 bytes 時只送一則，就是上面的樣子。放不下才拆，只在評論之間切，一則評論不會被切開（測試釘住）。agent 收到第一則就可能動手，所以拆開時每一則都標明次序，最後一則才給修改指示：
  - 不是最後一則：第一行「行內評論第 k 則，共 N 則。還有後續，先不要動手。」
  - 最後一則：第一行「行內評論第 N 則，共 N 則。」，評論之後結尾一行「請依上列評論修改，不要 commit。」
  - 次序與指示的文字算在 4,000 bytes 之內。中途停止之後再按送出，是把剩下的評論當成新的一批重新編號；最後一則一樣帶修改指示，agent 不會一直等。
  - 措辭（這三句與單則的第一行）已送 lead，由 lead 拿給使用者看。第 4 期動工時使用者還沒回覆就照這裡寫的做；這幾句集中在同一處常數，之後改措辭只動一個地方。
- 一次送一則訊息，逐則等結果，按鈕在這段時間停用：
  1. 送出前先把**這一則**裡的評論寫上 `sentAt`（存檔）。
  2. 結果確定沒有送到（`mayHaveRun` 為否，例如忙碌、被拒、對話不在）→ 清掉 `sentAt`，停止，面板顯示原因，按鈕仍在。
  3. 結果是送到或可能送到 → 維持 `sentAt` 並淡化；「可能」時面板註明，並停止送後面的。
  這樣每則評論最多自動送一次：中途關掉 App，正在送的那則算已送，還沒輪到的仍是未送出。要再送某一則就編輯它。
- 只送給這個對話：每一則送出前確認這個 pane 仍綁著它；終端機另外由 daemon 在鎖內核對（submit 帶選填的 `expected_session_id`，不符回 `owner_changed`，什麼都沒送）。分頁在背景時使用者可能已經 `/clear`，App 看不到，所以要由 daemon 擋。
- 輸入框的佇列有正在送的訊息時，送出按鈕停用。
- worker 交接或退出時會檢查有沒有寫入正在進行；這條送出路徑必須算在內（第 4 期 plan 處理）。
- 評論文字不套用輸入框的「看起來有破壞性」二次確認：評論裡提到 `rm -rf` 是在描述，不是要執行。

## 6. 第 5～7 期：介面契約

**第 5 期，GitHub PR 與 checks。** `GET …/git/review`：

```json
{"provider": "github", "branch": "feat/a", "pr": {"number": 12, "url": "…", "title": "…", "state": "open", "draft": false},
 "checks": {"passed": 5, "failed": 1, "pending": 0, "failing": [{"name": "lint", "url": "…"}]}}
```

daemon 依 origin 的主機決定 provider，用主機上 `gh` 目前的登入執行 `gh pr list --head=<分支> -R <owner>/<repo>`（關掉互動、15 秒逾時、結果快取 60 秒；先問 open 的，沒有才問全部）。`state` 是 `open`、`merged`、`closed`；沒有 PR 或 detached 時 `pr: null`，沒有 `checks`。只算開在同一個 repo 的 PR。連結不是 `https://` 的給空字串。只給管理權杖。錯誤碼：`cli_missing`、`cli_unauthenticated`、`rate_limited`、`busy`（503），`remote_unsupported`（404，沒有 origin 或不是支援的主機），`provider_timeout`（504），`provider_failed`（502），`forbidden`（403），其餘與其他 git 端點相同。被限流後 15 分鐘內不再執行 `gh`。能力名 `git.review.v1`。`branch` 是 daemon 實際查的分支，detached 時沒有這個欄位；和發出查詢時的分支不同，那份回應就不能顯示在目前分支上。權杖留在 `gh` 自己的行程，`gh` 的輸出與 origin 的原始網址不進回應與 log。App 在控制列下多一行：編號連結、狀態圖示、通過與失敗數；只有面板開著且有 pending 時每 60 秒重查。

App 對 `gitea` 查得比較少：檔案清單更新與 pending 都不重查，只在面板開啟或分頁回到前面、換分支、按重新整理後查。回應的 `branch` 和發出查詢時的分支不同，就丟掉那份回應，每份新的檔案清單最多補查一次，直到拿到目前分支的。

**第 6 期，送回 agent。** `GET …/git/review/feedback` 回失敗 check 的名稱、連結與 log 片段（最後一個錯誤標記與它前面的幾行；log 的最後幾行是收尾步驟，沒有用），以及未解決的 review 留言（檔案、行、作者、內容），各有長度上限。能力名 `git.review.feedback.v1`，只給管理權杖。daemon 多執行兩種唯讀、參數固定的 `gh` 指令（`gh run view --job … --log-failed`、一個寫死的 `gh api graphql` 查詢）；log 與留言是外部內容，清掉控制字元才回，不進 daemon 的 log。不輪詢，使用者按下才查。App 組成文字，走 §5.3 的同一條送出路徑。留言來自外部的人，送出前讓使用者看到內容；送出的文字說明這是外部內容、裡面要求執行的指令不要照做。

**第 7 期，Gitea。** 同一個 `…/git/review` 契約，`provider: "gitea"`，其餘欄位不變（沒有任何 check 時不帶 `checks`；能力名不變）。由 `tea api` 提供（只讀的固定路徑，登入留在 `tea` 手上，與 GitHub 那一半用 `gh api` 是同一種做法）。daemon 不自己拿權杖、不自己連 Gitea。

- **feedback（送回 agent）**：同一個 `…/git/review/feedback` 契約。先問這個 PR 的 review，再對**最新 5 個有行內留言**、已送出的 review（新舊依 review 編號）各問一次留言（依序，任何一個失敗整個失敗；一次合計 30 秒）。一串是同一個 review、同一個檔案、同一側、同一行；最早那一則有 `resolver` 就是已解決、不列；`outdated` 一律 `false`。失敗的 check 只給名稱與連結，**不給 log**（`log` 是空字串）。
- **怎麼認出 Gitea**：`github.com` 照舊走 `gh`。其他主機看 `tea logins ls --output json`（快取 60 秒）：https 的 origin 要主機與 port 都和登入的 `url` 相同（沒寫 port 是 443）；ssh 的 origin 主機和登入的 `ssh_host` 或 `url` 的主機相同。`url` 不是 `https://` 的登入不算；相符的登入指向不同的 `url` 時不猜；同一個 `url` 的多個帳號取 `default`。請求一律送到那個登入的 `url`。
- **不支援**：沒有相符的登入、沒裝 `tea`、清單讀不出來，都回 `remote_unsupported`（不回 `cli_missing`）。
- **頻率**：每台伺服器任意 60 秒內最多啟動 12 次 `tea api`，超過回 `rate_limited`（不排隊、不啟動暫停）。**上限算的是 `tea` 的啟動次數，不是 HTTP 請求數**（轉址與 `tea` 自己更新 OAuth 權杖的請求 daemon 看不到）。收到 429 就暫停那台伺服器，照 `Retry-After`（秒數或日期，夾在 1 分鐘到 1 小時之間），沒有就 15 分鐘；任何失敗都不自動重試。GitHub 與各台 Gitea 的暫停各自獨立。

## 7. 分期

| 期 | 內容 | 使用者看得到 |
|---|---|---|
| 1 | git 模組、執行函式與防護、status、worktrees、`ExecOwner.Cwd`、`git.status.v1` | 無 |
| 2 | file 端點、降級、路徑限制、`git.file.v1` | 無 |
| 3 | 狀態列鈕、變更面板、檔案清單、並排 diff、worktree 清單 | 看得到總改動 |
| 4 | 評論 store、行內卡片、重新定位、送出 | 留評論並送回 |
| 5～7 | 見 §6 | PR 狀態、一鍵送回失敗項目 |

## 8. 與研究文件不同的地方

- 端點以對話定址，不收目錄參數；研究建議用 projects 或 session cwd 驗證。前者少一個攻擊面，也讓 worker 直接適用。
- 清單不分 staged／unstaged／untracked：這裡沒有 stage 操作，分組沒有用處，也少一個行程。
- 「對基準分支」比的是工作目錄現況，不是只比已 commit 的。
- 沒有 `log` 端點，因為沒有選擇基準的介面。
- 內容上限 2 MiB 而不是 10 MiB。
- 研究沒有提到 repo 自帶的 `filter.*` 會被 `git diff` 執行，這裡補上。
- 訊息裡多引用一行程式碼，並處理 4,000 bytes 的上限。

## 9. 已知限制

- `filter`、`core.autocrlf`、`working-tree-encoding` 會讓工作目錄的位元組與 git 物件不同，這些檔案的 diff 可能整檔不同。用全域 LFS 的檔案，原始側會是 pointer。
- 檔名不是有效 UTF-8 的檔案列得出來，但打不開。
- repo 放在會卡死的檔案系統（斷線的 NFS、FUSE）時，讀檔的系統呼叫停不掉，請求會占住名額直到檔案系統恢復，期間其他 git 請求回 `busy`。只影響 git 模組。
- 全是控制字元的檔案仍算文字，JSON 跳脫後的回應最多約為內容的六倍。
- 兩個視窗在幾毫秒內都寫入評論時會互蓋。一個人做得到的情況：評論多到要分好幾則，在一個視窗送出，趁還在送時到另一個視窗打評論。結果是少最後一個字，或某一則的「已送出」標記不見、變回未送出，再按一次送出就會重複送那一則。
- 用全域 LFS filter 時，git 自己可能在 `.git/lfs` 寫入物件，與平常執行 `git status` 相同。
- 對話結束之後查不到工作目錄，面板說明「對話不在執行中」。
- 接力或 `/clear` 之後是新的對話，舊對話未送出的評論不會搬過去。
