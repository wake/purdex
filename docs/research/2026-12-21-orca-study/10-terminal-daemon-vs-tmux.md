# Purdex 能不能用 orca 的終端機 daemon 取代 tmux：效能與程式可行性評估

orca@193a79ad（v1.4.316，2026-12-20）｜Purdex main@fded08d32（alpha.789）

本文的標記：

- **【實測】**：2026-12-21 在 mlab 上用唯讀指令量到的數字（`ps`、`tmux list-sessions`、`tmux list-panes`、`tmux -V`）。
- **【程式】**：直接讀原始碼得到的事實或常數。
- **【推論】**：從程式或文件推出來、沒有實際執行驗證的結論。
- **【文件】**：只在文件上看到的宣稱，沒有在程式裡確認。

orca 的程式這次一行都沒有執行，所以 orca 那一側沒有任何實測數字。

用語：

- **PTY**：虛擬終端機，一對 master／slave 檔案描述子，shell 與 agent 以為自己在真終端機裡跑。
- **VT 模擬器**：把程式輸出的位元組（含跳脫序列）解析成「畫面上每一格是什麼字、什麼顏色、游標在哪」的元件。xterm.js 是瀏覽器裡的 VT 模擬器；`@xterm/headless` 是同一套程式拿掉畫面的版本。
- **scrollback**：捲出畫面上緣、還保留著的歷史行。
- **快照**：把 VT 模擬器當下的狀態序列化成一段 ANSI，讓新接上的畫面一次重建出來。

---

## 1. 結論

1. **不建議現在換掉 tmux。** 效能不是 Purdex 的瓶頸。本機 30 個 tmux session 在 59 天內平均只用了 0.21% 個核心，tmux server 的常駐記憶體 8.5 MB【實測】。Purdex 真正的成本來自自己的接法：每次查詢都 fork 一次 tmux、`capture-pane` 每 500 ms 輪詢一次、每條 WebSocket 起一個 `tmux attach` 而引發尺寸仲裁。
2. **orca 的 daemon 不能整包拿來用。** TypeScript 那層約 7.1 萬行（不含測試），協定已經演進到 v75，而且深度依賴 orca 的 `src/shared` 以及 Electron／Bun 執行環境。Rust 的 `orca-terminal-host` 很薄，但它只解決「PTY 活得比 daemon 久」；session、VT 模擬、快照、接回都得自己寫。
3. **建議先走 (D)**：留著 tmux，改用 control mode（tmux 給程式用的長連線控制通道）。把 fork 與輪詢換成單一長連線加事件，工作量 M，可以一張一張 PR 上線。
4. **同時做三個量測或原型，作為要不要走下一步的依據**：
   - 目前 tmux 路徑實際的 fork 率與按鍵延遲。
   - Go 的 VT 模擬器能不能準確重現畫面、吞吐量夠不夠。
   - 一個獨立持有 PTY 的行程能不能讓 session 撐過 daemon 重啟與崩潰。
5. **如果之後真的要換**，路線是先做 (E)：把終端機後端抽成介面，讓 tmux 與新後端並存。新後端用 (C)：純 Go 自寫，設計參考 orca（獨立的 PTY 持有行程、daemon 內放無畫面模擬器、接上時送快照、閒置時把模擬器壓縮暫停）。整體工作量 XL。
6. **(A) 與 (B) 都不建議。** (A) 直接用 Rust host 可行，但要多養一條 Rust 工具鏈，換來的部分 Go 也做得到。(B) 把 orca 的 TS daemon 當 sidecar，等於把 orca 的執行環境和協定演進一起綁進 Purdex。
7. **換掉 tmux 會失去四樣東西，必須先有替代方案**：
   - 使用者可以 SSH 進主機直接 `tmux attach`。
   - 使用者手動建的 tmux session 會自動出現在 Purdex。
   - CC hook 靠 `$TMUX`／`$TMUX_PANE` 認出自己在哪個分頁。
   - session code 是從 tmux 的 `$N` 算出來的。

---

## 2. tmux 在 Purdex 的職責盤點

### 2.1 總覽

Purdex 把 tmux 當成四種東西用：

1. **PTY 多工器**：每條終端機 WebSocket 起一個 `tmux attach-session` 行程。
2. **身分來源**：session code 是 tmux `$N` 的可逆編碼；tmux server 的 `#{pid}:#{start_time}` 當作「世代」。
3. **螢幕感測器**：用 `capture-pane` 輪詢畫面。
4. **原子操作層**：用 `if-shell -F` 讓「檢查」與「送字／kill」在同一次 server 連線裡完成。

規模【程式】：

- `internal/tmux/executor.go:47-155` 的 `Executor` 介面有 46 個方法。
- 非測試的呼叫點約 96 處；這是逐方法 `rg` 加總出來的下界。
- 碰到 tmux 的非測試 Go 檔有 231 個。
- 用 `fake_executor.go`（1330 行）的測試檔有 78 個；需要真 tmux 的測試檔約 14 個。
- 另有約 9 處不經 `Executor`、直接 fork `tmux` 的呼叫。

正式環境**沒有**用 `-L`、`-f`、control mode、`pipe-pane`、`aggressive-resize`，一律走預設 socket【程式】。

### 2.2 逐項盤點

| # | 職責 | 做法（tmux 功能） | 主要證據 | 換成自有 PTY daemon 的難度 |
|---|---|---|---|---|
| 1 | 終端機畫面串流 `/ws/terminal/{code}` | 每條 WS 都用 `creack/pty` 開 PTY，裡面跑 `tmux attach-session -t <name>`，以 16 ms 或 64 KB 為一批轉成 binary frame | `internal/module/session/module.go:193`、`service.go:316-413`、`internal/terminal/relay.go:76-103,201`、`batcher.go` | 中：轉發本身簡單，但多 client 合併與畫面重播要自建 |
| 2 | 尺寸仲裁 | `sizing_mode`：`auto` 與 `minimal-first` 在 attach 後 1.2 s 做 `resize-window -A` 加 `window-size latest|smallest`；`terminal-first` 用 `-f ignore-size` | `service.go:372-413` | 高：語意要重定 |
| 3 | iOS 鏡像 `?mirror=1` | `-f ignore-size`，每 1 s 輪詢 `#{window_width} #{window_height}`，PTY 尺寸被綁成 window 尺寸加狀態列，client 的 resize 一律忽略；取不到尺寸就以 1011 拒絕 | `relay.go:44-72,141-146`、`core/info_handler.go:51`（`terminal.mirror.v1`）；SPA 沒有使用 `mirror=1`，推斷是 iOS 在用 | 中：換成「快照＋串流、以桌面尺寸為準」反而簡單 |
| 4 | 有條件送字 | `if-shell -F <世代與 shell／mode 條件> "send-keys -H <hex>"`。理由：檢查與送出若分兩次連線，中間 tmux server 可能重啟，新 server 又從 `$0` 開始配號，字會送進別人的 pane | `internal/tmux/send_keys_conditional.go:1-25`、`send_keys_shell.go`、`send_keys_mode.go`、`internal/tmuxpane/tmuxpane.go` | 中：自有 daemon 裡天生是原子的，但「是否在 shell、是否在 copy mode」的語意要重做 |
| 5 | 有條件 kill | `if-shell` 包 `kill-session` | `internal/tmux/kill_session_conditional.go` | 低 |
| 6 | 各種送字路徑 | 見下方說明 | 見下方說明 | 低到中 |
| 7 | 畫面讀取（燈號探測） | 一律 `capture-pane -e -p -t T -S..`（帶 ANSI、不帶 `-J`）。watcher 每 500 ms 一次，連 3 次相同（約 1.5 s）判定 stable；CC readiness 讀最後 5 行；`/status` 讀 200 行 | `internal/agent/probe/activity.go:12,78,256`、`agent/cc/readiness.go:21`、`agent/cc/operator.go:126`、`agent/codex/probe_intent_screen_change.go:52`、`module/agent/probe_orchestrator.go:635` | 中：自有 daemon 可直接讀模擬器畫面、免 fork，但需要 VT 模擬器 |
| 8 | session 建立 | `start-server ; set-environment -g -u <CC 身分變數> ; new-session -d -s <name> -c <cwd>`；不帶尺寸與指令，shell 由 tmux 的 `default-shell` 決定 | `executor.go:508-515`、`internal/claudeenv/claudeenv.go:98-106`、`module/session/create.go`、`shell_resolve.go:182` | 低：spawn 時直接給乾淨的 env |
| 9 | session 身分 | code 是 `$N` 經乘法密碼加 XOR 轉成的 6 碼 base36，沒有存在任何地方，是純計算；世代是 `#{pid}:#{start_time}`；store 以 tmux 名稱或 ID 當鍵 | `module/session/codec.go:20-54`、`config/hostid.go:33`、`tmux/pane_identity.go`、`internal/store/meta.go:14`、`store/agent_event.go`、`store/last_run.go` | 高：daemon、store、SPA、iOS 共用的語彙 |
| 10 | session 列表與事件 | 全域 hook（`session-created/closed/renamed`）透過 `run-shell -b 'tmux wait-for -S purdex_sess_evt'` 通知，daemon 常駐一個 `tmux wait-for` 子行程，再加 5 s ticker | `module/session/hooks.go:17-20`、`session/watcher.go:361` | 中 |
| 11 | daemon 重啟時 session 續命 | tmux server 是獨立行程；`pdx serve` 用 `syscall.Exec` 原地重啟；SPA 只在 tmux 世代變了才判定 `tmux-restarted` | `cmd/pdx/main.go:70-72`、`cmd/pdx/reap_children.go`、`spa/src/lib/rebuild/reconcile.ts:55`；**沒有一句註解直接寫「續命」，這是從結構推論的** | 高：新設計必須有獨立的 PTY 持有行程，否則失去 tmux 最大的價值 |
| 12 | 重建與接回 | tmux server 死掉（例如重開機）時，SPA 標成 `tmux-restarted`，再以 **session 名稱**（不用 code）重新綁定，必要時用 resume 指令重開 agent | `spa/src/lib/rebuild/revive.ts:1-16`、`engine.ts:12-16`、`cwd-probe.ts`、`provenance-probe.ts` | 中：概念保留，欄位名要相容 |
| 13 | CC hook 身分 | `pdx hook` 在 pane 裡執行，靠繼承的 `$TMUX` 跑 `tmux display-message -p '#{session_id}|#{session_name}'`，並讀 `$TMUX_PANE`，放進 hook payload | `cmd/pdx/hook.go:318-347` | 高：要改成由新 daemon 注入環境變數 |
| 14 | `pdx spawn`／team | 建 session 時帶 `-P -F "#{session_id} #{pid}:#{start_time}"` 加 `set-option @pdx_spawn_op`；用 `PaneIdentity` 證明是自己建的；CAS 到 `launched` 才 `SendKeysIfInstanceTarget`；失敗用 `KillSessionIfTagged` | `internal/module/team/spawn_tmux.go:24,41-116`、`team/tmux_origin.go`、`tmux/pane_identity.go:39,70` | 中：會變簡單，但 adopt 與 CAS 的測試多 |
| 15 | `pdx-watch` 守門員 | 固定 session 名 `pdx-watch`，建立時記下 `$N` 與 `%N`；用 `display-message` 讀 `pane_in_mode` 與 `pane_current_command`；用 `TypeInto`／`SendExitTo` 打字 | `internal/watch/pane.go:21,168,209`、`cmd/pdx/plugin/purdex/skills/pdx-watch/SKILL.md:10`；`internal/module/watch` 與 `internal/watchwake` 沒有逐檔讀 | 中 |
| 16 | 位置型地址 `<host>/tmux:<名>` | 以 session 名稱直接比對，不比對世代 | `internal/peers/address.go:105-190`、`peers/record.go:355` | 低 |
| 17 | 其他讀取者 | push 以 session 名稱判斷哪台 Mac 正在看；monitor 與 codexbroker 各自 fork `list-panes -a`；`/api/info` 回報 `tmux -V`；gate 把 tmux server 列入白名單 | `module/push/module.go:75,100,378`、`module/monitor/tmux_panes.go:84`、`codexbroker/module.go:78`、`core/info_handler.go:276`、`gate/free.go:73-84` | 低 |
| 18 | 環境淨化 | 清 CC 身分變數；LaunchAgent 環境補 PATH、移除 `$TMUX`；設 UTF-8 locale | `claudeenv`、`internal/tmuxenv/tmuxenv.go:108-114`、`internal/locale/locale.go` | 低（新後端只要 spawn 時給乾淨 env） |
| 19 | SPA／Electron | tab kind `'tmux-session'`、`terminated: 'tmux-restarted'`、`tmuxInstance`、API 欄位 `tmux_instance`／`expected_tmux_instance`、`hostRuntime.tmuxState`；Electron 用 `which tmux` 偵測是否安裝 | `spa/src/stores/useTabStore.ts`、`spa/src/lib/session-launch.ts:107-109`、`components/StatusBar.tsx:311-321`、`electron/local-daemon/index.ts:306-313` | 中：多數只是命名，契約是 code、世代、WS 協定 |
| 20 | 測試隔離 | 78 個測試檔用 fake executor。真 tmux 測試用 `-L pdxtest-<pid>-<ns>` 包裝腳本、`TMUX_TMPDIR`、`-f /dev/null`、`unset TMUX` 隔離 | `internal/tmux/kill_session_tagged_test.go:33-56`、`executor_read_test.go:385-408`、`tmuxpane_test.go:24` | 中：78 個測試檔要跟著介面改 |

**第 6 項的送字路徑**【程式】：

- **終端機鍵盤輸入**：走 WS 寫進 PTY，不經 `send-keys`（`relay.go:240-250`）。
- **deck 送出**：主路徑走 mod 的 prompt queue，註解寫「Nothing is ever typed into the pane」（`module/conversation/submit.go:18-20`）。
- **typed submit**：文字填完後，用 `SendKeysIfInstanceAndMode` 送 Enter，條件是 `pane_in_mode==0`，文字與 Enter 之間等 150 ms（`conversation/typed_fill.go:89`、`typed_keys.go:10-19`）。
- **send-now**：Ctrl+X Ctrl+S 兩個位元組一起送。
- **recall**：送 Up。
- **上傳檔案**：`load-buffer` 加 `paste-buffer -p -r -d`，用 bracketed paste 送，CC 才會認出圖片（`module/agent/upload.go:262-266`、`executor.go:605-617`）。
- **CC operator**：`C-c`、`Escape`、`-X cancel`、`/exit`（`agent/cc/operator.go`）。
- **nex hand-off**：`module/nex/handoff_steps.go:87`。
- **`pdx msg` 投遞**：**不經 tmux**，走 CC 自己的 unix socket（`internal/peers/registry.go:34-45`、`module/peers/deliver_local.go`）。

### 2.3 使用者與 agent 直接用 tmux 的情形

- **程式裡的隱性假設**：程式與 skill 都沒有叫使用者 `tmux attach`。但 `-f ignore-size`、`mirror`、`window-size latest` 這幾套機制，目的就是讓「桌面上的 tmux client」和 App 共存。
- **手建的 session 會出現**：`ListSessions` 列出 tmux server 上所有 session，包括使用者在終端機手動 `tmux new` 建的。
- **研究文件把 SSH 直連當典型情境**：`docs/research/2026-03-19-tmux-multi-client-sizing.md` §1 的影響場景表，以「使用者 SSH 直連」為典型使用方式。
- **受使用者 `~/.tmux.conf` 影響**：production 不讀也不隔離這個檔，所以 `status`、`default-shell`、`window-size`、`extended-keys` 等設定都會影響 Purdex 的行為。測試用 `-f /dev/null` 隔離，production 沒有【程式】。
- **agent 端**：`pdx-team/SKILL.md:26` 明文禁止 agent 自己 `tmux send-keys`。`pdx-watch/SKILL.md` 告訴守門員「你住在 `pdx-watch` 這個 tmux session」。

**換掉 tmux 後**：

- SSH 進主機 `tmux attach` 這條路消失；要嘛另外提供 `pdx attach <code>` 之類的 CLI，要嘛讓 tmux 後端留著。
- 手建的 tmux session 不會再出現在 Purdex。
- 使用者 tmux 設定造成的行為差異會一起消失。

---

## 3. tmux 帶來的已知痛點

依程式裡的 workaround、註解、`docs/research/` 與 git 歷史整理。「根因」欄區分「tmux 本身的設計」與「Purdex 的接法」。

| 痛點 | 現象 | 根因 | 現有對策與代價 | 證據 | 換成自有 PTY daemon 後 |
|---|---|---|---|---|---|
| 多 client 尺寸 | 每個 SPA 分頁都是一個 attach client，隱藏分頁的 80x24 PTY 也會把使用者真終端機的 window 拖小 | tmux 的 window 尺寸由所有 attach client 共同決定，加上 Purdex 每條 WS 一個 client 的接法 | 三種 `sizing_mode`，靠固定 1.2 s sleep 後改使用者的 window option；mirror 模式要把 PTY 綁成 window 加狀態列並每秒輪詢。這是 relay 最複雜的一塊 | `service.go:372-413`、`relay.go:50-58`、`docs/research/2026-03-19-tmux-multi-client-sizing.md`、commit `5e68c3bb8`、`6d8cd394e` | 消失。PTY 尺寸變成自己定的單一策略，例如桌面為準、手機看快照 |
| 閃爍與 DEC 2026 | CC 全螢幕重繪經 tmux 後在 xterm.js 閃爍 | 主因是 CC 的 Ink 全量重繪；tmux 3.6a 吞掉應用程式發的 DEC 2026（同步輸出）標記，只在自己重繪時加 | 研究文件提的三階段方案，`rg` 在 `internal/terminal/` 找不到 2026 的處理，看起來沒實作【推論】 | `docs/research/2026-03-18-terminal-flickering.md` §1.3、§3、§8 | 標記能直達 xterm.js，但閃爍根因不在 tmux，只會減輕 |
| OSC 標題被吃掉 | CC 發的 OSC 0/2 標題到不了 SPA | tmux 把 OSC 0/2 拿去設自己的 pane title，不轉發；`allow-passthrough` 只放行 DCS 包裝的序列 | 改走 statusLine 整合，SPA 的 `oscTitles` 保留但沒資料 | memory `project_osc_dead_end.md`（2026-04-18 實測）、`docs/research/2026-04-14-xtermjs-osc-agent-statusline.md`（沒細讀） | 消失 |
| 送字可靠度 | 文字加 Enter 一起送，Enter 會被當成貼上吃掉；`\n` 在 `extended-keys always` 下被當成 Ctrl+J；字可能打到已經換人的 pane | `send-keys` 的二次解析與 CC 的貼上判定；`$N` 在 server 重啟後會重複配號 | 三步送（文字、等 150 ms、Enter）；`if-shell -F` 加 `-H` 十六進位（含防 format 注入的 `ErrUnsafeInstance`）；bracketed paste 走具名 buffer。是全 repo 防禦碼最多的地方 | `conversation/typed_keys.go:10-28`、`tmux/send_keys_conditional.go`、`send_keys_mode.go:14-16`、`spa/src/hooks/useTerminalWs.ts:129-146`（#4010）、commit `01c822ff0`、`e6cd024b4`、`9bd0152d7` | 二次解析與 `$N` 重號消失；CC 對「文字加 Enter」的貼上判定照舊存在，三步送仍需要 |
| 畫面讀取靠輪詢 | 每個被盯的 pane 每 500 ms fork 一次 `capture-pane` 做 hash | tmux 沒有「畫面變了」的事件可訂，加上 Purdex 用 fork 讀 | 用 top／bottom N 行縮小範圍；基線失敗當成暫態以免進入緊迴圈；批次與逾時預算 | `agent/probe/activity.go:12-65`、commit `91f713b6e`、`89e0e7ea3` | 改成直接讀模擬器，免 fork；變化可由輸出事件觸發 |
| 每次查詢都 fork | 幾乎每個讀取都 fork 一次 tmux client，一次往返約 4.2 ms（memory 記錄，不是本次量測） | Purdex 的接法（沒用 control mode） | `execstat` 專門計 fork 數；push 最多一個 outstanding read；roster 與 inventory 共用預算；每個 tmux 呼叫都有界 | `internal/execstat/`、commit `6a1136467`、`01da2e38d`、`1bfdad5d8`、`186e01b89`、`cd358c31c`、memory `reference_process_snapshot_facts.md:22` | 消失 |
| locale 與分隔字元 | 從 Finder 啟動沒有 `LANG`，`list-sessions` 全部解析失敗；非 ASCII 的 session 名被換成 `_` | tmux 依 client 的 locale 清洗 `-F` 輸出，而 Purdex 用 TAB 切欄位 | `locale.EnsureUTF8()`、`list-sessions -u`、用 `#{s/\t/ /:…}` 換掉 TAB 並要求剛好七欄。每個新的 `-F` 讀取都要記得 | `tmux/session_detail.go:47-51`、commit `60750fcbc`、`d31209881`、memory `reference_tmux_locale_tab_sanitize.md` | 消失 |
| cwd 與環境 | `new-session -c` 不展開 `~`，路徑壞了也不報錯，直接落在 `$HOME`；tmux server 若從 CC 裡啟動，CC 的身分變數會傳給之後所有 session | tmux server 的全域環境與 `chdir` 語意 | 自己 `resolveCwd` 加 stat 檢查；每次 new-session 前先全域 unset | `module/session/create.go:243-250,400`、commit `81a8a10e6`、memory `reference_tmux_new_session_cwd_silent_fallback.md` | 消失 |
| 測試誤殺使用者 server | 2026-10-09 有腳本在 tmux pane 內設了 `TMUX_TMPDIR` 後跑 `kill-server`，但 `$TMUX` 優先，結果殺掉真 server，所有 session 一起掛 | tmux 本身：`$TMUX` 蓋過 `TMUX_TMPDIR`，沒有防呆 | 規則是「`-L <label>` 加 `unset TMUX`」，只能靠紀律 | memory `feedback_tmux_test_isolation.md`、commit `4216e5290`、`7e1f82f62` | 消失，但新 daemon 也要有自己的隔離設計 |
| server 重啟後的身分 | 重開機後 socket 不存在，錯誤訊息和 "no server running" 不同（#1473）；`$N` 重新配號 | tmux 本身 | `noserver.go` 辨識兩種形式；全程比對 `<pid>:<start_time>`；SPA 加 attach 閘門與以名稱 revive；global hook 所有權（commit `ca00366e1`、`780473604`） | `tmux/noserver.go`、`tmux/pane_identity.go`、`useTerminalWs.ts:68-78`、`lib/rebuild/revive.ts` | `$N` 問題消失，但新 daemon 自己的世代與 ID 要重新設計 |
| scrollback 不一致 | 重新接上時 tmux 只重畫可視畫面，不送歷史；SPA 重載後 xterm 的緩衝就沒了 | Purdex 的接法 | 讓終端元件保持掛載，不在切換視圖時卸載 | `spa/src/components/SessionPaneContent.tsx:175-178`、`spa/src/locales/zh-TW.json:1633`；痛點代理標「不確定」，沒有專門的研究文件 | 消失：快照可以帶 scrollback |

**換成自有 daemon 會新增的問題**【推論】：

- **續命要自己做**：PTY 持有者必須是獨立長駐行程，否則 daemon 一重啟或崩潰，所有 session 都會死。
- **畫面正確度變成自己的責任**：無畫面模擬器要和 SPA 的 xterm.js 在寬字元、組合字元、各種 DEC mode 上完全一致，不一致就是新的畫面 bug。orca 在 daemon 與 renderer 用同一套 xterm（`@xterm/headless` 6.1.0-beta.338），還載入相同的 Unicode 寬度表（`emulation/headless-emulator.ts:104-106`），才把這個問題壓住。
- **舊資料要遷移**：store、SPA、iOS 的所有資料都以 tmux 名稱、`$N`、世代為鍵。

---

## 4. orca 終端機 daemon 的架構

### 4.1 行程邊界

```
renderer（xterm.js，WebGL）
   │ Electron IPC
Electron main／orcad（DaemonPtyAdapter：daemon client，另有一份無畫面模擬器）
   │ Unix socket：control 連線（NDJSON RPC）＋ stream 連線（NDJSON 或二進位框）
TS daemon（Node 以 ELECTRON_RUN_AS_NODE 執行，或 Bun 的 orcad）
   │ Unix socket（pty-host-v2.sock）：pty-bridge-v1 二進位框
orca-terminal-host（Rust，detached server mode）
   │ PTY master
shell／agent
```

**Rust host（`native/orca-terminal-host`）**【程式】：

- **規模與相依**：約 9.6k 行（含 1.2k 行 Windows ConPTY、1.5k 行 Windows 啟動過濾器）。相依只有 `serde`、`serde_json`、`libc`（`Cargo.toml`）。
- **職責**：只持有 PTY 與子行程，並做行程檢查。不做 VT 模擬，也不做畫面快照；`README.md:28` 寫明這條邊界，並由 TS 側的測試守住。
- **README 與程式不一致**：README 第 50 行寫 Unix 用 `portable-pty`，但 `src/unix_pty.rs:2` 說它取代了 `portable-pty`，實作是直接呼叫 `libc::openpty` 加 fork、`setsid`、`TIOCSCTTY`（`unix_pty.rs:493-569`）。
- **單一控制者**：同一時間只接受一個控制者連線。第二個沒帶 `claimController` 的 hello 會被拒絕，回 `controller_already_connected`（`server.rs:850-856`）。

**TS daemon（`src/main/daemon`）**【程式】：

- **規模**：約 71k 行非測試程式，另有約 33k 行測試。
- **各目錄**：`providers/` 13.8k（是 main 那側的 adapter）、`provider-relay/` 7.4k（聊天 agent 中繼，與終端機無關）、`launch/` 6.9k、`terminal-host/` 3.8k、`executable-host/` 3.7k、`sessions/` 3.6k、`server/` 3.5k、`transport/` 3.4k、`history/` 3.2k、`pty-subprocess/` 3.2k、`process-scopes/` 2.6k、`admission/` 2.4k、`emulation/` 2.2k、`endpoint/` 2.2k、`protocol/` 1.8k、`shell-readiness/` 1.5k、`permissions/` 1.4k。
- **真正和「終端機 session」有關的**（sessions、emulation、history、transport、protocol、terminal-host、server、shell-readiness、pty-subprocess）合計約 2.6 萬行。
- **對外相依很深**：import 路徑中，指向 `src/shared/terminal` 的有 230 處，另外還有 `shared/agent-*`、`main/pty`、`main/providers`、`main/windows` 等。

**multi-client 的實際模型**（修正起點描述）【程式】：

- `Session` 類別內部的 `attachedClients` 是陣列（`sessions/session-output-plane.ts:56`）。
- 但每次 `createOrAttach` 接上既有 session 時，會先 `existing.detachAllClients()` 再接新的（`terminal-host/terminal-host-session-create.ts:68-70`）。
- `server/daemon-session-attachments.ts` 也是一個 session 對一個 clientId。
- 所以在 daemon 這層，**一個 session 同時只有一個 client（最後接上的那個）**。
- 多個畫面（多個桌面視窗、手機）共看，是在上一層 Electron main／orcad 的 runtime 做扇出。runtime 自己又維護一份無畫面模擬器：daemon 持有 scrollback 時，這份設成 scrollback 0（`main/runtime/terminal/output/headless-terminal-state.ts:48-56`）。手機訂閱時，runtime 從這份模擬器產生有預算的快照（`MOBILE_SNAPSHOT_BYTE_BUDGET` 512 KiB、1,000 行，`main/runtime/terminal/output/mobile-scrollback-limits.ts`）。
- 結果：一個 orca 終端機的位元組會被解析**三次**：daemon、main、renderer。

### 4.2 協定

**TS daemon 協定**【程式】：

- **hello**：帶 `token`、`clientId`、`role: control|stream|tool-relay`，可選 `streamFraming`（`protocol/daemon-hello-protocol.ts:1-12`）。
- **RPC 種類**：`createOrAttach`、`write`、`resize`、`pausePty`／`resumePty`、`setSessionBackground`、`kill`、`signal`、`listSessions`、`detach`、`getCwd`、`getSnapshot`、`getSize`、`takePendingOutput`、`clearScrollback`、`resetInputModes`、`reportFocusLost`、`requestRepaint`、handover 系列，再加上 provider relay 等與終端機無關的請求（`protocol/daemon-rpc-contract.ts:258-295`）。
- **串流事件**：`data`（含 `seq`）、`exit`（含 incarnation 與 cause）、`dataGap`、`transientFact`（bell、command-finished、PR 連結等）、`inputClosed`（`protocol/daemon-stream-events.ts`）。
- **版本**：`PROTOCOL_VERSION = 75`，檔頭的註解逐版記錄 v39 到 v75 的變更（`protocol/daemon-protocol-version.ts`）。因為 daemon 會活過 App 更新，所有行為都要依版本開關，`PREVIOUS_DAEMON_PROTOCOL_VERSIONS` 列出 1 到 74 全部舊版。

**Rust host 協定 `pty-bridge-v1`**【程式】：

- **框格式**：`[u32 BE 長度][u8 種類][payload]`，上限 16 MiB（`src/wire.rs`）。
- **命令**（`src/main.rs:66-143`）：`hello`、`spawn`、`resize`、`pause`、`resume`、`signal`、`kill`、`inspect`、`dispose`、`getReplayBuffer`、`prepareHandover`、`resumeStream`、`shutdownIfIdle` 等。
- **寫入**：`CMD_WRITE`；`CMD_FENCED_WRITE` 帶「預期的前景行程群組」，不符就不寫。這和 Purdex 的 `if-shell` 條件送字是同一個概念。
- **輸出**：`EVT_DATA` 帶 `pty_id` 與當下前景 pgid。
- **session 附帶資料**：spawn 可以帶最多 16 KiB 的 `meta` 字串，hello 回覆會列出所有 session 的摘要與 meta（`src/pty_session.rs:30,97-109`、`server.rs:350-356`）。

### 4.3 session 生命週期

**建立**【程式】：

- `createOrAttach` 先過 admission：在 12 s 的視窗內排隊 spawn，並受主機終端機數量上限管制（`server/daemon-terminal-admission.ts:36-44`）。
- 然後由 Rust host spawn 已經準備好的 `(program, args, cwd, env)`。
- shell-ready barrier：用 rc 包裝器讓 shell 回報 ready，自動啟動指令要等 ready 才寫入；人打的字不受這個限制（`sessions/session.ts:137-165`）。

**接上**【程式】：

- 回傳 `snapshot`，內容包括 `snapshotAnsi`、`scrollbackAnsi`、`rehydrateSequences`（重設輸入模式）、`frameRestoreAnsi`、`modes`、`cwd`、`outputSequence` 等（`protocol/terminal-snapshot.ts`）。
- 快照用 `@xterm/addon-serialize` 產生，游標用絕對位置還原（`emulation/headless-emulator-snapshot.ts`）。
- 之後的串流以 `outputSequence` 對齊，避免同一段輸出重播兩次。

**scrollback 上限**【程式】：

- daemon 內即時的 scrollback 預設 **1,000 行**。註解寫的是「Bound live grid memory across many terminals; durable history supplies the deeper restore window」（`sessions/daemon-session-scrollback-window.ts:5`）。
- 桌面 renderer 預設 5,000 行（`shared/terminal/replay/terminal-scrollback-policy.ts`）。

**結束**【程式】：Rust host 等輸出讀完才送 `exit`；dispose 時先送 `SIGHUP`，300 ms 後還活著就 `SIGKILL`（`README.md:50`、`pty_session.rs:38`）。

### 4.4 背壓（輸出太快、client 消化不了時怎麼辦）

**每個 session**【程式】：

- 積壓超過 256 KiB 就暫停 Rust host 讀這個 PTY，降到 128 KiB 才恢復。
- 全部 session 合計超過 4 MiB 時，改用更緊的 64／32 KiB 門檻（`transport/stream/daemon-stream-backpressure.ts:13-21`）。
- 暫停是真的停止讀 PTY，程式寫到 PTY 緩衝滿了就會被 block。

**看門狗**【程式】：

- client 端的暫停有 5 s failsafe。
- 串流暫停超過 60 s 就丟掉積壓後強制恢復。
- 暫停期間使用者打字，2 s 內恢復（`sessions/session-producer-pause.ts:19-25`）。

**背景 session 可以丟輸出**【程式】：

- 只保留尾端 512 KiB，至少 64 KiB，全部背景 session 共用 2 MiB 預算；丟掉的部分發 `dataGap` 事件（`transport/stream/daemon-stream-keep-tail-drop.ts:11-15`）。
- 丟掉的只是給 client 的串流；daemon 的模擬器仍然收到完整輸出，所以之後的快照是對的。
- 丟掉的輸出裡若有終端機查詢序列，會被救回，因為背景程式可能正在等回覆。

**Rust host 端的上限**【程式】：每個 PTY 的寫入佇列 16 MiB、讀取緩衝 64 KiB；master 設成 `O_NONBLOCK`，使用者按 Ctrl-S 或子行程被 `SIGSTOP` 時，host 不會卡住（`pty_session.rs:29-34`、`README.md:22`）。

### 4.5 閒置時暫停模擬器與 checkpoint

**模擬器暫停**【程式】：

- session 閒置 **60 s** 後，把 headless xterm 序列化成快照、用 LZ4 壓縮、丟掉模擬器（`sessions/suspended-emulator-checkpoint.ts:10`、`session-emulator-slot.ts:119-147`）。已結束的 session 只等 5 s。
- 多個 session 同時到期時，由 pacer 每 25 ms 處理一個，並加 ±15% 的抖動（`sessions/idle-emulator-suspend-pacer.ts`）。
- 有新輸出或要讀畫面時，從快照重建模擬器。
- 可以用 `ORCA_DAEMON_IDLE_SUSPEND_MS` 調整或關掉。

**落地 checkpoint**【程式】：

- 由 main 那側的 adapter 每 5 s 呼叫 `takePendingOutput`，取回增量紀錄（輸出、resize、clear）；必要時連同完整快照一起取回（`providers/adapter/daemon-pty-runtime-state.ts:169-172`）。增量紀錄上限 2 MiB（`sessions/session-pending-output.ts:4`）。
- 寫到磁碟的 `checkpoint.json`、`output.log`（≤ 5 MiB）、`scrollback.bin`（`history/storage/terminal-history-file-limits.ts`）。
- **cold restore**：daemon 死後重開，用這些檔案還原舊畫面與 scrollback，在下面開一個新 shell（`history/restoration/terminal-history-cold-restore-info.ts`）。

### 4.6 交接（live handover）

orca 升級時把 PTY 交給新版 daemon、不中斷程式的流程【程式】：

1. 舊 daemon `exportHandoverState`：每個 session 的模擬器 checkpoint、輸出序號、增量紀錄寫成 bundle（`protocol/daemon-handover-protocol.ts`、`terminal-host/terminal-host-handover-bundle.ts`、`sessions/session-handover-state.ts`）。
2. Rust host `prepareHandover`：在一個精確的因果邊界凍結串流，之後的輸出與 exit 先緩衝，每個 PTY 最多 4 MiB；`exit` 與 `inputClosed` 永不丟棄（`server.rs:11`、`README.md:12`）。
3. 新 daemon 以 `hello { claimController: true, startBuffered: true }` 連上 Rust host，原子地踢掉舊控制者，`adoptPty` 接管既有 PTY，再 `resumeStream` 把緩衝放出來。
4. 新 daemon 用 `rebindEndpoint` 把自己換到正式的 socket 路徑。

這條路徑的代價很高【程式】：

- `launch/` 6.9k 行、`endpoint/` 2.2k 行、`executable-host/` 3.7k 行，全部在處理啟動、交接、socket 所有權、macOS launchd 與 helper app。
- `AGENTS.md` 記錄了 socket 路徑所有權這一題：「Seven review rounds … produced twenty-three defects」，最後定案為「先 `link`、失敗再證明對方已死、最後 `rename`」的協定。

### 4.7 崩潰後的行為

**TS daemon 崩潰**【程式＋文件】：

- Rust host 偵測到控制者連線斷了（沒有先 detach），而且沒有開著交接視窗，就把它的 PTY 標成 crash orphan（`server.rs:701-718`）。
- 預設 **60 s** 內沒有人接手，就照 dispose 流程結束它們（`main.rs:29,897-905`）。
- Rust host 為每個 PTY 留一個 **512 KiB 的原始輸出環形緩衝**，提供 `getReplayBuffer`；註解寫「Reading the replay is how a reconnecting daemon adopts a PTY」（`server.rs:12,757-776`）。
- **但 orca 的 TS 端在正式程式裡沒有呼叫 `getReplayBuffer`**，只有測試用到（`src/main/pty/rust-pty-host/rust-pty-host.test.ts:391`）；`adoptPty` 只出現在交接 bundle 的匯入路徑。
- 所以實際行為是：TS daemon 崩潰，session 跟著死，重開後 cold restore 還原畫面與 scrollback。使用者文件也這樣寫：「A daemon crash while Orca is closed has the same effect … but the layout and scrollback still restore」（`docs/site/content/docs/model/session-restore.mdx`）。

**Electron App 崩潰或關閉**【文件】：daemon 照常活著，下次開 App 時 warm reattach。

**主機重開**【文件】：所有程式結束，只還原版面與最後一次落地的 scrollback。

### 4.8 安全

- **Rust host 的 socket**：權限 `0o600`，並用 `getpeereid`（macOS）或 `SO_PEERCRED`（Linux）核對連線者的 UID。token 從 `0o600` 檔讀取，用常數時間比對（`server.rs:1058,1113,1206,1330-1347`、`README.md:10`）。
- **TS daemon**：每次連線的 hello 都要帶 token（`transport/client/daemon-endpoint-authentication.ts`）；runtime 與 history 目錄固定設成 `0o700`、檔案 `0o600`，不信任 umask，因為「History contains terminal content and runtime files contain auth tokens」（`endpoint/publication/daemon-private-file-modes.ts`）。

### 4.9 它怎麼測

- **TS daemon**：有約 33k 行單元與整合測試；各子目錄另有 `*.performance.test.ts`，只計算操作次數，不量毫秒，例如 `transport/stream/daemon-stream-backpressure.performance.test.ts`。
- **Rust host**：用 `cargo clippy -D warnings` 加單元與整合測試（`tests/pty_bridge_integration.rs`）。
- **快照正確度**：`emulation/testing/serialize-grid-roundtrip.ts` 做序列化往返測試。
- 我沒有讀到端到端「真程式輸出 → 快照 → renderer 還原」的逐格比對資料。

### 4.10 外部終端機接入

orca 的 CLI 提供 `orca terminal read [--screen]` 與 `orca terminal send`，讓 agent 讀畫面、送字（`docs/site/content/docs/cli/reference.mdx:238-270`）。我**沒有找到**從外部終端機互動式 attach 的指令；搜尋範圍是 CLI 參考文件與 `src/cli` 的目錄名稱。

---

## 5. 效能比較

### 5.1 資料流與每位元組的成本

**Purdex 現在的路徑**【程式】：

1. 程式寫進 PTY slave。
2. tmux server 讀 master，用 C 的狀態機解析進自己的 grid。
3. tmux 依每個 attach client 的尺寸重新繪製有變動的區域，輸出給 client 的 tty。
4. `tmux attach` 行程把位元組交給 pdx 用 `creack/pty` 開的 PTY。
5. Go relay 讀取，以 16 ms 或 64 KB 為一批，經 WebSocket 送出。
6. SPA 的 xterm.js 解析並用 WebGL 畫出。

每個輸出位元組被 VT 解析兩次：tmux 一次、xterm.js 一次。中間還有 tmux 的重新編碼和兩次 PTY 轉送。

**orca 的路徑**【程式】：

1. 程式寫進 PTY。
2. Rust host 讀取（64 KiB 緩衝），把原始位元組送給 TS daemon。
3. TS daemon 把位元組寫進 headless xterm，同時原樣轉給 client。
4. Electron main 再解析一次，這份模擬器的 scrollback 為 0。
5. renderer 的 xterm.js 解析並畫出。

每個位元組被解析三次，其中兩次在 JS 裡跑。orca 用三個手段壓低成本：閒置 60 s 暫停模擬器、背景 session 丟串流、按 session 的背壓門檻。

**兩者比較**【推論】：

- 同樣的位元組，JS 的 headless xterm 花的 CPU 應該高於 tmux 的 C 解析器。我沒有量測兩者的 MB/s，orca 的 repo 裡也沒有找到相關數字。
- 對 Purdex 來說，若改走 (C)，daemon 內的模擬器是 Go，成本取決於選用的 Go VT 函式庫，目前**沒有任何數字**。這是第 7 節原型 P1 要量的。
- 不論哪條路，SPA 那一次 xterm.js 解析都會保留。

### 5.2 記憶體（每個 session）

**tmux（本機）**【實測】：

- tmux 3.6a，30 個 session，各 1 個 pane；尺寸 25 個是 147x40、3 個 80x24、1 個 200x50、1 個 150x44。
- 執行中的程式：13 個 zsh、17 個 Claude Code。
- 全部 pane 的 `history-limit` 都是 2000。
- 歷史行共 49,894 行。tmux 自己計算的 `history_bytes` 合計 59,133,083 bytes（56.4 MiB），每個 pane 平均 1.97 MB、最大 6.45 MB。換算約每行 1,185 bytes、每格 8.4 bytes（含每行的結構與寬字元、真彩色的延伸格）。

**tmux server 行程**【實測】：

- RSS 只有 8,496 KB，遠小於 56.4 MiB 的 grid。
- 【推論】macOS 的記憶體壓縮器把閒置的 grid 頁面壓縮了，`ps` 的 RSS 不算壓縮頁。這次沒有權限使用 `footprint` 之類的工具確認，所以 tmux 實際占用的記憶體介於 8.5 MB 與 56.4 MiB 之間，確切數字未知。
- 每條終端機 WebSocket 另有一個 `tmux attach` client，RSS 約 3 MB；常駐的 `tmux wait-for` 約 1 MB。量測當下只有 1 個 attach client（`inwin`）。

**orca 與 xterm**【推論】：

- headless xterm 每格約 12 bytes。依據是 orca 自己的註解：「5,000 rows (~5.7 MiB/terminal)」（`main/runtime/terminal/output/headless-terminal-state.ts:49`），換算每行約 1.2 KB，約等於 100 欄 × 12 bytes。這個 12 bytes 是從註解數字推算的，我沒有讀 xterm 原始碼確認。
- 以 Purdex 常見的 147 欄計算，orca daemon 的 1,000 行即時 scrollback 約 1.8 MB；若比照 tmux 的 2,000 行，約 3.5 MB，大約是 tmux 每格成本的 1.4 倍，再加上 JS 物件與 V8 堆的額外開銷。
- 但 orca 閒置 60 s 後會把模擬器壓成 LZ4 快照，只剩快照大小（沒有數字，推估是幾十到幾百 KB 等級）。在「大多數 session 是閒置的」這種情境，orca 的常駐記憶體可能反而比 tmux 少。
- 另外要加上 TS daemon 本身的 Node 或 Bun 執行環境底數，我沒有數字。

**Purdex daemon 對照**【實測】：`pdx serve` 目前 RSS 243 MiB。若在 daemon 內放 Go 模擬器，每個 session 的成本會直接加在這個行程上。

### 5.3 接上時的延遲與快照大小

**tmux**【程式＋推論】：

- 每次接上要做三件事：fork 一個 `tmux attach`、開 PTY、等 tmux 重畫可視畫面。重畫量約等於 cols × rows 加上 SGR 顏色碼，147x40 約數 KB。
- 不帶 scrollback。
- `auto` 與 `minimal-first` 模式在 1.2 s 後還會再做一次 resize。
- mirror 模式要先等第一次 window 尺寸讀值才開始送輸出。
- 我沒有量測端到端的接上延遲。

**orca**【程式】：

- 接上時同步回傳快照。若模擬器已被暫停，要先解壓重建，但快照有快取（`session-emulator-slot.ts:225-239`）。
- 快照帶 daemon 內即時的 scrollback，預設最多 1,000 行。
- 手機訂閱的快照上限 512 KiB（1,000 行），桌面主動要求的上限 2 MiB（`terminal-snapshot-publication.ts:21`、`mobile-scrollback-limits.ts`）。
- 【推論】147 欄 × 1,000 行的純文字約 147 KB，加上 SGR 可能到數百 KB；比 tmux 重畫大一到兩個數量級，但多帶了歷史。

### 5.4 閒置成本

**tmux 本身**【實測】：tmux server 累計 CPU 時間 182:17.56（10,937.6 s），存活 59 天 14 小時 47 分（5,150,839 s），**平均 0.21% 個核心**。`pdx serve` 累計 295:03.87（17,703.9 s），存活 59 天 5 小時 37 分（5,117,863 s），平均 **0.35% 個核心**。這是兩個月的平均，包含工作中的時段，不是純閒置。

**Purdex 的閒置成本主要是輪詢**【程式】：

- 每個被盯的 pane 每 500 ms 一次 `capture-pane`。
- 每條 mirror WS 每 1 s 一次 window 尺寸查詢。
- 5 s 一次 session 列表 ticker。
- 多個模組各自 fork `list-panes -a`。

**上限估算**【推論】：本機有 17 個 Claude Code pane。若全部都被 500 ms watcher 盯著，就是每秒 34 次 fork，以 4.2 ms 一次（memory 數字）計算，每秒約 140 ms 的往返時間。實際有多少 watcher 同時在跑，這次**沒有量測**；`execstat` 有計數，但只印在啟動與 ready 那兩行 log。

**orca**【程式】：閒置的模擬器在 60 s 後暫停；計時器都 `unref`；沒有輸出就沒有工作。狀態偵測在 main 那側掃描輸出串流，由事件驅動，不輪詢畫面。

### 5.5 幾十個 session 同時存在

- **tmux**【實測】：本機 30 個 session、17 個 agent 的情況下，server 兩個月平均只用 0.21% 個核心。這個規模 tmux 本身沒有壓力；成本集中在 Purdex 的 fork 與輪詢。
- **orca**【程式】：
  - 為多 session 做的設計：按 session 的背壓門檻，讓一個暴量 session 不會排在互動 session 前面；背景 session 共用 2 MiB 尾端預算；暫停 pacer 避免大量 session 同時到期卡住 event loop；主機終端機數量上限與 spawn 排隊。
  - 但這些設計也說明，在 JS 裡同時跑幾十個模擬器，需要這麼多額外機制才撐得住。

### 5.6 orca 自己的效能預算與基準

**`docs/readme/fleet-perf-gate.md`**【文件】：

- 這是整個 App 的新舊版對比，種子資料是 1,900 個 workspace、1,800 個聊天分頁、200 個終端機。
- 情境有 idle、typing（每秒 10 鍵）、streaming、switch、combined-load（25 個串流終端機加 25 個聊天）、burst、記憶體 soak。
- 判定量的是訊息率、store 發佈、long task、main stall、heap；判定方式是相對於舊版，**不是**終端機吞吐量的絕對預算。
- 有兩個絕對門檻：main 每增加一個閒置聊天，記憶體增加不得超過 0.75 MB；soak 期間總記憶體不得增加超過 10% 或 100 MB。

**`docs/readme/terminal-perf.md`**【文件】：

- 終端機渲染效能基準**已經退役**，沒有替代方案。
- 最後一次紀錄：50 個受背壓的 OpenCode PTY 同時跑時，打字延遲中位數 104 ms，預算 75 ms，在 4 vCPU runner 上失敗；文件說要先在本機重現，才能認定是退步。

**`config/performance-audit.md`**【文件】：只有計數型的契約（`*.performance.test.*`）與同步呼叫的棘輪規則，沒有毫秒級預算。

**結論**：orca 沒有可以直接拿來對照 tmux 的「每 MB 輸出耗多少 CPU」或「每個 session 常駐多少記憶體」的數字。

---

## 6. 可行性方案比較

### 6.1 比較表

| 方案 | 工作量 | 新增相依 | 解掉的痛點 | 會壞或會失去的 | 主要風險 |
|---|---|---|---|---|---|
| (A) 用 orca 的 Rust host，session 層用 Go 重寫 | XL | Rust 工具鏈或預編譯的 binary；Go VT 函式庫 | 全部（尺寸、送字、OSC、fork、身分） | SSH `tmux attach`、手建 session 自動出現、`$TMUX` 身分；舊資料要遷移 | 要追或凍結第三方的內部協定；要多簽一個 binary；Go 模擬器正確度 |
| (B) orca 的 TS daemon 整包當 sidecar | XL 以上 | 每台主機都要有 Node 或 Bun；大量 orca `src/shared` | 同 (A)，但模擬器是現成的 xterm headless | 同 (A)，另外 pdx 的單一 Go binary 部署模型也沒了 | 綁死 orca 協定 v75 的演進；7.1 萬行裡大半是 orca 專屬（provider relay、WSL、Windows、TCC）；Electron 與 launchd helper 假設 |
| (C) 參考 orca 的設計，自己用 Go 寫 PTY daemon | XL | Go VT 函式庫（純 Go 或 cgo） | 同 (A) | 同 (A) | 續命與交接是最貴、最容易出錯的部分（orca 的 AGENTS.md 為證）；Go 模擬器正確度 |
| (D) 留著 tmux，改用 control mode | M（命令與事件）到 L（畫面也改走 control mode） | 無 | fork 與輪詢、事件取代 hook 與 `wait-for`；若畫面也改走 control mode，還能解尺寸、OSC、DEC 2026 | 幾乎不壞；`if-shell` 原子性保留 | control mode 的細節要先驗證；畫面改走 control mode 時，初始畫面只能靠 `capture-pane` 近似 |
| (E) 抽出終端機後端介面，tmux 與新後端並存 | L（只算介面抽取） | 無 | 本身不解任何痛點，是 (A) 或 (C) 的前置 | 純重構，96 個呼叫點與 78 個測試檔要改 | `if-shell` 與世代這些語意滲進介面；抽得不好會變成兩套都要維護 |

### 6.2 (A) 直接採用 `orca-terminal-host`，session 層用 Go 重寫

**能直接拿到的**【程式】：

- **PTY 持有者與控制者分離**：Go daemon 重啟或崩潰時，PTY 留在 Rust host 裡。
- **崩潰後接回**：Rust host 有 60 s 的 orphan TTL 與 512 KiB 原始輸出環形緩衝。新 daemon 在 60 s 內 hello，就能列出所有 session 與 meta，再用 `getReplayBuffer` 取回最後 512 KiB，餵進 Go 模擬器重建畫面。orca 的 TS 端沒用這條路，但 Rust 端已經支援。這正好補上 tmux 給 Purdex 的「續命」，而且比 orca 自己用得更完整。
- **其他**：每個 session 可以放 16 KiB 的 meta，可以存 Purdex 的 code、名稱、世代；`fenced write` 對應「只在前景是 shell 時送」；`inspect` 對應 `#{pane_current_command}`；寫入佇列有上限，被 `SIGSTOP` 的子行程卡不住它。

**要自己寫的**：

- Go 的 pty-bridge 客戶端，約數百行【推論】。
- session 層：create、attach、list、kill、rename、尺寸策略。
- Go 模擬器的整合與快照。
- 接上協定：WS 先送快照、再送串流。
- 閒置暫停。
- 環境注入（`PDX_SESSION`／`PDX_PANE`），取代 `$TMUX`。
- 新的 ID 與世代。

**Go VT 函式庫的成熟度**（網路查證，2026-12）：

- **`tuios.dev/vt`**：v0.3.3（2026-11-16），純 Go，從 `charmbracelet/x/vt` 複製出來再發展。支援會隨 resize 重排的 scrollback、alt screen、捲動區、kitty keyboard、modifyOtherKeys、sixel 與 kitty graphics、OSC 8／133／52。附 `snapshot` 子套件，可以擷取、序列化、還原狀態，`Replay` 能產生讓 xterm 相容終端機重畫的位元組。可用 `ghostty` build tag 改用 libghostty-vt 後端。MIT，v0，API 可能變。
- **`go.mitchellh.com/libghostty`**：libghostty-vt 的 cgo 綁定，只有 pseudo-version（2026-12-10），作者明說「not promising any API stability yet」。建置要 Zig 0.17.1 以上，預設靜態連結。有 `Formatter`（純文字）與 `Snapshot` 相關函式；頁面沒有說明快照格式。MIT。
- **`charmbracelet/x/vt`**：在標示為實驗性、不保證相容的 repo 裡；有 fork（`unixshells/vt-go`）是因為上游缺 Insert/Replace Mode 而另起。
- **vt10x 系列**（`hinshun/vt10x`、`cfoust/cy` 的 emu）：較舊、較簡單。

**對 Purdex 的影響**：

- **要動的模組**：`internal/tmux` 之外的新套件、`internal/module/session`、`internal/terminal`、`internal/agent/probe`、`cmd/pdx/hook.go`、`internal/store`、`internal/module/team`、`internal/watch`、SPA 的 `lib/rebuild` 與 tab 型別。iOS 若沿用同一組端點與欄位名，可以不動。
- **Electron**：要把 Rust binary 放進 App bundle 並簽章。
- **主機部署**：要把 binary 放到 `~/.config/pdx/bin`。
- **建置**：要新增 cargo，或從 orca 的 release 取預編譯檔（要核對雜湊與授權註記）。
- **遷移路徑**：先做 (E)，新後端只給新開的分頁，舊的 tmux session 照舊。

**風險**：

- `pty-bridge-v1` 是 orca 的內部協定，跟著它的 TS 端演進（handover 是 v69 才加的）。Purdex 只能 fork 一份凍結起來，之後的 bug fix 要自己挑。
- 多一種語言就多一套 CI、clippy、跨平台建置。
- 帶來的大半價值（PTY 持有、環形緩衝、權限檢查）用 Go 寫約一到兩千行就能達成【推論】。

### 6.3 (B) 把 orca 的 TS daemon 整包當 sidecar

**事實**【程式】：

- daemon 以 `ELECTRON_RUN_AS_NODE=1` 用 Electron 的 Node 執行（`launch/daemon-launched-child-spawn.ts:229`），或用 Bun 的 `orcad` 執行。
- macOS 上還有 launchd job 與 `Orca Agents.app` helper 的啟動路徑（`executable-host/macos/`）。
- 依賴 `src/shared` 的大量模組（光 `shared/terminal` 就有 230 處 import），以及 `main/pty`、`main/providers` 等。
- 協定 v75，`createOrAttach` 的 payload 帶著 orca 專屬欄位（`launchAgent`、`agentSessionEnsure`、WSL、PowerShell 等）。

**對 Purdex 的影響**：

- 每台主機（含 a19、a26、mserv）都要裝 Node 或 Bun。pdx 目前是單一 Go binary。
- 要從 orca 抽出 daemon 加上它依賴的 shared 子樹，再寫一個 Go 客戶端去講 v75 協定。
- orca 的 7.1 萬行裡，provider relay（7.4k）、tool relay、WSL、Windows、TCC 權限、cgroup scope 對 Purdex 沒有用，卻都綁在同一棵樹上。
- 狀態偵測、啟動指令等功能會和 Purdex 現有的實作重疊。

**結論**：工作量 XL 以上，風險最高，不建議。唯一的好處是模擬器正確度已經被 orca 的使用者驗證過；但 (C) 改用純 Go 模擬器的風險，可以靠原型 P1 先量清楚。

### 6.4 (C) 參考 orca 的設計，自己用 Go 寫 PTY daemon

**建議的形狀**【推論，參考 orca】：

1. **`pdx-ptyhost`**：獨立的 Go 行程，對應 orca 的 Rust host，與 `pdx serve` 分離。
   - 持有 PTY master 與子行程，用 `creack/pty`（Purdex 已經在用）。
   - Unix socket，權限 `0600`，核對 peer UID，token 存在 `0600` 檔。
   - 每個 PTY 一個原始輸出環形緩衝（參考 orca 的 512 KiB）。
   - 單一控制者；控制者斷線後保留 TTL（參考 orca 的 60 s），讓新的 `pdx serve` 接回。
   - 支援帶前景 pgid 條件的寫入，以及 `inspect`（前景行程名）。
   - 由 LaunchAgent 啟動，並經 `wait-vault-ready.sh` 的同類機制；裝在內建碟的 `~/.config/pdx/bin`。
2. **`pdx serve` 內的 session 層**：
   - 每個 session 一個 Go 模擬器。
   - 尺寸策略：桌面分頁為準；手機以快照加串流顯示，不改尺寸，取代 mirror 的 slave PTY。
   - WS 先送快照，再送有序號的串流。
   - 參考 orca 的背壓門檻與閒置暫停。
   - 送字守門改在 daemon 內一把鎖裡做：檢查前景 pgid，再寫入。
   - 狀態探測直接讀模擬器的可視畫面，由輸出事件觸發，不再輪詢。
3. **身分**：
   - session ID 由 daemon 發號，6 碼 base36 的外觀可以保留，但不再從 `$N` 計算。
   - 世代改成 `pdx-ptyhost` 的 boot ID。
   - spawn 時注入 `PDX_SESSION`／`PDX_PANE`，`pdx hook` 改讀這兩個變數。

**Go 特有的捷徑**【推論，未驗證】：`pdx serve` 重啟本來就是 `syscall.Exec` 原地重啟。如果把 PTY master 的 `FD_CLOEXEC` 清掉，fd 編號寫進狀態檔，PTY 也能在 exec 之後留下來，連獨立行程都不需要。但這招只涵蓋 exec 式重啟，不涵蓋崩潰，也不涵蓋 launchd 的 stop／start，所以不能取代 `pdx-ptyhost`。

**要動的模組**：同 (A)，再加上 `pdx-ptyhost` 本身、`pdx setup` 的安裝流程、Electron 的 local-daemon 啟動。

**會壞掉的**：

- 使用者的 tmux 習慣：用 (E) 留著 tmux 後端來緩解，或另外提供 `pdx attach`。
- 守門員：`pdx-watch` 改成新後端的固定 session；skill 文字要改。
- 重建：`tmux-restarted` 的判定改成依新世代判斷。
- iOS：保留 `/ws/terminal/{code}`、`mirror=1`、`window` 文字框、`tmux_instance` 欄位名就能不動。但接上時的第一批位元組從「tmux 重畫」變成「快照」；若 iOS 是用 VT 模擬器渲染，應該相容【推論】。
- 測試：要為新後端寫一套 fake，以及用私有 socket 的真 host 測試。

**風險**：

- 續命與交接是整個方案裡最貴、最容易出錯的部分。orca 在這上面花了約 1.3 萬行（launch、endpoint、executable-host）。Purdex 只做 macOS、不做 Windows、也不做跨協定交接，可以小很多，但 socket 所有權那類問題一定會遇到。`AGENTS.md` 的經驗可以直接借鏡。
- Go 模擬器與 SPA xterm.js 的一致性。
- 每個 session 的記憶體加在 `pdx serve` 這個行程上。

### 6.5 (D) 留著 tmux，改用 control mode

**control mode 是什麼**（tmux 官方 wiki，2026-12 查證）：

- `tmux -C` 開一條長連線，用文字命令與 tmux 互動。
- 命令的回覆包在 `%begin`／`%end` 之間；另有非同步通知，例如 `%sessions-changed`、`%window-add`、`%pane-mode-changed`。
- `refresh-client -B` 可以訂閱 format；值改變時送 `%subscription-changed`，最快一秒一次。
- `%output` 送出 pane 的輸出，內容是程式寫出的原樣位元組，只把小於 ASCII 32 的字元與 `\` 換成八進位。wiki 說資料「may not be valid UTF-8 and may contain escape sequences」。
- 沒有設定尺寸的 control client 不影響 window 尺寸；用 `refresh-client -C` 設了尺寸，才會被當成一般 client。
- 有流量控制：`refresh-client -f pause-after=N`，配合 `%pause`／`%continue` 與 `%extended-output`。
- 接上時不會送目前的畫面，wiki 建議需要時自己用 `capture-pane` 取。

**用法分兩級**：

- **D1、D2：命令與事件通道（M）**
  - 讓 `pdx serve` 維持一條 control mode 連線，把 `list-sessions`、`list-panes`、`display-message`、`capture-pane` 這些唯讀查詢搬上去，失敗時退回 fork。每次查詢省一次 fork，約 4.2 ms。
  - 用 `%sessions-changed`、`%session-renamed` 等通知取代全域 hook 加 `wait-for` 加 5 s ticker。
  - 用 `%output` 當「這個 pane 有輸出」的訊號，只在有輸出後才 `capture-pane`，閒置的 pane 就不再每 500 ms 讀一次。
  - `if-shell` 條件送字照舊，原子性不變。
  - 會受影響的只有 `internal/tmux`、`module/session` 的 watcher 與 hooks、`agent/probe`。SPA、iOS、store 都不動。
- **D3：畫面也改走 control mode（L，可選）**
  - 終端機 WS 不再起 `tmux attach`，改成轉送 `%output` 的原樣位元組，SPA 的 xterm.js 自己解析。
  - 可以解掉 OSC 0/2 被吃與 DEC 2026 被吞【推論，依 wiki 對 %output 的描述】，也可以解掉「attach client 拖小 window」，因為 control client 預設不影響尺寸。
  - 代價：
    - SPA 必須照 pane 的尺寸畫。
    - 初始畫面只能用 `capture-pane -e -p` 加 `#{alternate_on}`、`#{cursor_x}` 等 format 近似；滑鼠、bracketed paste 這些輸入模式不在 capture 結果裡。
    - tmux 自己產生的畫面（copy mode）不會送給 control client。

**未驗證、要先確認的**【推論】：

- 一條 control 連線是否只收得到它所接 session 的 `%output`。如果是，要「每個 session 一條連線」或另想辦法。
- control client 必須接在某個 session 上，可能要建一個使用者在 `tmux ls` 看得到的隱藏 session，或接在既有 session。
- `refresh-client -C` 能不能對個別 window 設尺寸（印象中 3.4 以後可以，沒查證）。

**會壞掉的**：幾乎沒有；使用者的 tmux 習慣、守門員、重建、iOS、測試都保留。

**風險**：control mode 的協定解析與重連要寫好；D3 的初始畫面正確度。

### 6.6 (E) 終端機後端抽成介面，逐步切換

**做法**：

- 定義 `TerminalBackend`，包含 create／list／attach-stream／write／conditional-write／resize／snapshot／kill／events／identity。
- 把現在的 `tmux.Executor` 包成第一個實作。
- SPA 的 pane kind 新增一種，例如 `'pty-session'`；Purdex 已經有 `tmux-session` 與 exec（Nexen）兩種 session 型態並存的前例。
- 新後端先只給新開的分頁用，可以逐台主機、逐使用者開啟。

**難點**【程式】：

- 現在的 46 個方法裡，有不少是 tmux 專屬語意，例如 `SendKeysIfInstanceAndMode` 的 `pane_in_mode`、`ResizeWindowAuto`、`SetHookGlobal`、`PaneIdentity` 的 `$N`／`%N`。抽介面時要把它們提升成意圖，例如「只在前景是 shell 且不在捲動模式時送」，否則新後端會被迫模擬 tmux。
- 78 個測試檔依賴 `FakeExecutor`。

**工作量**：介面抽取本身 L，按模組拆成多張純重構 PR。它是 (A) 與 (C) 的前置，本身不解任何痛點。

---

## 7. 建議與分期

### 7.1 建議

1. **現在不換。** 先用 (D) 的 D1、D2 解掉 fork 與輪詢這兩個可量化的成本。它們不動 SPA、iOS、store，也不影響使用者的 tmux 習慣。
2. **同時做量測與原型（P0 到 P3）。** 用數字決定要不要進 (E) 加 (C)。
3. **長期路線若要換，選 (E) 加 (C)，不選 (A) 與 (B)。** 理由：
   - Purdex 是單一 Go binary 部署到多台主機。加 Rust 或 Node 的成本，大於自己用 Go 寫一個薄 PTY 持有行程。
   - orca 最有價值的是**設計**：持有者與控制者分離、快照加有序號串流、背壓門檻、閒置壓縮、socket 所有權協定。程式碼本身和 orca 的 TS 生態綁得太深。
4. **決策門檻**【建議】：
   - P0 顯示 tmux 路徑的實際 CPU 或延遲是使用者感受得到的問題（例如按鍵回顯 p95 超過 50 ms，或 fork 每秒超過 50 次且占一個核心的 5% 以上），**或**
   - D3 的原型證明 control mode 解不了尺寸與 OSC，**而且**
   - P1 顯示有 Go 模擬器的正確度可以接受，

   三者都成立，才進 (E) 加 (C)。

### 7.2 分期

每一期都是一張 PR，不超過 800 行 diff 或 20 個檔。P1 到 P3 是研究分支，不 merge。

| 期 | 內容 | 規模 | 前置 |
|---|---|---|---|
| P0 | 量測：`execstat` 依呼叫者每分鐘輸出 fork 數，提供 `/api/info` 或 debug 端點；SPA 加按鍵回顯延遲取樣（dev only）；記錄一天的數據 | 1 PR，約 300 行 | 無 |
| D1 | `internal/tmux/control`：control mode 客戶端，含 `%begin`／`%end`／`%error` 區塊、通知解析、重連、逾時，用 `-L` 私有 server 的真 tmux 測試 | 1 PR，約 600 行 | 無 |
| D2a | 唯讀查詢改走 control 連線（`ListSessions`、`ListAllPanes`、`ListPanePlacements`、`display-message` 類、`capture-pane`），失敗退回 fork，`execstat` 分開計數 | 1 PR | D1 |
| D2b | 以 control mode 通知取代全域 hook 加 `wait-for` 加 5 s ticker；保留 hook 的所有權清理一個版本 | 1 PR | D1 |
| D2c | 探測改成「有輸出才 capture」：`%output`（或 `%extended-output`）當觸發，watcher 的 500 ms 輪詢改成最多 500 ms 一次的節流 | 1 PR | D1；需先驗證 §6.5 的「哪些 pane 收得到 `%output`」 |
| P1 | 原型：錄 CC、codex、vim、`htop` 的真實 PTY 輸出，餵給 `tuios.dev/vt`（純 Go）與 `go.mitchellh.com/libghostty`；量 MB/s、每 session 記憶體、快照大小；把快照在 xterm.js 還原後與直接餵 xterm.js 的結果逐格比對 | 研究分支 | 無 |
| P2 | 原型（D3）：一個分頁改用 control mode 的 `%output` 加 `capture-pane` 初始畫面；檢查尺寸、OSC 0/2、DEC 2026、寬字元 | 研究分支 | D1 |
| P3 | 原型：`pdx-ptyhost` spike。PTY 撐過 `pdx serve` 的 exec 重啟、kill -9、launchd 重啟；用環形緩衝重建畫面 | 研究分支 | P1 選定函式庫 |
| 決策點 | 依 7.1 第 4 點的門檻，決定走 D3、(E) 加 (C)，或停在 D2 | — | P0 到 P3 |
| E1 起 | 若走 (E) 加 (C)：先抽介面（按模組拆成 4 到 6 張純重構 PR），再分 `pdx-ptyhost`、session 層、WS 快照協定、探測、身分與 hook、SPA pane kind、守門員、遷移，約 15 到 25 張 PR | XL | 決策點 |

---

## 8. 風險與未決問題

### 8.1 需要使用者決定的問題

1. **「使用者可以 SSH 進主機 `tmux attach`、手建的 tmux session 會出現在 Purdex」是不是必須保留？**
   - 建議：保留。這是 tmux 方案獨有的好處，也是 (D) 與 (E) 勝過「直接換」的主要理由。如果不需要保留，(C) 的範圍可以小一些，例如不用維持兩種後端並存。
2. **這次想解的是效能，還是功能？** 功能指尺寸、OSC 標題、送字可靠度。
   - 建議：把目標定為功能與可靠度。實測顯示 tmux 本身的效能不是問題，效能面只需要 D1、D2 收掉 fork 與輪詢。
3. **daemon 的建置能不能加入 Go 以外的工具鏈？**（Rust 對應 (A)，Zig 對應 libghostty，Node 或 Bun 對應 (B)）
   - 建議：不加。先試純 Go 的 `tuios.dev/vt`；libghostty 只在 P1 證明純 Go 版本的正確度不夠時才考慮，而且要接受 cgo 與 Zig。
4. **session 是否必須撐過 `pdx serve` 的崩潰，而不只是重啟？**
   - 建議：必須。tmux 目前就做得到，任何替代方案都要有獨立的 PTY 持有行程。orca 在 TS daemon 崩潰時會讓 session 死掉，這點不要照抄。
5. **是否同意先做 P0、D1、D2（約 5 張 PR）？**
   - 建議：同意。它們不影響使用者可見的行為，風險低，而且無論最後換不換都用得上。D2c 的「有輸出才 capture」可以直接降低主機負載，這也是 mlab 多 session 共用時的長期困擾。

### 8.2 技術風險與未知

- **control mode 的範圍**：一條 control 連線收得到哪些 pane 的 `%output`，以及 control client 是否需要一個使用者看得見的 session，都沒有驗證。D2c 與 P2 開始前要先用私有 server 實驗。
- **Go 模擬器的正確度**：`tuios.dev/vt` 與 libghostty 的 Go 綁定都是 v0 或 pseudo-version，API 可能變。CC 的 Ink 重繪、寬字元、組合字元、kitty keyboard 的表現都要靠 P1 量。
- **記憶體集中**：(C) 會把每個 session 的模擬器記憶體加到 `pdx serve` 上，目前已經 243 MiB。一定要做閒置暫停。
- **身分遷移**：session code、世代、store 的鍵、SPA 的 `tmuxInstance`、iOS 的欄位全部要相容。`revive` 以名稱重新綁定的邏輯要保留。
- **hook 身分**：`pdx hook` 改讀新環境變數後，舊 session 裡已在跑的 CC 仍然只有 `$TMUX`。要兩者都支援一段時間。
- **使用者 `~/.tmux.conf`**：在 (D) 之下仍然會影響行為，例如 `extended-keys` 與 `default-shell`。這不是新風險，但 control mode 的初始畫面近似可能受 `status` 等設定影響。
- **orca 協定漂移**：只有 (A) 與 (B) 會遇到，建議的路線不受影響。
- **本次量測的限制**：tmux 的 RSS 不含 macOS 壓縮頁；CPU 是 59 天的平均，不是負載高峰；沒有量 fork 率、按鍵延遲、接上延遲。這些都是 P0 要補的。

---

## 9. 證據索引

### 9.1 orca（`/private/tmp/claude-501/s/327911659175/scratchpad/orca-src/`，commit 193a79ad）

| 路徑 | 說明 |
|---|---|
| `native/orca-terminal-host/README.md` | Rust host 的職責邊界、兩種傳輸模式、`pty-bridge-v1` 框格式、交接；第 50 行的 `portable-pty` 與實作不符 |
| `native/orca-terminal-host/Cargo.toml` | 相依只有 serde、serde_json、libc |
| `native/orca-terminal-host/src/wire.rs` | 框格式與 16 MiB 上限 |
| `native/orca-terminal-host/src/main.rs:23-29,66-143,897-905` | 協定名稱、閒置 15 s、crash orphan 60 s、命令列表、orphan 回收 |
| `native/orca-terminal-host/src/server.rs:11-13,701-718,757-776,835-900,1058,1330-1347` | 4 MiB 交接緩衝、512 KiB 環形緩衝、崩潰判定、`getReplayBuffer`、單一控制者、常數時間比對、peer UID |
| `native/orca-terminal-host/src/pty_session.rs:29-42,46-109` | 讀寫緩衝與逾時常數、`SpawnRequest`、`SessionSummary`（含 meta） |
| `native/orca-terminal-host/src/unix_pty.rs:2,493-569` | 直接用 `openpty`、`setsid`、`TIOCSCTTY` |
| `src/main/daemon/AGENTS.md` | socket 路徑所有權協定與踩過的坑 |
| `src/main/daemon/daemon-entry.ts` | daemon 啟動、detached Rust host 設定、login session 死亡時跳過 PTY 清理 |
| `src/main/daemon/protocol/daemon-protocol-version.ts` | 協定 v75 與逐版紀錄 |
| `src/main/daemon/protocol/daemon-rpc-contract.ts` | 全部 RPC 型別 |
| `src/main/daemon/protocol/daemon-stream-events.ts` | 串流事件 |
| `src/main/daemon/protocol/terminal-snapshot.ts`、`terminal-modes.ts` | 快照結構 |
| `src/main/daemon/protocol/daemon-hello-protocol.ts` | hello 與 daemon 身分 |
| `src/main/daemon/protocol/daemon-handover-protocol.ts` | 交接 RPC |
| `src/main/daemon/sessions/session.ts` | Session 類別：寫入、resize、attach、快照 |
| `src/main/daemon/sessions/session-output-plane.ts` | 輸出扇出、序號、增量紀錄 |
| `src/main/daemon/sessions/session-emulator-slot.ts` | 常駐、暫停、重建的狀態機 |
| `src/main/daemon/sessions/suspended-emulator-checkpoint.ts:10-11` | 閒置 60 s、結束後 5 s |
| `src/main/daemon/sessions/idle-emulator-suspend-pacer.ts` | 25 ms pacer 與 ±15% 抖動 |
| `src/main/daemon/sessions/session-producer-pause.ts` | 5 s、60 s、2 s 的暫停看門狗 |
| `src/main/daemon/sessions/session-pending-output.ts:4` | 增量紀錄上限 2 MiB |
| `src/main/daemon/sessions/daemon-session-scrollback-window.ts` | daemon 即時 scrollback 1,000 行 |
| `src/main/daemon/emulation/headless-emulator.ts` | `@xterm/headless` 包裝、Unicode11、查詢回覆隔離 |
| `src/main/daemon/emulation/headless-emulator-snapshot.ts` | 用 SerializeAddon 產生快照 |
| `src/main/daemon/terminal-host/terminal-host-session-create.ts:59-82` | attach 時 `detachAllClients()` 再接新的 |
| `src/main/daemon/server/daemon-session-attachments.ts` | 一個 session 對一個 clientId |
| `src/main/daemon/server/daemon-terminal-admission.ts:36-44` | 12 s spawn 排隊視窗 |
| `src/main/daemon/transport/stream/daemon-stream-backpressure.ts:13-21` | 背壓門檻 |
| `src/main/daemon/transport/stream/daemon-stream-keep-tail-drop.ts:11-15` | 背景 session 尾端保留預算 |
| `src/main/daemon/transport/stream/daemon-background-transient-facts.ts` | 背景 session 的事件掃描 |
| `src/main/daemon/providers/adapter/daemon-pty-runtime-state.ts:169-172` | checkpoint 每 5 s |
| `src/main/daemon/history/storage/terminal-history-file-limits.ts` | 落地檔案上限 |
| `src/main/daemon/history/restoration/terminal-history-cold-restore-info.ts` | cold restore |
| `src/main/daemon/launch/daemon-live-handover.ts`、`terminal-host/terminal-host-handover-bundle.ts:187-194` | 交接流程與 `adoptPty` 的唯一正式呼叫點 |
| `src/main/daemon/launch/daemon-launched-child-spawn.ts:229` | `ELECTRON_RUN_AS_NODE` |
| `src/main/daemon/executable-host/macos/macos-daemon-launchd.ts` | macOS launchd 啟動路徑 |
| `src/main/daemon/endpoint/publication/daemon-private-file-modes.ts` | 0700／0600 |
| `src/main/daemon/transport/client/daemon-endpoint-authentication.ts` | token hello |
| `src/main/pty/rust-pty-host/rust-pty-host-client.ts:175-194` | `getReplayBuffer`、`adoptPty` 客戶端 |
| `src/main/pty/rust-pty-host/rust-pty-host.test.ts:391` | `getReplayBuffer` 只在測試中使用 |
| `src/main/runtime/terminal/output/headless-terminal-state.ts:46-56` | main 的第二份模擬器；「5,000 rows (~5.7 MiB/terminal)」 |
| `src/main/runtime/rpc/methods/terminal/terminal-subscribe-binary-snapshot.ts`、`terminal-snapshot-publication.ts:21` | 手機訂閱的快照與預算 |
| `src/main/runtime/terminal/output/mobile-scrollback-limits.ts` | 手機 512 KiB、1,000 行 |
| `src/shared/terminal/replay/terminal-scrollback-policy.ts` | 桌面 scrollback 5,000 行（1,000 到 50,000） |
| `package.json:312-317` | `@xterm/headless` 6.1.0-beta.338、`@xterm/addon-serialize` 0.15.0-beta.334 |
| `docs/readme/fleet-perf-gate.md` | 整體 App 的新舊對比效能閘門 |
| `docs/readme/terminal-perf.md` | 終端機效能基準已退役；50 PTY 打字延遲 104 ms 對 75 ms 預算 |
| `config/performance-audit.md` | 計數型效能契約 |
| `docs/site/content/docs/model/session-restore.mdx` | 使用者文件：哪些情況 agent 會活著、哪些會死 |
| `docs/site/content/docs/cli/reference.mdx:238-270` | `orca terminal read/send` |

### 9.2 Purdex（`/Users/wake/Workspace/wake/purdex`，main@fded08d32）

| 路徑 | 說明 |
|---|---|
| `internal/tmux/executor.go:47-155,286,508-515,602-617,802-817` | Executor 介面、list、new-session、bracketed paste、capture-pane |
| `internal/tmux/send_keys_conditional.go:1-25` | 為什麼要用 `if-shell` 原子送字 |
| `internal/tmux/send_keys_shell.go`、`send_keys_mode.go:14-16,46-62` | shell／mode 條件、send-now |
| `internal/tmux/kill_session_conditional.go` | 條件 kill |
| `internal/tmux/pane_identity.go:39,70` | 世代、`$N`、`%N`、tag |
| `internal/tmux/session_detail.go:47-51`、`noserver.go` | `list-sessions -u`、no server 判定 |
| `internal/tmux/fake_executor.go` | 1330 行的測試替身 |
| `internal/tmuxpane/tmuxpane.go` | `TypeInto`、`SendExitTo`、`-L` label |
| `internal/tmuxenv/tmuxenv.go:108-114` | 移除 `$TMUX`、補 PATH |
| `internal/claudeenv/claudeenv.go:98-106` | 全域 unset CC 身分變數 |
| `internal/locale/locale.go` | UTF-8 locale |
| `internal/terminal/relay.go:44-103,141-146,201-250` | WS 轉 PTY 轉 `tmux attach`、mirror 綁定尺寸、批次 |
| `internal/terminal/batcher.go` | 16 ms／64 KB 批次 |
| `internal/module/session/module.go:193`、`service.go:316-413` | 終端機 WS 路由與 sizing mode |
| `internal/module/session/codec.go:20-54` | session code 等於 `$N` 的可逆編碼 |
| `internal/module/session/hooks.go:17-20`、`watcher.go:361` | 全域 hook 加 `wait-for` |
| `internal/module/session/create.go:57,243-250,400` | 名稱規則、cwd 檢查 |
| `internal/agent/probe/activity.go:12-65,256` | 500 ms capture 輪詢與基線失敗的歷史 |
| `internal/agent/cc/readiness.go:21`、`operator.go:14-155` | CC readiness 與 operator |
| `internal/module/conversation/submit.go:18-20`、`typed_keys.go:10-28` | deck 走 prompt queue；三步送 |
| `internal/module/agent/upload.go:254-266` | 上傳檔案走 paste |
| `internal/module/team/spawn_tmux.go:24,41-116` | team spawn 的 tag、CAS、條件送字 |
| `internal/watch/pane.go:21,168,209` | `pdx-watch` session |
| `internal/peers/address.go:105-190`、`record.go:355` | `tmux:<名>` 位置型地址 |
| `internal/peers/registry.go:34-45` | `pdx msg` 走 CC 的 socket，不經 tmux |
| `internal/store/meta.go:14` | 只存 tmux 拿不到的 metadata |
| `internal/execstat/` | fork 計數 |
| `cmd/pdx/hook.go:318-347` | hook 用 `$TMUX`／`$TMUX_PANE` 認身分 |
| `cmd/pdx/main.go:70-72` | `pdx serve` 以 `syscall.Exec` 原地重啟 |
| `internal/core/info_handler.go:51,276` | `terminal.mirror.v1` capability、`tmux -V` |
| `spa/src/lib/rebuild/revive.ts:1-16`、`reconcile.ts:55`、`engine.ts:12-16` | tmux 重啟判定與以名稱 revive |
| `spa/src/hooks/useTerminalWs.ts:68-78,113-146` | attach 閘門、重連 resize、Shift+Enter |
| `spa/src/hooks/useTerminal.ts:56-63` | SPA xterm 設定（用預設 scrollback） |
| `spa/src/components/SessionPaneContent.tsx:175-178` | 終端元件保持掛載 |
| `electron/local-daemon/index.ts:306-313` | `which tmux` |
| `cmd/pdx/plugin/purdex/skills/pdx-team/SKILL.md:26`、`cmd/pdx/plugin/purdex/skills/pdx-watch/SKILL.md:10` | agent 不可自己 send-keys；守門員住在 tmux |
| `docs/research/2026-03-19-tmux-multi-client-sizing.md` | 多 client 尺寸研究 |
| `docs/research/2026-03-18-terminal-flickering.md` | 閃爍與 DEC 2026 |

### 9.3 本機量測（2026-12-21，唯讀）

| 指令 | 結果 |
|---|---|
| `tmux -V` | tmux 3.6a |
| `tmux list-sessions -F '#{session_name}'` | 30 個 session |
| `tmux list-panes -a -F '#{pane_id} #{pane_width} #{pane_height} #{history_size} #{history_limit} #{history_bytes} #{pane_current_command} #{session_attached}'` | 30 個 pane；`history_limit` 全是 2000；歷史共 49,894 行、59,133,083 bytes；平均 1.97 MB、最大 6.45 MB；13 個 zsh、17 個 Claude Code；尺寸以 147x40 為主 |
| `ps -axo pid,ppid,rss,vsz,%cpu,time,etime,lstart,command`（篩 tmux） | tmux server RSS 8,496 KB，CPU 182:17.56，存活 59-14:47:19；`tmux attach-session` 3,072 KB；`tmux wait-for` 1,024 KB |
| `ps -o pid,ppid,rss,%cpu,time,etime,command -p <pdx serve>` | `pdx serve` RSS 248,992 KB，CPU 295:03.87，存活 59-05:37:43 |

### 9.4 網路來源（2026-12 查詢）

- tmux 官方 wiki：Control Mode — https://github.com/tmux/tmux/wiki/Control-Mode
- `tuios.dev/vt` — https://pkg.go.dev/tuios.dev/vt
- `go.mitchellh.com/libghostty` — https://pkg.go.dev/go.mitchellh.com/libghostty
- libghostty 介紹 — https://mitchellh.com/writing/libghostty-is-coming
- `charmbracelet/x`（實驗性套件集合）— https://github.com/charmbracelet/x
- `unixshells/vt-go`（因上游缺 IRM 而 fork）— https://pkg.go.dev/github.com/unixshells/vt-go
