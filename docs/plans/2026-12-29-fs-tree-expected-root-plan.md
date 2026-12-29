# 檔案樹寫入比對根目錄（409 `root_changed`）實作 plan

Spec：`docs/specs/2026-12-21-editor-stop-bleeding-spec.md` §7.1.2。一張 PR，兩個 task，各自先紅再綠、各一個 commit。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 三個寫入端點共用的檢查 | `internal/module/fs/tree.go:openTree` | extend | 四個端點都經過它，根在這裡解析 | `grep openTree internal/module/fs` |
| 錯誤形狀 | `internal/module/fs/handler.go:jsonError` | reuse | `{error, code}` | 同檔 |
| SPA 讀錯誤碼 | `spa/src/lib/fs-backend-daemon.ts` 丟出的 `fsCode` | reuse | 已帶 `status`、`fsCode` | `grep fsCode` |
| 丟掉樹 | `spa/src/lib/file-tree-memory.ts:forgetTreeMemory` | reuse | 換掉記憶物件，既有的 `getTreeMemory(treeId) !== mine` 檢查自然生效 | 同檔 |
| 關面板 | `spa/src/lib/conversations/panel-memory.ts:closePanel`、`readPanel` | reuse | 樹的 key 就是 pane key | `SessionRightPanel.tsx` 的 `treeKey={paneKey}` |
| 提示 | `spa/src/stores/useUndoToast.ts:show` | reuse | 面板關了，行內錯誤沒有地方顯示 | 同檔 |

## Task 1：daemon（`internal/module/fs/tree.go`、`tree_test.go`）

- `treeReq` 加 `ExpectedRoot string` `json:"expectedRoot"`。
- `openTree` 在 `resolveSessionCwd` 成功之後、`os.OpenRoot` 之前：非空且 `!= abs` → `jsonError(w, "the session root is not the one expected", 409, "root_changed")`。訊息不含任何路徑。

測試：
1. 三個寫入各一：session 的 cwd 從 A 換到 B，改名與刪除的目標兩邊都有，新增的名稱兩邊都沒有（否則 `O_EXCL` 本來就會擋）；帶 A → 409 `root_changed`，A、B 的檔案清單與內容都沒變，回應不含兩個根的路徑。
2. 三個寫入各一：帶目前的根 → 照常成功。明確帶 `""` → 照常成功。（沒帶的由既有測試涵蓋。）
3. cwd 是符號連結：帶 `list` 回的 `root` → 成功；連結改指別處後再帶同一個值 → 409。
4. 裝置身分帶錯的根 → 仍是 403（加在既有的 `TestTree_DeviceForbidden` body 裡）。

## Task 2：SPA

- `lib/fs-tree-api.ts`：三個寫入函式的 `req` 型別加必填 `expectedRoot: string`（既有的展開寫法會放進 body）。必填讓 tsc 抓漏帶的呼叫端。
- `components/file-tree/FileTreePane.tsx`
  - `load`：回來的 `root` 和 `m.rootAbs` 不同（`rootAbs` 非 null）→ `forgetTreeMemory`，用**回應時**舊記憶的 `binding` 建新記憶；根層的回應直接用，子層的先重列根層、由它決定。沿用舊記憶的 `binding`，不用 closure 的：在途的請求可能是世代未知時發的。新記憶的 `rootAbs` 是 null，所以不會循環。被丟掉的樹其他在途請求由 `loads` 編號擋掉（既有）。
  - `submitDraft`、`submitRename`、`confirmDelete`：帶送出當下的 `rootAbs`；catch 先交給共用的 `rootChanged(e, mine)`：`fsCode === 'root_changed'` → 樹還是 `mine` 就 `forgetTreeMemory`，並在面板內容是 `files` 時 `closePanel`；一律跳 toast；回 true。
  - 「已經有這個名稱」的判斷從 `status === 409` 改成 `fsCode === 'exists'`。
  - `pendingDelete` 與 `menu` 記住打開時的 `TreeMemory` 物件，和現在的 `mem` 不是同一個就不畫（取代 `pendingDelete.binding`）。記憶的 `rootAbs` 設定後不再變，所以送出帶 `pendingDelete.mem.rootAbs` 就是開框當下的根；根換走再換回來時是新的物件，舊的框不會復活。
  - `open` 多收 `rootAbs`；`submitDraft` 成功後用 `mine.rootAbs` 開檔（回應前或重列時可能已經換了根；換成別的 session 的不開）。`deleteError` 也記住所屬的 `TreeMemory`。
  - 還原捲動的 layout effect 依賴加上 `mem`：換樹時回到 0。
- 語系 `file_tree.root_changed`（en、zh-TW）。

測試：
1. `fs-tree-api.test.ts`：三個寫入的 body 有 `expectedRoot`，URL 沒有。
2. `FileTreePane.root-changed.test.tsx`（新檔，樹經真的 `SessionRightPanel` 掛載）：
   - 重列得到不同的 `root`（根這層、子層各一）：舊的列、展開、選取、草稿、改名框都不在，畫出新根、捲動回到 0；沒有循環。晚到的子層回應不丟掉根層已確認的樹。
   - 世代未知時發出的列目錄，等待期間補上 `i`，再回不同的根：新記憶是 `i`；換成 `j` 時丟掉。
   - 丟掉之後，舊樹另一個在途的列目錄回來，不改新樹。
   - 同一個 `root` 重列：草稿與展開都還在（對照）。
   - 三種寫入收到 409 `root_changed`：面板關閉、記憶丟掉、有 toast、不顯示「已經有這個名稱」。
   - 409 回來前樹已換掉：新樹與面板留著，有 toast。409 回來前面板已切到「變更」：「變更」不關。
   - 刪除確認框開著時根換了：確認框消失、沒有送出；根再換回來也不出現。右鍵選單同樣。
   - 新增成功後的重列換了根：打開的是舊根底下剛建立的檔案。
   - `SessionPaneContent.stale-files.test.tsx`：世代未知時開的樹，分頁在背景期間世代先後成為 `i`、`j`、根也換了；切回來在重列前新增／改名／刪除，三個都送出**舊**根（畫面上的那個）。
3. 既有測試的呼叫參數補上 `expectedRoot: '/proj'`。

## 驗證（PR 層）

- Go：`pdx test go-changed ./internal/module/fs/ ./cmd/pdx/`、`pdx test lint`。沒有新的鎖或 goroutine，不跑 race。
- SPA：`pdx test spa-related -- <改到的檔> <guard 測試>`、`pdx test tsc-force`、eslint 改到的檔。改到語系檔：照慣例改跑 `spa-full`。
- 改壞法（一次一條，都要變紅）：拿掉 daemon 的比對；`load` 改回只換 `rootAbs`；`binding` 用 closure 的；`rootChanged` 不檢查 `mine`；不檢查面板內容；`pending`、`menu` 各自不比 `mem`；新增後用目前的根開檔；三個寫入各自不帶 `expectedRoot`。

## 不做

- `tree/list` 帶 `expectedRoot`：列目錄不改東西，SPA 看回應的 `root` 就夠。
- 切回分頁時強制重列：會改掉「記住的層不重列」的既有行為，而寫入有 daemon 擋（daemon 是舊版時除外，spec 的表已寫明）。
- 編輯器存檔的比對（spec 已說明）。
