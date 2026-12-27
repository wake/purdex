# 給 Aigora 連接器的契約 — plan

spec：`docs/specs/2026-12-28-aigora-connector-contract-spec.md`（r1）。行號以 `5cb18c4f4` 為準。
四張 PR，每張 ≤ 800 行或 ≤ 20 檔；每個 task 一個 commit，先寫測試。測試照 CLAUDE.md 的三層，重指令一律 `pdx test`。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 由冪等鍵導出 tmux 名 | `internal/team/wire_team.go:135` `SpawnTmuxName`、`isCanonicalUUIDv4` | extend | 同一條規則換前綴；抽成共用的內部函式，`SpawnTmuxName` 行為不變 | `rg -n 'func SpawnTmuxName' internal/team` |
| 建 session 並在出生時寫 tag | `internal/module/session/create.go:188` `CreateSessionTagged` | reuse | 一次呼叫建好並寫選項，半途失敗它自己收拾 | `rg -n 'CreateSessionTagged' internal/module/session` |
| 讀回 tag | `internal/tmux/pane_identity.go:109` `PaneIdentity` | reuse | team spawn 就是用它確認「這個 session 是我的」 | `internal/module/team/spawn_tmux.go:62` |
| 只在 shell 提示字元時打字 | `tmux.SendKeysIfInstanceAndShell`（`internal/module/session/launch.go:302` 的用法） | reuse | 現有 launch 的同一個守衛 | 同左 |
| fresh／resume 的那一行 | `internal/module/session/launch.go:168` `planFor`（`freshLines`、主機 resume 範本） | reuse | 和 App 啟動器打同一行 | 同左 |
| 值的引號 | `internal/module/session` 的 `shellQuote`（`launch.go:297` 在用） | reuse | — | `rg -n 'func shellQuote' internal/module/session` |
| model／effort 檢查 | `internal/team` `ValidModel`、`ValidEffort` | reuse | `internal/team` 只 import `internal/peers` 與 `textwidth`，session 模組引用不會成環（`go list -f '{{.Imports}}' ./internal/team`） | 同左 |
| 標題檢查與寫入 | `internal/peers` `ValidateTitle`；`store.PeerLabelStore.Claim`（`internal/module/team/spawn_register.go:26` `TitleSetter`） | reuse | spawn 設標題的同一個呼叫；store 在 `cmd/pdx/main.go:457` 取得 | 同左 |
| tmux session 現在跑的是哪段對話 | `internal/module/agent/provenance_handler.go` `resolveSessionOwner` | extend | 經 `session.LaunchAgentFacts`（`launch.go:25`）多開一個方法給 session 模組問 | `rg -n 'resolveSessionOwner' internal/module/agent` |
| 只送給 `nex=v1` 訂閱者的幀 | `internal/core/events.go` `FeatureNexV1`、`BroadcastEvent`（`nex.execution` 的送法，`internal/module/nex/projector.go`） | reuse | 同一條連線、同樣嚴格 | `rg -n 'FeatureNexV1' internal` |
| 事件的代號 | `core.BootID`（`internal/core/core.go:90`）、`HostEvent.Epoch`／`Seq` | reuse | 幀上現成的兩個欄位 | `internal/core/events.go:16` |

| 「這段對話有沒有人持有」 | `internal/module/nex/owners.go:135` `checkOwners` | reuse | Purdex 自己的切換用的同一個檢查與同一個 409 | `rg -n 'checkOwners\(' internal/module/nex` |
| 包住 Nexen 的一條路由 | `internal/module/nex/module.go:433`（`GET …/v1/executions` 的包法） | reuse | 同一種包法 | 同左 |

新增的只有：launch 的 handler、`conversation.backend` 的發送函式與它的流水號、建立請求前的那個檢查。

## PR P1 — `POST /api/sessions/launches`（daemon）

**T1 名字與啟動行（純函式）**
- `internal/team`：把 `SpawnTmuxName` 的導出抽成 `tmuxNameFor(prefix, id)`，新增 `LaunchTmuxName(id)`（前綴 `ag-`）。測試：`SpawnTmuxName` 既有測試不改且照過；新函式對非 UUIDv4 回錯。
- `internal/module/session/launches.go`：`launchLineFor(kind, sessionID, model, effort, resumeTemplate) (string, error)`。
  - `fresh`：`claude`；`continue`：`claude --continue`；`resume`：主機的 cc resume 範本代入 id（沒有範本就 `claude --resume '<id>'`）。
  - 之後接 ` --model '<m>'`、` --effort <e>`（effort 是列舉，不加引號，和 `team.launchLine` 相同）。
  - 測試：每種 kind 逐字比對；`model` 含 `[1m]` 有引號；不合法的 model／effort／id 回錯且不產生任何字串。
- `launchParamsHash(req)`：`cwd`、`kind`、`session_id`、`model`、`effort`、`title` 的雜湊（不含 `id`）。測試：任一欄不同雜湊就不同。

**T2 問 agent 模組「這個 session 現在是哪段對話」**
- `session.LaunchAgentFacts` 加 `RootSession(ctx, code) (sessionID string, startedAt int64, found bool, err error)`；agent 模組用 `resolveSessionOwner` 實作，只認 `AgentType == "cc"`。
- 測試：有 root frame 回它的 session id；沒有回 `found=false`；codex 的 frame 不算。

**T3 handler**
- 請求解碼與驗證（spec §2 步驟 1）；`title`、`model`、`effort` 可空。
- 每個 `id` 一把行程內的鎖（`sync.Map` 存 `*sync.Mutex`，用完不刪也無妨：一個 `id` 一筆、36 bytes），讓同一個 `id` 的並行請求排隊。
- 名字 `LaunchTmuxName(id)`。`GetSessionContext` 查得到 → 用 `PaneIdentity(…, "@pdx_launch")` 讀 tag：值不是 `<id>:<hash>` 的 `<id>` → 500（名字被別人占了）；`<hash>` 不同 → 409 `id_conflict`；相同 → 重送，跳到「等」。
- 查不到 → `CreateSessionTagged(name, cwd, SessionTag{"@pdx_launch", id+":"+hash})` → `launchLineFor` → `SendKeysIfInstanceAndShell`。打字失敗：殺掉剛建的 session（用現有的刪除路徑），回 500。
- 等：每 250 ms 問一次 `RootSession`，最多 60 秒；請求的 context 結束就停（session 留著）。逾時回 504 `start_timeout` 帶 `code`。
- 有 `title` → `titles.Claim(sessionID, title, now)`，錯誤只記 log。
- 回 200 `{code, tmux_instance, session_id, replayed}`。
- 測試（用模組現有的 fake tmux 與 fake facts）：spec §9 P1 列的每一條；另加「兩個並行的同 `id` 請求只建一個 session、只打一次字」「重送時 session 已有別的 tag → 500 且不打字」「逾時後重送、這次 `RootSession` 有了 → 200 `replayed: true`」。

**T4 接線**
- 路由註冊在 session 模組；`deviceAllowed` 不加（測試：裝置權杖 403 `device_forbidden`）。
- 標題 store 由 `cmd/pdx/main.go` 交給 session 模組（一個 setter；nil 時不設標題，和 team 相同）。
- `/api/info` 加能力 `sessions.launches.v1`；測試用真的模組註冊（比照 `cmd/pdx/conversation_stages_register_test.go`）。

**PR 層**：`go-pkg ./internal/module/session/ ./internal/module/agent/ ./internal/team/ ./internal/core/ ./cmd/pdx/`、`make lint`；新增 `exec.Command` 的話加跑 `./internal/execstat/`（預期沒有：都走既有的 tmux executor）。mutation：拿掉「重送不打字」、拿掉 hash 比對，各要紅。

## PR P2 — `conversation.backend`（daemon）

**T1 發送函式**
- `internal/module/nex/backend_event.go`：`broadcastBackend(sid, backend, execID, tmuxSession, cause)`。幀的 `Type` 是 `conversation.backend`、`Session` 是 `tmuxSession`、`Epoch` 是 `core.BootID`、`Seq` 是模組內 `atomic.Uint64` 加一之後的值；只送給 `nex=v1` 的訂閱者（照 `nex.execution` 的送法，動手前先讀 `internal/core/events.go:420-440` 那段怎麼限定對象）。
- `sid` 是空字串就不發（log 一行）。
- 測試：欄位逐一比對；兩次呼叫 `seq` 遞增；沒帶 `nex=v1` 的訂閱者收不到；`core` 或 `Events` 是 nil 不 panic（比照 `broadcastWorkerExited`）。

**T2 四個發送點**（都在成功之後、回應之前）
- `handoff.go`：組成功回應的地方（`:421` 一帶，`result.ID`、`sid`、`code` 都在）。
- `takeback.go:303` 之前：`exitWorker` 回來之後。
- `take_to_terminal.go:319` 之前。
- `manual_resume.go:302`：緊接 `broadcastWorkerExited`。
- 測試：四條路各一個「成功 → 一則、欄位正確」與一個「失敗（挑一個該路徑現有的失敗測試）→ 零則」；`nex-worker-exited` 的既有測試不改。

**T3 能力**：`/api/info` 加 `conversation.backend.v1`，真模組註冊測試。

**PR 層**：`go-pkg ./internal/module/nex/ ./internal/core/ ./cmd/pdx/`、`make lint`；`atomic` 計數不算改到鎖，不跑 `-race`，除非發送函式最後得拿模組的鎖。mutation：把 handoff 的發送移到建立之前（失敗路徑的測試要紅）。

## PR P3 — SPA 的三個確認

- App 的 host-events 對不認得的 type 是忽略：`spa/src/lib/host-events.ts` 加一個測試送 `conversation.backend`，斷言不丟例外、其他幀照常處理。不是就修。
- execution 分頁可以拖到另一個 workspace：在現有的跨 workspace 拖曳測試旁加一個 `kind: 'execution'` 的案例（`spa/src/features/workspace/`）。
- launch 開的 session 在主機的 session 清單裡認得出來：先看清單現在顯示什麼（`spa/src/components/hosts/SessionsSection.tsx`）。顯示的是 tmux 名而不是標題的話，這張把有標題的那一列改成顯示標題；改動超出一個元件就先回報。

**PR 層**：`npx vitest related --run <改到的檔>`、十個 guard 測試、`tsc`（送 mserv）。

## PR P4 — 外部建立請求的持有檢查（daemon）

- `internal/module/nex/module.go`：`POST RoutePrefix+"/v1/executions"` 先經一個包裝，再交給原本的 handler（比照 `:433` 的 GET 包法）。
- 包裝：讀 body（上限沿用 Nexen 建立請求的上限；超過就原樣交給 Nexen 去拒絕），只解 `resume_session_id` 一欄；空的就把 body 原樣還回去、往下交。有值就 `checkOwners(ctx, sid, "", "")`：回錯就用現有的 `handoffError` 寫法回應，不往下交；沒事就把 body 原樣還回去、往下交。
- Purdex 自己的切換不走這條 HTTP 路由（它們直接呼叫 engine），所以不會被檢查兩次；動手前用 `rg -n 'Delegate\(' internal/module/nex` 確認。
- 測試：spec §9 P4 的五條；另加「往下交的 body 與收到的逐位元組相同」「JSON 解不開 → 原樣往下交（讓 Nexen 回它自己的 400）」。
- **PR 層**：`go-pkg ./internal/module/nex/`、`make lint`。mutation：拿掉檢查（終端機那條要紅）。
- PR 說明列「既有條件 → 新條件」：外部帶 `resume_session_id` 建立，原本一律放行 → 對話被持有時 409。

## 真機驗收（P1、P2 合併後）

自己的埠與暫存資料目錄、自己的 tmux socket（`-L`）。步驟在 spec §9。第 2 步會起一個真的 `claude`、送一則訊息，會用額度：**先問使用者**。

## 出版

三張都不動 mod、不動 wwd；P3 動 SPA 要打包 App。隨當時的下一版出。
