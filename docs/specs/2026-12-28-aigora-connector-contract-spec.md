# 給 Aigora 連接器的契約 — spec

> 狀態：r2（2026-12-28），codex 帶 plan 審過一輪（`task-my6a1pa3-cnb9f0`，十條都已併入）；等使用者決定 U1、U2。
> 來源：Aigora v2 的 `docket/ideas/agent-modes-and-environments.md`「要 Purdex 配合的事」八項。
> 行號以 Purdex `5cb18c4f4`（alpha.816）、Nexen `8ff60f6`（v0.23.0）為準。現況事實的完整出處在 mlab 的 `~/.local/share/purdex-lead/aigora-asks/facts.md`。

## 0. 目標與範圍

Aigora 的「值守」要能用終端機型的對話：由連接器在 Purdex 開一個終端機 session、經 deck 介面讀寫，而且對話在終端機與 worker 之間切換時連接器跟得上。

八項的結論：

| # | 項目 | 結論 | 在哪 |
|---|---|---|---|
| 1 | 開終端機型對話 | **新做**一條路由 | §2（P1） |
| 2 | 終端機 ↔ worker 切換的通知 | **新做**一個主機事件 | §3（P2） |
| 3 | deck 介面 | 已有，這份文件就是契約 | §4 |
| 4 | 交回 worker 後接續 | 已有：用對話的 session id 接，不帶 labels | §5 |
| — | 查規格時發現的洞：外部可以建一個 execution 去接一段已被持有的對話 | **新做**：擋掉 | §5.1（P4） |
| 5 | 歸到 Workspace | 已有；補一個拖曳測試 | §6（P3） |
| 6 | 名稱 | 終端機的標題併進 §2；其餘是回答 | §7 |
| 7、8、worker 標題 | Nexen 的事 | 另開規格 | §8 |

**不做**：給連接器的窄權杖（U1）、外部發起的對話自動長成分頁（U2）、launch 帶開場文字、handoff 複製 labels、從 Purdex 把既有終端機接回 Aigora（Aigora 那邊已定暫不做）。

## 1. 身分（U1，等使用者決定）

Purdex 沒有給外部連接器的窄權杖：非 `/api/nex` 的路由只認管理權杖（`internal/middleware/middleware.go:89-111`），裝置權杖是手機用的白名單。

**建議：連接器繼續用管理權杖，不另做身分。** 理由：連接器本來就能經 Nexen 以 `trusted` 等級起 agent，等於能以這個 OS 使用者執行任何指令；再做一個只開幾條路由的權杖擋不住什麼，卻多一套發放、撤銷與白名單要維護。連接器與 daemon 不在同一台、或連接器換成別人營運時再做。

§2 的路由只收管理權杖。§3 的事件和 `nex.execution` 同一個可見範圍：帶 `nex=v1` 的訂閱者都收得到，包括配對的手機（裝置權杖本來就能訂閱 `nex.execution`，`internal/core/events.go:625`；這則事件沒有多給它看不到的東西）。U1 若改成要窄權杖，是另一期，不影響 §2、§3 的形狀。

## 2. P1 — 開一個終端機型對話

`POST /api/sessions/launches`，只收管理權杖，不加進 `deviceAllowed`。

```json
{ "id": "<UUIDv4>", "cwd": "/abs/dir", "kind": "fresh|continue|resume",
  "session_id": "<kind=resume 才帶>", "model": "", "effort": "", "title": "mei · 頻道名" }
```

回 200：`{ "code": "<tmux code>", "tmux_instance": "…", "session_id": "<對話的 id>", "replayed": false }`

流程：

1. **驗證**（任何一項不過回 400，不建任何東西）：`id` 是 UUIDv4；`cwd` 是存在的絕對目錄；`kind` 三選一；`session_id` 只在 `resume` 時帶，而且符合現有的 `resumeIDPattern`（`internal/module/session/launch.go:39`）；`model`／`effort` 用 `team.ValidModel`／`ValidEffort`；`title` 用 `ipeers.ValidateTitle`。body 是恰好一個 JSON 物件，後面接別的內容也是 400。provider 只有 Claude Code。
2. **冪等**：tmux session 的名字由 `id` 導出（比照 `team.SpawnTmuxName`，前綴 `ag-`）。請求參數的雜湊在建立時寫成那個 tmux session 的選項（現有的 `CreateSessionTagged`，`internal/module/session/create.go:188`）。那個 session 已經存在而且選項是這個 `id` 的，就是重送（回應 `replayed: true`），不再建；參數不同回 409 `id_conflict`。狀態在 tmux 上，不新增資料表。
   - 重送時那個 session **一律沿用、不刪**，即使 session 模組沒有它的資料列（上一次建到一半 daemon 就停了）：那一列只記模式，沒有它的 session 和使用者自己用 tmux 開的一樣照常列出；而且這時裡面可能已經有人在用。
   - 同一個 `id` 的並行請求排隊，一次處理一個；排隊中的請求在自己的連線結束時離開，不建任何東西。
3. **啟動**：打一行由 daemon 自己組的指令，和 App 的啟動器打的是同一行（`fresh` 是 `claude`，`resume` 是主機的 resume 範本代入 id，`internal/module/session/launch.go:168`），`continue` 是 `claude --continue`；再接 `--model`、`--effort`，值一律單引號。呼叫端給不了任何一段指令文字。mod 的載入方式和使用者自己開的 session 相同（`pdx setup` 寫進 Claude Code 設定的 `CLAUDE_CODE_PLUGIN_DIRS`），所以主機要跑過 `pdx setup`。
   - **什麼時候打字**：三個條件都成立才打：那個 session 裡沒有 agent 在跑；pane 停在 shell 提示字元（現有的 `SendKeysIfInstanceAndShell`）；沒有還沒到期的 launch claim（現有的 `launchClaims`：打字前取得，root `SessionStart` 或 15 秒後釋放，`internal/module/session/launch_claim.go`）。
   - 所以重送時：agent 已經在跑，直接回它的 session id；上一次打的字還在啟動中，只等不打；上一次根本沒打成，或 `claude` 起來又退出了，再打一次。和人按 App 的啟動鈕是同一套規則。
   - daemon 在打字後、`SessionStart` 前重啟時 claim 會不見；那段時間的重送由「pane 不在 shell 提示字元就不打」擋住。
4. **等對話出現**：等這個 session 的 root `SessionStart`，最多 60 秒，取得對話的 session id。
5. **標題**：有 `title` 就用 spawn 那個呼叫設上去（`titleSet.Claim`，`internal/module/team/spawn_register.go:261`）。設不上只記 log，不讓整個請求失敗。只有建立 tmux session 的那一次請求直接設；之後同 `id` 的重送只在那段對話從來沒有過名字（`peer_labels` 沒有它的列；名字被清掉的列還在，算有過）時才設（`PeerLabelStore.ClaimIfAbsent`），所以使用者改過的名字不會被設回來；第一次請求逾時沒走到這一步時，重送會補設。已知而且接受的邊角：`resume` 一段本來就有名字的對話、而第一次請求沒走到設標題，重送不會改它的名字。
6. 回 200。

錯誤：

| 情況 | 回應 | 之後 |
|---|---|---|
| 60 秒沒等到（每次查詢都成功、只是對話沒出現） | 504 `start_timeout`，帶 `code` | tmux session 留著（人可以進去看）；同一個 `id` 重送照上面的規則接著等或再打一次 |
| 同 `id` 不同參數 | 409 `id_conflict` | 換新的 `id` |
| pane 不在 shell 提示字元、也還沒有 agent | 409 `busy`，帶 `code` | 稍後用同一個 `id` 重送 |
| 打字失敗 | 500，帶 `code` | session 留著；同一個 `id` 重送會再試 |
| 建 session 失敗 | 500 | 建到一半的（名字與選項都是這個 `id` 的）用認得世代的刪法清掉（`KillSessionIfInstance`）；清不掉就在回應寫出 session 名。同一個 `id` 可重送 |

錯誤回應的格式：`{ "error": "<代碼>", "code": "<tmux code，有才帶>", "session": "<tmux session 的名字，有才帶>" }`；400 另帶 `field`（哪一欄沒過，只寫欄名，不回呼叫端送來的內容）。代碼：`bad_request`（400）、`id_conflict`（409）、`busy`（409）、`start_timeout`（504）、`send_failed`（500，打字失敗）、`create_failed`（500）、`cleanup_failed`（500，清不掉，帶 `session`）、`name_taken`（500，那個名字的 tmux session 不是這個 `id` 建的，帶 `session`）、`canceled`（500，請求在排隊或等待中結束，例如呼叫端斷線；等待中結束的帶 `code`，session 留著，同一個 `id` 可重送）、`internal`（500，其他；等待結束時最後一次查詢是失敗的也是這個，帶 `code`，session 留著；主機的 resume 範本讀不到、被清空或沒有 `{id}` 也是這個：不改打預設指令，也不打一行和指定的對話無關的指令）。

**開場文字不在這條路由。** 連接器拿到 `session_id` 之後用 §4 的送出路由送第一則，用自己的 `client_msg_id`。mod 的串流可能比 `SessionStart` 晚一點接上，這時送出會回 409 `no_mod`：連接器用**同一個** `client_msg_id` 每秒重試，最多 30 秒。（捷徑：launch 不等 mod。實測若常態要等好幾秒，再讓 launch 多等到 mod 接上才回。）

**`resume` 一個正由 worker 持有的對話**：照現有的「手動 resume」處理，worker 會退場（`internal/module/nex/manual_resume.go`），並發 §3 的事件。不另外擋。對一個已經開在別的終端機的對話再 `resume` 是呼叫端的錯，這裡不偵測。

## 3. P2 — 對話狀態變化事件

`/ws/host-events` 新增一種事件，type `conversation.backend`：

```json
{ "provider": "claude", "session_id": "…", "backend": "execution|terminal",
  "execution_id": "…", "tmux_session": "<code>", "cause": "handoff|takeback|take_to_terminal|manual_resume" }
```

| 發生什麼 | `backend` | `execution_id` | `tmux_session` |
|---|---|---|---|
| Hand to nex 回 200（`handoff.go`） | `execution` | 新的那個 | 原本的 session |
| 接回終端機成功（`takeback.go`） | `terminal` | 剛結束的那個 | 接手的 session |
| take-to-terminal 成功（`take_to_terminal.go`） | `terminal` | 路徑上的那個 | 新開的 session |
| 手動 `claude --resume` 接走有 worker 的對話（`manual_resume.go`） | `terminal` | 那個 worker | 終端機的 session；查不到時是空字串 |

`tmux_session` 一律是 session 的 code（`/api/sessions` 用的那個），不是 tmux 的名字。

- 一次切換一則，講的是「這段對話現在歸哪一邊」，和 `GET /api/conversations/claude/{session_id}` 的 `header.backend` 同一個答案（那裡有終端機在跑就是 `terminal`，否則有一筆沒歸檔、沒結束的 execution 擁有它就是 `execution`）。事件不帶 execution 的狀態，要知道就用 `execution_id` 去查。
- **Hand to nex**：請求回 200 就發，不論新 execution 的狀態是 `running`、`idle`、`queued` 還是 `failed`（這四種那一筆都已經擁有這段對話）；回 409（被引擎拒絕或建立出錯）不發，不論終端機有沒有還原成功。
- **接回終端機、take-to-terminal**：終端機那邊 resume 成功之後就發，**不論 worker 退場有沒有成功**（現況這時也是回 200，`internal/module/nex/takeback.go`）；take-to-terminal 連那個 execution 早就結束的情況也發。resume 之前就失敗的不發。
- **手動 resume**：Purdex 看到終端機確實在跑這段對話、並且對它的每個 worker 有了結果時各發一則：worker 成功退場，或 worker 被不是 Purdex 的持有者握著、Purdex 不會去動它（`held_by`）。後一種 worker 還活著，收到的人如果就是持有者，應該停止送出並自己結束它，否則終端機和 worker 會同時寫同一段對話。「是不是 Purdex 的持有者」看租約的 principal 是不是這台主機的 `pdx:<host>` 或 `pdx:<host>/…`（`internal/module/nex/control.go` 的 `isPdxPrincipal`）；經 `/api/nex` 進來的請求一律拿到這種 principal（帶 `X-Pdx-Client` 的是 `pdx:<host>/<client>`），**外部連接器建立的 worker 因此屬於前一種：租約會被收走、worker 會退場**。`held_by` 只在租約不屬於這台主機時出現，是防禦性的分支。這一種以「終端機的那一次啟動」為準只發一則：worker 還活著，之後的 hook 或整批對帳會再看到它，不重發；使用者重新開一個終端機接回才算新的一次。同一次檢查同時看到好幾個新開的終端機時合成一則（內容本來就相同；一般情況每個終端機啟動各有自己的 hook，會各發一則）。（記在記憶體裡，daemon 重啟後第一次看到會再發一則。）其他失敗（暫時性的）會重試，重試有結果才發；重試用完仍失敗就不發，這時以 `header.backend` 為準。daemon 來不及處理、改用整批對帳補做的那條路查不到是哪個終端機，`tmux_session` 是空字串。
- 既有的 `nex-worker-exited` 不動（App 在用）。
- **只送給帶 `?nex=v1` 的訂閱者**，和 `nex.execution` 走同一條連線（`internal/core/events.go:26`：沒要求這個功能的訂閱者不會收到不認得的 type，iOS 就是這樣）。App 有帶 `nex=v1`，所以 plan 階段要用一個測試確認它對不認得的 type 是忽略，不是就先修。

### 3.1 先後與交錯

- **`conversation.backend` 彼此之間**在同一條連線上依 `seq` 的順序送達：發送時用一把鎖把「取號」與「送出」包在一起（`BroadcastStrictTo` 自己不保證並行呼叫的順序，`internal/core/events.go:427`）。它和 `nex.execution` 幀之間**沒有**先後保證。帶 `nex=v1` 的訂閱者不會無聲掉幀：緩衝滿了連線會被切斷，連接器重連後照下面「對帳」做。
- **相對於 execution 的先後**：`backend: execution` 一定在新 execution 建立成功之後才發，收到時 `GET /api/nex/v1/executions/{execution_id}` 查得到；`backend: terminal` 一定在終端機那邊 resume 成功、並且已經叫 worker 退場之後才發（退場不一定成功，見上）。
- **序號**：每則帶 `epoch`（這次 daemon 啟動的代號）與 `seq`（這種事件在這次啟動內的流水號，只增不減），放在幀上現成的兩個欄位（`HostEvent.Epoch`／`Seq`）。同一個 `epoch` 裡 `seq` 大的比較新；`epoch` 變了就是 daemon 重啟過，照「對帳」做。
- **和連接器自己的請求交錯**：連接器剛對一個 execution 送出、Purdex 同時把它接手成終端機時，那次送出會被 Nexen 拒絕（execution 已結束，或 lease 已經不是它的）。這時以 `GET /api/conversations/claude/{session_id}` 的 `header.backend` 為準，**不要自己再建一個 execution 去接同一個 session id**：Nexen 不擋兩個 execution 接同一段對話。
- **對帳**（重連、`epoch` 變了、或上一條發生時）：讀 `header.backend`；是 `execution` 而手上沒有 execution id，就用 `GET /api/nex/v1/executions?session_id=<session_id>` 找還活著的那一筆（Purdex 自己找「這段對話的 worker」就是用這個過濾，`internal/module/nex/owners.go:24`）。事件不補送。

## 4. deck 契約（不改程式）

| 要做的事 | 路由 | 鍵 | 備註 |
|---|---|---|---|
| 讀快照 | `GET /api/conversations/claude/{session_id}` | 對話 id | `header.backend`、`header.status`、`capabilities` |
| 讀串流 | `GET /ws/conversations/claude/{session_id}` | 對話 id | 幀 `{type, seq, value}` |
| 送出 | `POST /api/conversations/claude/{session_id}/submit` `{text, client_msg_id}` | 對話 id | 經 mod；沒有 mod 回 409 `no_mod` |
| 中斷 | `POST /api/conversations/claude/{session_id}/interrupt` | 對話 id | 只有這條有中斷 |

- **連接器走這四條**（mod 那條），不走 `/api/sessions/{code}/submit`（打字那條以 tmux code 為鍵、沒有中斷，是給 App 與手機的）。
- **冪等**：同一個 `client_msg_id`、同一段文字重送不會送兩次；同 id 不同內容回 `dropped`／`client_msg_id_reused`；`busy` 可以重送。
- **狀態**：`header.status` 是 `idle`、`running`、`waiting`、`pending`、`ended`、`unknown`。回合結束＝轉成 `idle`；等待核准或被對話框擋住＝`waiting`。
- **權限與提問的回答**不在這四條，走 approvals：串流裡的 `approval` 幀，加 `POST /api/team/approvals/{id}/decide`。mod 開這種卡不看對話是不是 team 的成員（`cmd/pdx/plugin/purdex/hooks/ask.js` 沒有成員判斷）；plan 階段用一個非成員 session 的測試確認。
- **對話變成 worker 之後**（`header.backend` 是 `execution`）這四條不適用，改用 Nexen 自己的 `/api/nex/v1/executions/{id}/messages` 與 `/interrupt`，和連接器現在的做法相同。

## 5. 交回 worker 後的接續（不改程式）

**用對話的 session id 接，不把 Aigora 的 labels 與來源網址帶到新的 execution。** 連接器為了用 deck 本來就要記每個討論串對應的 session id；§3 的事件直接給新的 execution id，重連時用 `?session_id=` 找得到。

不帶的理由：

- `origin` 不能換。接回終端機的檢查與 App 的「這個 worker 來自哪個 session」都讀它（`internal/module/nex/takeback.go:51`、`spa/src/components/executions/ExecutionRowCompact.tsx:78`）。
- 由 launch 開始的對話沒有「上一個 execution」可以抄，得另外找地方存 Aigora 的 labels；用 session id 接則兩種起點一樣處理。
- labels 建立後不能改，抄過去的 `attempt` 會和已封存的那一個相同。

後果：連接器用 `label.source=aigora` 列不到交回來的 execution，要改成「依 session id 認」。使用者在終端機裡 `/clear` 之後是一段新的對話（新的 session id），找法見 §5.0。

### 5.0 `/clear` 之後找到新的對話

- `/clear` 之後是一段新的對話（新的 session id），同一個 tmux session。舊的 session id 沒有任何 pane 在跑、也沒有活著的 execution 持有它時，`GET /api/conversations/claude/{session_id}` 的 `header.status` 是 `ended`、`live` 是 false（`internal/convfeed/resolve.go` 的 `Resolve`）。
- 由 launch 回的 `code` 查「這個 tmux session 現在跑哪段對話」：`GET /api/sessions/{code}/provenance`。回應欄位（`internal/module/agent/provenance_handler.go` 的 `provenanceResponse`）：`found`、`agent_type`、`session_id`、`cwd`、`transcript_path`、`tmux_pane_id`、`tmux_instance`、`last_seen_at`、`started_at`（另有 `frame_id`）。沒有 agent 在跑、或查不出來時是 200 `found:false`，不是 404。
- `tmux_instance` 要和 launch 回的那個相同才是同一個 tmux server 上的同一個 session；不同或是空字串就當成不知道。
- 存取：admin token 與配對的裝置（device）token 都能呼叫，路由在裝置白名單內（`cmd/pdx/device_scope.go:47`，白名單預設拒絕）。
- 討論串要不要沿用新的對話，是連接器自己的決定，Purdex 不規定。

### 5.1 P4 — 外部不能建一個 execution 去接已被持有的對話

現況：Purdex 自己的切換（Hand to nex、重建 worker、take-to-terminal）都先過 `checkOwners`（`internal/module/nex/owners.go:135`），對話正開在終端機或已有活著的 worker 時回 409 `session_owned`。但外部直接打 `POST /api/nex/v1/executions` 並帶 `resume_session_id` 時不經過這個檢查（`internal/module/nex/module.go:429` 整包轉給 Nexen，Nexen 自己不擋），結果是兩邊同時寫同一份對話紀錄。Aigora 的連接器今天就會這樣做：討論串原本的 execution 被接回終端機之後，下一則訊息會另建 execution 去接同一個 session id。

改成：帶 `resume_session_id` 的建立請求先過同一個 `checkOwners`，被持有就回它現有的 409 `session_owned`（內容不變：`owner` 是 `terminal` 或 `worker`；是 `worker` 時帶 `execution_id`）。不帶 `resume_session_id` 的請求、以及其他路由完全不動。這是把 2026-10-06 核可的「一段對話同時只處於一種狀態」補到外部入口，不是新規則。

怎麼判讀請求（實作時對照 Nexen 的程式碼定的，原則是「Nexen 會拿來建立的，檢查一定看得到」）：

- **讀法跟 Nexen 一樣**：只看 body 的第一個 JSON 值（Nexen 的 `decodeCappedBody` 就是這樣讀；後面多的字、值讀完之後才發生的讀取錯誤，它都照樣建立，所以檢查也照樣做）。超過 Nexen 上限（32 MiB）的 body 不檢查，Nexen 自己回 413。
- **id 先轉小寫**（Nexen 收大小寫、存小寫）；不是 UUID 的值不檢查，Nexen 自己回 400 `invalid_resume_session_id`。
- **檢查前先拿這段對話的切換鎖**（和 Hand to nex、接回終端機、重建 worker 同一把），握到 Nexen 回應為止，所以檢查通過之後、execution 建好之前，別的切換插不進來。拿不到鎖回 409 `transfer_in_progress`（`{session_id}`），和現有切換路由的回應相同。
- 對話被持有時先回 409，請求其他欄位有沒有錯不看。
- 往下交給 Nexen 的請求內容逐位元組相同，`Content-Length` 不變。
- **不放大記憶體用量**：檢查要先把 body 讀進來，所以比照 Nexen 自己的上限——`Content-Length` 超過 1 MiB 或長度未知的請求，讀之前先拿一個名額（全行程 4 個，握到 Nexen 回應為止），拿不到就排隊；宣告的長度已超過上限的請求一個位元組都不讀，直接交給 Nexen。連接器端沒有新的回應碼，只是大請求在忙的時候會等。

連接器收到 409 `session_owned`：`owner: worker` 就改用回應裡的 `execution_id`；`owner: terminal` 就把那個討論串當成「在終端機」（值守用 §4 的 deck，其他標成已在 Purdex 接手）。收到 409 `transfer_in_progress`：這段對話正在切換（通常幾秒內結束），稍後重試同一個請求；重試多半會得到 `session_owned`。

## 6. Workspace 與入口（U2，等使用者決定）

現況：每個分頁一定屬於一個 workspace（無主的歸到 Unsorted），分頁可以拖到別的 workspace。外部發起的對話不會自己變成分頁，但都列得出來：launch 開的是一般的 tmux session，出現在主機的 session 清單；worker 出現在 Workers 清單。點開就是分頁。

**建議：不新增入口，也不自動開分頁。** P3 只補測試：execution 分頁跨 workspace 拖曳；launch 開的 session 出現在清單、用標題認得出來（清單現在顯示什麼由 plan 階段確認，認不出來就在 P3 修）。**結果：清單顯示的是 tmux 名，認不出來，而且 P3 沒有修**——在 App 端拿快取的 peer 資料貼標題，換了對話後會顯示上一段的標題，審查沒過；這一項拆到 #4254，改由 daemon 列清單時帶出標題。在那之前，launch 開的 session 在主機頁只看得到 `ag-…` 的 tmux 名，標題要到分頁標題或 `pdx peers` 才看得到。

## 7. 名稱（回答）

- **終端機型對話的標題**：§2 的 `title`。
- **worker 會不會配到姓名池的人名**：會（`internal/module/peers/vnames.go:244`）。那一列在本機可以送（`pdx msg send`，經 Nexen 的信箱）；別台主機送不到（`mailbox_local_only`）。
- **那個名字會不會進到 agent 自己的上下文**：不會主動給。worker 不載入 Purdex 的 mod，nex 模組也不加任何提示文字。終端機型對話的 mod 只在接力時把位址寫進接力提示；另外 agent 自己執行 `pdx msg whoami`、或收到別的對話傳來的訊息（上面有寄件者的名字）時會看到名字。
- **名冊的「停用」能不能保留名字**：可以當保留用。停用的名字不會再配給新對話（`internal/module/peers/personas_pool.go:22-39`）；已經拿到的對話會留著，所以停用之前先確認沒有活著的持有者。配出來的位址是「目錄名-代碼-人名」，目錄剛好同字也不會和人名相撞。

## 8. Nexen 的三項（另開規格，排在原生收訊那條線之後）

- **回合中插話**（第 7 項）：現在一則一輪、一律排隊，只能中斷整輪。
- **多目錄掛載**（第 8 項）：現在只收一個 `cwd`；不是 git repo 的上層目錄只要在允許的 roots 底下，現在就能當工作目錄。Nexen 沒有鎖也沒有快照，同一個目錄可以同時有多個 execution。
- **worker 的標題**：Nexen 沒有讓外部設標題的路由（標題是自動產生的）。Aigora 要讓它發起的 worker 顯示自己的身分，得在建立請求加一個欄位。

## 9. 分期與測試

| 期 | 內容 | 範圍 |
|---|---|---|
| P1 | §2 的路由 | daemon（session 模組） |
| P2 | §3 的事件，四個發送點 | daemon（nex 模組） |
| P3 | §6 的測試、§4 的確認 | SPA＋一個 daemon 測試 |
| P4 | §5.1 的檢查 | daemon（nex 模組） |

每張 ≤ 800 行或 ≤ 20 檔。

- P1：每一種 400；`fresh`／`continue`／`resume` 各自打出來的那一行（逐字比對，含引號）；同 `id` 重送不建第二個 session；agent 在跑或 claim 還在時不再打字，pane 回到 shell 且 claim 過期時再打一次；同 `id` 不同參數 409；60 秒逾時留著 session；建到一半失敗會清掉、清不掉會說；`/clear` 之後 provenance 回新的對話（`predecessor_test.go`）；標題設上去、重送不蓋已有的名字（對話從來沒有名字時才補設）；裝置權杖 403。
- P2：四個發送點各一個「成功 → 一則、欄位正確」；「resume 之前失敗 → 不發」；「resume 成功而 worker 退場失敗 → 仍發一則」；並行發送依 `seq` 順序送達；`nex-worker-exited` 照舊。
- P3：見 §6；另加 §4 的確認：不是 team 成員的 session，mod 開的提問卡開得出來、`decide` 答得了。
- P4：帶 `resume_session_id` 而對話開在終端機 → 409 且沒有轉給 Nexen；有活著的 worker → 409 帶 `execution_id`；沒人持有 → 原樣轉給 Nexen（請求內容逐位元組相同、`Content-Length` 不變）；不帶 `resume_session_id` → 不檢查；檢查本身失敗 → 503 `owner_check_failed`、不轉；第一個 JSON 值解不開、沒有 `resume_session_id`、id 不是 UUID、或 body 超過 Nexen 的上限 → 不檢查、原樣轉給 Nexen，讓它回自己的錯；物件後面有多餘的字、或值讀完後讀取出錯，而對話被持有 → 409（Nexen 會照建，所以要擋）；大寫的 id → 照樣查得到；切換鎖被別人握著 → 409 `transfer_in_progress`、不轉；轉給 Nexen 期間鎖握著、結束後放開；經路由表打進來的請求真的先過檢查（拿掉路由那一行要紅）；名額滿時大請求或長度未知的請求在拿到名額前不讀 body、等待中取消就結束、小請求不等、宣告超限的請求不讀也不等、結束後名額放回。
- 真機驗收（P1、P2 合併後，我自己的埠與暫存資料目錄）：launch 一個 `fresh` → 用 §4 送出一則並看到回合結束 → Hand to nex 看到事件與新的 execution id → take-to-terminal 看到事件。會用到額度的步驟先問使用者。
