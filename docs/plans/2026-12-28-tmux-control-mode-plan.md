# tmux control mode 實作計畫（D1a、D1b、D2a、D2b）

- 規格：`docs/specs/2026-12-28-tmux-control-mode-spec.md`（以下稱「規格」）。本計畫只寫怎麼做；為什麼這樣做，以規格為準。
- 基準：main@`d262410a7`。行號是當時的值，動手前再核對一次。
- D2c 不在本計畫（規格 §7 決定 3）。
- 2026-12-28 codex plan review（job `task-my6rults-hkkptx`，spec 一起審）的 8 條 findings 已全部併入，條文旁標 `codex #n`。
- 每期一張 PR，照專案 `CLAUDE.md` 的完整流程：subagent TDD、R1＋攻擊方＋critic、lead 放行才合併。每個 task 一個 commit。

## 共同規則（每期都適用）

- **真 tmux 測試的隔離**：
  - `internal/tmux/control` 的測試用 `Options.Socket` 帶 `-L ctl-<pid>-<序號>`。
  - `internal/tmux`、`internal/module/session` 的測試沿用 `executor_read_test.go:388-410` 的做法：`t.Setenv("TMUX_TMPDIR", <短路徑的暫存目錄>)` 加 `t.Setenv("TMUX", "")`。這樣 fork 與 `Conn`（`Socket` 為空）都會連到同一個私有的預設 socket，也就順便驗了正式環境的路徑。
  - 每個測試在 `t.Cleanup` 時 `kill-server`。
  - 找不到 `tmux` 時 `t.Skip`。
- **測試層**：
  - 開發中：`pdx test go-pkg <套件>`；改到鎖或 goroutine 時加跑 `pdx test go-race <套件>`。
  - PR 層：`pdx test go-changed <套件…>` 加 `pdx test lint`；新增 exec 時加跑 `pdx test execstat-guard`。
- **行數警戒**：每期的估計寫在各節標題。測試以正式碼的 1.5 到 3 倍為警戒線；合計快超過 800 行，就先停下來告訴 lead。

---

## D1a：協定解析與命令配對（正式碼約 340 行、測試約 470 行，4 個檔；實作時合計超過 800 行，就把 Task 4（fuzz）移到 D1b-2）

新套件 `internal/tmux/control`。不起行程，只面對 `io.Reader`／`io.Writer`。

| 檔案 | 內容 |
|---|---|
| `internal/tmux/control/proto.go` | 逐行解析、區塊狀態機、通知切分、參數加引號、allowlist |
| `internal/tmux/control/session.go` | 一條連線上的命令配對：FIFO、trailer nonce、ctx 放棄、錯位即關閉 |
| `internal/tmux/control/proto_test.go`、`session_test.go` | 測試 |

### Task 1：行解析與通知

- **先寫的測試**（`proto_test.go`），用規格 §2 實驗錄下的真實片段做表格測試：
  - `%begin <t> <n> <f>`、`%end`、`%error` 拆出時間、編號、旗標。
  - 區塊外的 `%sessions-changed`、`%session-renamed $2 B2`、`%unlinked-window-add @3`、`%subscription-changed topo $1 - - - : <值>` 拆成 `Notification{Name, Args, Value}`。`Value` 是第一個 ` : ` 之後的全部內容，可以再含 ` : `。
  - `%output %0 …` 只計數、不產生通知。
  - 含中文、TAB 的行原樣保留。
- **實作**：
  - `type lineKind`：begin、end、error、notification、body。
  - `func parseGuard(line string) (t int64, n uint64, flags int, ok bool)`。
  - `func parseNotification(line string) Notification`。
- **commit**：`feat(tmux/control): line and notification parsing`

### Task 2：參數加引號與 allowlist

- **先寫的測試**：
  - 加引號：規格 §2.7 的十種參數，期待輸出 `'…'`，內部的 `'` 寫成 `'\''`。
  - 含 `\n` 的參數回 `ErrUnsafeArg`。
  - allowlist：`list-sessions`、`list-windows`、`list-panes`、`display-message`／`display`（必須帶 `-p`）、`has-session`、`show-options`、`show-window-options`、`show-hooks` 允許。`capture-pane`、`show-buffer`、`save-buffer`、`send-keys`、`info`、`display-message` 不帶 `-p`、空命令都回 `ErrNotAllowed`。
  - 開頭的 `-u` 被拿掉（連線本身已經是 `-u`）；其他全域旗標（`-L`、`-S`、`-f`）回 `ErrNotAllowed`。
- **實作**：
  - `func buildLine(args []string) (string, error)`。
  - allowlist 是一個 `map[string]bool`，涵蓋子命令與它的別名。`display-message` 另外檢查 `-p`。
- **commit**：`feat(tmux/control): argument quoting and read allowlist`

### Task 3：命令配對與 trailer nonce

- **介面**（`session.go`，套件內部）：

  ```go
  type session struct {
      mu      sync.Mutex
      w       io.Writer
      fifo    []*pending
      closed  bool
      onClose func(error) // D1b 的 supervisor 掛在這裡
  }
  func (s *session) run(ctx context.Context, args []string) (string, error)
  func (s *session) feed(line string) // reader goroutine 逐行呼叫
  func (s *session) close(err error)
  ```

- **先寫的測試**（`session_test.go`）。用 `io.Pipe` 當 tmux 端，測試裡的假 tmux 讀命令行、回區塊：
  1. 一般命令：回 body；`%error` 回 `*CommandError{Msg}`。
  2. 起始區塊（旗標 0）被略過，不配給任何命令。
  3. **原子寫入**：`-race` 下 50 個 goroutine 並行 `run`。假 tmux 驗證每個命令行後面緊接的就是它自己的 `display -p <nonce>`。
  4. **nonce**：連續 1,000 次互不相同，且符合 `^[0-9a-f]{16}$`；錯誤字串與 log 裡找不到任何 nonce（用 `log.SetOutput` 收集）。
  5. **偽造**，三種情境：
     - (a) body 裡夾一行編號正確的偽造 `%end`。
     - (b) body 裡夾偽造的 `%error`。
     - (c) body 裡夾「`%end` 加上下一個編號的 `%begin`…`%end`」。

     三種都必須讓該命令回 `ErrClosed`、`closed == true`、`onClose` 被呼叫一次，而且排在後面已送出的命令全部回 `ErrClosed`，沒有任何呼叫端拿到偽造的內容。
  6. ctx 放棄：呼叫端的 ctx 先結束時，`run` 回 `ctx.Err()`；回覆晚到時照樣被消化，下一個命令的結果不錯位。
  7. 編號錯位，例如 `%end` 的編號不是 FIFO 頭的：關閉。
  8. 關閉之後 `run` 立刻回 `ErrClosed`，不寫 stdin。
  9. **兩個區塊之間夾通知**：`%end`／`%error` → 一或多個通知 → nonce 區塊。通知照常分派，pending 維持在「等 nonce」，結果照常交出；同一情境下 pending 已被 ctx 放棄時，也照樣消化，不錯位。（codex plan review #4）
- **實作要點**：
  - `run`：
    1. `buildLine`。
    2. 用 `crypto/rand` 取 8 bytes，編成 hex 當 nonce。
    3. 拿 `mu`：一次 `w.Write([]byte(line+"\ndisplay -p "+nonce+"\n"))`，在 FIFO 尾端加一個 `pending{nonce, ch}`，然後放開 `mu`。
    4. `select` 等 `ch` 或 `ctx.Done()`。
  - `feed` 的狀態機：
    - 收到命令區塊的 `%end`／`%error` 時暫存結果，進入「等 nonce」。
    - 「下一個區塊」指下一個 `%begin`；區塊外的通知行照常分派，不影響「等 nonce」的狀態。下一個區塊的 body 必須剛好一行、等於 nonce，而且這個區塊以 `%end` 結束，才把暫存的結果送進 `ch`，然後移出 FIFO 頭。
    - 其他任何情況都 `close(ErrForged)`。對外一律回 `ErrClosed`；`ErrForged` 只給 `onClose`，讓 D1b 計數。
  - nonce 不放進任何 `error` 的訊息字串。
- **commit**：`feat(tmux/control): command/response pairing with trailer nonce`

### Task 4：fuzz 入口

- 加 `FuzzFeed`：隨機的行序列餵給 `feed`，只要求不 panic，而且所有 pending 最後都有結果，或在 `close` 後回 `ErrClosed`。
- CI 只跑 seed corpus；`-fuzz` 只在本地跑，不進 task。
- **commit**：`test(tmux/control): fuzz the block state machine`

**PR 層**：`pdx test go-changed ./internal/tmux/control/`、`pdx test go-race ./internal/tmux/control/`、`pdx test lint`。

---

## D1b：子行程、重連、訂閱（正式碼約 290 行、測試約 520 行，**拆成兩張 PR**）

併入 codex 的 findings 之後合計約 810 行，超過 800 行，所以拆開：

- **D1b-1**：子行程與重連。包含 Task 1，以及 Task 2 的第一個 commit。測試是下面的 1–5、7–11。估計正式碼約 220 行、測試約 360 行。
- **D1b-2**：訂閱與通知扇出。包含 Task 2 的第二個 commit。測試是 6、12、13，外加 PR 說明裡的 CPU 量測。估計正式碼約 70 行、測試約 160 行。依賴 D1b-1。
  - 另外帶入 D1a 的 Task 4（`FuzzFeed`，約 30 行）：D1a 修完 review 後到 819 行，依行數規則移來（#4257）。
  - lead 在 #4260 放行時加的三件：
    - 第一個 commit：規格 §2.3 改正（實測：沒有 control client 時不帶 `-t` 的 attach 接到 Y，有了改接 X），並加對照組測試。
    - `tmux -V` 每個 `Conn` 只查一次；沒到過 Ready 時只等 `Kick` 或 30 秒（規格 §4.2）。測試：沒有 server 時，一段時間內 `tmux -V` 只 fork 一次、attach 的間隔不短於 30 秒（間隔可注入）。
    - reader 單行長度上限 1 MiB，超過比照偽造關閉連線（`tmux.control.forged` 不加，另記 `tmux.control.overlong`），並有一條測試。

| 檔案 | 內容 |
|---|---|
| `internal/tmux/control/conn.go` | `Conn`：supervisor、子行程、版本門檻、世代、訂閱、通知扇出 |
| `internal/tmux/control/conn_test.go` | 真 tmux（`-L`）測試 |
| `internal/tmux/control/version.go`（＋測試） | `tmux -V` 解析與 ≥ 3.2／≥ 3.6 判定 |

### Task 1：版本解析

- **測試**：
  - `tmux 3.6a`、`tmux 3.7c`、`tmux 3.2`、`tmux next-3.8`、`tmux master`、`tmux 3.1c`、空字串。
  - 期待：≥ 3.2 才可以連線、≥ 3.6 才加 `no-detach-on-destroy`；解析不出的一律當成不可連線。
- **commit**：`feat(tmux/control): version gate`

### Task 2：Conn 的生命週期

- **介面**照規格 §4.1：`New`、`Start`、`Kick`、`State`、`Generation`、`Run`、`Subscribe`、`Notifications`。`Notifications()` 在登記訂閱者的同一把鎖內，先把目前狀態（`ready` 或 `down`）放進它的 channel，所以晚訂閱的人不會漏掉狀態。
  - `Notification.Name` 另外加兩個合成值：`ready`（每次進入 Ready 時送；規格的 `resync` 就是它）與 `down`。D2b 用它們切換 wait-for 與 ticker。規格 §4.1 一起改。
- **子行程**：
  - `execstat.CommandContext(ctx, "tmux.control", bin, "-u", ["-L", socket,] "-C", "attach", "-f", flags)`。
  - `cmd.Env` 由 `os.Environ()` 濾掉 `TMUX=`、`TMUX_PANE=`。
  - stdin 是 pipe、stdout 由 reader goroutine 讀，stderr 收進 64 KiB 的緩衝，只在 log 印長度與第一行。
- **supervisor 迴圈**：
  1. 讀版本：`tmux -V`，tag `tmux.control`；每個 `Conn` 第一次成功後記住，之後不再 fork（D1b-2 起，規格 §4.2）。
  2. 起子行程，等起始區塊。
  3. `Run(display -p '#{pid}:#{start_time}')` 記下世代。
  4. 重送訂閱。
  5. 進入 Ready，送 `ready`。
  6. 等 EOF、`onClose` 或 ctx 結束。
  7. 送 `down`，依規格 §4.2 退避後回到第 1 步。

  卡住的判定：每 1 秒看一次 FIFO 頭的等待時間，超過 `Timeout` 就 `close`。
- **gauge**：`execstat.SetGaugeText("tmux-control", "ready"|"down"|"disabled:<原因>")`。事件：`tmux.control.forged`、`tmux.control.reconnect`。
- **真 tmux 測試**（`conn_test.go`）：
  1. 接上後 `State()==Ready`，`Generation()` 等於 fork 讀到的 `#{pid}:#{start_time}`。
  2. `kill-server` 後 1 秒內 `State()==Down`，並收到 `down`。重開 server、建 session、`Kick()` 之後 2 秒內回到 Ready，收到 `ready`。
  3. `detach-client -s pdx-control` 後自動重連。（X1 改）
  4. （X1 改：`pdx-control` 被 kill 後在全域 `detach-on-destroy off` 下不改接別的 session、2 秒內重建並 Ready，見〈X1〉。以下為舊文）所接的 session 被 kill：≥ 3.6 時不斷線（`State` 一直是 Ready）；版本門檻的分支用 Task 1 的函式單元測試，不在真 tmux 上模擬舊版。
  5. window 尺寸：接上前後各讀一次 `window_width`／`window_height`，不變。
  6. `Subscribe("topo", …)`：在另一個 session `split-window` 之後 2 秒內收到 `subscription-changed`；重連後訂閱還在。
  7. **TMUX 環境**：起兩個私有 server A、B，`t.Setenv("TMUX", <B 的 socket>,<pid>,0)`，`Conn` 用 `Socket=A`。連線讀到的世代必須等於 A 的、不等於 B 的。
  8. **含換行的路徑**：建一個名稱是 `x\n%end <now> <下一個編號> 1\n%begin …` 的目錄，在 pane 裡 `cd` 進去，經 `Run` 讀 `#{pane_current_path}`。必須回 `ErrClosed`、事件 `tmux.control.forged` +1，然後自動重連回 Ready。
  9. **使用者不帶 `-t` 的 attach**（X1 改：六種情況的真 tmux 測試，見〈X1〉與規格 §2.3；以下為舊文）（lead 要求補查）：
     - 建 session X、Y，先讓 X 成為最近用過的（`switch-client`／`attach` 一次），`Conn` 接上 X。
     - 用 `script -q /dev/null tmux -L … attach` 起一個一般 client，以 `list-clients -F '#{client_session}'` 看它接到哪個 session。
     - 結果寫回規格 §2.3，並記進 PR 說明；這條測試只記錄行為、斷言「接到的是 X 或 Y 其中之一」，不為它改設計。
  10. `Start` 的 ctx 結束：子行程在 1 秒內退出，`Run` 回 `ErrClosed`。
  11. （X1 改：有 server 沒 session 時 Conn 會自己建 `pdx-control` 而進 Ready，不必 Kick；沒有 server 仍不建。）**首次啟動時沒有 server**，以及**有 server 但沒有 session**：起始的 attach 回 `%error`／`%exit` 後保持 Down、沒有殘留的 pending、`Run` 回 `ErrNotReady`；之後建 session 並 `Kick()`，2 秒內進入 Ready。（codex #8）
  12. **通知扇出壅塞**：一個訂閱者不讀，灌入超過 64 個通知。另一個訂閱者照常收到每一個（互相隔離）；不讀的那個恢復讀之後，下一個收到的是 `ready`。取消訂閱後 channel 被關閉，不再送。（codex #5）
  13. **訂閱時重播狀態**：`Conn` 已經 Ready 之後才呼叫 `Notifications()`，第一個收到的是 `ready`；Down 時是 `down`。（codex #2）
- `-race` 跑整個套件。
- **量測**：在 PR 說明記一筆數字：30 個 session 時，`topo` 加 `act` 兩個訂閱的 tmux server CPU（`ps -o time=`，20 秒）。
- **commit**：Task 2 拆成兩個 commit：`feat(tmux/control): Conn supervisor and reconnect`、`feat(tmux/control): subscriptions and notification fan-out`。

**PR 層**：`pdx test go-changed ./internal/tmux/control/`、`pdx test go-race ./internal/tmux/control/`、`pdx test execstat-guard`（新的子行程）、`pdx test lint`。

---

## X1：專用 session（正式碼約 90 行、測試約 250 行，`internal/tmux/control`，先於 D2a 合併）

- **Task**：(1) `dedicated.go`：`DedicatedSession()`、`ensureDedicated`（has-session、`new-session` argv 形式加 session 層級 `detach-on-destroy on`、duplicate 視為已存在、沒有 server 不建）、`noServerStderr`；(2) `conn.go`：版本門檻之後呼叫 `ensureDedicated`，`attach -t =pdx-control`，拿掉 `no-detach-on-destroy`（`versionGate` 只回 connect），`%session-changed` 名稱不是 `pdx-control` 就 `close` 並重連。
- **測試**（真 tmux `-L`，先紅後綠）：`versionGate`／`noServerStderr` 單元；建立後 session 層級 option 與指令是 `sleep`、只有一個 `pdx-control`；D-5（全域 `detach-on-destroy off`，kill `pdx-control`，連線從沒停在 X/Y，2 秒內 Ready 在新建的 `pdx-control`）；改名行為只記錄；有 server 沒 session 自己建；沒有 server 時只重試 `has-session`、不 attach；D-6 六種情況（第 5 種釘成記錄行為）。
- **commit**：`feat(tmux/control): attach to a dedicated pdx-control session`、`docs(spec): the control connection lives in its own session (X1)`。

## D2a：唯讀查詢改走連線（正式碼約 260 行、測試約 450 行，約 12 個檔）

### Task 1：executor 的讀取接縫

- `internal/tmux/executor.go`：
  - `type RealExecutor struct{ ctl *control.Conn }`。
  - `func NewRealExecutor(opts ...ExecutorOption) *RealExecutor`，加 `WithControl(*control.Conn)`。現有呼叫者不用改。
  - `func (r *RealExecutor) Control() *control.Conn`：不在 `Executor` 介面裡，給 session module 用型別斷言取出。
- 新增 `func (r *RealExecutor) read(ctx context.Context, detail string, args ...string) ([]byte, error)`：
  - `r.ctl != nil` 時先試 `r.ctl.Run(ctx, args...)`。
    - 成功：記 event `tmux.ctl.read.<方法>`（由 `detail` 換掉前綴而來），回 `[]byte(body + "\n")`，跟 fork 的 stdout 一樣以換行結尾。
    - `*control.CommandError`：記同一個 event，原樣回傳。
    - ctx 錯誤：原樣回傳。
    - 其他錯誤（`ErrNotReady`、`ErrClosed`、`ErrUnsafeArg`、`ErrNotAllowed`）：記 event `tmux.ctl.fallback`，往下 fork。
  - fork：`boundedRead(ctx, detail, args...).Output()`，跟現在一樣。
- 新增 `func tmuxStderr(err error) (string, bool)`：用 `errors.As` 認得 `*exec.ExitError`（取 `Stderr`）與 `*control.CommandError`（取 `Msg`），包過一層的錯誤也認得。
- **先寫的測試**：用 `TMUX_TMPDIR` 隔離的真 tmux。同一個 server 上，`ctl` 為 nil 與 Ready 各呼叫一次 `read`，輸出位元組完全相同（`list-sessions -F` 帶 TAB 的格式、`display -p` 帶中文 session 名）。`*CommandError` 不 fork（`tmux.read` tag 計數不變）。連線關閉時退回 fork（計數 +1）。
- **commit**：`feat(tmux): read seam over the control connection`

### Task 2：搬移唯讀方法

- 經 `boundedRead(...).Output()` 的唯讀方法改呼叫 `r.read(...)`：
  - `executor.go:289`、`348`、`437`、`679`、`704`、`719`、`785`、`900`、`912`，`pane_identity.go:114`，`session_detail.go:51`。
  - 用 `tmuxCmdContext` 的有 `:690`、`:975`。
  - `.Run()` 的 `HasSessionContext`（`:593`）改成 `_, err := r.read(...)`。
- **不搬**的有：
  - `NewSessionContext`（`:544`）與 `pane_identity.go:96`：寫入。
  - `ServerState`（`:1047`）：要繞過連線直接問。
- 原本用 `tmuxCmd` 的唯讀方法（`HasSession :586`、`HasPane :610`、`PaneCurrentPath :666`、`PanePID :767`、`PaneSize :877`、`ShowWindowOption :960`、`ShowHooksGlobal :996`）改走 `r.read`，用 `context.WithTimeout(context.Background(), 5*time.Second)`。
  - `HasPane` 原本另外收 stderr，改用 `tmuxStderr`。
- 所有 stderr 文字判斷改用 `tmuxStderr`：`executor.go:297`、`session_detail.go:56` 的 `err.(*exec.ExitError)`，`pane_identity.go:130` 的 `errors.As`，`HasPane` 的獨立 stderr 緩衝（`:614-625`），`ShowWindowOption` `:963`、`ShowGlobalOption` `:977`、`ShowHooksGlobal` `:1000`。`ServerState`（`:1056`）不搬，不改。
- **`CapturePaneContent`、`CapturePaneRange`、`CapturePaneTopLines` 不動。**
- **先寫的測試**（`executor_control_test.go`）：
  - 每個搬過來的方法，「`ctl` nil」與「`ctl` Ready」對同一個 server 的結果 `reflect.DeepEqual`。
  - **錯誤分類逐方法測**（codex #6），兩條路徑結果必須相同：
    - `ListSessions`、`ListSessionsDetailed`：沒有 session 時回 `nil, nil`。
    - `PaneIdentity`：`can't find session`、`can't find pane` 的分類。
    - `HasPane`：pane 不存在時回 `false, nil`。
    - `ShowWindowOption`、`ShowGlobalOption`：選項未設時的回傳。
    - `ShowHooksGlobal`：`no hooks` 時回 `"", nil`。
    - `HasSession`、`HasSessionContext`：不存在的 session。
  - 「沒有 server」只出現在 fork 路徑（連線那時一定已經不在 Ready），用 `tmuxStderr` 的單元測試，分別餵 `*exec.ExitError` 與 `*control.CommandError` 帶 no-server 文字，各自涵蓋。
  - **Ready 時 `CapturePaneTopLines` 仍然 fork**：每呼叫一次，`tmux.cmd` tag +1，`tmux.ctl.read.*` 不變。
- **commit**：拆成兩個：`refactor(tmux): route bounded reads through the read seam`、`refactor(tmux): route untimed reads through the read seam`。

### Task 3：世代、`tmux -V` 快取、緊急開關、接線

- `internal/config/hostid.go`：加 `func SetTmuxInstanceSource(f func() string)`，用 `atomic.Pointer` 存。`GetTmuxInstanceContext` 先問它，非空就回，否則照舊 fork。測試：設了 source 時不 fork（`config.tmux-instance` tag 不變）。
- `internal/core/info_handler.go`：`getTmuxVersion` 以同一次請求讀到的 instance 為鍵快取，instance 變了才重讀。測試：兩次 `/api/info`，`core.tmux-version` 只 +1。
  - 規格 §5 D2a 寫的是「與 `Conn` 共用一份快取」，改成「各自讀」：`Conn` 只在重連時讀一次，共用的收益太小。規格一起改。
- `cmd/pdx/main.go`：
  - `:313` 讀 `os.Getenv("PDX_TMUX_CONTROL")`。是 `off` 時不建 `Conn`，`SetGaugeText("tmux-control", "disabled:env")`；否則 `ctl := control.New(control.Options{Bin: "tmux"})`，`tx := tmux.NewRealExecutor(tmux.WithControl(ctl))`，`config.SetTmuxInstanceSource(ctl.Generation)`。
  - `ctl.Start(ctx)` 放在 `c.StartModules(ctx)`（`:378`）**之後**。session watcher 在 `Start` 時才訂閱；就算順序反了，也有 D1b 的「訂閱時重播狀態」補上，兩道都要有。（codex #2）
  - 測試：抽成 `func newTmuxExecutor(getenv func(string) string) (*tmux.RealExecutor, *control.Conn)`，表格測試 `off`、空字串、其他值。
- **commit**：`feat(pdx): wire the tmux control connection with PDX_TMUX_CONTROL=off`

**PR 層**：`pdx test go-changed ./internal/tmux/ ./internal/tmux/control/ ./internal/config/ ./internal/core/ ./cmd/pdx/`、`pdx test execstat-guard`、`pdx test lint`。`internal/core` 與 `cmd/pdx` 是共用區域，在 `ready` 裡點名。

---

## D2b：通知取代 hook＋wait-for＋5 秒 ticker（正式碼約 200 行、測試約 420 行，約 6 個檔）

### Task 1：取得事件來源

- `internal/module/session/module.go`：
  - 加欄位 `ctl controlEvents`。

    ```go
    type controlEvents interface {
        State() control.State
        Notifications() (<-chan control.Notification, func())
        Subscribe(name, format string)
        Kick()
    }
    ```

  - `Init` 裡用 `if s, ok := c.Tmux.(interface{ Control() *control.Conn }); ok && s.Control() != nil { m.ctl = s.Control() }` 取得。注意 `Control()` 回 nil 時不能存進介面，否則會變成「非 nil 的介面包著 nil 指標」。
  - 測試用假的 `controlEvents`。
- **commit**：`feat(session): take control events from the executor`

### Task 2：watcher 改用通知

- `internal/module/session/watcher.go` 的 `watchSessions` 加 goroutine C：
  - `m.ctl == nil` 時不啟動，行為完全等於現在。
  - 啟動時呼叫 `Subscribe("topo", topoFormat)`。`topoFormat` 定義在 `session` 套件，欄位涵蓋 `ListSessionsDetailed` 的每一欄（規格 §5 D2b）。
  - `ready`：先確認 `m.ctl.State() == control.Ready`（不是的話只當重讀訊號，照下面「其他通知」廣播一次），才記下 `ctlReady = true`，`applyWaitForGate()`，ticker `Reset(30s)`，`broadcastSessions()`。
  - `down`：`ctlReady = false`，`applyWaitForGate()`，ticker `Reset(5s)`。
  - `sessions-changed`、`session-renamed`、`unlinked-window-add|close|renamed`、`session-window-changed`、`subscription-changed`（name 為 `topo`）：`broadcastSessions()`。
  - 其他通知忽略。
  - **通知只當「有東西變了，去重讀」的訊號，不得把通知的 `Args`／`Value` 當資料用**（例如不能拿 `%session-renamed` 帶的名字直接更新清單）。理由：pane 裡的程式偽造的 `%end` 之後、真的 `%end` 到達之前，以 `%` 開頭的 body 行會先被當成通知分派，連線才關閉（lead 12-28，#4257 放行時提出）。
  - **不要把「Ready＋世代沒變」當成連線還活著**：連線已關、收尾還沒跑完的那一秒內（最多等子行程 1 秒），`State()` 仍是 Ready、`Generation()` 仍回舊值。判斷 server 換了沒只看 `ready` 通知帶來的新世代，連線死活以 `down` 通知與 `Run` 的 `ErrClosed` 為準（lead 12-28，#4260 放行時提出）。
- **gate 只由一個函式決定**（codex #7）：新增 `applyWaitForGate()`，在一把鎖內依 `tmuxAlive && !ctlReady` 算出目標值再 `notifyWaitFor(<目標值>)`。原本直接呼叫 `notifyWaitFor(true|false)` 的地方（`markServerUp` `:228-250`、`tickTmuxDown` `:206-213`、watcher 其他呼叫點）全部改呼叫它，不再各自決定，所以誰晚到都不會蓋掉另一方。
- **停掉正在阻塞中的 wait-for**（codex #3）：goroutine A 每次呼叫 `waitForFn` 時，用 `context.WithCancel` 開一個子 ctx，cancel 函式存在 watcher 上（同一把鎖）。`applyWaitForGate()` 算出 `false` 時呼叫它，正在跑的 `tmux wait-for` 子行程會被 `CommandContext` 收掉。被取消而返回的那一次不算錯誤，不走 1 秒重試，也不觸發廣播。
- **`Kick()` 接上恢復路徑**（codex #1）：`markServerUp`（`:228`）與 session 建立成功之後（`create.go:283` 附近，建立後確認的地方）各呼叫一次 `m.ctl.Kick()`（`m.ctl` 非 nil 時）。
- hook 的安裝**不動**。
- ticker 要能被 goroutine C 重設，所以從 goroutine B 的區域變數提成 `watcher` 結構的欄位，或用一個 `chan time.Duration` 傳給 goroutine B。實作時取比較小的那一個。
- **先寫的測試**（假 `controlEvents`、假 Executor）：
  1. 每一種通知都觸發一次廣播；500 ms debounce 照舊。
  1b. **通知內容不當資料**：送一個 `Args` 帶假名字的 `session-renamed`（以及 `Value` 帶假內容的 `subscription-changed topo`），廣播出去的 sessions 只來自假 Executor 的重讀結果，假名字與假內容都不出現。
  1c. **收到 `ready` 也只當「去重讀」，不代表現在連得上**：訂閱者在 Connecting 期間就可能收到通知，掉過通知的訂閱者下一則也會被換成 `ready`。假 `controlEvents` 在 `State()` 不是 Ready 時送 `ready`：watcher 照常廣播一次，重讀走 Executor 的 `read`，`Run` 回 `ErrNotReady` 而退回 fork，廣播內容來自 fork 的結果；`ctlReady` 只有在 `State()` 確實是 Ready 時才設為 true（lead 12-28，#4262 放行時提出）。
  2. `ready` 之後 wait-for gate 關閉，`waitForFn` 不再被呼叫（沿用 #4246 的 `waitForFn` 接縫計數）。
  2a. **Ready 時正在阻塞的 wait-for 被取消**：假的 `waitForFn` 阻塞在 ctx 上，送 `ready` 之後 1 秒內它的 ctx 被取消並返回；沒有觸發 1 秒重試，也沒有多一次廣播。
  3. `down` 之後 gate 打開，`waitForFn` 又被呼叫。
  3a. **併發交錯**：`-race` 下，`ready`／`down` 通知與 `markServerUp`、`tickTmuxDown` 各自從不同 goroutine 交錯呼叫數百次。結束後 gate 的狀態必須等於 `tmuxAlive && !ctlReady`。
  3b. **`Kick`**：`markServerUp` 與 session 建立成功後，假 `controlEvents` 的 `Kick` 各被呼叫一次。
  4. Ready 時 5 秒內 ticker 不觸發讀清單；30 秒的觸發用可注入的 interval 測。
  5. `ctl == nil` 時行為與現在相同：現有測試全綠，不改。
  6. **topo 對應釘住**：`topoFormat` 包含 `ListSessionsDetailed` 用到的每一個 format 變數。用字串比對兩邊的 `#{…}` 集合，`session_detail.go` 新增欄位而 `topoFormat` 沒跟上時，這個測試會紅。
- **真 tmux 整合測試**（一條就好）：`TMUX_TMPDIR` 隔離，真 `Conn` 加真 executor。`split-window`、`rename-window`、前景指令改變（`send-keys` 跑 `exec sleep 30`），各自在 2 秒內收到一次 `sessions` 廣播。
- `-race` 跑 `internal/module/session`。
- **commit**：`feat(session): broadcast on control notifications, pause wait-for while ready`

**PR 層**：`pdx test go-changed ./internal/module/session/`、`pdx test go-race ./internal/module/session/`、`pdx test lint`。

---

## 完成後

- D2b 合併並出版之後一週，看 `GET /api/debug/execstat`（`tmux.cmd`、`tmux.ctl.*`、`tmux.control.*`、gauge `tmux-control`），決定 D2c 做不做（規格 §7 決定 3）。
- #4252（拔 hook）、#4253（拿掉 `PDX_TMUX_CONTROL`）照各自的時程。
