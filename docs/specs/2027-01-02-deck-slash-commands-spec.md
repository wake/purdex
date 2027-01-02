# Deck／chat 的指令清單，以及模型與強度選項

> 任務 `ddbc3d-42`。行號以 `ca4d7e940` 為準。實測：Claude Code 2.1.358、haiku、2027-01-02。
> 標示：**實測**、**程式**（讀過）、**推測**、**未驗證**（列在 §9）。

使用者定案（2027-01-02）：deck 與 chat 統一接上指令清單；模型做成選項切換。

## 1. 現況與實測

現在開頭是斜線指令的文字一律擋下，回「這需要在終端機輸入」（SPA `send-plan.ts:23`、daemon `submit.go:68`）。

### 1.1 各指令的行為

| 指令 | 終端機送出後 | headless（worker） |
|---|---|---|
| `/context` | 回到輸入列 | 不跑模型 |
| `/compact` | 回到輸入列 | 跑模型；`init` 在壓縮完才到 |
| `/clear` | 回到輸入列 | 不跑模型；session id 會變、累計費用歸零；下一輪接得上 |
| `/mcp` | 沒測 | 不跑模型 |
| `/cost`（`/usage` 的別名） | 停在對話框 | 不跑模型，但 `init` 要 27～37 秒才到 |
| `/status` | 停在對話框 | 不在清單裡 |
| `/model`（不帶參數） | 停在對話框 | 沒測 |
| `/doctor` | 沒送出 | 跑模型、自己用工具，`init` 34.6 秒 |
| 不存在的指令 | 回 Unknown command，不交給模型 | 當一般訊息交給模型 |

Nexen 等第一個 `init` 的時限是 30 秒，Purdex 沒有改。超過就把那一輪當成啟動失敗。

### 1.2 清單從哪裡來

- 只起行程、不送東西：等 20 秒什麼都沒有（實測）。
- 送一個 `initialize` 控制請求：約 1 秒回指令（名稱、說明、參數提示、別名）與模型（代號、顯示名稱、支援的強度）。不跑模型、不留對話紀錄檔（實測）。
- **這會觸發 SessionStart hook**。用 `--settings` 帶 `{"disableAllHooks":true}` 就不會，自訂指令仍在（實測）。
- 同樣的參數，有時回 5 個模型、有時回 15 個（實測，原因未確認）。多出來的 10 個都是帶版本號的，都有 `overflow` 標記。
- 每個指令有 `builtin`：內建的是 true，自訂指令、skill 與外掛的沒有這個值（實測）。
- 帶使用者設定時有 145 個指令。外掛在程式裡註冊的指令（例如 purdex 的 `/team`）不在裡面：關掉 hook 之後它們不會註冊（實測沒有出現，原因是推測）。
- **問清單的行程活著時，`pdx peers` 會多出一列**，行程結束後 2 秒內消失（實測）。不帶使用者設定也一樣：每個 `claude` 行程都會寫 `~/.claude/sessions/<pid>.json`，daemon 掃的就是它。
- 終端機的選單比這份清單多（`/status`、`/resume`、`/permissions` 只有終端機有）。多出來的都不是這裡要放行的。

## 2. 指令清單的來源

daemon 新增一個端點，App 不自己推算：

```
GET /api/slash-commands?session=<code>       終端機 session
GET /api/slash-commands?execution=<id>       worker

200 { "commands": [{ "name": "compact", "aliases": [], "hint": "…", "description": "…" }],
      "models":   [{ "value": "opus", "name": "…", "efforts": ["low", …] }] }
503 commands_unavailable
404 execution_not_found      沒有這個執行體、被拒絕、或 profile 不認得
409 not_claude／503 owner_lookup_failed   session 裡沒有 Claude、或查不到（沿用送出路由的）
```

- **`commands` 只含這個對話放行的指令**（§3）。App 不需要第二份規則。
- 工作目錄與 profile 由 daemon 從 session 或執行體查出，不收呼叫端給的路徑。
- 做法：在那個工作目錄起 `claude -p`（stream-json 進出）、帶 `--strict-mcp-config`（不啟動 MCP 伺服器）與 `disableAllHooks`，送 `initialize`，收到回應就關掉。用 `execstat.Command` 起在自己的行程群組，結束時先對群組送訊號再回收，時限 10 秒，同時最多 1 個。
- `--setting-sources`：終端機 session 與 handoff 類 worker 用 `user,project,local`；其他 worker 用空字串；`confined` 帶 `--disable-slash-commands`，不問，直接回空的 `commands`。
- 以（工作目錄, setting sources）快取 10 分鐘。同時來的相同請求共用一次的結果，包括失敗；之後再來的重新問。一個呼叫者離開不影響其他人。從等待到問完最多 15 秒。停止 daemon 時取消。
- 回應裡的 `account` 等其他欄位不轉出、不寫 log。只解析要用的欄位。
- 第一輪之前就問得到，所以不讀、也不快取 `system/init`。

**問清單的行程不能變成一個 session**：不出現在 peers、側欄、對話索引、agent 狀態，不配名，不發通知。

- 問清單的行程用一組固定的參數起。`internal/peers/registry.go:311` 的 `ReadRegistryDiag` 本來就會讀每個行程的參數來認出 proxy，同樣的地方認出這一組就略過。peers、配名、來源判斷都從這裡讀，只改一處。
- 不記 pid：起行程到記下之間、結束到移除之間都有空窗，pid 也會重用。認行程本身就沒有這些問題。
- 不用 `entrypoint` 判斷：它是 `sdk-cli`，真的 worker 也是。
- hook 已關，所以不會有 agent 狀態與通知。實測沒有留下對話紀錄檔，所以不進對話索引。
- 做不到的：Claude Code 自己的 session 清單在那約 1 秒內仍看得到它；主機資源取樣為了不多花成本而不讀行程參數，剛好在那時取樣就會把它算成一個 session。

拿不到清單時（舊 daemon、逾時、任何錯誤碼）：App 和現在一樣，斜線一律擋。

## 3. 放行規則

| | 終端機 | worker |
|---|---|---|
| 內建指令 | `/clear`、`/context`、`/compact` | `/context`、`/mcp` |
| 自訂指令與 skill（`builtin` 不是 true） | 放行，`/team`、`/lead`、`/relay` 除外 | 同左（只有 handoff 類 profile 有） |
| 其他 | 擋，用現有的提示 | 同左 |

- 內建指令用允許清單：CLI 新增的指令在量過之前不放行。
- 不存在的指令也擋。headless 會把它當訊息交給模型，打錯字就花一輪。
- worker 先不放行 `/compact`、`/cost`、`/usage`（`init` 可能超過時限）、`/doctor`（跑模型又慢）。Nexen 改了握手判斷之後再開 `/compact`（附錄 A）。
- worker 先不放行 `/clear`。換了 session id 之後：App 會丟掉舊對話裡還沒送出的訊息（`send-queue.ts` 的 `retire`），緊接著送的下一句會無聲消失；從終端機交出去的 worker 也會接不回去（`owners.go:49` 的 `executionOwns`）。
- **`/team`、`/lead`、`/relay`（含帶參數）一律擋下，只能在終端機打。** 它們一送出就以「人打的」立即生效，而 `typed_submit` 這條路由 agent 也打得到。由 daemon 用固定名單擋，先於清單判斷，不分大小寫，`外掛名:指令名` 的寫法也算，比對前去掉開頭的空白與零寬字元。另有測試比對外掛 `register.js` 註冊的指令名，新增一個而沒有決定要不要擋就會紅。
- 已知限制：使用者自己寫的 skill 若標明「只能由人啟動」，這條路由同樣分不出是人還是 agent。`initialize` 的回應裡沒有這個標記。
- `/model`、`/effort` 不從輸入框放行，走 §5 的選項。
- `!` 開頭照舊擋。路徑（`/private/tmp/x`）照舊當訊息送。
- 開頭有空白再接指令的，也當成指令判斷（CLI 會不會忽略開頭的空白沒有量過，所以從嚴）。
- **別名只用來搜尋**，填入與放行都只認正式名稱。對話紀錄寫的是哪一個名稱沒有量過，只用正式名稱就不會對不上。
- 終端機的指令只在 idle 時送，按 Enter 前再查一次。執行中送出指令的行為沒有量過。App 在按下送出時就先看狀態，不是 idle 就留著草稿並提示；之後才變成執行中的，訊息留在泡泡裡，可以再送一次。
- 終端機的指令只在外掛接手這個 session 時送。沒有外掛就看不到輸入框裡有沒有別的字，指令會接在那些字後面變成一般訊息。

**誰把關**：終端機由 daemon 把關，`typed_submit.go` 用同一份放行結果再查一次；**daemon 拿不到清單時也一律擋**。worker 的送出直通 Nexen，只有 App 這一層，和現在相同。「是不是斜線指令」的判斷兩邊各有一份，改成共讀 `testdata/slash/cases.json`（先例：`testdata/textwidth/cases.json`）。

**送出後的階段**：對話紀錄裡的指令列來源是 `slash`，現在的比對只收 `user` 與 `queued`（`copy_turns.go` 的 `UserItems`），要加上它，App 那邊的比對也是。`/clear` 不特別處理：成功時 pane 換到新的對話，舊佇列跟著退場；沒成功就照現有的規則顯示沒有確認。

`/clear` 送出到換對話之間，再按送出會留著草稿並提示，避免那一句跟著舊對話被丟掉。`/clear` 失敗、沒有確認、或過了 10 秒就恢復。

## 4. 輸入框

- 游標在開頭的指令名裡時，在輸入框上方列出符合的指令。再打就篩，名稱與別名都比對，開頭相符的排前面。
- 焦點留在輸入框，用 `QuickOpenDialog` 的 combobox／listbox 做法，不用 `Menu`（它會把焦點移走）。
- 上、下移動；Enter 或 Tab 填入 `/名稱 `，不送出；Esc 只關清單，不清草稿。清單關著時按鍵照舊。IME 組字中不處理。
- 已打出完整的指令名時清單關閉，Enter 直接送出。
- 每列是名稱、參數提示、說明，不加標題與圖例。沒有符合的就不顯示清單。
- deck、chat、worker 共用 `SessionInput`，改一處。`QuickReplies` 也經過同一個判斷。

## 5. 模型與強度選項

底部那一列已經顯示 `[Opus 5.5 · xhigh]`（`StatusRow.tsx`）。把這一段改成按鈕，點了開選單（沿用 `Menu`）：上半是模型，下半是那個模型支援的強度，目前的打勾。不能換的時候維持純文字。

- 選項來自 §2 的 `models`，不寫死。只列別名（opus、fable、sonnet、haiku），不列有 `overflow` 標記的（帶版本號、時有時無）與 `default`（Nexen 不提供清掉設定）。
- 目前值不在選項裡時照樣顯示在按鈕上，選單裡沒有打勾的項目。

### 5.1 worker

- `capabilities.model_effort.update` 存在才變成按鈕，呼叫 Nexen 的新路由（附錄 A），要先有 lease。
- 執行中也可以換，下一輪生效。顯示的值改讀執行體的 `model`／`effort`；沒有就用現在的來源。
- 換過之後、下一輪啟動之前，送出的訊息不插話（插話會用舊模型）。

Purdex 要跟著改的三處：

| 位置 | 改什麼 |
|---|---|
| `internal/module/nex/session_flags.go:83` `readingOf` | 現在先讀交接時抄下的 `purdex.model`／`purdex.effort`。改成先讀執行體現值，再讀 labels，再讀 statusline。呼叫者：`takeback.go:289`、`take_to_terminal.go:285`、`worker_rebuild.go:180`；`handoff.go:315` 沒有執行體，不變 |
| `caller_gateway.go:38` | 未列出的路由已經回 403。不改程式，加一個測試釘住新路由也是 403 |
| `projector_bus.go:50` `triggerKinds`、`execution-list-effects.ts:42` `SITE_STREAM_KINDS` | 都加上 `execution.model_effort_changed` |

### 5.2 終端機 session

維持純文字，做不做由 §8 決定。官方文件的說法（沒有在跑著的版本上驗過）：

- `/model <名稱>`、在選單按 Enter：寫進使用者層設定檔，成為新 session 的預設。專案層有設定也擋不住它寫。
- `/model` 開選單後，在那一列按 `s`：只套用到這個 session，不寫設定檔。
- `/effort` 的滑桿同樣有 `s`（2.1.257 起）。`/effort <等級>` 會存成預設，`max` 例外。

實測過的只有：`/model` 不帶參數會開選單，Esc 可以關掉。

## 6. worker 執行中送出改走插話

- `capabilities.send.steer` 含這個 worker 的 profile：執行中送出帶 `mode: "steer"`。其他情況不帶，照舊排隊。
- `capabilities.send.steer_now` 含這個 profile：按 Ctrl+Enter（和終端機的「立即送出」同一組鍵）把輸入框裡的這一則帶 `mode: "steer_now"` 送出，空的不動作。不沿用 adapter 的 `sendNow`：那個不帶文字，意思是催送終端機裡已排隊的訊息；Nexen 也沒有把已排隊的訊息改成插話的介面。
- 斜線指令不插話（Nexen 也不會，`steer.go:47`），照舊排隊。
- 要不要插話在拿到 lease 之後、送出請求之前才決定，看那一刻的狀態與 `effective_profile`。
- 沒插進去的由 Nexen 留在佇列，App 依回應的 `delivery`、`steer_outcome` 更新那一則，不自己重送。
- **每一則都帶 `client_msg_id`**（Nexen 已支援，App 現在沒帶）。回應遺失後再送一次用同一個 id，Nexen 不會收兩次。App 放棄等待時也取消請求，不讓它晚一點才送出去。這一項修的是現在就有的風險。
- SPA 的 `SITE_STREAM_KINDS` 不加 `execution.message_steered`：列表不顯示它。

## 7. 分期

| PR | 內容 | 要部署 | 新 App 配舊 daemon | 舊 App 配新 daemon |
|---|---|---|---|---|
| 1a | daemon：問清單、快取、放行規則、端點、共用 fixture | daemon | — | 沒有人用這個端點 |
| 1b | daemon：`typed_submit` 放行 | daemon | — | 斜線仍由 App 擋，和現在相同 |
| 2 | SPA：輸入框清單、依清單放行（終端機與 worker） | App | 404，斜線一律擋 | 同上 |
| 3a | SPA：worker 訊息帶 `client_msg_id`，逾時就取消 | App | 引擎已支援 | 照舊 |
| 3b | SPA：worker 執行中插話 | App | 看 capabilities，沒有就照舊 | 照舊 |
| 4 | 升 Nexen pin、三處跟改、worker 的模型與強度選項 | daemon＋App | 沒有能力旗標，維持純文字 | 照舊顯示 |
| 5 | 終端機的模型與強度選項。先不排，等 §8 | 屆時定 | | |

外掛與 wwd 都不用換。3a、3b 不依賴 1、2；使用者可以只拿掉 3b。PR 4 等 Nexen 出版。每張 ≤ 800 行或 ≤ 20 檔。

### 測試

- daemon：假的 `claude` 執行檔驗 argv（一定帶 `disableAllHooks` 與 `--strict-mcp-config`）、逾時、快取與合併、`account` 不出現在回應與 log；放行表每一格；`/team`、`/lead`、`/relay` 的各種寫法都擋；拿不到清單時擋；用那組參數起的行程不出現在 `ReadRegistryDiag` 的結果，參數只差一項的行程照常出現；指令在非 idle 時被擋。
- SPA：清單的開關、篩選、鍵盤、IME、Esc 不清草稿；拿不到清單時斜線照擋；模型選單只列別名；插話的三種能力組合。
- 切分頁：用真的 `TabContent` 切走再切回，草稿還在、清單重新依草稿判斷。清單的反白是暫時狀態，不保存。

### PR 1 部署後由 lead 驗（假執行檔驗不到）

問一次清單，在行程活著時與結束後各看一次：`pdx peers --all` 沒有多一列、側欄與對話索引沒有新項目、沒有新配的名字、沒有通知。並確認 daemon 的環境問得到清單。

### iOS 要跟上的契約

這張不改 iOS。它可以直接用 §2 的端點與 §5.1 的能力旗標；沒接之前照舊擋斜線，daemon 的行為相容。

## 8. 要使用者決定的

**終端機 session 要不要能從 deck 換模型？**

| 選項 | 效果 | 代價 |
|---|---|---|
| **A. 先只開 worker（建議）** | 終端機維持只顯示 | 要換還是得到終端機 |
| B. daemon 開選單、移到那一列、按 `s` | 只改這個 session | 要讀畫面找列，CLI 改版就可能對不上；按錯會改到全域預設。要先實測，實測本身有同樣的風險 |
| C. 直接送 `/model <名稱>` | 和在終端機打一樣 | 以後每個新 session 的預設都跟著變，不容易發現 |

不影響 PR 1～4。使用者決定前不實測，PR 5 不排。

### 我定的

- 清單用獨立端點加 `initialize`，不讀 `system/init`。
- 內建指令用允許清單；不存在的指令擋下。
- 不放行的指令不列出來，打了就顯示現有的提示，不新增文案。
- 填入後不自動送出。
- 模型只列別名。
- 做 worker 執行中插話（§6、PR 3b）。這一期使用者可以拿掉，不影響其他 PR。

## 9. 未驗證

| 事項 | 影響 | 何時驗 |
|---|---|---|
| 帶 `user` 設定來源加 `disableAllHooks` 時，其他外掛會不會跑自己的程式。只確認了 purdex 的指令沒有註冊、沒有留下 peers 列 | 外掛可能有我們看不到的副作用；有人回報就改用 `project,local` | 不另外驗 |
| 模型清單會隨時間變。原因未確認 | 只列沒有 `overflow` 的，兩種回應下都是同樣的別名 | 不另外驗 |
| daemon 的環境起 `claude` 時 `initialize` 能不能用（登入、PATH） | 不能就回 503，App 照舊 | PR 1 部署後 |
| worker 的 `/context`、`/mcp` 輸出在 deck 顯示得出來 | 顯示不出來就從 daemon 的允許清單拿掉，要再出一版 daemon | 1a 部署後、PR 2 合併前 |
| 長對話的 `/compact` 會不會超過 30 秒 | 已先不放行 | 等 Nexen 改 |

## 附錄 A：給 Nexen 的契約與需求

1. **改模型與強度**：採用 Nexen 分支 `feat/model-effort-update` 的規格，Purdex 沒有額外要求。用到的部分：`POST /v1/executions/{id}/model-effort`（要 lease；`model`、`effort` 至少給一個；驗證比照建立時）；`capabilities.model_effort.update`；執行體的頂層 `model`、`effort`（下一輪會要求的值）；事件 `execution.model_effort_changed`；`execution.running` 的 `reported_model`。
2. **握手時限**：第一則訊息是 `/compact` 時，第一個 `init` 在壓縮完才到。但 0.6 秒就有 `system/status`。希望收到 CLI 的任何 frame 就不再以握手時限中止，改由一般的停滯判斷處理。`/cost` 在 `init` 之前沒有任何 frame，這個做法幫不到它，Purdex 不要求處理。
3. `/clear` 這一版不放行給 worker，先前想請 Nexen 加的測試不需要了。
