# agent 狀態補兩類：自己按停、缺證據（規格）

2026-12-30，lucia。任務 af0aa1-15（orca 線 h，研究文件 27 的 B1，P1～P3）。狀態：layla 已看過並定案（§7），可以寫計畫。

## 1. 要解決什麼

狀態燈只有 running／waiting／idle／error。idle 同時代表「做完了」「使用者自己按停」「其實不知道」；running 也可能是 agent 早就停了，只是沒人通知 daemon。這份規格補上：

- **自己按停**：灰色停止方塊；不通知，也不把未讀染紅。
- **失敗原因**：error 的菱形加一句 tooltip。
- **缺證據**：running 超過 30 分鐘沒有任何更新，畫琥珀色空心虛線圓。

不做：OSC 7501、登入失效的燈、iOS 新符號、worker（exec）分頁的停止方塊（worker 的中斷可能是 lead 或別的 agent 下的，不等於使用者自己按停）。

## 2. 實測：按 Esc 時實際送出什麼

Claude Code 2.1.358、haiku、隔離環境，2026-12-30。

| 按 Esc 的時機 | hook | mod 的 `turn.complete` | 次數 |
|---|---|---|---|
| 模型輸出中 | 沒有；75 秒內也沒有 `idle_prompt` | `aborted`、`isAborted: true` | 2 |
| 工具執行中（Bash 前景） | 沒有，也沒有 `PostToolUseFailure` | `aborted`、`isAborted: true` | 2 |
| 權限詢問中 | 沒有 `Stop`；60 秒後有 `idle_prompt`（量過 1 次） | **`answer`、`isAborted: false`** | 4 |
| `AskUserQuestion` 視窗 | 沒有 `Stop`（只等 5 秒） | **`answer`、`isAborted: false`** | 1 |

對照組：正常結束、工具自己失敗後結束，都有 `Stop`，比 `turn.complete` 早約 0.1 秒。

由此得到三件事：

1. `is_interrupt` 在這版的 Bash 前景工具上沒有觸發。保留這個來源（舊版或別的工具可能還會送），但不能靠它。
2. 現有的 `aborted` 漏掉「詢問中按 Esc」。只用它的話，在權限視窗按 Esc 仍會把未讀染紅，違反定案 1。§3.2 補這一塊。
3. 沒裝 mod 的 Claude 在輸出中或工具執行中按 Esc，daemon 收不到任何事件，燈會一直停在 running。P3 會把它標成缺證據。

沒有測的：子 agent 的權限詢問中按 Esc、背景工具、Codex 與 OpenCode 的實機中斷（OpenCode 只讀了原始碼，見 §3.5）。

## 3. P1：daemon 帶出這一輪怎麼結束

### 3.1 欄位

`NormalizedEvent` 加兩個 omitempty 欄位。`status` 的值與 `Epoch`／`Seq` 的規則都不變，舊 App 忽略新欄位。

| 欄位 | 值 | 何時出現 |
|---|---|---|
| `outcome` | `"interrupted"` | 只配 `status: idle` |
| | `"failed"` | 只配 `status: error`，而且有 `StopFailure` 為證 |
| `failure` | `{kind, message}` | 只配 `outcome: failed`。`kind` 是 `StopFailure.error` 原值；`message` 是 `error_details`，截到 200 字元 |

沒有 `outcome` 就是「不知道」。有 `Stop` 也不寫成「成功」（定案 3）。

### 3.2 來源

| 來源 | 結論 |
|---|---|
| mod 主回合 `turn.complete` 帶 `aborted: true` | interrupted |
| mod：主回合裡有工具被使用者拒絕，而且之後到 `turn.complete` 都沒有 `Stop` | interrupted（新判斷，layla 同意） |
| Claude hook `PostToolUseFailure` 帶 `is_interrupt` | interrupted |
| Codex hook `PdxInterrupt` | interrupted（brief 沒列，是既有事件） |
| OpenCode 的 `StopFailure`，`error` 是 `MessageAbortedError` | interrupted，狀態改成 idle（§3.5） |
| 其他沒有 `agent_id` 的 `StopFailure`（三種 agent） | failed＋failure |
| 心跳修掉的結束、行程死掉的 error | 不寫 |

新判斷放在 mod：符合時送 `aborted: true`，另帶 `inferred: true`，讓 daemon 分得出這是推斷。兩個條件都要成立：使用者拒絕並附上意見時，回合會繼續並以 `Stop` 收尾，不能算按停。認拒絕用工具結果的開頭文字「The user doesn't want to proceed with this tool use」；這句文字集中寫在一個地方並附測試；Claude Code 改了這句就退回「不知道」，不會誤報。

`Stop` 晚到的防護：如果推斷出的 `aborted: true` 已經送出，下一輪開始前才收到 `Stop`，mod 就對同一個回合補送一則 `turn.complete`，帶 `aborted: false` 與 `retracted: true`，daemon 收到後撤掉 interrupted。撤回不結束任何回合，指名的回合對不上就忽略。要有明確的 `retracted` 是因為 Purdex 自己中斷的回合，引擎可能再補一則普通的 `turn.complete`，那則不能撤掉中斷。只撤推斷出來的；引擎自己回報 `isAborted: true` 的不撤。

`inferred` 不寫對話模組用的 `AbortedAt`：對話把回合標成中斷後收不回來；而權限詢問與 `AskUserQuestion` 視窗的 Esc，實測每次對話紀錄裡都有中斷標記（權限詢問 4 次、詢問視窗 1 次），不需要 `AbortedAt` 補。其他 `aborted` 照舊寫入。已經結束的回合應該不受影響（依 `ccnorm/turns.go` 的註解），P1 要用測試釘住。

### 3.3 存放與清除

- mod 來源：放在 `lights.StreamState` 的新欄位。主回合的 `turn.complete` 設定；`turn.start`、換對話、心跳回報有回合在跑時清除。不直接用 `AbortedAt`：漏掉一則 `turn.start` 時它會留著，下一輪正常結束會被誤標。
- hook 來源：依 frame id 放記憶體，做法照 `hookbackground.go`，用事件進 handler 時取的序號擋掉驗證較慢的舊事件（送達 daemon 時就已顛倒的擋不住）。失敗原因如果比 mod 看到的最近一次 `turn.start` 還早，就不附。running、waiting、`Stop`、`SessionStart` 清除（OpenCode 的 `Stop` 例外，見 §3.5），frame 刪除時一起刪；`idle_prompt` 通知不清。
- 沒有 tmux 的 session 沒有 frame 可掛，不帶新欄位，維持現狀。
- 代價：daemon 重啟後回到「不知道」。不加 DB 欄位，因為重啟後少一個方塊可以接受，不值得做遷移。

### 3.4 同一次中斷只報一次

結論在投影時才附上，而且只有最後的狀態對得上才附（interrupted 配 idle、failed 配 error）。

- mod 活著時，狀態與 interrupted 都由 mod 決定；hook 先到也不會送出「running＋interrupted」。
- failed 的原因只有 hook 有，所以 mod 活著時仍取 hook 記下的 `failure`。
- `lightsDigest` 加入 `outcome` 與 `failure`，只有結論改變時也會重送，相同則不重送。

### 3.5 OpenCode 的中斷

依 OpenCode v1.18.29（本機安裝的版本）的原始碼：使用者中斷時 `session/processor.ts` 的 `halt` 發出 `session.error`，錯誤名稱是 `MessageAbortedError`。我們的 plugin 把它一律送成 `StopFailure`，所以現在會亮紅燈並通知。

- 改法在 `internal/agent/opencode/status.go`：這個名稱對成 idle，帶 `notification_silent`。事件名仍是 `StopFailure`，不靜音的話桌面與手機會照樣通知。
- 中斷後 OpenCode 會發兩次 idle（`halt` 一次、`run-state.ts` 的 `onIdle` 一次），plugin 只擋第一次，第二次會變成 `Stop`。所以 OpenCode 的 `Stop` 不清掉 interrupted，等下一輪 running 才清。
- 以上來自讀原始碼，沒有實機跑過。P1 的測試用這個事件順序當輸入。

## 4. P2：SPA

| 項目 | 規則 |
|---|---|
| 未讀 | `status: idle` 且 `outcome: interrupted` 不標未讀；原本已有的未讀不動。`Stop` 晚到而撤回時也不補標：daemon 重啟後的重送長得一樣，補標會把按停過的分頁染紅 |
| 桌面通知 | 不用改：Claude 與 Codex 的中斷不送會跳通知的事件，OpenCode 的在 daemon 端標成靜音。加測試釘住 |
| 停止方塊 | 位置、大小、顏色與 idle 的圓點相同，只把圓改成方；tooltip「已中斷」（中斷也可能是 Purdex 送出的，不一定是使用者按的） |
| 失敗 tooltip | 已知的 `kind` 用翻譯好的一句話，後面接 `message`；不認得的只顯示 `message`；都沒有就不加 tooltip |
| 排序 | interrupted 與 idle 同級；工作區圖示照舊不顯示 idle |

分頁列、行內分頁圖示、新分頁的 session 清單、團隊席位燈共用同一套判斷。一個分頁有多個 pane 時，符號取代表 pane 的。

## 5. P3：缺證據

### 5.1 判定（daemon）

四個條件都成立才算：

1. 有效狀態是 running。
2. 行程還在，也就是通過 `sweepOnce` 現有的存活檢查。
3. 沒有活著的 mod 串流。
4. 距離最後一次更新超過 30 分鐘。

「最後一次更新」取下列最晚的一個，全部是 daemon 自己收到的時間：frame 的 `LastSeenAt`、最後一則 hook（包含不改狀態的 `PreToolUse`，另記在記憶體）、mod 串流的最後事件。

daemon 啟動後，從第一次判定起算的 2 分鐘內不標記，等 mod 的心跳回來，免得一重啟就閃一批虛線圓。

**只加標記**：不改 `status`、不清 frame、不送訊號。`sweepOnce` 決定清掉誰的條件一個字都不動，標記在它算完存活者之後才做。

### 5.2 欄位與顯示

- 加 omitempty 欄位 `stale_ms`：送出當下已經多久沒有更新。SPA 顯示時加上「收到這則之後過了多久」，不拿兩台主機的時鐘相減。
- digest 只放「是否缺證據」，不放毫秒數，否則會一直重送。
- 有新事件進來，下一則就不帶 `stale_ms`，燈回到 running。
- 符號：琥珀色空心虛線圓；tooltip「42 分鐘沒有更新」。同一盞燈有未讀時，照既有的未讀規則染紅，形狀不變。
- 排序：error > waiting > running > 缺證據 > idle＝自己按停。daemon 選代表 pane 與 SPA 的分頁、工作區聚合都照這個順序。
- 變成缺證據不通知，也不標未讀。

## 6. 分期與限制

| 期 | 主要改動 | 測試重點 |
|---|---|---|
| P1 | mod 的拒絕判斷、`lights/state.go`、hook 結論的新檔、投影與 digest | §2 每一列各一條；拒絕並附意見後正常結束不算；`Stop` 晚到會撤掉 interrupted；遲到事件；同一次中斷兩個來源只送一則；子 agent 的失敗不算；OpenCode 中斷後再來 `Stop` 仍是 interrupted |
| P2 | store、`TabStatusIndicator`、`TeamSeatLight`、傳遞路徑、語系 | 按停不標未讀；沒有新欄位時畫面與現在相同；多 pane 聚合 |
| P3 | sweep 後的標記、代表 pane 排序、SPA 虛線圓 | 門檻前後；mod 活著不判；mod 斷線不立刻判；重啟寬限；waiting 不判；清除條件不變 |

每期一張 PR，≤ 800 行、≤ 20 檔。`events.js`、`handler.go`、`frame_ops.go`、`module.go` 已頂到架構守門的行數上限，淨增加必須是 0，新邏輯放新檔。P2、P3 的 PR 附前後截圖。

版本混用：舊 mod 配新 daemon，詢問中按 Esc 維持現狀；新 mod 配舊 daemon，舊 daemon 本來就認得 `aborted`。

## 7. 定案與沒有確認的

**layla 已定（2026-12-30）**

1. waiting 不算缺證據，只算 running。waiting 本來就在等人，不能把需要使用者的往後排。
2. 「無法確認」先不產生。實測後仍沒有可靠來源：最接近的是心跳修掉的結束，但那可能是正常結束，也可能是 Esc。
3. 失敗提示只顯示 `StopFailure` 的 `error` 與 `error_details`，不接 `internal/quota`，不放重置時間。
4. 欄位、記憶體存放、只加標記的做法照本文；Codex 的 `PdxInterrupt` 納入。
5. 可以在 mod 加 §3.2 的新判斷（「只用已有的來源」是 brief 的寫法，不是使用者的限制），條件是兩個條件都成立、文字集中一處、`Stop` 晚到要能撤掉。

**沒有確認的**：手機的未讀。daemon 不會為 Esc 推播，但它只同步「已讀」，沒有替手機決定未讀。iOS App 若自己依 running → idle 標未讀（原始碼在 air26，我沒有看），要等它認得 `outcome` 才會停。iOS 的處理另案，由 layla 排。

## 8. 用語（使用者 2026-12-30 指定）

狀態種類、形狀、顏色與判定不變，只統一名稱。前面各節的舊說法不改；畫面上的文字以這張表為準。

| 判定 | 舊的說法 | 正式名稱 | 英文 |
|---|---|---|---|
| `running` | 執行中／工作中 | **執行中** | Running |
| `running` 且有 `stale_ms` | 缺證據、N 分鐘沒有更新 | **連線逾時** | Connection timed out |
| `waiting` | 等你回答／等待回應 | **等使用者回答** | Waiting for the user |
| `idle` 且未讀 | 做完了 | **執行完成** | Finished |
| `idle` 且 `outcome: interrupted` | 自己按停／已中斷 | **使用者終止** | Stopped by the user |
| `error` | 失敗／發生錯誤／額度用完 | **錯誤停止** | Stopped on error |

- 連線逾時後面接「：N 分鐘沒有更新」；錯誤停止有原因時接「：額度用完」，沒有就只寫名稱。§4 的「都沒有就不加 tooltip」因此不再適用。
- 工作區按鈕是多個分頁合起來的一盞燈，只寫名稱，不接分鐘與原因；收合團隊的成員燈寫「席位名稱：狀態」。
- 聊天標頭與對話裡的狀態列只換字，不增加判定：標頭的閒置、已結束、狀態未知照舊。主機頁 session 表（`hosts.agent_status.*`）也只換字：等待中 → 等使用者回答、錯誤 → 錯誤停止。
- 對話裡整輪結束的收尾列用同一套名稱：完成寫「執行完成」（`deck.done`），中斷寫「使用者終止」（`deck.system.interrupted`）；失敗的輪沒有收尾列。
- 使用者終止優先於執行完成；`idle` 而且已讀的燈沒有文字。
- 等核准的燈寫「等使用者回答：等待核准」：正式名稱開頭，後面接既有的字串。
- 工具步驟的狀態（`deck.status.*`）不是 agent 狀態，不套用。
