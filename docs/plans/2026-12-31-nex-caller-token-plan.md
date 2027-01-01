# 內建 Nexen 有範圍的呼叫者權杖：實作計畫

**Goal:** 同一台主機上的後台能用自己的權杖對內建 Nexen 下 `confined` 委派，而且只能做這件事。

**Architecture:** 呼叫者權杖在外層認證時就被認出來，分流到 nex 模組自己的獨立路由器（閘道），到不了 daemon 的主路由器。閘道查擁有者、重建請求，再交給引擎的 handler。登記與稽核放在獨立的 SQLite。

**Spec:** `docs/specs/2026-12-31-nex-caller-token-spec.md`（以下 §n 都指它）。

## Global Constraints

- 規格與本計畫先自己出一張文件 PR。之後八張程式 PR 依序，每張 ≤ 800 行、≤ 20 檔。前一張合併後，下一張才從最新的 main 開分支。合併都等 lead 點名 head。
- 只改 Purdex。Nexen 固定在 `v0.28.0`，只讀。
- 權杖不進 log、錯誤訊息、argv、事件、fixture，只印長度。測試用的權杖一律手寫合成。
- 不讀 `~/.config/pdx/config.toml`，不碰正式 daemon，不跑真的 Claude Code。
- JSON 回應用 `internal/httpx`。測試不用 `time.Sleep`，時間一律注入。檔名不含 `helper`、`util`、`misc`。新檔 ≤ 800 行。
- 開發中只跑改到的測試檔；每個 task 一個 commit，先紅再綠。
- PR 層：改到的套件（標 ⟳ 的另加 `-race`）＋`pdx test lint`＋`pdx test arch-guard`，都在併入最新 main 的 head 上跑。
- 改壞驗證經 `pdx test --adhoc`，一次一條，各留 job id，以斷言失敗為準，前後 `git status --short` 為空，用 `git checkout --` 還原。**P5 的對象是「終止誰」，只准用假的 `fakeNexService` 跑。**

## 順序，以及每張合併後權杖能不能用

| PR | 內容 | 合併後 |
|---|---|---|
| P1a | 權杖格式與資料庫（P1-1、P1-2） | 不能：還沒有建立權杖的入口 |
| P1b | 管理 API（P1-3） | 不能：可以建立、列出、撤銷，但 daemon 不認這種權杖，一律 401 |
| P1c | CLI（P1-4） | 不能：同上，多了指令 |
| P2 | 認證與讀取 | 只能讀，而且還沒有自己的 execution 可讀 |
| P3 | 稽核與上限 | 同上，請求開始有稽核 |
| P4 | 寫入 | 可以委派，但沒有單輪時限，撤銷也不會停掉在跑的：不發正式權杖 |
| P5 | 停止 | 單輪時限與撤銷時停止都有了 |
| P6 | 收尾 | 功能完整。發正式權杖還要符合最後一節的條件 |

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 權杖產生、雜湊、context 身分 | `internal/devices/devices.go` | new，照同樣寫法 | 語意不同，見 §3.1 | 型別帶配對編號與設定檔編號 |
| 0600 資料庫與 sidecar | `internal/module/devices/store.go:OpenStore` | new，照同樣寫法 | 表不同；共用要動到裝置那套，§16 排除 | 同檔 `restrictSidecars` |
| 管理者判斷 | `internal/devices/devices.go:IsAdmin` | reuse | ticket 與裝置都不算管理者 | `internal/module/devices/handler.go:adminOnly` |
| 固定時間逐筆比對 | `N/api/auth.go:BearerAuthenticator` | 照同樣寫法 | 裝置那邊是用雜湊查表，不是逐筆比 | 比完全部才決定 |
| 認證 | `internal/middleware/middleware.go:TokenAuthWith` | extend：新增 `TokenAuthWithCallers`，原函式改為包它 | 唯一的 bearer 判斷點；既有八個以上的呼叫點不必改 | `git grep -n 'TokenAuthWith(' origin/main` |
| 在行程內呼叫引擎並緩衝回應 | `internal/module/nex/rowreader.go`：`rowReader.serve`、`decodeObject`、`encodeObject`、`errorCode` | reuse，`logf` 換成只記固定文字的 | `serve` 已處理過大，也抓得到「寫完 200 才 panic」。不用 `read`：它會刪 `lease`，錯誤裡還帶原文 | 同檔 |
| 串流的 panic | `recover.go:recoverer` | reuse，同樣換 `logf` | 預設會記路徑、panic 內容與堆疊 | 同檔；它會重拋 `ErrAbortHandler`，外面是 net/http，沒問題 |
| 接手 lease 再停 | `control.go:takeControl`、`takeback.go:interruptExecution`、`terminateExecution` | reuse | 已處理搶 lease 與時限。呼叫時用 `control.PrincipalID`，結束要 `release` | `exit.go:exitWorker` |
| 脫離請求的 context | `handoff.go:detachedContext` | reuse，串流不用 | 串流必須跟著客戶端斷線結束 | `takeback.go:terminateExecution` |
| CLI 連本機 daemon | `cmd/pdx/relay.go:relayClient`；建立用 `daemonclient.Client.Once` | reuse | 已處理設定檔與重啟；建立不可重送 | `names_cmd.go:66`、`daemonclient/client.go:340` |
| 假引擎 | `handoff_fakes_test.go`：`fakeNexService`、`fakeNexStore` | reuse，加 `LiveTurn` | 有停止紀錄、lease 檢查，以及 `delegateGate`、`onTerminate` 可控制先後 | 它的 HTTP handler 是 404，閘道測試另寫一個和 store 共用狀態的假 handler |
| 真引擎，要跑一輪 | `mount_test.go:newMountFixtureWith` | reuse | 真的 `Assemble`、假的 claude 與登入、不碰鑰匙圈 | 同檔 |
| 真引擎，只讀 capabilities | `extra_profiles_test.go:realNexMux` | reuse | 可開關 `confined`；沒有假的 claude，不能跑一輪 | 同檔 |
| 真 daemon 處理鏈 | `cmd/pdx/devices_register_test.go:callWith` | reuse 於一般 JSON | 來源固定是 loopback、同步執行；真 TCP 與長連線另起 `httptest.Server` | 同檔 |

## Review Focus

規格沒明說、但最可能咬到人的五件。每一件的測試都已放進對應的 task。

1. 資料庫或引擎一時讀不到時，巡查把所有呼叫者的 execution 當成「查無此人」全部終止（P5-1）。
2. 使用者正在 App 裡操作呼叫者的 worker：握有 lease 時，時限仍要能停；剛送出新的一輪時，不能停錯（P5-1）。
3. 客戶端在建立途中斷線：execution 要嘛沒建，要嘛完整存在並算進上限（P4-2）。
4. `--out` 的檔已存在，或寫到一半失敗：不覆蓋別人的檔，也不留下沒人有權杖的有效呼叫者（P1-4）。
5. 引擎回錯誤或非 JSON：不把引擎的錯誤文字傳出去，也不當成成功（P2-3）。

---

## P1：權杖與管理

拆三張：P1a（分支 `nex-caller-p1a`）是 P1-1 與 P1-2，P1b（`nex-caller-p1b`）是 P1-3，P1c（`nex-caller-p1c`）是 P1-4。原本一張，含測試會超過 800 行。

### P1-1 格式與身分

**Files:** Create `internal/nexcallers/nexcallers.go`、`nexcallers_test.go`。不 import 資料庫，middleware 才能輕量引用。

```go
const TokenPrefix = "pdxn_"
func NewToken() (string, error)      // pdxn_ + 64 hex
func IsToken(s string) bool          // 完整比對形狀
func Hash(token string) [32]byte     // SHA-256
func NewID() (string, error)         // nc_ + 12 hex
func ValidID(s string) bool
type Principal struct{ ID, Name string }
func WithPrincipal(ctx context.Context, p Principal) context.Context
func PrincipalFrom(ctx context.Context) (Principal, bool)
type Authenticator interface{ AuthenticateCaller(token string) (Principal, bool) }
```

- [ ] `TestTokenShape`：產生的符合；大寫、少一碼、多一碼、尾端換行、`pdxd_` 開頭都不符。
- [ ] `TestPrincipalContext`：帶身分的 context，`devices.IsAdmin` 為 false，`devices.PrincipalFrom` 不存在。
- [ ] 實作、commit。

### P1-2 資料庫 ⟳

**Files:** Create `internal/nexcallers/callerdb/store.go`、`store_test.go`

```go
type Spec struct {
    Name, Dir string
    Models, Efforts, WritablePaths []string
    MaxRunning, MaxTurnsPerHour, MaxTurnSeconds int
}
type Caller struct { ID string; Spec; CreatedAt, LastUsedAt, RevokedAt int64 } // Unix ms；沒有雜湊
var ErrNotFound, ErrBadName, ErrBadDir, ErrNameInUse, ErrDirOverlaps error
func Open(path string, now func() time.Time) (*Store, error)
func (s *Store) Create(sp Spec) (Caller, string, error)   // 第二個值是權杖
func (s *Store) List() ([]Caller, error)                  // 含已撤銷，依建立時間
func (s *Store) Get(id string) (Caller, error)            // 含已撤銷；查無此人才是 ErrNotFound
func (s *Store) Revoke(id string) (bool, error)           // 已撤銷回 false，不是錯誤
func (s *Store) Authenticate(token string) (Caller, bool)
func (s *Store) Close() error
```

- 名稱符合 `^[a-z0-9][a-z0-9-]{0,31}$`。名單欄位存 JSON 陣列。`Create` 在一個 `BEGIN IMMEDIATE` 交易裡檢查名稱、檢查目錄、寫入。
- 目錄重疊：相等，或任一方以「另一方＋`/`」開頭。只和有效的比。
- `Authenticate` 讀出全部有效的雜湊，逐筆 `subtle.ConstantTimeCompare`，不提早結束。`last_used_at` 最多每分鐘寫一次。

- [ ] `TestStore_OwnerOnly`：主檔、`-wal`、`-shm` 都是 0600；原本 0644 的會被收緊。
- [ ] `TestStore_KeepsNoToken`：建立後讀整個資料庫檔與 `-wal` 的位元組，找不到權杖。
- [ ] `TestCreate_DirOverlap`：已有 `/r/chat`，則 `/r/chat`、`/r/chat/a`、`/r` 都是 `ErrDirOverlaps`；`/r/chat-2` 可以；撤銷後 `/r/chat` 可以。
- [ ] `TestCreate_ConcurrentOverlap`：兩個 goroutine 同時建立 `/r/x` 與 `/r/x/y`，恰好一個成功。
- [ ] `TestCreate_NameInUse`：有效的重名被拒；撤銷後可重用，而且 id 不同。
- [ ] `TestAuthenticate`：正確的通過；撤銷後立刻失敗；重開資料庫後仍然正確。
- [ ] 改壞：重疊只比相等；`Authenticate` 不看 `revoked_at`。
- [ ] 實作、commit。

### P1-3 管理 API

**Files:** Create `internal/module/nex/callers_admin.go`、`callers_dir.go` 與兩個測試檔。Modify `internal/module/nex/module.go`（欄位、`Init`、`RegisterRoutes`、`Close`）。

```go
// Module 的新欄位
callers *callerdb.Store // nil＝沒開成
func (m *Module) checkCallerDir(raw string) (string, error) // 回傳解析後的目錄；規則見 §4.2 前三點
func (m *Module) handleCreateCaller / handleListCallers / handleRevokeCaller (w, r)
```

- `Init` 在組引擎**之前**開 `<data_dir>/nex_callers.db`，引擎失敗時仍能列出與撤銷。開不起來只記 log，三條路由回 503 `nex_callers_unavailable`。路由在 `initErr` 的提早返回之前登記。
- body 上限 8 KiB，不認得的欄位 400。`max_*` 沒帶用 2／30／300；帶了就必須是正整數，不另設上限。
- `models`、`efforts` 至少各一項，每項不可空白、不可以 `-` 開頭、不可含空白或控制字元。名稱照 §4.3 的規則。`writable_paths` 用 `sandbox.ValidateWritablePaths`（`nex` 套件准許引用 `sandbox`），另要求每項等於自己的 `filepath.Clean`。
- 建立回 201：`{id, token, name, dir, models, efforts, writable_paths, max_running, max_turns_per_hour, max_turn_seconds, created_at}`。列表回 `{"items": [...]}`，沒有 `token`。撤銷回 `{"revoked": bool}`，不認得的 id 是 404 `caller_not_found`。三條都帶 `Cache-Control: no-store`。

- [ ] `TestCallersAdmin_AdminOnly`：裝置身分、呼叫者身分、什麼都沒有，三條路由都是 403 `admin_only`。
- [ ] `TestCallersAdmin_TokenOnce`：建立回應有權杖；列表與 log 都找不到權杖與雜湊。
- [ ] `TestCheckCallerDir`：不存在、是檔案、root 本身、root 外、經 symlink 指到 root 外、在 `data_dir` 裡、包含 `data_dir`，都拒絕；經 symlink 指到 root 內的，存的是真實路徑。
- [ ] `TestCallersAdmin_Validation`：上面每條規則各一例，含名稱（大寫、底線、33 字、開頭是 `-`）與 Nexen 會拒絕的可寫路徑（`CLAUDE.md`、`.mcp.json`）；預設值 2／30／300。
- [ ] `TestCallersAdmin_EngineDown`：引擎組不起來時，列表與撤銷照常。
- [ ] 改壞：`adminOnly` 改成「不是裝置就算」；`checkCallerDir` 不解析 symlink。
- [ ] 實作、commit。

### P1-4 CLI

**Files:** Create `cmd/pdx/nex_caller.go`、`nex_caller_test.go`。Modify `cmd/pdx/nex.go`（`runNexMain`：第一個參數是 `caller` 就轉走，其餘不變；`nexUsage` 加一行）。

```go
func runNexCallerCmd(ctx context.Context, args []string, stdout, stderr io.Writer, opts ...daemonclient.Option) int
```

- `create` 的順序：`O_CREATE|O_EXCL`、0600 建 `--out` → 呼叫 API → 寫入權杖加換行並 `Sync`。API 失敗就刪掉自己建的空檔。寫入失敗就撤銷並刪檔；撤銷也失敗時印出 id 與撤銷指令。結束碼非 0。
- 建立用 `Once`。API 逾時或斷線時結果未知：不重送，刪掉空檔，印出「可能已建立，用 `pdx nex caller list` 查名稱 X 並撤銷」。
- 成功只印 id、名稱、路徑、權杖長度。

- [ ] `TestNexCaller_CreateWritesFileOnly`：檔案是 0600、內容正確；stdout 與 stderr 找不到權杖。
- [ ] `TestNexCaller_OutRequired`、`TestNexCaller_OutExists`：沒打 API；既有檔案內容不變。
- [ ] `TestNexCaller_WriteFails`：寫入、`Sync`、關檔各自失敗，都有送出 DELETE，檔案不在了；DELETE 也失敗時印出 id 與撤銷指令，結束碼非 0。
- [ ] `TestNexCaller_CreateUnknown`：送出後斷線，只打一次 API，印出「可能已建立」，檔案不在了。
- [ ] `TestNexCaller_ListRevoke`：表格內容；不認得的 id 結束碼非 0。
- [ ] `TestNexMain_OtherSubcommandsUnchanged`：`delegate`、`ls` 照舊進 `runNex`。
- [ ] 實作、commit。

---

## PR 2：認證與讀取

分支 `nex-caller-p2`。合併後呼叫者只能讀，而且還沒有自己的 execution 可讀。

### P2-1 認證與來源

**Files:** Modify `internal/middleware/middleware.go`。Create `internal/middleware/caller_source.go`、`caller_auth_test.go`。

```go
func TokenAuthWithCallers(tokenFn func() string, tickets TicketValidator, devs devices.Authenticator, callers nexcallers.Authenticator) func(http.Handler) http.Handler
// TokenAuthWith(tokenFn, tickets, devs) ＝ TokenAuthWithCallers(…, nil)，既有呼叫點不動
func callerSourceAllowed(r *http.Request) bool // §5.3：來源與轉送標頭
```

- 接在裝置那一步之後：形狀符合、`callerSourceAllowed` 為真、`AuthenticateCaller` 通過，才帶身分往下。其他情況落到原本那個 401。
- 位址用 `netip` 解析並 `Unmap`，去掉 zone。解析失敗就是不准。正式的處理鏈在 P2-2 才換成新函式，和分流同一個 commit，中間沒有「認得權杖卻沒有分流」的狀態。標頭用「鍵是否存在」判斷，空值也算。

- [ ] `TestCallerAuth_Source`：准 `127.0.0.1`、`::1`、`::ffff:127.0.0.1`、來源＝本機端 IP；不准別的 tailnet IP、沒有本機端位址時的非 loopback、壞掉的 `RemoteAddr`。
- [ ] `TestCallerAuth_ForwardedHeaders`：三個標頭各測有值與空值，都是 401。
- [ ] `TestCallerAuth_SameRefusal`：錯誤權杖、來源不對、轉送標頭、已撤銷、沒有 authenticator，五種回應的狀態、標頭、內容逐位元組相同。
- [ ] `TestCallerAuth_EmptyAdminToken`：管理權杖為空時也是 401。
- [ ] 改壞：標頭判斷改成 `Header.Get(...) != ""`；拿掉 `Unmap`。
- [ ] 實作、commit。

### P2-2 分流與閘道外殼

**Files:** Modify `cmd/pdx/http_chain.go`、`internal/module/nex/build_config.go`（`principalAuth`）、`module.go`（登記服務）。Create `internal/module/nex/caller_gateway.go`、`caller_gateway_test.go`、`cmd/pdx/nex_caller_chain_test.go`。

```go
const CallerAuthKey = "nex.callers.authenticator" // nexcallers.Authenticator
const CallerGatewayKey = "nex.callers.gateway"    // http.Handler
func callerPrincipal(hostID, callerID string) string // "pdx:<hostID>/caller:<id>"
type callerGateway struct { m *Module; mux *http.ServeMux; streams *callerStreams }
func (g *callerGateway) owned(w http.ResponseWriter, r *http.Request) (nexcallers.Principal, store.Execution, bool)
func (g *callerGateway) engine(r *http.Request, method, path string, q url.Values, body []byte) *http.Request
```

- `TokenAuthWithCallers` 裡面第一層就是分流：有呼叫者身分就找 `CallerGatewayKey`，找不到回 503 `nex_unavailable`。
- `principalAuth` 先看 context 的呼叫者身分。
- `engine` 從零建請求：路徑是去掉 `/api/nex` 的，context 沿用，標頭只有 `Content-Type` 與 `Last-Event-ID`。
- `owned`：id 不是 ULID 形狀、查無此筆、不是自己的，三種都走同一個寫 404 的函式。資料庫錯誤是 503 `nex_unavailable`。
- `principal_id` 是自己的才往下，label 不參與判斷。

- [ ] `TestCallerChain_NeverReachesMainMux`（T1）：`newOuterHandler` 的 `inner` 換成計數器。樣式從原始碼收集：用 `go/parser` 掃 `cmd` 與 `internal` 的非測試檔，取 `Handle`、`HandleFunc` 第一個參數裡的字串常數，`+` 串接的取得到就串。用呼叫者權杖打每一條與每個方法，計數必須是 0，回應除 §5.2 外都是 403 `caller_forbidden`。收集到的少於 100 條就讓測試失敗，免得收集器壞掉卻是綠的。`HEAD` 結果同 `GET`；`OPTIONS` 是 204 且計數仍是 0。`/api/health`、配對領取、配對期間的 verify／setup、`/api/peers` 走別條鏈，排除並各自斷言；不在配對期間時，verify／setup 對呼叫者是 403。
- [ ] `TestCallerChain_RealTCP`（T15）：用 `httptest.Server` 走真的連線，經 `newOuterHandler`：直接連可通過，帶轉送標頭是 401；IP 白名單不含來源時是 403，和權杖對錯無關。
- [ ] `TestCallerChain_OtherCredentials`（T14）：`POST /api/ws-ticket` 403；`/api/peers` 401；`/api/nex-callers` 403。
- [ ] `TestCallerPrincipalName`（T10）：兩個 id 名稱不同；`isPdxPrincipal` 為真；`clientIDPattern` 不接受含冒號的值；帶 `X-Pdx-Client` 時名稱不變。
- [ ] `TestCallerChain_NexOff`：nex 沒啟用是 401；引擎沒起來是 503。
- [ ] 改壞：分流移到 `deviceScope` 之後；`principalAuth` 先看標頭。
- [ ] 實作、commit。

### P2-3 單筆、列表、事件頁、capabilities

**Files:** Create `internal/module/nex/caller_read.go`、`caller_capabilities.go` 與測試檔。

```go
var callerRowFields []string   // §7.5 的欄位名單
var callerEventKinds []string  // §7.5 的事件名單
func callerLease(raw json.RawMessage, self string) json.RawMessage // 只留 expires_at、mine
func callerRow(raw json.RawMessage) (json.RawMessage, error)
func callerKinds(asked []string) ([]string, bool)  // 沒帶＝整份名單；有名單外的＝false
func strictQuery(raw string, allowed func(string) bool) (url.Values, error)
```

- 引擎的回應一律先緩衝再改寫。非 2xx 只留狀態碼與 `code`，寫成 `{"error": code, "code": code}`；沒有 `code` 就用 `engine_error`。非 JSON 的 2xx 回 502 `engine_error`。
- 查詢參數：列表見 §7.3；事件頁准 `after`、`limit`、`kind`；單值參數出現兩次回 400 `bad_query`。
- 列表強制 `label.pdx.caller`，再逐筆核對 `principal_id`，最後才套欄位名單。分頁欄位 `next_cursor` 原樣保留。
- 事件頁：`owned` 之後強制帶 `kind`。

- [ ] `TestCallerRead_NotMine`（T6）：對別的呼叫者的、管理者的、不存在的、形狀不對的 id，單筆與事件頁的 404 逐位元組相同。
- [ ] `TestCallerList_ForgedLabel`（T7）：第一頁與第二頁各有一筆管理者帶偽造 label 的，都不出現；整頁都被拿掉時回空的 `items` 加原樣的 `next_cursor`，仍走得完。
- [ ] `TestCallerRow_FieldList`（T18）：假引擎的 200 回應放入合成 email、`account_id`、`transcript_path`、`pid`、`reject_reason`、未知欄位，`lease` 裡放 `principal_id`，單筆、列表、capabilities 都不出現；`lease.mine` 對自己與別人各一例。
- [ ] `TestCallerEvents_Kinds`（T18）：沒帶時引擎收到整份名單；帶 `assistant` 時只有它；帶 `execution.delegated` 是 400 `kind_not_allowed`，引擎沒被呼叫。
- [ ] `TestCallerRead_EngineError`：引擎回含合成 email 的 500、非 JSON 的 200、panic，回應都不含原文。
- [ ] `TestCallerCapabilities`：對真引擎（`realNexMux`），`confined` 有開與沒開各一次，逐欄對照 §9。
- [ ] `TestCallerLists_MatchEngine`：名單裡每個事件種類都在引擎 capabilities 三份清單的聯集內，升級 Nexen 改名時會紅。
- [ ] 改壞：列表不核對 `principal_id`；`callerKinds` 空的時候不帶 `kind`。
- [ ] 實作、commit。

### P2-4 事件串流 ⟳

**Files:** Create `internal/module/nex/caller_stream.go`、`caller_stream_test.go`。Modify `callers_admin.go`（撤銷後關串流）。

```go
const callerMaxStreams = 4
type callerStreams struct{ /* mu, map[callerID]map[*entry]struct{} */ }
func (s *callerStreams) open(callerID string, cancel context.CancelFunc) (release func(), ok bool)
func (s *callerStreams) closeAll(callerID string)
```

- 順序：查擁有者 → `open` → 再查一次是否有效 → 交給引擎。撤銷是先寫資料庫再 `closeAll`。
- 串流直接寫到客戶端，不整段緩衝，但 `execution.terminal` 要逐筆改寫，和事件頁共用 `callerTerminal`（§7.5）；加一條測試：重播與即時的 `detail` 都不出現。同一個函式在輸出端也丟掉不在名單上的種類，事件頁與串流都套，不只靠送給引擎的 `kind`：串流的過濾在 `N/api/sse.go`，transient frame 走另一條路。`kind` 經 P2-3 的 `callerKinds`，和事件頁同一份名單。准 `execution_id`、`kind`，標頭 `Last-Event-ID` 必須是非負整數才帶，否則 400 `bad_last_event_id`。
- 開始串流之前引擎若回非 2xx，照 P2-3 的規則只留 `code`。包裝的 writer 要實作 `http.Flusher`，否則引擎回 500；P3-3 的稽核外包也一樣。

- [ ] `TestCallerStream_ExecutionID`（T8）：沒帶、空的、兩個、壞掉的百分號編碼、用 `;` 分隔，都是 400，引擎沒被呼叫；別人的是 404。
- [ ] `TestCallerStream_Kinds`（T18）：沒帶 `kind` 時引擎收到整份名單；帶名單外的是 400；真引擎（`newMountFixtureWith`）跑一輪，分別從頭重播、先連再跑（即時）、跑到一半才連（快照），三種的實際輸出都只有名單內的種類，且有 `execution.terminal` 與 `result`。
- [ ] `TestCallerStream_Limit`：第 5 條 429 `too_many_streams`；關掉一條後可再開；兩個呼叫者各算各的。
- [ ] `TestCallerStream_RevokeCloses`（T13）：開著的在撤銷後結束。撤銷卡在 `open` 與第二次檢查之間時，也會結束。用 channel 控制先後。
- [ ] 改壞：拿掉第二次檢查；`release` 不移除登記。
- [ ] 實作、commit。

---

## PR 3：稽核與上限

分支 `nex-caller-p3`。

### P3-1 稽核表

**Files:** Create `internal/nexcallers/callerdb/audit.go`、`audit_test.go`

```go
type Entry struct { CallerID, CallerName, Action, ExecutionID, Code string; Status int; Turn bool }
func (s *Store) Begin(e Entry) (int64, error)
func (s *Store) Finish(id int64, executionID string, status int, code string) error
func (s *Store) Record(e Entry) error           // 一次寫完的
func (s *Store) Refused(e Entry) error          // 每個呼叫者每分鐘最多 60 筆，其餘只加計數
func (s *Store) TurnsSince(callerID string, since time.Time) (n int, oldest time.Time, err error)
```

- 表：`audit(id, at, caller_id, caller_name, action, execution_id, status, code, turn, dropped)`，索引 `(caller_id, at)`。`status` 0 表示還沒有結果。
- 被省略的數量加在那一分鐘最後一筆的 `dropped`。

- [ ] `TestAudit_TurnsSince`（T12）：59 分 59 秒前的算，60 分鐘前的不算；只算 `turn`；沒有 `Finish` 的也算；重開資料庫後數字相同。
- [ ] `TestAudit_RefusedCap`：同一分鐘 100 筆只存 60 筆，`dropped` 是 40；下一分鐘重新計；兩個呼叫者各算各的。
- [ ] 實作、commit。

### P3-2 准入 ⟳

**Files:** Create `internal/module/nex/caller_limit.go`、`caller_limit_test.go`

```go
type refusal struct { Status int; Code string; RetryAfter time.Duration; Detail map[string]any }
func (m *Module) lockCaller(ctx context.Context, callerID string) (unlock func(), err error)
func (m *Module) admitTurn(ctx context.Context, callerID, action, execID string) (auditID int64, ref *refusal) // 呼叫時已持有鎖
```

- `admitTurn` 的順序：重查有效（401）→ 數每小時輪數（429 `caller_rate_limited`）→ 數執行中的（429 `caller_busy`）→ `Begin`（503 `audit_unavailable`）。
- 執行中的數量：`store.List` 一次只能查一種狀態，所以 `queued`、`running` 各查一次，`IncludeArchived` 為真，以 label 過濾，只讀一頁、還有下一頁就算滿，以 id 去重，只數 `principal_id` 是自己的。讀不到就 503 `nex_unavailable`，不放行。
- `RetryAfter` 是最舊那一輪滿 60 分鐘的時間，無條件進位到秒，至少 1。

- [ ] `TestAdmit_Running`（T11）：上限 2，已有 1 個 `queued` 加 1 個 `running` 就拒絕；`idle`、別人的、偽造 label 的不算；已封存但排隊中的也算到；一頁裝不下就拒絕。
- [ ] `TestAdmit_Rate`（T12）：第 31 次拒絕，`RetryAfter` 正確；時鐘往前推就通過；兩個同時搶最後一個頻率名額，只有一個通過。
- [ ] `TestAdmit_FailClosed`：引擎讀不到、稽核寫不進去、呼叫者在等鎖時被撤銷，都不放行。
- [ ] 改壞：`List` 出錯時當成 0；`admitTurn` 不重查有效。
- [ ] 實作、commit。

### P3-3 接上被拒絕的請求與管理動作

**Files:** Modify `caller_gateway.go`、`callers_admin.go` 與測試檔。

- 閘道外包一層：4xx、5xx 記 `Refused`，但已經 `Begin` 過的只由 `Finish` 記結果，一個請求只有一筆。認證就被擋下的 401 不記（§10）。外包的 writer 實作 `Unwrap`，讓 `http.ResponseController` 能送出與設期限。動作名用固定的字（例如 `get`、`stream`、`other`），不記路徑。建立與撤銷權杖用 `Record`。這些寫不進去只記 log，不影響回應。

- [ ] `TestAudit_NoContent`（T16）：路徑、查詢、標頭、body 都放標記字串，跑完各種拒絕後，資料庫檔與 log 都找不到標記與權杖。
- [ ] `TestAudit_OneRowPerRequest`：引擎回 4xx 的寫入只有一筆，帶狀態與代碼；串流經過外包後仍能逐筆送出。
- [ ] 實作、commit。

---

## PR 4：寫入

分三張，能停先於能開始，這樣任何一版都不會開得了卻停不掉（2027-01-01 與 lead 定案，和下面任務的編號順序不同）：

1. P4a（分支 `nex-caller-p4a`）：P4-1，加 P4-2 的 `buildCreate`。純檢查與重組，不開路由。
2. P4b：P4-3 裡不走 `runTurn` 的路由，以及寫入請求的本文處理。每條都要有「別人的 execution」的測試。
3. P4c：`runTurn`、建立、送訊息。准入查引擎時走共用的讀取名額，要有測試。真機驗收前先問 lead。

### P4-1 嚴格的 JSON 與目錄比對

**Files:** Create `internal/module/nex/caller_body.go`、`caller_body_test.go`

```go
const callerBodyMax = 512 << 10
func strictObject(body []byte, allowed ...string) (map[string]json.RawMessage, *refusal)
func callerCwdPath(registered, asked string) (string, bool) // §6.2
```

- `strictObject` 用 `json.Decoder` 逐 token 讀最上層：不是物件、有尾巴、重複鍵、名單外的鍵都拒絕。只有 §6.1 列出名字的禁用欄位才在錯誤裡寫出欄位名，其他不回顯。`mounts` 的元素用同一個函式再查一次，只准 `path`、`role`、`writable`。

- [ ] `TestStrictObject`：重複鍵、`Sandbox_Profile`、`null`、陣列、兩個物件接在一起、跳脫寫法的重複鍵（`"\u0062rief"` 與 `"brief"`）、超過 512 KiB；不認得的鍵名不出現在回應裡。
- [ ] `TestResolveCallerCwd`（T3）：登記的目錄本身與子目錄通過；`..` 出去、指向外面的 symlink、`/a/chat-2`、相對路徑、不存在的都拒絕；登記的目錄被換成 symlink 後，連它自己也拒絕。
- [ ] 改壞：前綴比對不加 `/`；重複鍵取最後一個。
- [ ] 實作、commit。

### P4-2 建立 ⟳

**Files:** Create `internal/module/nex/caller_create.go`、`caller_create_test.go`

```go
func (g *callerGateway) buildCreate(c callerdb.Caller, body []byte) ([]byte, *refusal) // 純檢查與重組
func (g *callerGateway) runTurn(w http.ResponseWriter, r *http.Request, c callerdb.Caller, action, execID string, req func() *http.Request)
```

- `runTurn` 是建立與送訊息共用的：拿鎖 → `admitTurn` → 用 `detachedContext`（`delegateTimeout`）呼叫引擎並緩衝 → `Finish` → 放鎖 → 回應。
- 引擎的 2xx 回應只留 `id`、`state`、`effective_profile`、`turn_id`、`delivery`、`duplicate`、`turn_state`。
- `mounts` 交給引擎的是解析後的路徑。`mounts[].writable` 不由呼叫者決定，填「`writable_paths` 是否不為空」；Nexen 收這個值但不靠它限制寫入，真正的限制是 `confined` 與 `writable_paths`。
- `cwd` 不是登記的目錄本身時，不准帶 `writable_paths`。
- 逾時回 504 `engine_timeout`，稽核留著那一輪。

- [ ] `TestCreate_Profile`（T2）：漏帶、空字串、`null`、`trusted`、`Confined`、`" confined"`、數字，都是 400，引擎沒被呼叫。
- [ ] `TestCreate_ForbiddenFields`（T4）：§6.1 最後一列每個欄位各一例，加一個不認得的。
- [ ] `TestCreate_Lists`（T5）：model、effort 漏帶與名單外；`writable_paths` 名單外、名單為空、`./a`、名單內但 `cwd` 是子目錄；label 鍵 `pdx.x`。
- [ ] `TestCreate_Rejected`：引擎回 200 但 `state` 是 `rejected`、`reject_reason` 帶合成 uuid，回應有 `state`、沒有 uuid，稽核代碼是 `rejected`。
- [ ] `TestCreate_ServerFilled`（T9）：引擎收到的 `origin`、`pdx.caller`、`cwd` 是伺服端的值，沒有 `X-Pdx-Client` 與 `Authorization`。
- [ ] `TestCreate_DirSwapped`：兩個呼叫者 A、B。登記後把 A 的目錄換成指向 B 目錄的 symlink，A 的委派被拒絕，引擎沒被呼叫。建立權杖時擋不住這件事（`callerdb` 的檢查和檔案系統不是同一個交易），擋住它的是每次委派都重新解析。
- [ ] `TestCreate_RealEngine`：真引擎加假 claude，建立後列上的 `principal_id` 是呼叫者的名稱，`effective_profile` 是 `confined`。
- [ ] `TestCreate_Concurrent`（T11）：上限 2，同時送 8 個，引擎恰好收到 2 個，其餘 429。
- [ ] `TestCreate_ClientGone`：引擎處理途中取消請求，引擎的 context 沒被取消，稽核有結果，那一筆算進上限。
- [ ] 改壞：`sandbox_profile` 漏帶時補 `confined`；鎖在呼叫引擎前就放掉；用請求本身的 context 呼叫引擎。
- [ ] 實作、commit。

### P4-3 其餘寫入路由

**Files:** Create `internal/module/nex/caller_write.go`、`caller_write_test.go`

| 路由 | 准的 body 欄位 | 走 `runTurn` |
|---|---|---|
| `messages` | `lease_id`、`text`、`client_msg_id` | 是，先看是不是 `idle` |
| `attach` | `mode` | 否 |
| `attach/renew`、`DELETE attach`、`terminate` | `lease_id` | 否 |
| `interrupt` | `lease_id`、`turn_id` | 否 |
| `archive` | `archived`、`lease_id` | 否 |

- 全部先 `owned`。只有建立與送訊息拿呼叫者的鎖，其他都不拿（§4.4，2027-01-01 改：停止要先 attach，不能被建立擋住）。
- 不走 `runTurn` 的做完才由背景記：成功用 `Record`，被拒絕用 `Refused`。先 `Begin` 會讓停止等稽核庫，引擎拒絕的也會繞過筆數上限（2027-01-01 審查後改）。
- 是否 `idle` 在拿到鎖之後重讀。
- `terminate`、`interrupt` 用 `detachedContext`，時限沿用 `engineTerminateTimeout`、`engineInterruptTimeout`。

- [ ] `TestCallerWrite_NotMine`（T6）：七條路由 × 別的呼叫者、管理者、不存在，404 逐位元組相同，引擎沒被呼叫。
- [ ] `TestSend_OnlyIdle`（T11）：`queued`、`running`、`terminated` 都是 409 `execution_busy`；建立與送訊息同時搶最後一個名額，只有一個通過。
- [ ] `TestSend_Fields`：`mode`、`attachments` 是 400。
- [ ] `TestCallerWrite_AuditWaits`：稽核庫被占住時照做照答，之後補記。
- [ ] `TestCallerWrite_StopAlways`：建立與列表都卡在引擎裡時，attach 系列、`interrupt`、`terminate`、`archive` 都不必等。
- [ ] `TestTurn_WaitsForTheLock`：建立、送訊息等鎖時被撤銷，是 401，引擎沒被呼叫。
- [ ] `TestSend_DirSwapped`：真引擎。`idle` 之後把目錄換成指向另一個呼叫者目錄的 symlink 再送訊息，假的 claude 沒有被啟動。這條路由引擎擋：每一輪開始前都重新解析（`N/execution/admission.go` 的 `recheckCwd`），閘道不重查。
- [ ] `TestCallerWrite_RealEngine`：建立 → 等到 idle → attach → 送訊息 → 再等到 idle → terminate → archive，走完一次；等待用事件，不用 sleep。
- [ ] 改壞：`idle` 在拿鎖前判斷；其中一條路由拿掉 `owned`。
- [ ] 實作、commit。

---

## PR 5：停止

分支 `nex-caller-p5`。這張決定「終止誰」。測試與改壞一律用 `fakeNexService`、`fakeNexStore`，不起真的子行程。

### P5-1 巡查一次 ⟳

**Files:** Create `internal/module/nex/caller_sweep.go`、`caller_sweep_test.go`。Modify `engine_iface.go`（`nexStore` 加 `LiveTurn(ctx, id) (store.Turn, bool, error)` 與 `ExecutionsWithPendingTurns(ctx) ([]string, error)`）、`handoff_fakes_test.go`。

```go
const callerSweepEvery = 5 * time.Second
const callerSweepMax = 20 // 一次巡查最多動手幾筆，含失敗的
func (m *Module) sweepCallers(ctx context.Context, now time.Time)
type callerStop struct { Reason, TurnID string } // Reason 空字串＝不動；turn_timeout 才有 TurnID
func callerStopFor(c callerdb.Caller, known bool, turn store.Turn, live bool, now time.Time) callerStop // 純函式
func (m *Module) stopCallerExecution(ctx context.Context, exec store.Execution, st callerStop) error
```

- 候選是 `queued`、`running`，加上 `ExecutionsWithPendingTurns` 回的（狀態可能是 `idle`）；撤銷與巡查共用同一個找候選的函式。
- 沒有任何呼叫者登記過就直接返回。讀呼叫者、列表、待跑輪次、`LiveTurn` 任一出錯：跳過那一筆或整次，不動手。
- 只碰 `principal_id` 能完整解析成 `pdx:<本機 hostID>/caller:<合法 id>` 的列。`stopCallerExecution` 裡再檢查一次，作為獨立於選擇條件的防線。
- `turn_timeout`：`takeControl` 之後呼叫 `interruptExecution`，帶 `TurnID`。引擎回 `ErrTurnNotLive` 是正常結果，不記稽核也不算失敗。`revoked`：`terminateExecution`，不封存。
- 兩者都用 `control.LeaseID` 與 `control.PrincipalID`，最後 `release`。成功後 `Record`。
- 不拿呼叫者的鎖：`TurnID` 已保證不會停錯輪，撤銷後的本來就都要停。
- 超過 20 筆時記 log，下一次從上次停下的 id 之後開始，所以前面反覆失敗的不會擋住後面。

- 保底：記憶體裡記 `execution id → {turn id, 次數}`。只有 `interruptExecution` 回錯（`ErrTurnNotLive` 除外）才加一；拿不到 lease 不算。換了一輪就歸零，成功或那一輪不在了就刪掉。次數已經是 3 時，這一次改呼叫 `terminateExecution`，成功記 `turn_timeout_terminated`。失敗就留著次數，下一次再試終止。

- [ ] `TestCallerStopFor`：剛好等於上限不動，多 1 毫秒才動；沒有進行中的一輪不動；`StartedAt` 為 0 時用那一輪的 `CreatedAt`；已撤銷與查無此人是 `revoked`。
- [ ] `TestSweep_OnlyCallers`（T17）：同時有管理者的、別的主機名稱的、`pdx:h/callerx`、帶偽造 label 的、已封存的呼叫者列，只停該停的。
- [ ] `TestSweep_TurnChanged`：讀完 `LiveTurn` 之後、`Interrupt` 之前換成 turn B（在假引擎的 `AcquireLease` 裡換），turn B 沒被停，也沒有 `Terminate` 呼叫。
- [ ] `TestSweep_PendingOnIdle`：已撤銷的呼叫者有一筆 `idle` 但有待跑輪次，撤銷當下終止失敗，下一次巡查停掉；沒有待跑輪次的 `idle` 不動。
- [ ] `TestSweep_ReadErrors`：四種讀取各自出錯，停止次數都是 0。
- [ ] `TestSweep_Retry`：第一次失敗，下一次成功；稽核只有一筆。
- [ ] `TestSweep_Escalates`：中斷一直不被確認時，前三次巡查各中斷一次、沒有終止，第四次終止一次，稽核是 `turn_timeout_terminated`；第三次之後換了 turn B，turn B 超時從中斷重新開始；第四次終止也失敗，第五次再終止。
- [ ] `TestSweep_AppHoldsLease`：lease 在 `pdx:<hostID>/tab-1` 手上：接手成功、退而借用兩條路都停得掉，借用時送出的是對方的名稱；自己拿的 lease 有釋放，借來的沒有。
- [ ] `TestSweep_OldExecutionNewTurn`：昨天建立的 execution，剛開始一輪，不動。
- [ ] `TestSweep_Fair`：25 筆，前 20 筆永遠失敗，第二次巡查處理得到後 5 筆。
- [ ] 改壞：讀呼叫者出錯當成查無此人；`Interrupt` 不帶 `TurnID`；次數不隨換輪歸零；前綴比對改成包含 `caller`；拿掉第二道檢查並同時放寬選擇條件；每次都從頭開始。
- [ ] 實作、commit。

### P5-2 生命週期與撤銷 ⟳

**Files:** Modify `module.go`（`Start`、`Stop`、`Close`）、`callers_admin.go`、`cmd/pdx/nex_caller.go` 與測試檔。

- `Start` 起一個 goroutine，先跑一次再每 5 秒一次。`Stop` 在引擎排空之前取消並等它結束，有時限，做法同 `stopProjector`。巡查在每一筆動手之前先看是否已取消，所以取消後不再開始新的；已經送出的那一筆可能還在跑，由引擎的排空處理。
- 撤銷：寫 `revoked_at` → `closeAll` → 拿鎖（最多等 `delegateTimeout`＋5 秒）→ 終止候選（同 P5-1）。回 `{"revoked", "stopped": [], "failed": [], "engine": bool}`。拿不到鎖時照樣停掉看得到的，並回 `"pending": true`，表示可能還有一筆正在建立；由巡查接手。
- 對已撤銷的再撤銷一次會重做後三步，讓人可以手動重試。

- [ ] 撤銷時也處理 `idle` 但還有待跑輪次的 execution（規格 §4.4 第 3 步）：撤銷後，使用者在 App 裡送訊息不會啟動那一輪。
- [ ] `TestRevoke_StopsRunning`（T13）：`queued`、`running` 停掉，`idle` 不動，沒有任何封存。
- [ ] `TestRevoke_RacesCreate`（T13）：建立卡在引擎裡時撤銷，建立完成後那一筆被停掉；之後的建立是 401。用 channel 控制先後。
- [ ] `TestRevoke_AdmittedNotSent`（T13）：准入通過、還沒送進引擎時撤銷，結果不留下還在跑的。
- [ ] `TestRevoke_LockTimeout`：等鎖逾時回 `pending`；建立完成後，下一次巡查把它停掉。
- [ ] `TestRevoke_EngineDown`：仍然成功，`engine` 是 false。
- [ ] `TestCallerSweep_StopsBeforeEngine`：`Stop` 開始之後不再開始新的停止呼叫。
- [ ] `TestNexCaller_RevokeFailed`：`failed` 不為空、`pending` 為真，兩種 CLI 結束碼都非 0。
- [ ] 改壞：撤銷先列出再拿鎖。
- [ ] 實作、commit。

---

## PR 6：收尾

分支 `nex-caller-p6`。

### P6-1 看稽核與清理

**Files:** Modify `callerdb/audit.go`、`callers_admin.go`、`caller_sweep.go`、`cmd/pdx/nex_caller.go` 與測試檔。

```go
func (s *Store) Audit(callerID string, before int64, limit int) ([]AuditRow, error) // 新的在前，limit 1–500，預設 100
func (s *Store) PruneAudit(before time.Time) (int, error)
```

- [ ] `TestAudit_Page`、`TestAudit_Prune`（90 天整留著，多 1 毫秒刪掉）、`TestAuditAPI_AdminOnly`、`TestNexCaller_Audit`（控制字元不會進終端機）。
- [ ] 巡查迴圈每小時清一次，用注入的時鐘判斷。
- [ ] 實作、commit。

### P6-2 capability 與說明

**Files:** Modify `internal/core/info_handler.go`、`internal/module/nex/status.go` 與測試檔。Create `docs/nex-callers.md`、`cmd/pdx/nex_caller_register_test.go`。

- `nex.callers.v1` 只在引擎可用而且呼叫者資料庫開成時宣告。
- 說明文件寫給對方的後台：寫明發訊息的人問得出帳號 email 與工作目錄路徑（除非 §7.5 已解決）、從檔案讀權杖、建立與讀回答的最短流程、每個錯誤代碼該怎麼辦、重試前先用自己的 label 查、自己設等待上限且逾時或斷線先查單筆的 `state`（被拒絕與錯誤的事件不會送來）、換權杖的停用步驟、讀完先 terminate 再 archive、目錄裡不放秘密。

- [ ] `TestNexCallersCapability`：真模組註冊後從 `/api/info` 讀；資料庫開不起來時沒有它。
- [ ] `TestNexCaller_EndToEnd`（T16）：真 daemon 處理鏈加真引擎加假 claude，用權杖走完建立、串流、讀回答、終止、封存、撤銷；最後在 log、錯誤回應、`nex_callers.db` 找不到權杖與 brief。
- [ ] 實作、commit。

---

## 發正式權杖之前（不屬於任何 PR）

1. 已確認模型看得到帳號 email（規格 §7.5）。要先從 Nexen 解決，或由使用者明確接受。lead 去問。
2. 部署後的真 Claude Code 驗收（規格 §15），先得到 lead 同意。
3. 出版備份清單已加 `nex_callers.db`（lead）。
4. 其餘照規格 §14，由 lead 執行。
