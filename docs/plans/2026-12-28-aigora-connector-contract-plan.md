# 給 Aigora 連接器的契約 — plan

spec：`docs/specs/2026-12-28-aigora-connector-contract-spec.md`（r2）。行號以 `5cb18c4f4` 為準。
四張 PR，每張 ≤ 800 行或 ≤ 20 檔；每個 task 一個 commit，先寫測試。測試照 CLAUDE.md 的三層，重指令一律 `pdx test`。
codex 審查 `task-my6a1pa3-cnb9f0` 的十條已併入，對照表在最後。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 由冪等鍵導出 tmux 名 | `internal/team/wire_team.go:135` `SpawnTmuxName`、`isCanonicalUUIDv4` | extend | 同一條規則換前綴；抽成共用的內部函式，`SpawnTmuxName` 行為不變 | `rg -n 'func SpawnTmuxName' internal/team` |
| 建 session 並在出生時寫 tag | `internal/module/session/create.go:188` `CreateSessionTagged` | reuse | 一次呼叫建好並寫選項。**它只收拾 `new-session`／`set-option` 的失敗**；之後幾步（列表、世代、`SetMeta`）失敗會留下已建好的 session，要由呼叫端清（見 P1 T3） | `nl -ba internal/module/session/create.go \| sed -n '188,440p'` |
| 讀回 tag | `internal/tmux/pane_identity.go:109` `PaneIdentity` | reuse | team spawn 用它確認「這個 session 是我的」 | `internal/module/team/spawn_tmux.go:62` |
| 認得世代的刪除 | `internal/tmux/kill_session_conditional.go:98` `KillSessionIfInstance` | reuse | 依 session id＋世代刪，不會刪到同名的新 session | `internal/module/nex/take_to_terminal.go:322` |
| 只在 shell 提示字元時打字 | `tmux.SendKeysIfInstanceAndShell`（`internal/module/session/launch.go:302`） | reuse | 現有 launch 的同一個守衛 | 同左 |
| 「剛打過字、還在啟動」的記號 | `internal/module/session/launch_claim.go` `launchClaims`（`take`／`release`，TTL 15 秒，root `SessionStart` 時釋放） | reuse | 現有 launch 用它擋重複送出 | `rg -n 'claims\.' internal/module/session` |
| fresh／resume 的那一行 | `internal/module/session/launch.go:168` `planFor`（`freshLines`、主機 resume 範本） | reuse | 和 App 啟動器打同一行 | 同左 |
| 值的引號 | session 模組的 `shellQuote`（`launch.go:297` 在用） | reuse | — | `rg -n 'func shellQuote' internal/module/session` |
| model／effort 檢查 | `internal/team` `ValidModel`、`ValidEffort` | reuse | `internal/team` 只 import `internal/peers` 與 `textwidth`，不會成環 | `go list -f '{{.Imports}}' ./internal/team` |
| 標題檢查與寫入 | `internal/peers` `ValidateTitle`；`store.PeerLabelStore.Claim`（`internal/module/team/spawn_register.go:26`） | reuse | spawn 設標題的同一個呼叫；store 在 `cmd/pdx/main.go:457` 取得 | 同左 |
| tmux session 現在跑的是哪段對話 | `internal/module/agent/owner_pass.go` `ownerPass.ConfirmedOwners`（`confirmed_owners.go` 已這樣用） | extend | 經 `session.LaunchAgentFacts`（`launch.go:25`）多開一個方法。原本寫用 `resolveSessionOwner`，審查後改掉：它只回整個 session 的單一 owner，別的 pane 有較新的別種 agent 時會看不到還在跑的 Claude Code | `rg -n 'ConfirmedOwners' internal/module/agent` |
| 只送給 `nex=v1` 訂閱者 | `internal/core/events.go:432` `BroadcastStrictTo`（`internal/module/nex/projector.go:445` 的用法） | reuse | `nex.execution` 就是這樣送。**並行呼叫的順序它不保證**，呼叫端要自己排（P2 T1） | `rg -n 'BroadcastStrictTo' internal` |
| 事件的代號 | `core.BootID`（`internal/core/core.go:90`）、`HostEvent.Epoch`／`Seq` | reuse | 幀上現成的兩個欄位 | `internal/core/events.go:16` |
| 「這段對話有沒有人持有」 | `internal/module/nex/owners.go:135` `checkOwners` | reuse | Purdex 自己的切換用的同一個檢查與同一個 409 | `rg -n 'checkOwners\(' internal/module/nex` |
| 用更特定的路由樣式蓋過整包轉發 | `internal/module/nex/module.go:433`（`GET …/v1/executions`） | reuse | 只沿用「註冊一條更特定的樣式」這件事 | 同左 |

新增的：launch 的 handler、`conversation.backend` 的發送函式（含鎖與流水號）、建立請求前的檢查與它的 body 原樣轉交（repo 裡沒有現成的：`rg -n 'MaxBytesReader|LimitReader|GetBody' internal/module/nex` 無結果）。

## PR P1 — `POST /api/sessions/launches`（daemon）

> 實作時拆成兩張 PR（合計超過 800 行）：P1a＝T1＋T2（純函式與 `RootSession`，還沒有呼叫端），P1b＝T3＋T4（handler、接線、能力），P1b 疊在 P1a 上。

**T1 名字與啟動行（純函式）**
- `internal/team`：把 `SpawnTmuxName` 的導出抽成 `tmuxNameFor(prefix, id)`，新增 `LaunchTmuxName(id)`（前綴 `ag-`）。測試：`SpawnTmuxName` 既有測試不改且照過；新函式對非 UUIDv4 回錯。
- `internal/module/session/launches.go`：`launchLineFor(kind, sessionID, model, effort, resumeTemplate) (string, error)`。
  - `fresh`：`claude`；`continue`：`claude --continue`；`resume`：主機的 cc resume 範本代入 id（沒有範本就 `claude --resume '<id>'`）。
  - 之後接 ` --model '<m>'`、` --effort '<e>'`，**兩個值都單引號**（spec §2 步驟 3；和 `team.launchLine` 的 effort 不加引號不同，以 spec 為準）。
  - 測試：每種 kind 逐字比對；`model` 含 `[1m]`；不合法的 model／effort／id 回錯且不產生任何字串。
- `launchParamsHash(req)`：`cwd`、`kind`、`session_id`、`model`、`effort`、`title` 的雜湊（不含 `id`）。測試：任一欄不同雜湊就不同。

**T2 問 agent 模組「這個 session 現在是哪段對話」**
- `session.LaunchAgentFacts` 加 `RootSession(ctx, code) (sessionID string, found bool, err error)`；agent 模組跑一次 `OwnerPass`，從 `ConfirmedOwners(code)` 裡挑 `AgentType == "cc"` 的（多個時用 `betterOwner`）。
- 測試：有 root frame 回它的 session id；沒有回 `found=false`；codex 的 frame 不算。

**T3 handler**（每個 `id` 一把行程內的鎖，同一個 `id` 的並行請求排隊；排隊中的請求在自己的 context 結束時離開）

1. 解碼與驗證（spec §2 步驟 1）。
2. 名字 `LaunchTmuxName(id)`，tag 選項 `@pdx_launch`，值 `<id>:<hash>`。
3. `PaneIdentity("=<name>:", "@pdx_launch")` 看那個名字的 tmux session：
   - 不存在 → `CreateSessionTagged`。回錯時再看一次 `PaneIdentity`：存在而且 tag 是這個 `id` 的 → `KillSessionIfInstance(id.SessionID, id.Instance)`；刪掉了回 500，刪不掉回 500 並在訊息帶 session 名。
   - 存在、tag 的 `<id>` 不是這個 → 500（名字被別的東西占了），不碰它。
   - 存在、`<hash>` 不同 → 409 `id_conflict`。
   - 存在、相同 → 重送（`replayed: true`）。session 模組查不到它的資料（上一次建到一半）→ 照樣沿用、不刪（審查後改：原本寫「清掉後重建一次」，但那時裡面可能已經有人在用；那一列只記模式，沒有也照常列出）。
4. 決定要不要打字（spec §2「什麼時候打字」）：
   - `RootSession` 找到 → 不打，直接到 6。
   - 取 launch claim（`launchClaimKey(code, instance)`）。取不到 → 不打，到 5。
   - 取到 → `launchLineFor` → `SendKeysIfInstanceAndShell`。`ErrPaneBusy` → 放掉 claim，回 409 `busy` 帶 `code`；其他錯誤 → 放掉 claim，回 500 帶 `code`；成功 → claim 留著（root `SessionStart` 或 TTL 會放）。**都不刪 session。**
5. 等：每 250 ms 問一次 `RootSession`，最多 60 秒；請求的 context 結束就停。逾時回 504 `start_timeout` 帶 `code`。
6. 有 `title` → `titles.Claim(sessionID, title, now)`，錯誤只記 log。回 200。（出版後改）重送只在對話從來沒有過名字時才設（`ClaimIfAbsent`）。

測試（模組現有的 fake tmux、fake facts）：
- 每一種 400，都不建 session。
- 第一次：建一個、打一次（逐字）、等到、設標題、200。
- 重送：agent 在跑 → 不打，`replayed: true`；claim 還在 → 不打、接著等；claim 過期且 pane 在 shell → 再打一次；pane 忙 → 409 `busy`、不打。
- 兩個並行的同 `id` 請求：只建一個、只打一次。
- 同 `id` 不同參數 → 409，不打。名字被占（tag 是別的）→ 500，不打、不刪。
- `CreateSessionTagged` 回錯而 tmux session 已存在 → 被 `KillSessionIfInstance` 清掉；清除被拒（世代不符）或出錯 → 500 帶名字；清掉之後同 `id` 重送成功。
- 打字回錯 → 500、session 還在、claim 已放；同 `id` 重送再打一次。
- 逾時 → 504 帶 `code`、session 還在。

**T4 接線**
- 路由註冊在 session 模組；`deviceAllowed` 不加。測試走整條 handler 鏈：裝置權杖 403 `device_forbidden`。
- 標題 store 由 `cmd/pdx/main.go` 交給 session 模組（一個 setter；nil 時不設標題）。
- `/api/info` 加能力 `sessions.launches.v1`；測試用真的模組註冊（比照 `cmd/pdx/conversation_stages_register_test.go`）。

**PR 層**：`go-pkg ./internal/module/session/ ./internal/module/agent/ ./internal/team/ ./internal/core/ ./cmd/pdx/`、`make lint`；新增 `exec.Command` 的話加跑 `./internal/execstat/`（預期沒有）。per-id 的鎖是新的並行碼：session 套件加跑 `-race`。mutation：拿掉 claim 檢查、拿掉 hash 比對、拿掉「回錯後清掉」，各要紅。

## PR P2 — `conversation.backend`（daemon）

**T1 發送函式**
- `internal/module/nex/backend_event.go`：`broadcastBackend(sid, backend, execID, tmuxSession, cause)`。
- 一把模組內的 mutex 包住「`seq++`」與「`BroadcastStrictTo(core.FeatureNexV1, ev)`」，所以並行呼叫送出的順序就是 `seq` 的順序。這把鎖不在持有模組其他鎖時取（發送點都在 handler 尾端，動手前逐一確認）。
- 幀：`Type` `conversation.backend`、`Session` 是 `tmuxSession`、`Epoch` 是 `core.BootID`、`Seq`。
- 裝置權杖也能訂閱 `nex=v1`，所以它也收得到（spec §1）；不另外擋。
- `sid` 空字串不發（log 一行）；`core` 或 `Events` 是 nil 不 panic。
- 測試：欄位逐一比對；沒帶 `nex=v1` 的訂閱者收不到；50 個 goroutine 並行發送，訂閱者收到的 `seq` 嚴格遞增（跑 `-race`）。

**T2 四個發送點**
- `handoff.go`：新 execution 建立成功、組成功回應的地方（`:421` 一帶）。
- `takeback.go`、`take_to_terminal.go`：**resume 成功之後、`exitWorker` 之後**發，不放在「退場成功」的分支裡。
- `manual_resume.go:302`：緊接 `broadcastWorkerExited`。
- 測試：四條路各一個「成功 → 一則、欄位正確」；handoff 建立失敗 → 零則；takeback 與 take-to-terminal 各一個「resume 之前失敗 → 零則」與「resume 成功、`exitWorker` 回錯 → 仍一則」；`nex-worker-exited` 的既有測試不改。

**T3 能力**：`/api/info` 加 `conversation.backend.v1`，真模組註冊測試。

**實作時定下、和上面寫的不同的地方**（spec §3 已照這裡改）
- handoff：回 200 就發，不看 `result.State`（`failed`、`queued` 的 200 也發）；409 不發。依據是 `header.backend` 的算法（`internal/convfeed/resolve.go`、`conversation_owner.go` 的 `LiveWorker`）：那一筆沒歸檔、沒結束就算擁有。
- take-to-terminal：發送點在 `if wasLive { … }` 外面，execution 早就結束的情況也發。
- 手動 resume：`tmux_session` 不能直接用 hook 給的 tmux 名字（其他三條都是 code），用 `sessionCodeOf` 查成 code，查不到給空字串；除了成功退場，`held_by`（非 Purdex 的持有者握著，不重試）也發一則，因為這時 `header.backend` 已經是 `terminal`，而持有者正是需要知道的那一方。`held_by` 那一則以終端機的 frame 去重，逐個 frame 記錄（`backendEvents.firstHeld`；codex 攻擊方指出不去重會在每次 hook 與整批對帳重發，critic 指出只記一個 frame 時，舊終端機還開著就看不到新開的那個）。
- 能力：條件是 `moduleReady("nex")`。core 的測試用假模組驗條件，另在 nex 套件用真的模組（`newMountFixture`）打 `/api/info`。

**PR 層**：`go-pkg ./internal/module/nex/ ./internal/core/ ./cmd/pdx/`（nex 套件 `-race`）、`make lint`。mutation：把鎖拿掉（並行測試要紅）；把 takeback 的發送搬進退場成功的分支（「仍一則」要紅）。

## PR P3 — 確認（測試為主）

- App 的 host-events 對不認得的 type 是忽略：`spa/src/lib/host-events.ts` 加一個測試送 `conversation.backend`，斷言不丟例外、其他幀照常處理。不是就修。
- execution 分頁可以拖到另一個 workspace：在現有的跨 workspace 拖曳測試旁加一個 `kind: 'execution'` 的案例（`spa/src/features/workspace/`）。
- launch 開的 session 在主機的 session 清單裡認得出來：先看清單現在顯示什麼（`spa/src/components/hosts/SessionsSection.tsx`）。顯示的是 tmux 名而不是標題的話，把有標題的那一列改成顯示標題；改動超出一個元件就先回報。（結果：清單顯示的是 tmux 名，認不出來。這一項從 P3 拆出去，見 #4254：App 端拿快取的 peer 資料來貼標題，換了對話後會顯示上一段的標題，兩份審查都判定不能出；改由 daemon 在列清單時帶出標題，等「外部發起的對話怎麼出現」定案後一起做。）
- spec §4 的確認（daemon 測試，`internal/module/team/`）：一個不是任何 team 成員的 session，`ask begin`（`hook_ask`）開得出卡、`POST /api/team/approvals/{id}/decide` 答得了、答案回得到那個 session。現況做不到就不在這張修，回報後另開。

**PR 層**：`npx vitest related --run <改到的檔>`、十個 guard 測試、`tsc`（送 mserv）；Go 那一條跑 `go-pkg ./internal/module/team/` 指名測試。

## PR P4 — 外部建立請求的持有檢查（daemon）

- 動手前：`rg -n 'resume_session_id' <nexen>/api` 確認只有建立請求收這個欄位（現況只有 `api/handlers.go:50`）；`rg -n 'Delegate\(' internal/module/nex` 確認 Purdex 自己的切換不走這條 HTTP 路由，不會被檢查兩次。
- `internal/module/nex/module.go`：註冊 `POST RoutePrefix+"/v1/executions"`，先經包裝再交給原本的 handler。
- 包裝：
  1. `io.ReadAll(io.LimitReader(r.Body, max+1))`，`max` 是模組裡的常數 `createBodyMax = 32 << 20`（engine 的建立請求上限只經 capabilities `send.max_request_bytes` 對外、沒有可 import 的符號），由一條經 fixture 打真 engine `GET /v1/capabilities` 的測試釘住兩者相等。
  2. `r.Body` 一律換成「已讀的＋原本的 body」（`io.MultiReader`），`ContentLength` 不改：Nexen 讀到相同的位元組與相同的結尾（超限的後半段、或同一個讀取錯誤）。
  3. 找 id 的方式跟 Nexen 的 `decodeCappedBody` 一樣：沒超過 `max` 時用 `json.NewDecoder(...).Decode` 解**第一個 JSON 值**到只有 `resume_session_id` 一欄的結構（後面多的字、之後的讀取錯誤都不看，因為 Nexen 也不看）；`store.NormalizeResumeSessionID` 轉小寫；解不開、空的、`store.ValidateResumeSessionID` 不過 → 往下交。
  4. 有合格的 id → `m.locks.TryLock(sidLockKey(sid))`，拿不到回 409 `transfer_in_progress`（照 `handoff.go` 的寫法）；拿到就握到 `next` 返回 → `checkOwners(ctx, sid, "", "")`：回錯照現有 `handoffError` 回應，不往下交；沒事往下交。
- 測試：spec §9 P4 全部；往下交時 Nexen 那邊讀到的 body 與 `Content-Length` 和原請求相同（合法、超限、解不開、物件後接多餘的字、不是物件、空 body、空欄位各一）。
- **PR 層**：`go-pkg ./internal/module/nex/`、同一個套件的 `go-race`（動到鎖）、`make lint`。mutation：拿掉檢查；拿掉 `TryLock`；`Decode` 換回整段 `json.Unmarshal`；拿掉路由那一行——各自對應的測試要紅。
- 讀 body 之前（codex R1 與攻擊方的同一條，`review-my6dcerk-3cxno4`／`review-my6ddj5d-d34ylt`）：`r.ContentLength > createBodyMax` → 不讀、直接往下交；`ContentLength < 0` 或超過 `createEarlyThreshold = 1 << 20` → 先拿 `createLargeSlots`（容量 4，握到 `next` 返回；等待中 context 結束就返回）。兩個數字比照 Nexen `attachments.go` 的 `earlyAcquireThreshold` 與 `maxConcurrentAttachmentRequests`，否則包裝會在 Nexen 的上限之前就把每個大請求整個讀進記憶體。mutation：拿掉拿名額那段，「名額滿時不讀」要紅。
- 與第一版 plan 不同的三處（實作時對照 Nexen 程式碼才看到）：整段 `Unmarshal` 改成解第一個值（否則物件後面接字就繞過）；讀取錯誤不再當成「不檢查」（否則值送完再斷線就繞過）；加上切換鎖與 id 轉小寫。
- PR 說明列「既有條件 → 新條件」：外部帶 `resume_session_id` 建立，原本一律放行 → 對話被持有時 409。

## 真機驗收（P1、P2 合併後）

自己的埠與暫存資料目錄、自己的 tmux socket（`-L`）。步驟在 spec §9。第 2 步會起一個真的 `claude`、送一則訊息，會用額度：**先問使用者**。

## 出版

四張都不動 mod、不動 wwd；P3 動 SPA 要打包 App。隨當時的下一版出。

## codex 審查對照（`task-my6a1pa3-cnb9f0`）

| # | 問題 | 處理 |
|---|---|---|
| 1 | `seq` 與送出沒有包在一起，並行時順序會亂 | P2 T1 加鎖與並行測試；spec §3.1 改成只保證這種事件彼此的順序 |
| 2 | 裝置權杖也收得到事件，和 spec「只收管理權杖」不符 | spec §1 改正：事件和 `nex.execution` 同一個可見範圍；路由仍只收管理權杖 |
| 3 | effort 的引號 plan 與 spec 相反 | plan 改成兩個值都加引號 |
| 4 | `CreateSessionTagged` 後段失敗會留下 session | P1 T3 步驟 3：回錯後自己清，附測試 |
| 5 | 打字失敗後的清除沒有定義 | 改成不刪：session 留著，重送照規則再打（spec §2 錯誤表） |
| 6 | 回終端機的兩條路「部分成功」沒分清 | spec §3 與 P2 T2：resume 成功就發，不論退場成功與否 |
| 7 | P4 的 body 原樣轉交說得不夠 | P4 包裝四步與測試清單 |
| 8 | 少了「非成員 session 的提問卡」這個確認 | 加進 P3 |
| 9 | Reuse 表寫錯送法 | 改成 `BroadcastStrictTo` |
| 10 | Reuse 表拿 GET 包裝當 body 轉交的依據 | 改成只沿用路由樣式；body 轉交列為新增 |
