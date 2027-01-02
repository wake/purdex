# Deck／chat 指令清單與模型選項：plan

spec：`docs/specs/2027-01-02-deck-slash-commands-spec.md`。行號以 `ca4d7e940` 為準。每個 task 先紅再綠、獨立 commit。
這份寫 PR 1a、1b、2、3。PR 4 等 Nexen 出版後補一份，PR 5 不排。

## Reuse

| Need | Existing path:symbol | Decision | Reason |
|---|---|---|---|
| 子行程的乾淨環境 | nexen `account.BuildAgentEnv` | reuse | 和 worker 同一份允許清單，daemon 的秘密不會漏進去 |
| 哪個 profile 帶使用者設定 | nexen `sandbox.InheritsSettings` | reuse | 不另抄名單 |
| 起行程 | `internal/execstat.CommandContext` | reuse | 守門測試規定 |
| 讀 session 登記檔 | `internal/peers.ReadRegistryDiag` | extend | 所有讀取點都經過它 |
| 找終端機 session 的工作目錄 | `conversation.resolveClaudeOwner`、`agent.PaneOwner.Cwd` | reuse | |
| nex 提供資料給 conversation | `convfeed.ExecOwnerKey` 註冊的服務 | extend | 兩個模組不互相 import |
| 輸入框保有焦點的清單 | `QuickOpenDialog.tsx` 的 combobox／listbox | 照做法，不共用元件 | 它綁著對話框外殼 |
| 共用 fixture | `testdata/textwidth/cases.json` 的做法 | reuse | |

## PR 1a　daemon：清單

**T1　分類規則** `internal/slashcmds/allow.go`、`testdata/slash/cases.json`
- `Name(text) (name string, ok bool)`：把 `submit.go:68` 的 regex 搬來，`conversation` 改用它。規則不變。
- fixture 每筆 `{text, slash, name}`：路徑、換行、只有 `/`、中文、`/x:y`、全形空白、`!ls`。Go 與 `send-plan.test.ts` 都讀。Go 的 `\p{Z}` 與 JS 的 `\s` 若有不同結果，以測試抓出來並改 SPA 對齊 daemon。
- `PersonOnly(name) bool`：`team`、`lead`、`relay`，取最後一個 `:` 之後的部分比對，不分大小寫。
- 守門測試：掃 `cmd/pdx/plugin/purdex/hooks/*.js` 裡 `$.command.register({ name: '…'` 的名稱，每一個都要被 `PersonOnly` 擋；掃到 0 個也算紅。
- `Allowed(cmds []Command, where Where) []Command`：`Where` 是 `Terminal`、`Worker`、`HandedOffWorker`。內建走允許清單，非內建放行，`PersonOnly` 先擋。別名含 `PersonOnly` 的整筆擋下。名稱不符 `Name` 規則的略過。

**T2　問清單** `internal/slashcmds/query.go`
- `Query(ctx, Options{Bin, Cwd, Sources, Env}) (Answer, error)`。argv：`-p --input-format stream-json --output-format stream-json --verbose --setting-sources <s> --strict-mcp-config --settings {"disableAllHooks":true} --tools ""`。`--settings` 直接給 JSON 字串；探測用的是檔案，T2 動工時先跑一次真的 CLI 確認字串可用（只送 `initialize`，開跑前告訴 lead），不行就寫暫存檔。
- 送 `initialize`，逐行讀到 `control_response`（同一個 request_id）為止。只解析 `commands`、`models` 的指定欄位。stdout 上限 4 MiB；stderr 丟掉，只在錯誤裡記長度。
- 自己的行程群組。拿到回應就關 stdin，等 2 秒，還在就對**自己的群組**送 SIGTERM，再 2 秒 SIGKILL；總時限 10 秒。送訊號走可替換的接縫，測試只用假的 kill。
- 錯誤訊息不含回應內容。
- 測試用測試程式自己當假的 `claude`（re-exec）：argv、環境（daemon 的變數不在裡面）、回應前先來別的 frame、沒有回應、中途結束、超大輸出、`account` 不出現在 `Answer` 與錯誤。

**T3　略過自己起的行程** `internal/peers/registry_skip.go`
- `SkipPID(pid int) (release func())`，計數式。`ReadRegistryDiag` 在判斷檔名 pid 之後查它，略過的不進 `entries` 也不進 `Diagnosis`。
- `Query` 在 `Start` 之後立刻呼叫，`Wait` 回來後 `release`。
- 測試：登記中看不到；**release 後同一個 pid 的登記檔看得到**；兩次登記、一次釋放仍略過；`Query` 每一條結束路徑（成功、逾時、起不來）都有釋放。

**T4　快取** `internal/slashcmds/cache.go`
- 鍵是（cwd, sources），10 分鐘，最多 64 筆，滿了丟最舊的。
- 一個容量 1 的 semaphore，拿到之後再查一次快取：同時達成「最多 1 個行程」與「同一個鍵只問一次」。等的時候可以被 ctx 取消。
- 問清單用自己的 10 秒時限，不跟著呼叫端取消，避免第一個人離開害其他人失敗。失敗不快取。
- 時鐘可替換；並行測試帶 `-race`。

**T5　端點** `internal/module/conversation/slash_commands.go`、`internal/module/nex/slash_context.go`
- nex 在既有的 `ExecOwnerKey` 服務上多一個方法：`SlashContext(ctx, execID) (convfeed.SlashContext{Cwd, Profile, HandedOff}, bool, error)`。`HandedOff` 看 `handoff_session` label。
- `GET /api/slash-commands`：`session` 與 `execution` 恰好給一個，否則 400。session 走 `resolveClaudeOwner`。`confined` 直接回兩個空陣列。問不到 503 `commands_unavailable`。
- 陣列一律不是 null。`models` 去掉 `overflow` 與 `default`。
- `claude` 執行檔用 `nex.claude_bin` 設定，沒設就用 PATH。
- 權限比照 `GET /api/conversations/...`；真模組註冊的測試確認路由打得通。

大小估計：正式碼約 430、測試約 370。接近上限時 T1 先獨立成一張。

## PR 1b　daemon：終端機放行（依賴 1a）

**T6** `internal/module/conversation/submit.go`、`typed_submit.go`
- `sanitizePrompt` 拆成 `cleanPrompt`（清理與長度）加上斜線判斷。mod 直送路由 `handleSubmit`（`submit.go:207`）維持全擋。
- `sessionSubmit`：`!`、`PersonOnly` 在原本的位置擋（400 `needs_terminal`）。其他斜線在 `answerKnown` 與 `resolveClaudeOwner` 之後、`stages.begin` 之前查清單；不在清單或拿不到清單，一樣 400 `needs_terminal`。查清單在拿鎖之前，不讓鎖等 10 秒。
- 拿到鎖、算出 `light` 之後：斜線而且不是 `idle`，409 `command_needs_idle`，什麼都不打。
- 拿鎖之後 owner 的工作目錄若變了，照現有的 `owner_changed` 拒絕。
- `submit-reset` 走同一套判斷。
- 測試：放行表每一格；`/team`、`/relay now`、`/purdex:lead`、別名；清單失敗時什麼都沒打；重送同一個 id 不再查清單；擋下時帳本沒有新的一列。

**T7　`/clear` 的階段** `stages.go`
- `/clear` 的回答是 `handed` 時直接記成 `read`。其他指令照現有比對，加一個測試：對話紀錄的指令列（`slashText` 還原的文字）能把 `/compact` 推進到 `read`。

大小估計：正式碼約 120、測試約 260。

## PR 2　SPA：輸入框

**T8　資料** `spa/src/lib/conversations/slash-commands.ts`
- 依（host, session 或 execution）取清單，記憶體內放 5 分鐘。輸入框第一次出現 `/` 才取。失敗、404 記成「沒有」30 秒後可重試。host 換了或中斷的回應丟掉。
- `planSend(raw, allowed?)`：`allowed` 是名稱與別名的集合，不給就照舊全擋。`!` 一律擋。
- `send-refusal.ts` 加 `command_needs_idle`（兩個語系；改到語系檔，所以跑 `spa-full`）。

**T9　清單元件** `spa/src/components/deck/SlashMenu.tsx`，鍵盤決定放純函式 `lib/conversations/slash-menu-keys.ts`
- 只在游標位於開頭的指令名內時開。比對名稱與別名，開頭相符在前，其餘照原順序。完整符合一個指令名時關閉。
- 上、下、Enter、Tab、Esc 只在清單開著時攔，而且排在 `SessionInput` 現有按鍵處理之前、IME 判斷之後。Ctrl+Enter 不攔。
- 填入後游標在結尾，走既有的 `change()`，草稿記憶與附件標記照常。
- combobox 屬性（`aria-expanded`、`aria-controls`、`aria-activedescendant`）放在 textarea。

**T10　接上** `SessionInput.tsx`、`QuickReplies.tsx`、`WorkerDeckPane.tsx`
- worker 傳執行體 id。按下送出時清單還沒到：保留草稿，顯示現有的提示。
- 按鈕回覆裡的斜線：同一個判斷，被擋時照舊不動作。
- 用真的 `TabContent` 切走再切回：草稿在、清單重新判斷。
- 截圖：動手前先取真的 App 畫面當基準（隱藏視窗，開跑前告訴 lead）。

**T11　worker 實測**（開跑條件另外跟 lead 談）：`/context`、`/mcp` 的輸出看得到；`/clear` 之後 deck 換到新的對話。不成立的那一個從 `Allowed` 拿掉。

## PR 3　SPA：worker 執行中插話（不依賴 1、2）

**T12** `nex-api.ts` 的 `sendMessage` 多一個選填的 `mode`；不給時請求內容和現在一個位元組都不差。
**T13** worker adapter：送出當下執行中、profile 在 `capabilities.send.steer`、不是斜線開頭，才帶 `steer`。狀態取送出當下的值，不取排進佇列時的值。
**T14** Ctrl+Enter 與 Ctrl+X Ctrl+S：profile 在 `steer_now` 時把輸入框這一則帶 `steer_now` 送出，空的不動作；這一則走同一條佇列，前面還有沒送出的就不越過它們。沒有能力時 Ctrl+Enter 照舊是一般的 Enter。
**T15** 回應 `delivery: "steered"`：階段顯示沿用現有的 `execution.message_steered` 處理；沒插進去的維持排隊的樣子，不重送。

## 每張 PR 的檢查

- 開發中只跑改到的套件或測試檔。合併前：Go 跑 `internal/slashcmds`、`internal/peers`、`internal/module/{conversation,nex,peers}`、`internal/execstat`，加 `cmd/pdx/...`（守門測試讀外掛檔）與 lint；SPA 跑 `vitest related`、`tsc-force`、`spa-lint`（改到語系檔用 `spa-full`）；每張都跑 `arch-guard`。
- 改壞只針對新增的測試，一次一條。T2 的 kill 條件只在假的 kill 下改壞。
- 1a、1b 部署後由 lead 驗 spec §7 的清單。1b 之前斜線全擋，1a 可以先部署。
- 回滾：1a、1b、2、3 都可以單獨撤回，沒有 schema 變動。
