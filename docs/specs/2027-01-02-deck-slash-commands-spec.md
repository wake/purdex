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
- 同樣的參數，一次回 5 個模型、之後都回 15 個，清單會隨時間變（實測，原因未確認）。
- 終端機的選單比這份清單多（`/status`、`/resume`、`/permissions` 只有終端機有）。多出來的都不是這裡要放行的。

## 2. 指令清單的來源

daemon 新增一個端點，App 不自己推算：

```
GET /api/slash-commands?session=<code>       終端機 session
GET /api/slash-commands?execution=<id>       worker

200 { "commands": [{ "name": "compact", "aliases": [], "hint": "…", "description": "…" }],
      "models":   [{ "value": "opus", "name": "…", "efforts": ["low", …] }] }
503 commands_unavailable
```

- **`commands` 只含這個對話放行的指令**（§3）。App 不需要第二份規則。
- 工作目錄與 profile 由 daemon 從 session 或執行體查出，不收呼叫端給的路徑。
- 做法：在那個工作目錄起 `claude -p`（stream-json 進出）、帶 `--strict-mcp-config`（不啟動 MCP 伺服器）與 `disableAllHooks`，送 `initialize`，收到回應就關掉。用 `execstat.CommandContext`，時限 10 秒，同時最多 1 個。
- `--setting-sources`：終端機 session 與 handoff 類 worker 用 `user,project,local`；其他 worker 用空字串；`confined` 帶 `--disable-slash-commands`，不問，直接回空的 `commands`。
- 以（工作目錄, setting sources）快取 10 分鐘，同時來的請求共用一次。失敗不快取。
- 回應裡的 `account` 等其他欄位不轉出、不寫 log。只解析要用的欄位。
- 第一輪之前就問得到，所以不讀、也不快取 `system/init`。

拿不到清單時（舊 daemon、逾時、503）：App 和現在一樣，斜線一律擋。

## 3. 放行規則

| | 終端機 | worker |
|---|---|---|
| 內建指令 | `/clear`、`/context`、`/compact` | `/context`、`/mcp`、`/clear`（從終端機交出去的 worker 除外） |
| 自訂指令與 skill | 放行 | 放行（只有 handoff 類 profile 有） |
| 其他 | 擋，用現有的提示 | 同左 |

- 內建指令用允許清單：CLI 新增的指令在量過之前不放行。
- 不存在的指令也擋。headless 會把它當訊息交給模型，打錯字就花一輪。
- worker 先不放行 `/compact`、`/cost`、`/usage`（`init` 可能超過時限）、`/doctor`（跑模型又慢）。Nexen 改了握手判斷之後再開 `/compact`（附錄 A）。
- 交出去的 worker 不放行 `/clear`：換了 session id 之後，這個執行體就不再是原對話的 worker（`owners.go:49` 的 `executionOwns`），接回終端機會對不上。
- `/model`、`/effort` 不從輸入框放行，走 §5 的選項。
- `!` 開頭照舊擋。路徑（`/private/tmp/x`）照舊當訊息送。
- 終端機的指令只在 idle 時送。執行中送出指令的行為沒有量過，擋下並保留草稿。

**誰把關**：終端機由 daemon 把關，`typed_submit.go` 用同一份放行結果再查一次。worker 的送出直通 Nexen，只有 App 這一層，和現在相同。「是不是斜線指令」的判斷兩邊各有一份，改成共讀 `testdata/slash/cases.json`（先例：`testdata/textwidth/cases.json`）。

**送出後的階段**：指令列在對話紀錄裡會還原成原本打的字（`ccnorm/user.go` 的 `slashText`），照現有方式比對。`/clear` 之後是新的對話，比對不到，所以 `/clear` 在按下 Enter 後就算完成，不標「結果不明」。

## 4. 輸入框

- 游標在開頭的指令名裡時，在輸入框上方列出符合的指令。再打就篩，名稱與別名都比對，開頭相符的排前面。
- 焦點留在輸入框，用 `QuickOpenDialog` 的 combobox／listbox 做法，不用 `Menu`（它會把焦點移走）。
- 上、下移動；Enter 或 Tab 填入 `/名稱 `，不送出；Esc 只關清單，不清草稿。清單關著時按鍵照舊。IME 組字中不處理。
- 已打出完整的指令名時清單關閉，Enter 直接送出。
- 每列是名稱、參數提示、說明，不加標題與圖例。沒有符合的就不顯示清單。
- deck、chat、worker 共用 `SessionInput`，改一處。`QuickReplies` 也經過同一個判斷。

## 5. 模型與強度選項

底部那一列已經顯示 `[Opus 5.5 · xhigh]`（`StatusRow.tsx`）。把這一段改成按鈕，點了開選單（沿用 `Menu`）：上半是模型，下半是那個模型支援的強度，目前的打勾。不能換的時候維持純文字。

- 選項來自 §2 的 `models`，不寫死。只列別名（opus、fable、sonnet、haiku），不列帶版本號的與 `default`（Nexen 不提供清掉設定）。實測帶版本號的項目時有時無，而別名每次都在。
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

`/model <名稱>` 會連帶改寫使用者的全域預設模型（先前的紀錄；這次沒有重測，因為會動到設定檔）。做不做由 §8 決定；決定之前維持純文字。

## 6. worker 執行中送出改走插話

- `capabilities.send.steer` 含這個 worker 的 profile：執行中送出帶 `mode: "steer"`。其他情況不帶，照舊排隊。
- `capabilities.send.steer_now` 含這個 profile：按 Ctrl+Enter（和終端機的「立即送出」同一組鍵）把輸入框裡的這一則帶 `mode: "steer_now"` 送出，空的不動作。不沿用 adapter 的 `sendNow`：那個不帶文字，意思是催送終端機裡已排隊的訊息；Nexen 也沒有把已排隊的訊息改成插話的介面。
- 斜線指令不插話（Nexen 也不會，`steer.go:47`），照舊排隊。
- 沒插進去的由 Nexen 留在佇列，App 依回應的 `delivery` 顯示，不自己重送。
- SPA 的 `SITE_STREAM_KINDS` 不加 `execution.message_steered`：列表不顯示它。

## 7. 分期

| PR | 內容 | 要部署 | 新 App 配舊 daemon | 舊 App 配新 daemon |
|---|---|---|---|---|
| 1 | daemon：端點、放行規則、`typed_submit` 放行、共用 fixture | daemon | — | 斜線仍由 App 擋，和現在相同 |
| 2 | SPA：輸入框清單、依清單放行（終端機與 worker） | App | 404，斜線一律擋 | 同上 |
| 3 | SPA：worker 執行中插話 | App | 看 capabilities，沒有就照舊 | 照舊 |
| 4 | 升 Nexen pin、三處跟改、worker 的模型與強度選項 | daemon＋App | 沒有能力旗標，維持純文字 | 照舊顯示 |
| 5 | 終端機的模型與強度選項，只在 §8 決定要做時 | 屆時定 | | |

外掛與 wwd 都不用換。PR 3 不依賴 1、2。PR 4 等 Nexen 出版。每張 ≤ 800 行或 ≤ 20 檔；PR 1 超過就把 `typed_submit` 拆出去。

### 測試

- daemon：假的 `claude` 執行檔驗 argv（一定帶 `disableAllHooks` 與 `--strict-mcp-config`）、逾時、快取與合併、`account` 不出現在回應與 log；放行表每一格；指令在非 idle 時被擋。
- SPA：清單的開關、篩選、鍵盤、IME、Esc 不清草稿；拿不到清單時斜線照擋；模型選單只列別名；插話的三種能力組合。
- 切分頁：用真的 `TabContent` 切走再切回，草稿還在、清單重新依草稿判斷。清單的反白是暫時狀態，不保存。

### iOS 要跟上的契約

這張不改 iOS。它可以直接用 §2 的端點與 §5.1 的能力旗標；沒接之前照舊擋斜線，daemon 的行為相容。

## 8. 要使用者決定的

**從 deck 換終端機 session 的模型時，全域預設可能一起被改掉，要不要做？**

- **建議：先只開 worker，終端機維持只顯示。** 找到「只改這個 session」的方法後再開 PR 5。在 deck 點一下就改掉以後每個新 session 的預設，不容易發現。
- 另一個選擇：接受和在終端機打 `/model` 一樣的效果，直接做。
- 找方法需要實測，可能會動到設定檔裡的預設模型，要使用者同意才測。

### 我定的

- 清單用獨立端點加 `initialize`，不讀 `system/init`。
- 內建指令用允許清單；不存在的指令擋下。
- 不放行的指令不列出來，打了就顯示現有的提示，不新增文案。
- 填入後不自動送出。
- 模型只列別名。

## 9. 未驗證

| 事項 | 影響 | 何時驗 |
|---|---|---|
| 帶 `user` 設定來源加 `disableAllHooks` 時，已安裝的外掛會不會跑自己的程式（包括向正式 daemon 登記） | 會的話改用 `project,local`，清單少了使用者層的自訂指令 | PR 1 動工前，0 個模型回合 |
| 模型清單會隨時間變。回應的模型欄位有 `overflow`，推測多出的項目帶這個標記 | 只列別名，所以不受影響 | 不另外驗 |
| `builtin`／`source` 欄位能不能分辨內建與自訂（只記了欄位名，沒記值） | 分不出來時，改成扣掉空 setting sources 的那一份 | PR 1 動工前，0 個模型回合 |
| daemon 的環境起 `claude` 時 `initialize` 能不能用（登入、PATH） | 不能就回 503，App 照舊 | PR 1 部署後 |
| worker 的 `/context`、`/mcp` 輸出在 deck 顯示得出來 | 顯示不出來就先不放行 | PR 2 |
| worker `/clear` 經過真的 Nexen 後，deck 會不會換到新的對話 | 不會就先不放行 | PR 2 |
| 長對話的 `/compact` 會不會超過 30 秒 | 已先不放行 | 等 Nexen 改 |

## 附錄 A：給 Nexen 的契約與需求

1. **改模型與強度**：採用 Nexen 分支 `feat/model-effort-update` 的規格，Purdex 沒有額外要求。用到的部分：`POST /v1/executions/{id}/model-effort`（要 lease；`model`、`effort` 至少給一個；驗證比照建立時）；`capabilities.model_effort.update`；執行體的頂層 `model`、`effort`（下一輪會要求的值）；事件 `execution.model_effort_changed`；`execution.running` 的 `reported_model`。
2. **握手時限**：第一則訊息是 `/compact` 時，第一個 `init` 在壓縮完才到。但 0.6 秒就有 `system/status`。希望收到 CLI 的任何 frame 就不再以握手時限中止，改由一般的停滯判斷處理。`/cost` 在 `init` 之前沒有任何 frame，這個做法幫不到它，Purdex 不要求處理。
3. **`/clear` 之後的 session id**：第一個 `init` 帶的就是新 id，照現有流程記錄即可。請加一個測試釘住：只有 `/clear` 的一輪之後，下一輪接續的是新 id。
