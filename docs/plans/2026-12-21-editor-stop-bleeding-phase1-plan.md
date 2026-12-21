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

做完量過超過 800 行，拆成四張，停在任何一張都不比現在差：**1a1**＝1a-1～1a-3（寫入仍是就地覆寫）；**1a2**＝1a-4 原子寫入；**1a3**＝1a-5 改名＋殘留暫存檔的清除（lead 核對 #4045 時要求）；**1a4**＝1a-4b 就地覆寫的備份與還原。

1a2～1a4 要補的（我讀 diff 找到的）：
- 暫存檔名只用 `.pdx-<隨機>`，不含原檔名：檔名接近系統上限時會存不了檔。
- 換檔成功後 `fsync` 目錄失敗不算存檔失敗：內容已經換上去，而有些網路磁碟不支援這個動作。
- 不支援「不覆蓋改名」也不支援硬連結的磁碟（exFAT、部分 SMB）：新增檔案改用 `O_CREATE|O_EXCL` 直接寫目標，同樣不會蓋到別人，不能讓它變成無法新增檔案。
- 就地覆寫之前同樣要重驗路徑的 inode、戳記與連結數。
- 還原掃描：沒有 `meta.json` 的備份代表原檔還沒被動過（它最後才寫），直接刪掉。
- 沒帶 `expect` 時以 `O_WRONLY` 打開（只能寫不能讀的檔案照舊存得了）。需要讀原內容的步驟（複製 xattr、備份）讀不到時：沒帶 `expect` 且無法備份，就維持 1a1 的直接覆寫，不拒絕。
- 用這裡的失敗注入點補一個「關檔失敗就不回報成功」的測試；1a1 有做檢查但沒有測試。
- 寫入結果：就地覆寫從那個 fd 取；換檔的在 `rename` 之前就寫完、關檔並檢查，之後以路徑核對裝置、inode、大小、mtime 都相同才採用新戳記，否則回舊戳記，讓用戶端再看一次。
- 不支援「不覆蓋改名」的磁碟上新增檔案失敗時，不依檔名刪除半成品：那時路徑可能已是別人的檔案。

**1a-1 戳記與讀取標頭。** `stamp.go`＋`stamp_darwin.go`（`Ctimespec`）／`stamp_linux.go`（`Ctim`）：`<mtime ns>-<ctime ns>-<size>`。read 在讀之前對同一個 fd 取戳記；`head`、`full` 不帶標頭。`stat` 跟隨連結（維持 `os.Stat`）並加 `stamp`。CORS 加 `Access-Control-Expose-Headers`。

**1a-2 寫入的目標與鎖。** 先照舊 `MkdirAll` 父目錄（既有行為），再解開符號連結得到真正的路徑；連結指向不存在的檔案時沿 `Readlink` 走到底（上限 40 層），維持今天「寫穿連結」的行為。鎖有兩層，順序固定：先以解開後的路徑為 key，打開檔案後再以裝置號＋inode 為 key（硬連結、大小寫不分的磁碟會讓同一個檔案有不同路徑），拿到後才比對 `expect`。`keyedMutex` 的做法在本 package 重寫一份最小的，不跨 package 匯出。

daemon 自己把父目錄改名、同時又在寫裡面的檔案：不另加父子鎖。最後那次換檔會因路徑不存在而失敗、回錯誤，不會靜默掉資料。全域鎖反而會讓一個卡住的網路磁碟擋下整台主機的存檔。

**1a-3 前置條件。** 在鎖內讀現在的內容比對，結果照 spec 的表。`expect` 兩個欄位都沒有或都有 → 400。磁碟上的檔案超過大小上限 → 當成 `changed`。沒帶 `expect` 照舊直接寫。200 的本體在有沒有 `expect` 時相同。

**1a-4 原子寫入。** 照 spec，另定：
- **先以 `O_WRONLY` 打開既有檔案**，確認有寫入權限，並記下 inode 與戳記。改名換檔只看目錄權限，少了這步，唯讀檔案（今天會回 `permission_denied`）會被蓋掉。
- **換檔前重驗**路徑現在的 inode、戳記與硬連結數，和記下的不同就不換、回 `changed`（沒帶 `expect` 也一樣）。剩下的空窗只有重驗與 `rename` 之間，是 spec §5.1 寫明的極限。
- **屬性不能默默掉**。macOS：暫存檔用 `unix.Clonefile(原檔, 暫存, CLONE_ACL)` 產生再截斷重寫，權限、ACL、xattr 都在（2026-12-21 在內建碟與 KC3 實測）。不支援 clone 的磁碟與 Linux：新建暫存檔、套權限、逐一複製 xattr（Linux 的 ACL 在裡面）。**任何一項複製失敗就改走就地覆寫**。非 APFS 磁碟上的 macOS ACL 偵測不到，寫進程式註解。
- 暫存檔名 `.<檔名>.pdx-<隨機>`；任何失敗都刪掉它。
- 就地覆寫全程用同一個 fd：讀原內容、備份、截斷、寫入、還原都不重新依路徑開檔。

**1a-4b 就地覆寫中途當掉的還原。** 覆寫前在 `<DataDir>/fs-recovery/<隨機>/` 放三個檔並 `fsync`：原內容、新內容、`meta.json`（路徑、inode）。目錄 0700、檔案 0600，內容不進 log。模組啟動時掃一次，看磁碟上的檔案：
- 等於原內容或新內容 → 刪備份。
- 是新內容的開頭一段（含空檔）→ 寫到一半當掉，用同一套就地覆寫還原成原內容，成功才刪備份。
- 其他情況（之後有人改過、檔案不在、inode 不同）→ 不動檔案，備份留著，log 記路徑。

**1a-5 改名不覆蓋。** darwin `unix.RenameatxNp(…, RENAME_EXCL)`、linux `unix.Renameat2(…, RENAME_NOREPLACE)`。只改大小寫在 macOS 直接成功（已實測），不必特例；目標是空資料夾也會被擋。
檔案系統不支援時：一般檔案用 `os.Link` 再 `os.Remove`（`link` 遇到既有目標會失敗，同樣不會覆蓋）；資料夾、或 `link` 也不支援，就回錯誤不改名。**不用先檢查再改名的退回路徑**：中間有空窗，會蓋掉剛出現的檔案。兩個路徑的鎖依字串順序取。

**測試**：spec §8 的 daemon 清單，加上：唯讀檔案仍被拒且內容不變、指向不存在檔案的連結、多層父目錄不存在、ACL 與 xattr 保留、屬性複製失敗改走就地覆寫、換檔前目標被換掉或多了硬連結、兩個寫入帶同一個 `expect` 只有一個成功、改名退回路徑（檔案、資料夾、檢查後才出現的目標）、當掉的四個時點（備份後、截斷後、寫一半、寫完還沒刪備份）重啟後的結果、錯誤訊息與 log 不含檔案內容。寫入失敗用可替換的欄位注入，不靠把磁碟塞滿。`pdx test go-race ./internal/module/fs/`。

## PR 1b1：SPA 基準與排隊

- 409 `changed`／`missing` 也會出現在沒帶 `expect` 的寫入：新增檔案時別的行程剛好先建了同名檔（以前是直接寫過去）。所有寫檔呼叫端都要有看得懂的訊息，並有測試（lead 核對 #4040 時提醒）。
- `lib/fs-backend.ts` 加 `SupportsSafeWrite` 與 `supportsSafeWrite`；daemon 後端實作，兩處轉送。沒有標頭 → `meta` 只有 size 與讀取前 stat 到的 mtime。
- **沿用 `lastStat` 這個欄位名**，型別擴成 `{ mtime; size; stamp?; sha256? }`。spec 的 `base` 只是改名，會動到十幾個測試檔而沒有好處；spec 同步更正。
- 載入改用 `readWithMeta`，基準與內容來自同一次讀取（A4）。沒有能力的後端改成**先 stat 再 read**：中間被改時基準是舊的，之後一定會偵測到。
- 存檔與改名共用一條隊伍：`afterPreviousSave` 移到 `lib/editor-file-queue.ts`，改名也走它。**隊伍是一個物件，不是 key**：物件記著目前的 key，工作執行時才讀它，不用閉包裡的路徑。改名成功時把同一個物件掛到新 key 下，舊 key 後面排著的工作與新 key 的新工作仍在同一條隊伍。新 key 還有別的隊伍沒跑完時，先等它結束。
- 逾時：載入 30 秒、存檔 60 秒，用 `AbortController`＋`setTimeout`（repo 慣例，fake timers 推得動）。有逾時後拿掉隊伍的 60 秒上限。
- 介面只有兩個方法：`readWithMeta(path, signal?)` 與 `writeWithMeta(path, bytes, { expect?, signal? })`，後者回 `FileMeta | null`（204 或沒有本體的舊 daemon 回 null）。1b1 不送 `expect`：還沒有橫幅，擋下來使用者會無路可走；1b2 才送。
- 存檔後的基準直接用寫入的回應，不再另外 stat；拿不到才 stat。連 stat 都失敗時沿用舊的 mtime、size，但**丟掉舊的 `stamp`、`sha256`**：留著舊雜湊，下一次存檔會被誤判成衝突。
- 隊伍裡的工作執行時收到目前的 `{ key, filePath }`。改名（含它的 stat 與 rename 請求）也有 60 秒逾時，否則不回應的改名會永遠擋住存檔。
- 逾時不等於沒寫：訊息要說「沒有回應，不確定有沒有存進去」，buffer 維持髒的。
- `EditorPane` 的外部變更 effect 這張不動，1b2 整個換掉。
- 先寫的重現測試：存檔途中改名（寫入先到、改名先到）、改名前後各排一個存檔再加新 key 的存檔、載入途中檔案被改、存檔永遠不回應。

## PR 1b2：SPA 對帳與橫幅

拆三張。**1b2a 第一張（#4080，已合併）**：對帳、store、帶條件的寫入函式、換掉 `EditorPane` 的外部變更 effect，沒有畫面。**1b2a 第二張**：橫幅與四顆按鈕、有衝突時 ⌘S 不寫入而是讓橫幅再出現。**1b2b**：⌘S 與未命名檔第一次存檔送條件、`lastSent`、晚到的改名、B9。先有橫幅才擋存檔，否則使用者無路可走。

- 寫入條件收成一個函式 `guardedWrite(backend, path, bytes, expected)`，`expected` 是 `FileMeta` 或 `'missing'`：後端有能力且有 `sha256` → 送 `expect`；否則先 stat 比對，不同就丟同樣的 `changed`／`missing`。1b2a 的「覆寫」「存回磁碟」與 1b2b 的 ⌘S 共用。
- 每次 `await` 之後都重讀 buffer：期間使用者可能又打字、改名或關閉。
- 「保留我的」記在 `conflict.dismissed`；同一版磁碟內容不再跳，磁碟又變一次才再跳。
- 比較的開關放在 `conflict.comparing`（元件內的狀態切分頁就沒了）。

- `lib/editor-reconcile.ts`：`reconcileWithDisk(key)`，照 spec 六步。分成兩層：對外的入口排進隊伍；**核心不排隊**，給已經在隊伍裡的存檔收到 409 時直接呼叫，否則會等自己而卡死。已有一個在排的對帳就不再加。
- store 加 `conflict` 與 `lastSent`（逾時未決的內容）。
- 存檔送 `expect`；基準沒有 `sha256` 時照 spec 先 stat 比對。未命名檔第一次存檔送 `{ missing: true }`。
- 改名的回應沒收到、查的時候還沒改成、之後才晚到（1b1b 的殘留）：下一次存檔會因舊路徑不在而收到 `missing`；切回分頁時對帳也會看到。要有測試，包括「先存到舊路徑、改名才晚到」。
- 對帳發現內容等於基準、只有時間變時，更新 `lastStat`（#4058 的 A2）。回歸測試：連續兩次啟用分頁，第二次不再讀檔。
- `EditorConflictBanner`：沒有可沿用的橫幅元件（`HostConfigNotice` 只能放文字），新做一個，樣式沿用它的 `NOTICE`。圖示用 Phosphor。文案加進 en／zh-TW。
- 比較用 `DiffView`，props 不變。
- B9（Live Mode 旗標卡住）：先寫測試；讀碼看起來在 `onChange` 沒有真的改變內容時會殘留，要重現才修。
- 用真的 `TabContent` 測：橫幅出現後切走再切回仍在、四顆按鈕各自的結果、覆寫途中磁碟又變。

## PR 1c：草稿

- 用既有的 `openIDB`（`lib/storage/idb.ts`），庫名 `pdx-editor-drafts`；測試用 `fake-indexeddb` 與 `FakeLockManager`。
- 視窗 id 沿用 `leaderWindowId()`。
- 視窗 id 一律用 `leaderWindowId()`（每次載入一個新的隨機值），**不用 `sessionStorage`**：Mac App 開發模式從 `http://100.64.0.2:5174` 載入，沒有 Web Locks，而 `sessionStorage` 在 App 重啟後是空的，草稿會永遠沒人認領。「主人還在不在」依環境擇一：有 Web Locks 就每個視窗持有 `pdx-editor-drafts:<id>` 的鎖、用 `locks.query()` 查；沒有就用 `BroadcastChannel`（問 `{ ask: [id…] }`，還在的回 `{ alive: id }`，250 ms 沒回當成不在）；兩者都沒有就不認領別人的草稿。誤判的後果是兩個視窗都看得到那份未存內容，不掉資料。
- 移到另一個視窗：順序固定為「寫完草稿 → 把草稿標成無主 → 送出 → 送成功才移除來源的分頁與 buffer」；送失敗就收回所有權。草稿到存檔成功才會刪，所以目標視窗沒接好也不會掉，下次開檔會回來，不需要雙向確認。分頁與整個工作區兩條都要。目前工作區那條完全沒處理未存內容。分頁「併到另一個視窗」在 SPA 沒有入口，不做。
- 草稿寫入失敗（空間不足）：不擋編輯，提示一次。

## 順序與風險

- 沒有新能力的後端有兩個：In-App 與 Electron 的本機檔案（`fs-backend-local.ts`）。都走 stat 比對，這期不改它們。
- App 比 daemon 新：`readWithMeta` 拿不到標頭，走 stat 比對；接受一個殘留風險：舊 daemon 上存檔逾時後，那次寫入若晚到，可能蓋掉下一次存檔（新 daemon 由 `expect` 擋下）。兩者同一版一起部署，只在過渡期存在；daemon 比 App 新：多出的標頭與本體沒人看。兩個方向都要有測試。
- 改名不覆蓋是行為改變。盤點過的呼叫端（改名流程、檔案樹尚未存在）都把「已存在」當錯誤處理。
- 每張 PR ≤800 行。1b2 若超過，橫幅元件與文案先獨立成一張。

## 進度

- plan＋spec 審查：codex `task-mxwqelxo-a60zh0`（4 critical、7 important）。照改 C1、C2、I2、I4～I7；C4 用固定順序取代雙向確認；I1、I3 加上換檔前重驗，剩餘空窗是 spec 寫明的極限；C3 接受。
- 1a1：#4040 已合併（`282833e2f`）。
- 1a2：#4045 已合併（`e2ad02f23`）。
- 1a3：#4050 已合併（`dd7fd26af`）。
- 1a4：#4051 已合併（`9a512d7d1`）。1a 四張隨 795 上線。
- 1b1 超過上限拆兩張：1b1a #4058（安全讀寫與基準）、1b1b #4059（排隊、逾時、訊息），都已合併，隨 797 上線。
- 1b2a 也超過上限，再拆兩張：#4080（對帳、帶條件的寫入函式、store 的 `conflict`、`EditorPane` 改用對帳，**沒有畫面**）與下一張（橫幅、四顆按鈕、有衝突時 ⌘S 不寫入而是讓橫幅再出現）。兩張之間不切版。
- 1c 拆成 1c1a（儲存與接手，`lib/editor-drafts.ts`）、1c1b（寫入時機與載入時還原）、1c2（移到另一個視窗）。
- 1c2 的做法：box 加 `handOver`（寫成無主草稿 `<視窗>:moved`）；分頁走 `moveTabOut`（先拿掉分頁 → 草稿寫完 → 送出 → 對方收下才關 buffer；任何一步失敗就放回原工作區與位置，並把草稿拿回來）；有未存內容的工作區同樣先從來源視窗拿掉，再交草稿、送 IPC（#4090 攻擊輪：先交草稿、後拿掉的話，中間打的字會掉）；目標視窗已開著同一檔時，乾淨且草稿根據的就是畫面上的內容才套用。
- 1c1b 給 `take` 加第二個參數 `accept`：box 在認領的交易裡同步問呼叫端要不要用，不用就不認領（#4087 攻擊輪：先認領再決定不用，草稿會被同一個 key 的下一次寫入蓋掉）。
- #4080 審查後定的兩件事：對帳認的是開始時那一個 buffer（關掉再開同一個檔案是另一個）；比對版本時只要有一邊帶戳記就只認戳記，一邊有一邊沒有不算相同，讀一次之後基準就補齊。

### 1b2b 另外要做的（除了上面 PR 1b2 列的）

- 測試：改名結果不明，新路徑上是別人的檔案、mtime 與 size 都和基準相同、內容不同 → 下一次存檔帶 `expect` → 收到 `changed`，不覆寫（lead 對 #4059 B3 的條件）。
- 寫入成功但事後 stat 失敗時，基準的 mtime、size 是舊的；接著改名回應遺失，`renamedAnyway` 會判成沒改成，下一次存檔重建舊路徑。基準不可信時改用雜湊，或提示重新載入。要有測試。

### 第 1 期之後

- 確認編輯器分頁收合 diff 時有沒有「TextModel got disposed before DiffEditorWidget model got reset」。有的話把避開的做法（`onMount` 先 `setModel(null)` 再 dispose 兩個模型，見 `components/git-review/FileDiff.tsx`、#4049）收進 `DiffView`，兩邊共用，props 不變。
- 第 2 期 merged 後：回報整體狀況，附給使用者看的白話說明（修了什麼、橫幅何時出現、四顆按鈕各做什麼）。
