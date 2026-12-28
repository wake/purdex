# tmux 改用 control mode（D1、D2a、D2b、D2c）規格

- 日期：2026-12-28；基準：main@`d262410a7`
- 來源：`docs/research/2026-12-21-orca-study/10-terminal-daemon-vs-tmux.md` §6.5（方案 D）、§7.2。使用者已定案：tmux 不換，改用 control mode。
- 狀態：查證與規格完成，**等 lead 回覆再寫 plan**。

## 1. 目標與不做的事

**目標**：`pdx serve` 維持一條 tmux control mode 連線，用它做三件事：

1. 唯讀查詢不再 fork 一個 tmux client。
2. 用 control mode 的通知取代「全域 hook＋`wait-for`＋5 秒 ticker」。
3. codex pane 改成畫面有輸出才 capture，不再每 500 ms 讀一次。

**對外行為不變**：API、SSE 事件內容、SPA、iOS、store 都不動。使用者可以看到的差異只有兩項：

- session 清單裡的 window 名稱、前景指令、標題，更新延遲會從最多 5 秒縮短到約 1 到 1.5 秒。
- `tmux ls` 會在其中一個 session 後面顯示 `(attached)`（見 §4.2 與決定 1）。

**不做**：

- D3：畫面改走 `%output`。
- 換掉 tmux。
- P1 到 P3 的原型。
- SPA 與 iOS 的任何改動。
- 寫入類命令改走 control：`send-keys`、`if-shell` 條件送字、`kill-*`、`new-session`、`set-hook` 照舊 fork，原子性不變。
- hook CLI 行程裡的 tmux fork（`cmd/pdx/hook.go:312/325`）。它跑在 pane 裡的另一個行程，接不上 daemon 的連線。
- 改 `tmux attach` 的終端機 relay（`terminal/relay.go:86`）。

## 2. 已查證

實驗一律在私有 server 上做：`unset TMUX; tmux -L pdxcm-chloe …`，做完都 `kill-server`。主機的 tmux server 只跑過唯讀的 `list-*` 與 `-V`。驅動程式在 scratchpad，不進 repo。

### 2.1 版本

| 主機 | tmux |
|---|---|
| mlab | 3.6a（`/opt/homebrew/bin/tmux`） |
| air26 | 3.7c（`/opt/homebrew/bin/tmux`，ssh 的非互動 shell 沒有把它放進 PATH） |

會用到的功能各自的最低版本，依 tmux `CHANGES` 查得：

| 功能 | 最低版本 |
|---|---|
| control mode（`-C`） | 1.8 |
| `attach -f` client 旗標；`ignore-size`、`read-only`（`-f` 形式）、`pause-after` | 3.2 |
| `no-output` | 3.0 |
| `refresh-client -B` 訂閱、`refresh-client -A` | 3.2 |
| `%client-detached` | 3.2 |
| `no-detach-on-destroy`（client 旗標） | 3.6 |
| `%unlinked-window-*`、`%exit` 帶原因、`#{S:}`／`#{W:}`／`#{P:}` 迴圈 | `CHANGES` 沒寫，3.6a 實測可用 |

**定案**：control 路徑要求 server 版本 ≥ 3.2；版本較低，或解析不出版本時，整條退回 fork（也就是現在的行為）。≥ 3.6 才加 `no-detach-on-destroy`。

### 2.2 `%output` 的範圍

一條 control 連線**只收得到它所接的那個 session 的 pane** 的 `%output`。

- 接在 A 上時，B 的 pane 有輸出也收不到。
- 對 B 的 pane 下 `refresh-client -A '%1:on'` 也一樣收不到。
- `-B` 訂閱的 `%*`、`@*` 同樣只涵蓋所接的 session（man page 也這樣寫）。

要收全部 pane 的輸出，有三種做法：

| 做法 | 代價 |
|---|---|
| 每個 session 一條連線 | N 個常駐的 tmux client 行程。每個都會讓該 session 顯示 `(attached)`，也都會觸發 `client-attached` hook。CC 重繪的位元組全部要流過 daemon（有 `pause-after` 可以擋）。 |
| `link-window` 把每個 window 連進同一個 session | 使用者的 `tmux ls`、`choose-tree` 會看到被連進來的 window。`window_linked` 等狀態會變。kill-window 的語意也跟著變。**不採用。** |
| **一條連線，加一個跨 session 的格式訂閱**（見下） | 不收位元組，只收「哪個 window 有活動」，精度是秒。**D2c 採用這個。** |

**格式訂閱可以跨 session**：`what` 留空時，格式會對所接的 session 求值，但格式本身可以用 `#{S:…}` 迴圈列出所有 session，這是實測結果：

```
refresh-client -B 'act::#{S:#{W:#{window_id}=#{window_activity} }}'
refresh-client -B 'topo::#{S:#{session_id}=#{session_attached}[#{W:#{window_id}(#{P:#{pane_id}})}]}'
```

實測結果：

- 從只接隱藏 session 的連線，其他 session 的 `split-window`、`kill-pane`、`new-session`，以及 pane 的輸出（`window_activity` 改變），都收得到 `%subscription-changed`。
- 預設 `monitor-activity off` 時，`window_activity` 照樣會更新。
- 通知最快每秒一次（man page）。

成本是在 tmux server 上每秒求值一次：

- 40 個 session、120 個 window，含 `pane_current_command`：server 每 20 秒多用 0.24 秒 CPU，約一顆核心的 1.2%。沒有訂閱時是每 20 秒 0.05 秒。
- mlab 現在是 30 個 session、30 個 pane，依比例約 0.3%。
- 這個數字要在 D1b 用真實格式再量一次。

### 2.3 control client 一定要接在 session 上

實測三種情況，control client 都會在命令跑完後送 `%exit` 並結束，沒辦法「不接 session 而常駐」：

- `tmux -C start-server`
- `tmux -C list-sessions`
- `tmux -C new-session -d`

另外，server 沒有任何 session 時，`tmux -C attach` 會回 `no sessions` 並結束。

接在哪裡有兩個選擇：

| | (a) 自建隱藏 session（例如 `_pdx_ctl`） | (b) 接在使用者既有的 session 上 |
|---|---|---|
| `tmux ls` | 多一列 `_pdx_ctl … (attached)` | 某一個使用者 session 顯示 `(attached)` |
| Purdex 清單 | 要過濾掉 | 不受影響 |
| server 生命週期 | **改變**：最後一個使用者 session 關掉後，server 不會自己結束（`exit-empty` 不觸發） | 不變：最後一個 session 關掉時 client 退出，server 照常結束 |
| `$N` 配號 | 多佔一號 | 不變 |
| 所接 session 被 kill | 被使用者 kill 時要重建 | ≥ 3.6 加 `no-detach-on-destroy`：實測會自動移到另一個 session（收到 `%session-changed`），不斷線 |
| 使用者 `attach -d`／`detach-client` | 一樣會把它踢掉（`%exit`），要重連 | 同左 |
| `client-attached` hook | 每次連線觸發一次 | 同左 |

兩種做法都會讓 control client 被算進 `#{session_attached}`，也會觸發使用者的 `client-attached` hook，這是實測結果。不過 repo 的非測試程式裡沒有任何地方讀 `session_attached`、`list-clients`、`client-attached`（用 `rg` 查過），所以 Purdex 自己不受影響。**建議 (b)**，見決定 1。

### 2.4 window 尺寸

- control client **沒有設尺寸時，不影響 window 尺寸**：200x50 的 window，接上之後仍然是 200x50。
- 用 `refresh-client -C 80x24` 設了尺寸，window 會被拉成 80x24（`window-size latest`），**而且 detach 之後也不會恢復**。
- 3.6a 支援對個別 window 設尺寸（`-C @0:80x24`，man page 有寫）。研究文件第三件未驗證的事就此確認，但這條線用不到。

**定案**：連線一律帶 `-f ignore-size,no-output,read-only`（≥ 3.6 再加 `no-detach-on-destroy`），程式裡永遠不送 `refresh-client -C`。

- `read-only` 實測只擋按鍵，**不擋從 stdin 送來的命令**：讀取與 `set -g` 都照樣執行。所以它只是保險，不是權限邊界。
- `no-output` 讓連線收不到任何 `%output`，daemon 跟不上被 tmux 踢掉的風險也跟著消失。man page 的 `%exit` 原因有一項是「too far behind」。

### 2.5 通知能不能涵蓋現在的 hook

現在裝的全域 hook 只有三條（`internal/module/session/hooks.go:11-15`），指令都是 `run-shell -b 'tmux wait-for -S purdex_sess_evt'`（`hooks.go:20`）。

| 現在的 hook | 對應通知（從隱藏 session 實測，事件發生在別的 session） |
|---|---|
| `session-created` | `%sessions-changed`（另有 `%unlinked-window-add`） |
| `session-closed` | `%sessions-changed`（kill-session、pane 結束導致 session 關閉、kill-server 都有） |
| `session-renamed` | `%session-renamed $N <新名>`。不是所接的 session 也收得到，而且帶 id |

不屬於 hook、現在靠 5 秒 ticker 抓的變化，實測結果如下：

| 事件 | 通知 |
|---|---|
| new-window | `%unlinked-window-add` |
| rename-window | `%unlinked-window-renamed` |
| kill-window | `%unlinked-window-close` |
| select-window | `%session-window-changed` |
| split-window、kill-pane、respawn-pane、set-option | **沒有通知** |
| 前景指令或 pane 標題改變 | **沒有通知** |

**所以只靠通知不夠。** D2b 用兩樣東西取代 ticker：

- **事件通知**：`%sessions-changed`、`%session-renamed`、`%unlinked-window-*`、`%session-window-changed`。
- **`topo` 格式訂閱**：格式涵蓋 `ListSessionsDetailed` 清單裡的每一個欄位（見 §5.3），任何一欄變了，1 秒內就會收到 `%subscription-changed`。

### 2.6 server 重啟或被 kill

- `kill-server`：control client 先收到幾個 `%sessions-changed`，接著 `%exit`，然後 stdout EOF，行程結束碼 0。三步都在同一刻發生，daemon 可以**立即**知道。
- server 被 kill -9 之類的情況沒有測，推論是 pipe 直接 EOF，一樣能立即知道。D1b 要用真 tmux 測。
- 重連：EOF 之後先查一次 server。還活著（例如被 `detach-client` 踢掉）就馬上重連，退避依序是 0、250 ms、1 s、上限 5 s；沒有 server 或沒有 session，就等 watcher 現有的 5 秒探測（`tickTmuxDown`／`markServerUp`）喚醒。
- 重連期間的查詢直接退回 fork，不等待（§4.4）。

### 2.7 命令通道的行為

| 項目 | 實測結果 |
|---|---|
| 回覆順序 | 連續送出的命令依序回覆；`%begin`／`%end`／`%error` 都帶相同的命令編號。錯誤（例如 `unknown command`）會在該命令自己的 `%error` 區塊內回報，不影響後面的命令 |
| 旗標欄 | 這條連線自己送出的命令，`%begin` 的第三欄是 `1`；起始的 attach 命令是 `0`。解析時用它略過起始區塊 |
| 通知插隊 | 通知不會出現在區塊內（man page 明寫） |
| 延遲 | 200 次 `list-panes -a`：control 每次 0.99 ms，fork 每次 26.9 ms（當時 mlab 有負載） |
| 引號 | 參數一律用單引號包起來，內部的 `'` 寫成 `'\''`。TAB、`'`、`x; kill-server`、`$HOME`、`~/x`、`{brace}`、`#{…}` 含 `s/\t/ /`、反斜線、雙引號都測過，**結果與 fork 逐字相同**。唯一的差異是結尾帶 `;` 的參數：fork 會被 tmux 當成命令分隔符吃掉，control 則原樣保留；我們的格式沒有這種參數 |
| 換行 | 參數不能含換行，因為命令以換行結尾。含換行的參數一律退回 fork |
| UTF-8 | 帶 UTF-8 locale 起的 control client，`client_flags` 含 `UTF-8`；中文 session 名與 TAB 都原樣輸出 |

### 2.8 `wait-for` 的殘留訊號

`wait-for -S` 在沒有人等的時候，會把頻道標成「已觸發」，下一次 `wait-for` 立刻返回（實測 0.01 s），再下一次才會阻塞。所以 D2b 期間 hook 繼續留著，代價只是退回 fork 模式時多一次重列。

### 2.9 現在的量（正在跑的 daemon，`GET /api/debug/execstat`，2026-12-28 04:04Z，唯讀）

- **不必再做 P0**：唯讀端點已經存在（`internal/core/core.go:360`，handler 在 `internal/core/execstat_handler.go`），走 admin token。`/api/info` 沒有 execstat 欄位，啟動 log 會印一次計數。
- 全部子行程：最近 1 分鐘 372 次、5 分鐘 1,095 次、60 分鐘 11,110 次。
- **tmux 相關每分鐘約 120 到 140 次**：

| tag | 60 分鐘 | 平均耗時 | 說明 |
|---|---|---|---|
| `tmux.read` | 6,259 | 18 ms | 經 `boundedRead` 的讀取，占 tmux fork 的 85% |
| `config.tmux-instance` | 662 | 16 ms | `display-message -p '#{pid}:#{start_time}'`，`/api/info` 每次一個 |
| `core.tmux-version` | 127 | 11 ms | `tmux -V`，`/api/info` 每次一個，沒有快取 |
| `tmux.cmd` | 33 | — | 沒有 ctx 的讀寫混合 |
| `watch.tmux` | 260 | — | 負載守門員自己的 `-L` server，不在範圍內 |
| `session.wait-for` | 不在前 22 名 | — | |

`tmux.read` 依方法分（60 分鐘）：

| 方法 | 次數 |
|---|---|
| `ActivePanePIDCtx` | 1,419 |
| `ListAllPanes` | 1,264 |
| `ListSessions` | 1,073 |
| `ListPanePlacements` | 1,045 |
| `ListSessionsDetailed` | 1,008 |
| `PaneIdentity` | 450 |

當時沒有被盯的 codex pane，`tmux.cmd` 只有 33 次。所以 D2c 現在省不到量，它省的是有 codex pane 時的量：每個 pane 每 500 ms 一次 capture、每秒一次 `list-panes -a`。

- 另外，hook CLI 在 pane 裡 fork 了 2,832 次（`hook-cli`），不在範圍內（§1）。

**預期效果**：D2a 把 `tmux.read` 與 `config.tmux-instance` 搬上連線之後，tmux fork 每小時約從 7,350 次降到 500 次以下，每次讀取從 16 到 27 ms（daemon 內平均，與實驗的 fork）降到 1 ms 左右。

## 3. 現況

### 3.1 daemon 裡呼叫 tmux 的地方

`Executor` 介面在 `internal/tmux/executor.go:46-206`。

- `tmuxCmd`（`executor.go:221`）的 tag 是 `tmux.cmd`，沒有 ctx，也沒有逾時。
- `boundedRead`／`tmuxCmdContext`（`:225`、`:269`）的 tag 是 `tmux.read`，另外記一個 `tmux.read.<方法>` 事件。

**唯讀方法**：

| 方法 | file:line | 子命令 | 路徑 |
|---|---|---|---|
| ListSessions | executor.go:288 | `list-sessions -F …` | tmux.read |
| ListSessionsDetailed | session_detail.go:50 | `-u list-sessions -F <10 欄>` | tmux.read |
| ActivePaneMetadata | executor.go:347 | `display-message -p -t …` | tmux.read |
| PaneIdentity | pane_identity.go:109 | `display-message -p -t …` | tmux.read |
| HasSessionContext | executor.go:592 | `has-session -t =…` | tmux.read |
| PaneSessionNameCtx / PaneSessionID | executor.go:678 / 689 | `display-message -p` | tmux.read |
| ListAllPanes / ListPanePlacements | executor.go:703 / 718 | `list-panes -a -F …` | tmux.read |
| ActivePanePIDCtx | executor.go:784 | `display-message -p '#{pane_pid}'` | tmux.read |
| WindowSize / StatusRows | executor.go:899 / 911 | `display-message -p` | tmux.read |
| ShowGlobalOption | executor.go:974 | `show-options -g -q -v` | tmux.read |
| ServerState / TmuxAlive | executor.go:1043 / 1066 | `info`（5 s） | tmux.read |
| HasSession | executor.go:586 | `has-session` | tmux.cmd |
| HasPane | executor.go:610 | `list-panes -a -F '#{pane_id}'` | tmux.cmd |
| PaneCurrentPath | executor.go:666 | `display-message -p` | tmux.cmd |
| PanePID / PaneSize | executor.go:767 / 877 | `list-panes -t … -F` | tmux.cmd |
| CapturePaneContent / Range / TopLines | executor.go:846 / 855 / 870 | `capture-pane -e -p …` | tmux.cmd |
| ShowWindowOption / ShowHooksGlobal | executor.go:960 / 996 | `show-options` / `show-hooks -g` | tmux.cmd |
| SessionEnvValue | executor.go:554 | `show-environment` | tmux.cmd（沒有呼叫者） |

**寫入方法**（照舊 fork）：

| 方法 | file:line |
|---|---|
| NewSession（＋Context、TaggedContext） | executor.go:536/540、pane_identity.go:91 |
| KillSession | executor.go:570 |
| RenameSession | executor.go:578 |
| SendKeys / SendKeysRaw | executor.go:638/642 |
| PasteText | executor.go:648 |
| ResizeWindow（Auto） | executor.go:890/895 |
| SetWindowOption（Global） | executor.go:952/956 |
| SetHookGlobal / RemoveHookGlobal | executor.go:988/992 |
| `if-shell -F` 條件送字與條件 kill | send_keys_conditional.go:110/120、send_keys_shell.go:77、send_keys_mode.go:61、kill_session_conditional.go:79/98 |

**不經 Executor 的 fork**：

| 位置 | tag | 命令 | 這條線怎麼處理 |
|---|---|---|---|
| config/hostid.go:33 | config.tmux-instance | `display-message -p '#{pid}:#{start_time}'` | D2a：連線好時改用連線上的世代 |
| core/info_handler.go:289 | core.tmux-version | `tmux -V` | 決定 4 |
| session/watcher.go:346 | session.wait-for | `wait-for purdex_sess_evt` | D2b：連線好時暫停 |
| monitor/tmux_panes.go:84 | monitor.tmux-panes | `list-panes -a` | 量很小，不動 |
| codexbroker/module.go:78 | codexbroker.tmux-panes | `list-panes -aF` | 量很小，不動 |
| terminal/relay.go:86 | terminal.relay | `tmux attach` | 範圍外 |
| watch/pane.go:48 | watch.tmux | 守門員自己的 server | 範圍外 |
| cmd/pdx/hook.go:312/325 | （hook CLI） | `display-message` | 範圍外 |

**socket**：daemon 不支援 `-L`／`-S`。`tmuxenv`（`internal/tmuxenv/tmuxenv.go:113`）在啟動時 `Unsetenv("TMUX")`，一律用預設 socket（受 `TMUX_TMPDIR` 影響）。control 的子行程繼承同一個環境，所以會接到同一個 server。

### 3.2 更新機制

- **全域 hook**：`session-created`、`session-closed`、`session-renamed` 三條（`hooks.go:11-20`）。
  - 安裝時機：Start（`module.go:227-231`）、每個 tick 的 `ensureHooks`（`watcher.go:130-143`）、`markServerUp`（`watcher.go:244`）。
  - Stop 不拔（`module.go:366-377`，#1109：hook 是 server 全域，多個 daemon 共用）。只有手動 `POST /api/hooks/tmux/setup action=remove` 會拔。
- **goroutine A**（`watcher.go:352-396`）：`waitForFn`（預設 `tmuxWaitFor`）阻塞等候。
  - 解除後呼叫 `broadcastSessions`。
  - `waitForGate`（`watcher.go:350`、`:415`）在 tmux 掛掉時暫停它。
  - 出錯時隔 1 秒重試。
- **goroutine B**（`watcher.go:398-412`）：5 秒 ticker 呼叫 `checkAndBroadcast`。
  - server 活著時走 `tickNormal`：讀清單、算 hash（`:445`），變了才廣播。
  - server 掛掉時走 `tickTmuxDown`：用 `ServerState` 探測。
- **`broadcastSessions`**（`watcher.go:309-341`）：
  1. 清 name cache 與 list cache。
  2. 沒有訂閱者就返回。
  3. debounce 500 ms。
  4. `versionedList` → `ListSessionsContext`（5 s）→ `readSessions`，正常情況是一次 `ListSessionsDetailed`。
  5. `CleanOrphansContext`。
  6. 廣播 `sessions` 事件。
- **probe**（`internal/agent/probe/activity.go`）：每個被盯的 pane 一個 goroutine，`watchPollInterval = 500ms`（`:12`）。
  - 正式環境只有 codex 的 ScreenChange detector 在用（`codex/probe_intent_screen_change.go:246`），呼叫 `CapturePaneTopLines(pane, 10)`。
  - 沒有 ctx、沒有批次。
- **ProcessDead detector**（`codex/probe_intent_process_dead.go:111-122`）：每個 codex pane 每秒一次 `HasPane`，也就是一次 `list-panes -a`。

## 4. control 客戶端（D1）

套件：`internal/tmux/control`。不依賴 `internal/tmux`，避免 import 循環；`internal/tmux` 反過來用它。

### 4.1 型別與方法

```go
package control

// Options: Socket is for tests only (tmux -L); production leaves it empty and uses the default socket like every other fork.
type Options struct {
	Bin     string        // "tmux"
	Socket  string        // "" in production
	Timeout time.Duration // per-command hard cap; a command past it marks the connection wedged (default 5s)
}

type State int // Down, Connecting, Ready

// Conn owns one `tmux -u -C attach -f ignore-size,no-output,read-only[,no-detach-on-destroy]` child and reconnects it.
type Conn struct{ /* unexported */ }

func New(opts Options) *Conn
func (c *Conn) Start(ctx context.Context)       // runs the supervisor until ctx ends; returns at once
func (c *Conn) Kick()                           // "a server/session may exist now": retry immediately (watcher's markServerUp, session create)
func (c *Conn) State() State
func (c *Conn) Generation() string              // "#{pid}:#{start_time}" read right after each connect; "" unless Ready

// Run sends one command and returns its %begin..%end body (lines joined with "\n").
// Errors: ErrNotReady / ErrClosed (caller falls back to fork), ErrUnsafeArg (argument has '\n'; fall back),
// *CommandError (tmux answered %error: a real answer, do NOT fall back), ctx.Err() (caller's deadline; do not fall back).
func (c *Conn) Run(ctx context.Context, args ...string) (string, error)

type CommandError struct{ Msg string } // body of the %error block, same text the forked client prints on stderr

// Subscribe registers a format subscription (refresh-client -B name::format), re-sent after every reconnect.
func (c *Conn) Subscribe(name, format string)

// Notifications fans out to each caller; buffered 64. A full buffer drops and later delivers Resync instead.
func (c *Conn) Notifications() (<-chan Notification, func())

type Notification struct {
	Name string   // "sessions-changed", "session-renamed", "subscription-changed", "unlinked-window-add", ..., or "resync"
	Args []string // space-split fields before " : "; for subscription-changed, Value holds what follows " : "
	Value string
}
```

`%output`、`%extended-output` 不解碼。連線帶 `no-output`，正常收不到；萬一收到，只計數、丟掉。D3 才需要解碼。

### 4.2 連線的生命週期

1. **連線前**：先查版本，用 `tmux -V` 的結果，並在 D2a 跟 `core.tmux-version` 共用快取。版本 < 3.2 就停在 Down，不再嘗試。
2. **連線**：`tmux -u -C attach -f <旗標>`，**不帶 `-t`**，讓 tmux 接最近用過的 session，免得多一次 `list-sessions` fork。
   - 子行程經 `execstat.CommandContext(ctx, "tmux.control", …)` 起，守門測試 `execstat-guard` 會跑到它。
3. **Ready 之前**：讀到起始區塊（旗標 0）結束，再送 `display -p '#{pid}:#{start_time}'` 記下世代，然後重送所有訂閱。都完成才進入 Ready，並對所有訂閱者送一個 `resync`。
4. **斷線**：EOF、`%exit`、或某個命令超過 `Timeout`，就收掉子行程（只 kill 自己的 pid）。
   - 所有等待中的 `Run` 回 `ErrClosed`，狀態變成 Down。
   - server 還在就依 0／250 ms／1 s／5 s 退避重連。`no sessions`／沒有 server 時，等 `Kick` 或 5 s 後再試。
5. **世代改變**：重連後世代和上次不同（server 換了），一樣送 `resync`，讓上層把 hook 安裝等狀態重新對一次。
6. **結束**：`ctx` 結束時關掉 stdin，等子行程退出，最多等 1 秒，超過就 kill。

### 4.3 並行模型

| 角色 | 由誰負責 |
|---|---|
| 連線 | **`Conn` 的 supervisor goroutine** 獨占，負責起停子行程 |
| 寫入 | `Run` 拿 `mu`：寫一行命令、在 FIFO 尾端加一個 `pending{ch}`、放開 `mu`。不另開 writer goroutine，因為寫入很短，pipe 滿了會被 `Timeout` 收掉 |
| 讀取 | **reader goroutine**（每條連線一個）逐行解析。區塊內的行收進目前的區塊；遇到 `%end`／`%error` 時，比對編號，把結果交給 FIFO 的頭。區塊外的行當成通知分派 |
| 編號 | 用 `%begin` 的編號和旗標 1 對齊 FIFO。編號對不上時，表示狀態錯了，整條連線收掉重連，不猜 |
| ctx 取消 | 呼叫端的 ctx 結束時，`Run` 立刻回 ctx.Err()。`pending` 留在 FIFO 裡標記為已放棄，回覆到了照樣消化，才不會錯位 |
| 卡住 | supervisor 每 1 s 看一次 FIFO 頭的等待時間，超過 `Timeout` 就當連線卡住處理 |
| 通知分派 | 非阻塞送進每個訂閱者的 channel。滿了就丟，並標記該訂閱者 `lost`，下一次能送時改送 `resync` |

### 4.4 退回 fork 的規則（D2a 套用）

| `Run` 的結果 | executor 怎麼做 | 計數 |
|---|---|---|
| 成功 | 用結果 | event `tmux.ctl.read.<方法>` |
| `ErrNotReady`、`ErrClosed`、`ErrUnsafeArg` | **fork**，照現在的路徑 | `tmux.read` tag（真的 fork）＋ event `tmux.ctl.fallback` |
| `*CommandError` | 當成 tmux 的錯誤回覆，**不 fork**。原本檢查 `*exec.ExitError` 的 stderr 文字（`IsNoServer`、`no sessions`、`can't find`）改用共用的 `tmuxStderr(err)`，兩種錯誤型別都認得 | event `tmux.ctl.read.<方法>` |
| ctx 錯誤 | 原樣回傳，照現在的 `readCtxErr` 語意 | — |

**原則**：`tmux.read` tag 只計真正的 fork。控制連線上的讀取記成 event，`sum` 不會重複計數。gauge `tmux-control` 用文字顯示狀態（`ready`／`down`／`disabled:<原因>`）。

## 5. 分期

所有測試都要用真的 tmux：

- 一律 `-L <每個測試自己的 label>`，指令前 `unset TMUX`（`t.Setenv("TMUX", "")`），`t.Cleanup` 時 `kill-server`。
- 照 `feedback_tmux_test_isolation`，絕不碰預設 socket。

### D1a：協定解析與命令配對（不起行程）

- **範圍**：
  - 用 `io.Reader`／`io.Writer` 實作 `%begin`／`%end`／`%error` 區塊、旗標 0／1、FIFO 配對、通知切分（含 `%subscription-changed` 的 ` : ` 分隔）。
  - 參數加引號與換行檢查、ctx 放棄、編號錯位時收掉。
- **對外行為**：無，沒有呼叫者。
- **測試**：
  - 用 pipe 餵錄下來的真實輸出：§2 實驗的片段，包括中文、TAB、`%error`、連續命令、區塊之間夾通知。
  - 加引號的表格測試。
  - fuzz 一個 parser 入口（`go test -fuzz` 只在本地跑，不進 CI）。
- **大小**：正式碼約 300 行，測試約 380 行，4 個檔。

### D1b：子行程、重連、訂閱

- **範圍**：
  - `Conn` 的 supervisor、版本門檻、旗標組合、世代、`Kick`、退避、`Subscribe` 重送、`Notifications` 扇出與 `resync`、`Timeout` 判定卡住。
- **對外行為**：無，還沒有接上 daemon。
- **測試**（真 tmux `-L`）：
  - 接上與 Ready。
  - `kill-server` 後立即變 Down，重開 server 之後 `Kick` 能接回。
  - `detach-client` 踢掉之後自動重連。
  - 所接的 session 被 kill（≥ 3.6 不斷線，< 3.6 重連）。
  - window 尺寸不變（接上前後讀 `window_width`）。
  - 訂閱跨 session 的變化。
  - 重連後收到 `resync`。
  - 量測 §2.2 訂閱格式在 30 個 session 時的 server CPU，記進 PR。
  - `-race` 跑這個套件。
- **大小**：正式碼約 260 行，測試約 360 行，4 個檔。

### D2a：唯讀查詢改走連線

- **範圍**：
  - `RealExecutor` 加一個欄位 `ctl *control.Conn`，nil 表示全部 fork。`main.go:313` 起 `Conn` 並注入。
  - `boundedRead` 這一層改成：先試 `ctl.Run`，再依 §4.4 退回。參數開頭的 `-u` 拿掉，因為連線本身已經是 `-u`。
  - §3.1 列為 `tmux.cmd` 的唯讀方法（`HasPane`、`Capture*`、`PanePID`、`PaneSize`、`PaneCurrentPath`、`ShowWindowOption`、`ShowHooksGlobal`、`HasSession`）一起改走同一層，並補上預設 5 s 的 ctx。
  - `ServerState`（`tmux info`）**不搬**：它要回答的就是「server 在不在」，要繞過連線直接問。
  - `config.GetTmuxInstanceContext`（`hostid.go:30`）：連線 Ready 時直接回 `Generation()`，否則照舊 fork。
  - 寫入方法完全不動。
- **對外行為**：不變。清單、pane、世代都是同一個 server 給的同一份值。
- **測試**：
  - 每個搬過來的方法，各跑一組「連線 Ready」與「連線 nil」，對同一個 `-L` server 比對結果完全相同。
  - `*CommandError` 不 fork（用 execstat 的 tag 計數驗證）。
  - 連線斷掉時退回 fork。
  - 含換行的參數會退回。
  - execstat 的 event 名稱正確。
  - 新增 `exec.Command` 的話要加跑 `execstat-guard`。
- **大小**：正式碼約 230 行，測試約 400 行，約 10 個檔。

### D2b：通知取代 hook＋wait-for＋5 秒 ticker

- **範圍**：
  - watcher 新增一個 goroutine 讀 `Notifications()`。
    - 收到 `sessions-changed`、`session-renamed`、`unlinked-window-*`、`session-window-changed`、`subscription-changed topo`、`resync`，就呼叫 `broadcastSessions()`。
    - 沿用現有的 500 ms debounce，以及 name cache、list cache 的清除。
  - 訂閱 `topo`。格式要涵蓋 `ListSessionsDetailed` 的每一欄：`session_id`、`session_name`、`session_created`、`session_path`、世代、active window／pane 的 id、`pane_title`、`window_name`、`pane_current_command`。少一欄，清單就會漏更新，所以測試要釘住這份對應。
  - 連線 Ready 時：
    - 用 `waitForGate` 暫停 wait-for 迴圈。
    - ticker 從 5 s 改成 30 s 當對帳用（決定 2）。
  - 連線 Down 時：恢復 wait-for 迴圈與 5 s ticker，也就是現在的行為。
  - **hook 照舊安裝**，不拔：同一個 server 上可能還有舊版 daemon 在靠它（決定 2）。
- **對外行為**：清單欄位的更新變快，從最多 5 s 變成約 1 到 1.5 s；其餘不變。
- **測試**（真 tmux `-L`，watcher 接真 `Conn`）：
  - 建、關、改名 session，new-window、split-window 改變 pane 數、前景指令改變，都在 2 s 內收到廣播。
  - 連線斷掉時，wait-for 迴圈恢復運作（沿用 #4246 的 `waitForFn` 接縫）。
  - Ready 時 5 s ticker 不再觸發讀取（execstat 計數）。
  - `-race` 跑 `internal/module/session`。
- **大小**：正式碼約 160 行，測試約 320 行，約 6 個檔。

### D2c：有輸出才 capture

- **範圍**：
  - `probe.Watch` 新增觸發來源：`act` 訂閱（`#{S:#{W:#{window_id}=#{window_activity} }}`）。
  - 某個 window 的 activity 值變了，才對它底下被盯的 pane 做 capture，節流到最多每 500 ms 一次。
  - 最後一次 activity 之後，照現在的「穩定」判定（3 次相同，約 1.5 s）繼續讀到穩定為止，然後停止 capture，直到下一次 activity。
  - 連線不在 Ready 時，回到現在的 500 ms 輪詢。
  - ProcessDead detector 改用 `topo` 訂閱的 pane 集合判斷 pane 還在不在，不再每秒 `list-panes -a`。連線 Down 時回到現在的 1 s 輪詢。
- **對外行為**：codex 畫面變化的偵測延遲，從最多 500 ms 變成最多約 1 到 1.5 s。原因是 `window_activity` 以秒為單位，訂閱最快每秒一次。閒置的 pane 不再被讀。決定 3。
- **測試**：
  - 真 tmux：閒置 pane 在 10 s 內 capture 次數為 0；有輸出時 1.5 s 內觸發 capture；穩定判定與現在相同。
  - pane 被 kill 時 ProcessDead 在 2 s 內觸發。
  - 連線斷掉時退回輪詢。
- **大小**：正式碼約 180 行，測試約 320 行，約 6 個檔。

**合計**：正式碼約 1,130 行，測試約 1,780 行。每一期都在 800 行或 20 個檔之內。

**順序**：D1a → D1b → D2a → D2b → D2c。D2b、D2c 都只依賴 D1b，D2a 可以和它們並行，但照「重工作一次一件」的規矩，還是依序做。

## 6. 風險與補救

| 風險 | 補救 |
|---|---|
| 解析錯誤（區塊錯位、編號對不上） | 不猜，整條連線收掉重連，期間退回 fork。D1a 用錄下的真實輸出加 fuzz 測。**拿到錯的資料比沒拿到更糟**，所以讀取結果與 fork 逐字相同，是 D2a 測試的主軸 |
| 通知漏掉（buffer 滿、重連的空窗、tmux 不送的事件） | 有三道防線：(1) 重連與 buffer 滿都送 `resync`，觸發完整重列；(2) `topo` 訂閱補上沒有通知的 pane 與欄位變化；(3) 保留 30 s 的對帳 ticker。**對帳 ticker 建議永久保留**：成本是每分鐘 2 次連線上的讀取，約 2 ms |
| 命令內容出現和 `%end <時間> <編號> <旗標>` 一模一樣的行 | `capture-pane` 的內容理論上可能出現。tmux 不跳脫命令輸出，所以只能靠時間與編號都相符來降低機率。實際上需要 pane 剛好印出這個數字，視為可接受，在程式註解裡寫明 |
| 多個 tmux server | daemon 本來就只用預設 socket（§3.1），連線也一樣，範圍不變。同一個 server 上的多個 daemon（例如 dev 與正式）各自連一條，彼此不影響；將來拔 hook 時，也不再有 #1109 的共用問題 |
| `send-keys` 的原子性 | 寫入不走連線，`if-shell -F` 條件送字照舊 fork，原子性不變 |
| 使用者自己的 `client-attached` hook 與 `(attached)` 標記 | 每次重連會觸發一次使用者的 hook。正常情況下只在 daemon 啟動與 server 重啟時重連。決定 1 |
| 使用者 `tmux attach -d` 把連線踢掉 | 立即重連，退避上限 5 s；空窗期間退回 fork |
| 連線卡住，tmux 不回 | `Timeout`（5 s）判定卡住，收掉重連。呼叫端的 ctx 比較短時，照呼叫端的時間返回 |
| 舊版 tmux（< 3.2） | 不連線，整條走 fork，也就是現在的行為 |
| 新路徑本身有問題，要緊急關掉 | 決定 5 |

## 7. 要 lead 決定的事

1. **control client 接在哪個 session？**
   - **建議 (b)：接在使用者既有的 session 上**，帶 `ignore-size,no-output,read-only`，≥ 3.6 再加 `no-detach-on-destroy`。
   - 理由：server 的生命週期與 `$N` 配號都不變，Purdex 的清單不必過濾，Purdex 也不讀 `session_attached`。代價是某一個 session 在 `tmux ls` 顯示 `(attached)`。
   - (a) 隱藏 session 會讓 server 在最後一個使用者 session 關掉後繼續活著，這是使用者感覺得到的改變。
2. **hook 與 ticker 的去留。**
   - **建議**：D2b 連線 Ready 時暫停 wait-for、ticker 改成 30 s 對帳並永久保留；hook 照舊安裝，先不拔。
   - 等兩台主機都跑上 D2b 的版本、再過一版之後，另開一張小 PR 拔掉安裝程式與 wait-for 迴圈，並在 `markServerUp` 拔除殘留的 hook。理由是同一個 server 上可能有舊版 daemon，現在拔會讓它們失去更新。
3. **D2c 的延遲換省量能不能接受？**
   - codex 畫面變化的偵測，從最多 500 ms 變成最多約 1 到 1.5 s，換來閒置 pane 不再每 500 ms fork 一次。
   - **建議接受**：codex 的「穩定」判定本來就要 1.5 s。
   - 不能接受的話，可以改成「有 activity 之後照 500 ms 輪詢，閒置才停」，只有開頭那一下會慢 1 s。
4. **`/api/info` 每次 fork 一次 `tmux -V`（每小時 127 次）要不要順便快取？**
   - **建議在 D2a 一起做**：版本號在連線前本來就要讀，以 server 世代為鍵共用一份快取，世代變了才重讀。約 20 行。
5. **要不要緊急開關？**
   - **建議**：只加一個啟動時讀一次的環境變數 `PDX_TMUX_CONTROL=off`，不進設定、也不上 UI。保留到 D2c 出版後兩版就拿掉。
   - 理由：自動退回只能接住「連線失敗」，接不住「解析出錯的資料」。真的出事時，這比回退整個版本快。不要的話，就把這一條從 D2a 拿掉。
