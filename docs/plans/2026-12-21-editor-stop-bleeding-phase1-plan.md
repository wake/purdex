# 編輯器止血 第 1 期（安全寫入）實作 plan

Spec：`docs/specs/2026-12-21-editor-stop-bleeding-spec.md` §5。本檔只寫「怎麼做」與 spec 沒寫到的決定。

四張 PR，依序：**1a** daemon → **1b1** SPA 基準與排隊 → **1b2** SPA 對帳與橫幅 → **1c** 草稿。
原本的 1b 拆成兩張：1b1 不改變使用者看得到的行為，所以停在 1b1 出版也安全；`expect` 要到 1b2 才送，因為沒有橫幅就擋存檔，使用者會沒有出路。

## 現況（2026-12-21 盤點，行號以現場為準）

- `internal/module/fs/handler.go`：write 200-264 就地 `Truncate`＋`Write`，沒有鎖、fsync、備份；rename 364-387 直接 `os.Rename`，會蓋掉目標；stat 267-292 用 `os.Stat`。fs module 的 `Init` 沒有存設定，拿不到 `DataDir`。
- `errors.go` 的 `fsError`／`fsErrorCode` 已涵蓋所需錯誤碼，只缺 `changed`、`missing`。
- CORS（`internal/middleware/middleware.go:160`）沒有 `Expose-Headers`。`/api/fs/*` 不在裝置白名單，`TestDeviceAllowed_NoFsRoutes` 守著；本期不增路由。
- `golang.org/x/sys` 已是直接相依。repo 沒有 `RenameatxNp`／`Renameat2` 的先例；分平台檔案有（例：`internal/module/session/home_reader_{darwin,linux}.go`）。
- 按 key 的鎖有 `internal/module/team/approval_lock.go` 的 `keyedMutex`（未匯出、引用計數）。
- SPA 選填能力要在兩處各自轉送才有效：`fs-backend-daemon.ts` 的 `createDaemonBackendForHost`、`register-modules/fs-backends.tsx` 的代理。
- 外部變更 effect（`EditorPane.tsx:188-243`）：髒的時候只 `console.warn`，其他錯誤全吞。
- **存檔途中改名會把舊檔又建出來**：改名不進存檔的隊伍，daemon 的 write 帶 `O_CREATE`；新檔留著舊內容，`markSaved(舊 key)` 找不到 buffer。
- App 關閉、`spa:reload`、dev update 都沒有通知頁面的機制，草稿只能靠持續寫入。

## PR 1a：daemon

**1a-1 戳記與讀取標頭。** `stamp.go`＋`stamp_darwin.go`（`Ctimespec`）／`stamp_linux.go`（`Ctim`）：`<mtime ns>-<ctime ns>-<size>`。read 在讀之前對同一個 fd 取戳記；`head`、`full` 不帶標頭。`stat` 跟隨連結（維持 `os.Stat`）並加 `stamp`。CORS 加 `Access-Control-Expose-Headers`。

**1a-2 寫入的目標與鎖。** 解開符號連結得到真正的路徑；檔案不存在時解開父目錄再接檔名；連結指向不存在的檔案時沿 `Readlink` 走到底（上限 40 層），維持今天「寫穿連結」的行為。鎖以解開後的路徑為 key，`keyedMutex` 的做法在本 package 重寫一份最小的，不跨 package 匯出。

**1a-3 前置條件。** 在鎖內讀現在的內容比對，結果照 spec 的表。`expect` 兩個欄位都沒有或都有 → 400。磁碟上的檔案超過大小上限 → 當成 `changed`。沒帶 `expect` 照舊直接寫。200 的本體在有沒有 `expect` 時相同。

**1a-4 原子寫入。** 照 spec，另加三條：
- **先以 `O_WRONLY` 打開既有檔案再關掉**，確認有寫入權限。改名換檔只看目錄權限，少了這步，唯讀檔案（今天會回 `permission_denied`）會被蓋掉。
- 暫存檔套用原檔的權限與 xattr（Linux 的 ACL 也在裡面）；xattr 個別失敗就略過。macOS 的 ACL 不在 xattr 裡，不保留，寫進程式註解。
- 暫存檔名 `.<檔名>.pdx-<隨機>`，`O_EXCL`；任何失敗都刪掉它。
- 就地覆寫的備份放 `<DataDir>/fs-recovery/`，目錄 0700、檔案 0600。備份含檔案內容，**不進 log**。

**1a-5 改名不覆蓋。** darwin `unix.RenameatxNp(…, RENAME_EXCL)`、linux `unix.Renameat2(…, RENAME_NOREPLACE)`；`ENOTSUP`／`EINVAL`／`ENOSYS` 退回先 `Lstat` 再改名。「只改大小寫」的條件是同一個目錄、`EqualFold`、而且 `os.SameFile`，三者都要：只看 `SameFile` 會把兩個硬連結誤認成同一個檔，而 `rename` 對它們什麼都不做。兩個路徑的鎖依字串順序取，避免互等。

**測試**：spec §8 的 daemon 清單，加上：唯讀檔案仍被拒且內容不變、指向不存在檔案的連結、xattr 保留、兩個寫入帶同一個 `expect` 只有一個成功、硬連結改名回 `exists`、錯誤訊息與 log 不含檔案內容。寫入失敗用可替換的欄位注入，不靠把磁碟塞滿。`pdx test go-race ./internal/module/fs/`。

## PR 1b1：SPA 基準與排隊

- `lib/fs-backend.ts` 加 `SupportsSafeWrite` 與 `supportsSafeWrite`；daemon 後端實作，兩處轉送。沒有標頭 → `meta: null`。
- **沿用 `lastStat` 這個欄位名**，型別擴成 `{ mtime; size; stamp?; sha256? }`。spec 的 `base` 只是改名，會動到十幾個測試檔而沒有好處；spec 同步更正。
- 載入改用 `readWithMeta`，基準與內容來自同一次讀取（A4）。沒有能力的後端改成**先 stat 再 read**：中間被改時基準是舊的，之後一定會偵測到。
- 存檔與改名共用一條隊伍：`afterPreviousSave` 移到 `lib/editor-file-queue.ts`，以 key 排隊，改名也走它。排到的工作要在執行時重新讀 store 決定路徑，不用閉包裡的。
- 逾時：載入 30 秒、存檔 60 秒，用 `AbortController`＋`setTimeout`（repo 慣例，fake timers 推得動）。有逾時後拿掉隊伍的 60 秒上限。
- 先寫的重現測試：存檔途中改名（寫入先到、改名先到兩種順序）、載入途中檔案被改、存檔永遠不回應。

## PR 1b2：SPA 對帳與橫幅

- `lib/editor-reconcile.ts`：`reconcileWithDisk(key)`，照 spec 六步；排進同一條隊伍，所以不會看到自己寫到一半的結果。同一 key 同時只跑一次。
- store 加 `conflict` 與 `lastSent`（逾時未決的內容）。
- 存檔送 `expect`；基準沒有 `sha256` 時照 spec 先 stat 比對。未命名檔第一次存檔送 `{ missing: true }`。
- `EditorConflictBanner`：沒有可沿用的橫幅元件（`HostConfigNotice` 只能放文字），新做一個，樣式沿用它的 `NOTICE`。圖示用 Phosphor。文案加進 en／zh-TW。
- 比較用 `DiffView`，props 不變。
- B9（Live Mode 旗標卡住）：先寫測試；讀碼看起來在 `onChange` 沒有真的改變內容時會殘留，要重現才修。
- 用真的 `TabContent` 測：橫幅出現後切走再切回仍在、四顆按鈕各自的結果、覆寫途中磁碟又變。

## PR 1c：草稿

- 用既有的 `openIDB`（`lib/storage/idb.ts`），庫名 `pdx-editor-drafts`；測試用 `fake-indexeddb` 與 `FakeLockManager`。
- 視窗 id 沿用 `leaderWindowId()`。
- **沒有 `navigator.locks` 時（http 的開發版頁面）不存草稿**，行為與今天相同：分不出另一個視窗還在不在，就可能把別人正在編輯的內容拿走。正式 App 走 `app://`，有這個能力。
- 移到另一個視窗：分頁與整個工作區兩條都要先寫完草稿再送出。目前工作區那條完全沒處理未存內容。分頁「併到另一個視窗」在 SPA 沒有入口，不做。
- 草稿寫入失敗（空間不足）：不擋編輯，提示一次。

## 順序與風險

- 沒有新能力的後端有兩個：In-App 與 Electron 的本機檔案（`fs-backend-local.ts`）。都走 stat 比對，這期不改它們。
- App 比 daemon 新：`readWithMeta` 拿不到標頭，走 stat 比對；daemon 比 App 新：多出的標頭與本體沒人看。兩個方向都要有測試。
- 改名不覆蓋是行為改變。盤點過的呼叫端（改名流程、檔案樹尚未存在）都把「已存在」當錯誤處理。
- 每張 PR ≤800 行。1b2 若超過，橫幅元件與文案先獨立成一張。
