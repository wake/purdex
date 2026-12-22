# 編輯器止血 第 2 期（監看）實作 plan

Spec：`docs/specs/2026-12-21-editor-stop-bleeding-spec.md` §6。本檔只寫「怎麼做」與 spec 沒寫到的決定。

兩張 PR，依序：**2a** daemon → **2b** SPA。2a 單獨出版時沒有任何用戶端會呼叫它，行為不變；2b 對舊 daemon 退回現在的「分頁啟用時查一次」。

## 現況（2026-12-22 盤點，行號以現場為準）

- `internal/module/fs/module.go`：`FsModule` 有 `sessions`、`locks`、`dataDir`、`ops`、`maxRead`；`Init` 沒有存 `c.Events`；`Stop` 是空的。路由在 `RegisterRoutes`（八條 `POST /api/fs/*`）。
- `internal/module/fs/handler.go:257` `handleStat`：`filepath.Clean` → `validatePath`（必須是絕對路徑）→ `os.Stat` → 回 `size`、`mtime`（`UnixMilli`）、`isDirectory`、`isFile`、`stamp`。`stamp.go` 的 `stampOf(fi)` 是「mtime ns‑ctime ns‑size」。
- `internal/module/fs/handler.go`：`jsonError(w, msg, status, code)`、`limitBody(w, r, maxBodySize)`（1 MB）、`validatePath`；`errors.go`：`badBody`、`fsError`。
- `internal/core/events.go`：選擇加入的 feature 有 `FeatureNexV1`、`FeatureAgentV2`、`FeatureReadsV1`、`FeatureFleetV1`；`featuresOf(r)` 逐一讀 query，要「恰好一個值且等於版本字串」。`BroadcastStrictTo(feature, ev)` 只送給要這個 feature 的連線，佇列滿就關掉那條連線（重連後由用戶端重新對帳）。`internal/module/reads/module.go:247` 是現成的用法。
- 裝置身分：WS 用一次性 ticket，`internal/middleware/middleware.go:137` 把 ticket 的 `Caller` 放回 request context，所以 `HandleHostEvents` 裡 `devices.PrincipalFrom(r.Context())` 讀得到；`internal/core` 已經 import `internal/devices`。`cmd/pdx/device_scope.go` 的 `deviceAllowed` 是預設拒絕的白名單，`cmd/pdx/device_scope_test.go:89` `TestDeviceAllowed_NoFsRoutes` 守著「沒有任何 `/api/fs` 路由」。
- SPA：`spa/src/hooks/useMultiHostEventWs.ts:141-148` 組 WS 網址（`nex=v1`、`agent=v2`、`reads=v1`），事件在同檔的 `connectHostEvents` callback 依 `event.type` 分派，`onOpen` 在 417 行附近。`spa/src/lib/editor-reconcile.ts:101` `reconcileWithDisk(key, source, filePath)`：排進該檔的隊伍、同一檔只會有一個在等；被關掉的衝突（`dismissed`）在磁碟內容沒變時維持關掉（同檔 43 行）。buffer 的磁碟基準是 `lastStat.stamp`（`FileMeta.stamp`，`fs-backend.ts:129`）；衝突中的 buffer 另有 `conflict.meta`（`changed`）或 `conflict.kind === 'deleted'`。`bufferKey(source, filePath)` 在 `lib/editor-buffer-key.ts`；窗格內容 `kind === 'editor'` 帶 `source`、`filePath`（`lib/tab-lifecycle.ts:81`）。視窗 id 用 `leaderWindowId()`（`lib/profile/leader.ts:173`，草稿已在用）。daemon 的 fs 用戶端是 `lib/fs-backend-daemon.ts` 的 `post(path, body, signal)`。

## PR 2a：daemon

做完量過超過 800 行，拆成兩張，停在第一張也不比現在差（程式還沒被任何人呼叫）：**2a1**＝2a-1 的狀態機（`set`／`look`／`apply`，不啟動 goroutine、不碰 HTTP）；**2a2**＝2a-1 的計時與生命週期、2a-2 端點、2a-3 事件、2a-4 裝置。

新檔 `internal/module/fs/watch.go`（監看器與 handler）、`watch_test.go`；改 `module.go`（`Init` 存 `c.Events`、註冊路由、`Stop` 停掉監看器）、`internal/core/events.go`（`FeatureFsV1`、`featuresOf`）與它的測試、`cmd/pdx/device_scope_test.go`。預估 600 行以內。

### 2a-1 監看器（純邏輯，不碰 HTTP 與 WS）

```go
type watchFile struct {
	Path  string `json:"path"`
	State string `json:"state"`           // ok | missing | error | settling
	Size  *int64 `json:"size,omitempty"`  // ok 才有
	Mtime *int64 `json:"mtime,omitempty"` // ok 才有，UnixMilli（與 /api/fs/stat 相同）
	Stamp string `json:"stamp,omitempty"` // ok 才有，stampOf（與 /api/fs/stat 相同）
}
```

- `watcher` 持有：每個 client 的路徑集合與到期時間；每條路徑的 `seen`（上一次 stat 的結果）、`confirmed`（已確認的狀態，nil 表示還沒有）、`stable`（`seen` 是否已連續兩次相同）、`pendingSince`（`seen` 開始與 `confirmed` 不同的時間）、`owed`（有人拿到過 `settling`）。
- `set(client, paths, now) (files []watchFile, err)`：整份取代這個 client 的清單，空清單＝刪掉這個 client。先清掉已到期的 client。上限在套用**之前**檢查，超過就整個拒絕、這個 client 原本的清單與租約**不動**：單一 client 超過 200 條回 `errTooMany`；套用後全主機**相異路徑**超過 1000 條回 `errFull`。回傳清單裡每條路徑：有 `confirmed` 且 `stable` 就回 `confirmed`，否則回 `settling` 並把 `owed` 設成 true。
- 一個週期分兩步，各拿各的時間：
  - `look(now) []looked`：先清掉到期的 client 與沒有人訂的路徑，在鎖內抄出每條路徑**與它當時的那一筆狀態（指標）**，再到鎖外逐條 stat。
  - `apply(looks, now) []watchFile`：`now` 是 **stat 都回來之後**才取的時間（stat 卡住的時間不算進 5 秒）。進鎖套用，**路徑現在對應的那一筆不是當初抄的那一筆就略過**（已經沒人訂，或被拿掉後又重新訂了：重新訂的要從頭看兩次）。
- `apply` 對每條路徑：
  - 這次與 `seen` 相同 → `stable = true`；不同 → `seen = 這次`、`stable = false`。
  - 接著對 `pendingSince`：`seen` 與 `confirmed` 相同 → **歸零**（變了又變回來不算在等）；不同而且是零值 → 記下 `now`（`apply` 的 `now`，也就是第一次**看完**這個不同的時間）。
  - 要送出的條件：（`stable` 且（`seen ≠ confirmed` 或 `owed`））或（`seen ≠ confirmed` 且 `now − pendingSince ≥ 5s`）。送出時 `confirmed = seen`、`owed = false`、`pendingSince` 歸零。
  - 回傳這個週期要送出的清單（依路徑排序，測試好比對）。
- stat 的對應：成功 → `ok`（檔案與目錄都算，第 3 期的檔案樹會訂目錄）；`errors.Is(err, fs.ErrNotExist)` 或 `syscall.ENOTDIR` → `missing`；其他 → `error`。用 `os.Stat`（跟著符號連結走，與 `handleStat` 一致）。兩個狀態「相同」＝`State` 與 `Stamp` 都相同。
- 計時：一個 goroutine 用 `time.Ticker`（500 ms）呼叫 `apply(look(time.Now()), time.Now())`（**第二個 `time.Now()` 要在 `look` 返回之後才取**，不能先取一個時間兩邊共用），有東西要送就交給 `emit`。**沒有 client 時它結束，而且任何時候最多只有一個**：`watcher` 有 `running` 旗標，與 client 清單受同一把鎖保護；`set` 在鎖內看到「有 client 而且 `running` 是 false」才設成 true 並啟動 goroutine；goroutine 每一輪在鎖內看到沒有 client 就把 `running` 設回 false 然後返回（判斷與清旗標在同一次持鎖裡）。所以「最後一個取消後馬上又有人訂」只有兩種結果：舊的還沒結束 → `running` 仍是 true，不另外啟動，舊的下一輪看到有 client 就繼續；舊的已經結束 → 啟動新的。兩個週期之間一定隔一個間隔，「連續兩次相同」才有意義。
- 生命週期比照 `internal/module/reads/module.go:106-128`：`FsModule.Start` 留下 `ctx`，goroutine 用 `sync.WaitGroup` 記著，`FsModule.Stop(ctx)` 取消監看的 `ctx` 並等它結束，**但最多等到 `Stop` 拿到的 `ctx`（daemon 關閉流程的時限）為止**：stat 卡在斷線的掛載上可能永遠不回來，不能讓它卡住 daemon 重啟。**`Stop` 返回之後不會再送任何事件**：迴圈在 `look` 返回後拿著一把「送出」用的鎖看 `ctx`、套用、送出，`Stop` 也拿著同一把鎖取消，所以正在送的那一則會先送完（這把鎖不會跨著 stat 拿，`Stop` 不會因此被卡住的磁碟拖住），取消之後才回來的 stat 結果不套用也不送；`Stop` 之後的 `set` 不再啟動。等待用 goroutine 自己結束時關掉的 channel，不另外開等待用的 goroutine（stat 永遠不回來時不多留一個）。
- 間隔（500 ms）、租約（60 s）、上限（5 s）、stat 函式、時鐘都是 `watcher` 的欄位，測試直接呼叫 `look`／`apply`（測試檔裡的 `step(now)` 是「stat 立刻回來」的簡寫，兩步共用同一個時間，產品程式不能這樣接）並換掉 stat；只有一條測試用很短的間隔跑真的 `run`，確認「有訂閱才跑、沒訂閱就結束」。

測試（`watch_test.go`，鎖與 goroutine 那幾條跑 `-race`）：
1. 新訂閱：回應是 `settling`；第一個週期不送；第二個週期（兩次相同）送出一則，內容是 `ok` 與戳記。
2. 之後的續訂回應是 `ok`＋同一個戳記，不再送事件。
3. 檔案改了：改的那個週期不送，下一個相同的週期才送；連續在變的檔案在「第一次看完不同的狀態」之後 5 秒送出當下的狀態，之後繼續變就再等 5 秒（所以連續在變時每 5.5 秒一則：5 秒加上先看到下一個不同的那個週期）。
4. 變動途中續訂：回應是 `settling`（不是舊戳記，也不是寫到一半的戳記）；穩定後一定有一則事件，**即使穩定下來的狀態與上次送出的相同**。
5. 刪除 → `missing`（沒有 size／mtime／stamp）；再建回來 → `ok`。權限錯誤 → `error`。目錄 → `ok`。
6. 一個 client 換清單：拿掉的路徑不再 stat；兩個 client 訂同一條路徑，其中一個取消，另一個照常收到。
7. 租約：60 秒沒續訂的 client 在下一個週期被清掉，它獨有的路徑不再 stat；有續訂的不受影響。
8. 上限：201 條 → `errTooMany`；相異路徑第 1001 條 → `errFull`；兩種被拒時這個 client 原本的清單還在。
9. 真的 goroutine（很短的間隔）：第一個訂閱啟動它、最後一個取消後它結束、`Stop` 之後不再 stat（用計數的假 stat 斷言）。
10. **取消後馬上重訂**（反覆多次）：同時在跑的週期 goroutine 從不超過一個（在一個週期的進出各記一次，斷言沒有重疊，而且一段時間內的週期數不超過「時間 ÷ 間隔 ＋ 1」）；這條跑 `-race`。
11. 已確認 A → 看到 B → 又變回 A（不送）→ 過了 5 秒以上才第一次看到 C：**這一輪不送**，要再看到一次相同的 C 才送。
12. **stat 卡住**：已確認 A → `look` 之後磁碟才回（過了 6 秒）看到 B → 下一個週期第一次看到 C：**不送**（5 秒從看完 B 起算，不是從開始看起算），再看到一次 C 才送。
13. **stat 途中被拿掉**：`look` 之後、`apply` 之前取消 → 這批結果不送任何東西；取消後又重新訂 → 這批結果不算新訂閱的第一次，新訂閱仍要自己看兩次。
14. 真的 goroutine 的時間（2a2）：假時鐘在某一次 stat 裡前進 6 秒，下一次第一眼看到的新狀態**不送**（迴圈在 `look` 返回後重新讀了時間）；沒有東西要送的週期不呼叫 `emit`。
15. 關閉（2a2）：stat 卡住時（卡在「回來就會送出」的那一次），`stop(ctx)` 在 `ctx` 到期時返回；stat 回來後 goroutine 自己結束，**一則都不送**；再 `stop` 一次不會卡住。stat 已經回來、正要送出時 `stop`（時限已經用完）：那一則在 `stop` 返回之前送完，返回之後沒有任何一則。`stop` 之後的 `set` 不啟動任何東西。

### 2a-2 `POST /api/fs/watch`

- body：`{"client": string, "paths": [string]}`；`limitBody`（1 MB）。`client` 必須是 1～64 個 `[A-Za-z0-9_-]`；每條路徑必須是**已經整理過的絕對路徑**（`validatePath(p) && filepath.Clean(p) == p`）；同一個請求裡重複的路徑只算一條。不合就整個回 400 `invalid_request`（不部分接受：回應與事件用的路徑字串必須與用戶端送的一模一樣，否則用戶端對不上）。
- `errTooMany` → 400 `invalid_request`；`errFull` → 429 `watch_full`。
- 成功：200 `{"ttlSeconds": 60, "files": [...]}`，`files` 的順序與請求的 `paths` 相同（去重後）。
- handler 不做 stat：stat 只在監看器的週期裡做（一處、在鎖外）。

測試：請求形狀錯誤的每一種（缺 client、client 有奇怪字元、相對路徑、`/a/../b`、`/a//b`、結尾斜線、非 JSON）都是 400；201 條是 400；429；成功的回應形狀；空陣列取消。另外一條整段走過的：真的模組 `Start` → 經 mux 打 `POST /api/fs/watch` 訂一個真的檔案 → 改檔 → `fs.v1` 的連線收到 `fs.changed` → `Stop` 後不再輪詢（守住路由註冊、`Start`／`Stop` 與 `emit` 的接線）。

### 2a-3 事件

- `internal/core/events.go`：`const FeatureFsV1 = "fs.v1"`；`featuresOf` 比照其他 feature 讀 `fs`（恰好一個值、等於 `v1`），**但 `devices.PrincipalFrom(r.Context())` 有值時一律不加**。固定順序變成 nex、agent、reads、fleet、fs。
- `FsModule` 的 `emit`：`m.events.BroadcastStrictTo(core.FeatureFsV1, core.HostEvent{Type: "fs.changed", Value: <{"files":[…]} 的 JSON>})`，`Session` 留空。一個週期一則。`m.events` 是 nil（測試裡沒有 core）時不送。

測試：`featuresOf` 的表格加上 `fs=v1`、`fs=v2`、`fs=v1&fs=v1`、與其他 feature 併用、**帶裝置身分的 request 送 `fs=v1` 拿不到**；模組層用 `AddTestSubscriberWith(core.FeatureFsV1)` 收到一則 `fs.changed`、沒有要這個 feature 的連線收不到。

### 2a-4 裝置

- `/api/fs/watch` 不加進 `deviceAllowed`。`TestDeviceAllowed_NoFsRoutes` 已經守著白名單；另外在 `cmd/pdx/device_scope_test.go` 加兩條：用裝置 token 打 `POST /api/fs/watch` 得到 403（照該檔現有打其他被拒路由的寫法）；經過真的處理鏈（ticket → middleware → `/ws/host-events?fs=v1`）連上來的裝置，訂閱者身上**沒有** `fs.v1`，管理者有（用 `OnSubscribe` 看 `sub.Wants`）。

### 2a 的決定（spec 沒寫到的）

1. **事件廣播給這台主機所有要 `fs.v1` 的連線**，不是只給訂那條路徑的 client：監看器不認得哪條 WS 屬於哪個 client，而能連上的都是 admin token。用戶端自己依路徑過濾。
2. **用 `BroadcastStrictTo`**：佇列滿就關連線，SPA 重連時會重送 `/api/fs/watch` 並拿到全部狀態，所以變化不會無聲漏掉。頻率上限是每 500 ms 一則。
3. **全主機上限算相異路徑**（stat 的成本跟路徑數走，不跟訂閱數走）。
4. **被拒的請求不動原本的清單**：用戶端下一次（30 秒內）還有機會送對的清單，中間不會漏監看。
5. **`settling` 會欠一則事件**（`owed`）：spec 要求「穩定後一定補送」，不論穩定下來的狀態跟上次送的一不一樣。
6. **路徑不整理、不合就拒絕**，理由見 2a-2。
7. 沒有 client 數量的上限：沒有路徑的 client 不存在，其餘 60 秒到期。

## PR 2b：SPA

新檔 `spa/src/lib/editor-watch.ts` 與測試；改 `hooks/useMultiHostEventWs.ts`（加 `fs=v1`、分派 `fs.changed`、`onOpen` 通知）、`lib/fs-backend-daemon.ts`（`watch(client, paths)`，404 時回 null）、`main.tsx`（啟動，放在草稿啟動的旁邊）。

- **清單**（每台主機一份）：所有分頁的 layout 裡 `kind === 'editor'`、`source.type === 'daemon'`、`hostId` 是這台的窗格；目前分頁的排前面，去重，最多 200 條；不是整理過的絕對路徑的不放進去（那個檔靠分頁啟用時的檢查）。
- **什麼時候送**：清單內容變了（tab store 的訂閱，同一輪事件迴圈合成一次）、每 30 秒、這台主機的 WS 開了、**視窗從隱藏變回顯示**（背景視窗的計時器會被瀏覽器放慢，30 秒的續訂可能拖過 60 秒的租約，而 WS 沒斷就不會有「WS 開了」那一次）。清單是空的就不送；從有變成沒有時送一次空陣列取消。`client` 用 `leaderWindowId()`。
- **一台主機同時只有一個請求在路上**：請求是「整份取代」，兩個同時在路上時先送的可能後到、把新的清單蓋掉。所以在路上時又有觸發，只記一個「還要再送」；回來之後用**當下**的清單再送一次。**「在路上」的判斷排在「空清單不送」之前**：第一個請求還沒回來時還不算訂到，這時最後一個檔關掉，要等它回來再決定——成功就補送空陣列取消，失敗就不必送。
- **比對**：回應與 `fs.changed` 的每個檔案，`settling`、`error` 略過；其餘跟這個 buffer「已經知道的磁碟狀態」比：衝突是 `deleted` → 已知是 missing；衝突是 `changed` → `conflict.meta`；否則 `lastStat`。比法用 `lib/guarded-write.ts` 的 `sameDisk`（`reconcileCore` 第 1、3 步用的同一個），不自己寫另一套。不同才 `reconcileWithDisk(key, source, filePath)`。buffer 不存在（還在載入）或唯讀的不處理。
- **同一個磁碟狀態只叫一次**：每個 key 記住「上次為了哪個戳記（或 missing）、**當時 buffer 已知的磁碟狀態是什麼**，叫過 `reconcileWithDisk`」，兩者都相同就不再叫。連同已知狀態一起記，是因為基準會前進（存檔、重新載入）：磁碟 s2 問過一次之後使用者覆寫存成 s3，外部又把檔案改回 s2，這時必須再問一次。原因：對帳不一定會把基準更新成新戳記（讀不到、檔案太大、基準本身沒有戳記的舊 buffer 等），不記的話每 30 秒的續訂都會再讀一次。key 離開清單時刪掉紀錄；這台主機的 WS 重新開的時候整台清掉（連線斷過，值得再試一次）。分頁啟用時的那一次檢查不看這份紀錄。
- **舊 daemon**：404 → 這台主機記成不支援，不再送；WS 重新開的時候重試一次（daemon 可能升級了）。**回應只對「送出時這台主機指向的那個 daemon」算數**（`lib/host-connection-key.ts` 的 `connectionKey`，跟 `lib/watch/launch.ts`、read-sync 同一個做法）：請求在路上時主機被改指或移除，**或這台主機的 WS 又開了一次**（daemon 重啟、升級），回來的不論是 404、檔案清單都不採用，清單當成沒送過，下一次觸發送給現在的 daemon。否則舊 daemon 晚到的 404 會把新的那個標成不支援。400、429、網路錯誤只是這一輪沒續上，下一輪照送。
- 分頁啟用時那一次 `reconcileWithDisk`（`EditorPane.tsx:194`）不動。

測試：清單（排序、上限、去重、只收這台主機、路徑不合的略過）；時機用 fake timers（變動、30 秒、WS 開、空清單不送與取消一次、404 之後不送、WS 再開重試）；**請求在路上時又觸發三次 → 回來後只再送一次、送的是最新的清單、任何時候不超過一個在路上**；比對（`settling`／`error` 略過、相同不叫、不同叫一次、`missing` 對已知刪除不叫、被關掉的衝突在同一個戳記下不叫）；**基準沒有戳記的 buffer（`lastStat` 與 `conflict.meta` 各一條）連續三次續訂拿到同一個戳記 → 只叫一次；對帳失敗（讀不到）之後同一個戳記不再叫，WS 重新開之後再叫一次**；一條整合測試用真的 `reconcileWithDisk` 與假後端：乾淨的 buffer 收到新戳記的 `fs.changed` 後內容換掉，髒的出現橫幅。合併前另跑 `-related` 與十個守門測試。

依現場補的（2a 合併後）：

- **分成兩張**，停在第一張不比現在差：**2b1**＝`fs-backend-daemon.ts` 的 `watch`、`editor-watch.ts`（清單、比對、時機與請求）與它們的測試，**不啟動、不接 WS**，所以行為不變；**2b2**＝`useMultiHostEventWs.ts`（`fs=v1`、分派、`onOpen`）、`main.tsx` 啟動、整合測試。
- `editor-watch.ts` 的三個入口：`startEditorWatch()`（訂閱 tab store＋30 秒計時＋視窗顯示，回傳收掉用的函式；收掉之後，已經排進去或還在路上的不再送，晚到的回應也不拿來比對）、`editorWatchOpened(hostId)`（WS 開了）、`handleFsEvent(hostId, event)`（`fs.changed` 回 true，寫法照 `lib/read-sync/ws.ts` 的 `handleReadsEvent`）。後端的能力判斷照 `supportsSafeWrite` 加一個 `supportsWatch`。
- `fs.changed` 要加進 `useMultiHostEventWs.ts` 裡「先確認這條連線還是這台主機現在的設定」的那一組事件：主機被移除或改指到別台時，舊連線上還沒收完的事件不能拿去對新主機的 buffer。
- `lastStat` 是 `null` 的 buffer（還沒有基準）：`missing` 視為相同、`ok` 視為不同。
- 清單裡的路徑要過與 daemon 相同的判斷（`validatePath` 且等於 `filepath.Clean` 的結果）：放進一條 daemon 會拒絕的，整份清單都會被 400。
- `client`＝`leaderWindowId()` 是 32 個十六進位字元，合乎 daemon 的 `^[A-Za-z0-9_-]{1,64}$`。

## 審閱紀錄

- 2026-12-22 codex `task-mxxzaghz-nhzrzs`（plan＋spec 一輪）：兩條 critical（週期 goroutine 可能重疊；`pendingSince` 在變回已確認狀態時沒歸零）、兩條 important（2b 的請求要一個一個送；沒有戳記的基準會每 30 秒重讀）、一條 minor（Reuse 表的證據只搜了一個目錄）。五條都已改進本檔：2a-1 的計時與 `pendingSince`、測試 10、11；2b 的「同時只有一個請求」與「同一個磁碟狀態只叫一次」；Reuse 表。
- 2a1 的 PR（#4096）：攻擊方（`review-mxy0beka-otk5no`）兩條，都是 stat 很慢時的時序——5 秒從 stat 開始前起算、鎖外的結果套到重新訂閱的路徑上——改成上面的 `look`／`apply` 兩步與測試 12、13；critic（`review-mxy0p1eq-y5al30`）同意兩條的處理，另指出這份 plan 還寫著 `step(time.Now())`，照著接會把第一條做回來，已改。
- 2a2 的 PR（#4097）：R1（`review-mxy1r82z-srmm6o`）沒有 finding；攻擊方（`review-mxy1sxaz-j89wx8`）一條 high——有時限的 `Stop` 返回後，卡住的 stat 回來時仍會送出事件，而且等待用的 goroutine 會跟著卡住——改成上面的寫法與測試 15；critic（`review-mxy2htzo-sjbg7a`）指出 `look` 之後的 `ctx` 檢查與送出之間仍有空檔（`Stop` 的時限已用完時會在空檔裡返回），加上「送出」用的鎖；Reuse 表「週期性的 stat 監看」一列改掉 `WaitGroup`。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 檔案的變更戳記 | `internal/module/fs/stamp.go:stampOf` | reuse | SPA 的 `lastStat.stamp` 就是它，才能直接比 | `rg -n "stampOf" internal/module/fs` |
| 路徑檢查 | `internal/module/fs/handler.go:validatePath` | reuse | 同一組端點的同一條規則 | `rg -n "func validatePath" internal/module/fs` |
| 錯誤回應 | `internal/module/fs/handler.go:jsonError`、`limitBody`，`errors.go:badBody` | reuse | 既有的錯誤格式與 body 上限 | `rg -n "func (jsonError\|badBody\|limitBody)" internal/module/fs` |
| 選擇加入的事件 | `internal/core/events.go:featuresOf`、`BroadcastStrictTo` | extend | 加一個 feature；送法與 `reads.v1` 相同 | `rg -n "FeatureReadsV1" internal` |
| 裝置身分 | `internal/devices/devices.go:PrincipalFrom` | reuse | WS 的 context 已帶 ticket 的 Caller | `rg -n "WithCaller" internal/middleware` |
| 週期性的 stat 監看 | 無可直接重用的；生命週期比照 `internal/module/reads/module.go:106-128`（`ctx`＋`Stop` 等它結束），但等的是 goroutine 自己關掉的 channel、而且有時限（`reads` 用 `WaitGroup` 無限期等；這裡的 goroutine 會做可能卡住的 stat） | new | repo 沒有 fsnotify（`go.mod` 沒有）。既有的 ticker 迴圈（`rg -n "time.NewTicker" internal --type go -g '!*_test.go'`，約 30 處）都是各模組自己的：模組存活期間一直跑（`reads`、`jobnotify`、`convfeed`），或每個目標一個 goroutine（`internal/agent/probe/activity.go:256` 監看一個 tmux 畫面）。沒有「對一組路徑做 stat」的，也沒有「有訂閱才跑、沒有就停」的共用元件 | 同左 |
| SPA 的「磁碟上是不是同一版」 | `spa/src/lib/guarded-write.ts:sameDisk` | reuse | 對帳本身就用它判斷「沒變」，監看用同一個才不會叫了卻沒事做 | `rg -n "sameDisk" spa/src/lib` |
| SPA 的磁碟對帳 | `spa/src/lib/editor-reconcile.ts:reconcileWithDisk` | reuse | spec 指定監看事件呼叫它 | `rg -n "reconcileWithDisk" spa/src` |
| 視窗 id | `spa/src/lib/profile/leader.ts:leaderWindowId` | reuse | 草稿已經用它當視窗身分 | `rg -n "leaderWindowId" spa/src/lib` |
| buffer 的 key | `spa/src/lib/editor-buffer-key.ts:bufferKey` | reuse | 同上 | `rg -n "bufferKey" spa/src/lib` |
| WS feature 參數與分派 | `spa/src/hooks/useMultiHostEventWs.ts` | extend | 比照 `reads=v1` | 該檔 141-148、225 |

## 順序與風險

- 2a 先出版；2b 之後。停在 2a 不比現在差。
- stat 在鎖外做，鎖內只有 map 操作；最多 1000 條路徑、每 500 ms 一輪。路徑在卡住的網路掛載上時，那一輪會被拖住（下一輪等它），不影響其他請求。
- `fs.changed` 帶路徑：只送給要 `fs.v1` 的連線，裝置身分拿不到這個 feature，`/api/fs/watch` 不在裝置白名單。兩件事各有測試。

## 測試分層

- 開發中：`go test ./internal/module/fs/ -run Watch`、`go test ./internal/core/ -run 'Features|HostEvents'`；`-race` 只跑 `./internal/module/fs/` 的監看測試。
- PR 合併前：`go test ./internal/module/fs/ ./internal/core/ ./cmd/pdx/`（監看那個套件加 `-race`）＋`make lint`。2b：`vitest related`＋十個守門測試＋`tsc`＋eslint。
- 不跑 `go test ./...`、不跑整套 vitest；完整套件留給發版。
