# Deck／chat 指令清單與模型選項：plan

spec：`docs/specs/2027-01-02-deck-slash-commands-spec.md`。行號以 `ca4d7e940` 為準。每個 task 先紅再綠、獨立 commit。
codex 審過一輪（15 條，全部採納，2027-01-02）。這份寫 PR 1a、1b、2、3a、3b。PR 4 等 Nexen 出版後補一份，PR 5 不排。

## Reuse

| Need | Existing path:symbol | Decision | Reason |
|---|---|---|---|
| 子行程的乾淨環境 | nexen `account.BuildAgentEnv` | reuse | 和 worker 同一份允許清單，daemon 的秘密不會漏進去 |
| 哪個 profile 帶使用者設定 | nexen `sandbox.InheritsSettings` | reuse | 不另抄名單 |
| 起行程 | `internal/execstat.CommandContext` | reuse | 守門測試規定 |
| 讀 session 登記檔 | `internal/peers.ReadRegistryDiag` | extend | 所有讀取點都經過它 |
| 認出自己起的行程 | `internal/peers.IsProxyProcess`（讀 `info.Argv`） | 照做法 | 同一個判斷點 |
| 逐鍵共用結果、各自取消 | `internal/module/nex/conversation_owner.go:execOwnerCache.do` | 照做法 | 型別綁著 owner，不值得抽共用 |
| 依執行體 id 讀資料列 | `internal/module/nex/takeback.go:(*Module).getExecution` | reuse | `LiveWorker` 是用 session id 查的 |
| 找終端機 session 的工作目錄 | `conversation.resolveClaudeOwner`、`agent.PaneOwner.Cwd` | reuse | |
| nex 提供資料給 conversation | `convfeed.ExecOwnerKey` 註冊的服務 | extend | 兩個模組不互相 import |
| 輸入框保有焦點的清單 | `QuickOpenDialog.tsx` 的 combobox／listbox | 照做法，不共用元件 | 它綁著對話框外殼 |
| 共用 fixture | `testdata/textwidth/cases.json` 的做法 | reuse | |

## PR 1a　daemon：清單

實作後超過 800 行，拆成三張依序疊加：①T1 與兩份文件 ②T2、T3 ③T4、T5。

**T1　分類規則** `internal/slashcmds/allow.go`、`testdata/slash/cases.json`
- `Name(text) (name string, ok bool)`：先去掉開頭的空白（含 Unicode）與 ZWJ／ZWNJ，再套 `submit.go:68` 的 regex；`conversation` 改用它。
- fixture 每筆 `{text, slash, name}`：路徑、換行、只有 `/`、中文、`/x:y`、全形空白、開頭空白、零寬字元夾在 `/` 前後與名稱中間、結尾反斜線、`!ls`、第二行才是指令。Go 與 `send-plan.test.ts` 都讀。兩邊結果不同就改 SPA 對齊 daemon。
- `PersonOnly(text) bool`：取第一個空白前的字，去掉零寬字元，取最後一個 `:` 之後的部分，不分大小寫比對 `team`、`lead`、`relay`。**不依賴 `Name` 成功**，所以名稱裡夾了零寬字元也擋。
- 守門測試（放在 `cmd/pdx/plugin`，改外掛的 PR 才會跑到）：掃外掛 `hooks/*.js` 的 `$.command.register({ name: '…'`，每一個名稱都要被擋；掃到 0 個也算紅。
- `Allowed(cmds []Command, where Where) []Command`：`Where` 是 `Terminal`、`Worker`。內建走允許清單，非內建放行，`PersonOnly` 先擋。名稱不符 `Name` 規則的略過。和被擋的內建指令同名（含它的別名）的自訂指令也略過：CLI 會執行哪一個沒有量過。別名照樣回傳，只供搜尋；是 `PersonOnly` 的別名拿掉。

**T2　問清單** `internal/slashcmds/query.go`
- `Query(ctx, Options{Bin, Cwd, Sources, Env}) (Answer, error)`。argv 由一個函式組：`-p --input-format stream-json --output-format stream-json --verbose --setting-sources <s> --strict-mcp-config --settings {"disableAllHooks":true} --tools ""`。`--settings` 直接給 JSON 字串（已用真的 CLI 確認：有回應、hook 沒有跑）。
- 送 `initialize`，逐行讀到同一個 request_id 的 `control_response`。只解析 `commands`、`models` 的指定欄位。stdout 上限 4 MiB；stderr 直接丟掉。錯誤訊息不含回應內容。
- 收尾：收到回應就關 stdin，等它自己結束，最多 2 秒。之後不論結果如何，都先對自己的群組送 SIGKILL 再 `Wait`（走可替換的接縫）。還沒回收之前 pid 不會被重用，所以不會打到別人的群組，它留下的後代也一起結束。逾時、超量輸出、管線錯誤走同一條。
- 測試用測試程式自己當假的 `claude`（re-exec）：argv、環境（daemon 的變數不在裡面）、先來別的 frame、沒有回應、中途結束、超大輸出、`account` 不出現在 `Answer` 與錯誤；另有一個真的行程案例：假 CLI 生一個拿著 stdout 的後代，驗總時限內返回。只對測試自己起的群組送訊號。

**T3　不算成 session** `internal/peers/registry.go`
- 在 `IsProxyProcess` 旁加 `IsSlashQueryProcess(info)`：argv 要有 T2 那組固定參數，一項不少。是的話 `continue`，不進 `entries` 也不進 `Diagnosis`。macOS 讀參數時會丟掉空字串，所以兩邊都先去掉空字串，再比對結尾整組相同，而且前面不能有別的選項（`--resume <id>` 就是真的對話）。真的 CLI 不會改寫自己的參數（已量）。參數的組成放在兩邊都能 import 的地方，不寫兩份。
- 測試：用那組參數的看不到；整組都對上才略過；反例各一：一般的 `claude -p`、真的 worker 的參數、那組參數少一項，都照常看得到；行程已結束而檔案還在的算 dead。
- `live.Info` 是 nil 時認不出來：正式路徑只有資源取樣（`origin_resolver.go` 的 `processRoots`）沒有，它刻意不讀參數。不改，列為已知限制。

**T4　快取** `internal/slashcmds/cache.go`
- 鍵是（cwd, sources），10 分鐘，最多 64 筆，滿了丟最舊的。
- 照 `execOwnerCache.do`：同一個鍵同時只有一次，結果（含失敗）給所有在等的人；每個人只等到自己的 ctx 結束。失敗不留給之後的人。
- 不同的鍵共用一個容量 1 的名額。從排隊到問完共用一個 15 秒的時限。查詢跟著 conversation 模組的生命週期，停止時取消。
- 時鐘可替換；並行測試帶 `-race`：第一個人取消、共用失敗、兩個鍵排隊、等到時限。

**T5　端點** `internal/module/conversation/slash_commands.go`、`internal/module/nex/slash_context.go`、`cmd/pdx/device_scope.go`
- nex 在 `ExecOwnerKey` 服務上多一個方法：`SlashContext(ctx, execID) (convfeed.SlashContext{Cwd, InheritsSettings, Confined}, bool, error)`，用 `getExecution` 讀資料列，由 nex 從資料列上生效的 profile 算出後兩項，provider 不是 claude、執行體被拒絕（它的工作目錄沒通過檢查）、或 profile 不認得，都回沒有。
- `GET /api/slash-commands`：`session` 與 `execution` 恰好給一個，否則 400。session 走 `resolveClaudeOwner`。`confined` 直接回兩個空陣列。問不到 503 `commands_unavailable`；session 裡沒有 Claude 時沿用 `resolveClaudeOwner` 的 409 `not_claude`，App 對任何失敗都當成沒有清單。
- 陣列一律不是 null。`models` 去掉 `overflow` 與 `default`。
- `claude` 執行檔用 `nex.claude_bin` 設定，沒設就用 PATH。
- 路由加進 `deviceAllowed`。測試：真模組註冊後打得通；配對裝置打得到；沒有權杖的打不到。

大小估計：正式碼約 430、測試約 370。接近上限時 T1 先獨立成一張。

## PR 1b　daemon：終端機放行（依賴 1a）

**T6** `internal/module/conversation/submit.go`、`typed_submit.go`、`typed_fill.go`
- `sanitizePrompt` 拆成 `cleanPrompt`（清理與長度）加上斜線判斷。mod 直送路由 `handleSubmit`（`submit.go:207`）維持全擋。
- `sessionSubmit`：`!`、`PersonOnly` 在原本的位置擋（400 `needs_terminal`）。其他斜線在 `answerKnown` 與 `resolveClaudeOwner` 之後、`stages.begin` 之前查清單；不在清單或拿不到清單，一樣 400 `needs_terminal`。查清單在拿鎖之前，不讓鎖等。送出去的是去掉開頭空白的文字。
- 拿到鎖之後，斜線多比對 owner 的 `FrameID`、`PID`、`ProcessStartTime`、`Cwd`，任一不同就照現有的 `owner_changed` 拒絕。清單本身最舊可能是 10 分鐘前的，接受：人專用的指令用固定名單擋，不受清單影響。
- 斜線而沒有外掛接手（`HasOwner` 為否）：409 `no_owner_yet`（既有），不走 `keysSubmit`。
- 斜線而且不是 `idle`：409 `command_needs_idle`，什麼都不打。`waiting` 例外，沿用既有的 409 `waiting`，理由比較具體。`typed_fill.go` 的 `enter` 在按 Enter 前重讀 light 的地方，斜線要求 `idle`，不是就走既有的 `cleanAndRefuse`。
- `submit-reset` 走同一套判斷。
- 測試：放行表每一格；`/team`、`/relay now`、`/purdex:lead`、`/TEAM`、開頭空白、夾零寬字元；清單失敗時什麼都沒打；重送同一個 id 不再查清單；等鎖期間換行程；填字後變成 running、waiting、讀不到時都沒有 Enter。

**T7　比對** `internal/convfeed/copy_turns.go`、`typed_stages.go`
- 階段比對用的清單加上來源 `slash`（`UserItems` 若有別的使用者，另開一個方法，不改它們的結果）。
- 測試從真的對話紀錄列開始：`/compact`、`/context`、帶參數的自訂指令一路推進到 `read`。一般訊息的比對結果不變。
- `/clear`：成功換對話、沒有生效、同一個 id 再問一次答案，各一個案例；沒有生效時不會變成 `read`。

大小估計：正式碼約 150、測試約 350。

## PR 2　SPA：輸入框

合併前先做 T11。

**T8　資料** `spa/src/lib/conversations/slash-commands.ts`
- 依（host, session 或 execution）取清單，記憶體內放 5 分鐘。輸入框第一次出現 `/`，或按鈕回覆裡有斜線開頭的一則時取。失敗、404 記成「沒有」30 秒後可重試。host 或對話換了，晚到的回應丟掉。
- `planSend(raw, allowed?)`：`allowed` 是正式名稱的集合，不給就照舊全擋。`!` 一律擋。
- `send-refusal.ts` 加 `command_needs_idle`（兩個語系；改到語系檔，所以跑 `spa-full`）。

**T9　清單元件** `spa/src/components/deck/SlashMenu.tsx`，鍵盤決定放純函式 `lib/conversations/slash-menu-keys.ts`
- 只在游標位於開頭的指令名內時開。比對名稱與別名，開頭相符在前，其餘照原順序。完整符合一個正式名稱時關閉。
- 上、下、Enter、Tab、Esc 只在清單開著時攔，而且排在 `SessionInput` 現有按鍵處理之前、IME 判斷之後。Ctrl+Enter 不攔。
- 填入正式名稱，游標在結尾，走既有的 `change()`，草稿記憶與附件標記照常。
- combobox 屬性（`aria-expanded`、`aria-controls`、`aria-activedescendant`）放在 textarea。

**T10　接上** `SessionInput.tsx`、`QuickReplies.tsx`、`SessionPaneContent.tsx`、`WorkerDeckPane.tsx`
- 終端機把 session code、worker 把執行體 id 傳給輸入框與按鈕回覆。
- 按下送出時清單還沒到：保留草稿，顯示現有的提示。終端機不是 idle：保留草稿與附件，顯示 `command_needs_idle`。
- `/clear` 送出後到換對話之間再按送出：保留草稿並提示，條件見 spec §3。
- App 的比對來源加上 `slash`（終端機與 worker 的 `ECHO`）。
- 按鈕回覆：第一次點、清單還沒到、取清單期間換了對話，各一個測試。
- 用真的 `TabContent` 切走再切回：草稿在、清單重新判斷。
- 截圖：動手前先取真的 App 畫面當基準（隱藏視窗，開跑前告訴 lead）。

**T11　worker 實測**（1a 部署後，開跑條件另外跟 lead 談）：`/context`、`/mcp` 的輸出看得到。不成立的那一個從 `Allowed` 拿掉，隨下一版 daemon 出。

## PR 3a　SPA：worker 訊息不重複（不依賴其他 PR）

**T12** `nex-api.ts`、`worker-adapter.ts`、`send-queue.ts`
- `sendMessage` 帶 `client_msg_id`（`submit` 已經收到 id，現在丟掉了），並收 `AbortSignal`。
- 逾時就取消：還在等 lease 的不再送；已經送出的標 `maybe`。
- worker 的 `maybe` 再送一次沿用原來的 id。Nexen 把 id 存在資料庫，不像終端機的帳本會忘記，所以 `resend` 一律換新 id 的規則由 adapter 決定要不要例外。
- 測試兩種時序：送出前就逾時（之後 lease 到了也不送）；Nexen 已收但回應遺失（再送一次不會有第二則）。動工時先讀 Nexen `execution/send.go:183` 確認同 id 回放的條件。

## PR 3b　SPA：worker 執行中插話（依賴 3a）

**T13** 佇列的每一則記下意圖：一般送出或立即送出。`mode` 在 adapter 拿到 lease 之後、送出之前才決定：執行中、`effective_profile` 在對應的能力清單、不是斜線開頭。不符合就不帶 `mode`。
**T14** Ctrl+Enter 與 Ctrl+X Ctrl+S：有 `steer_now` 能力時送出輸入框這一則，走和一般送出相同的檢核（上傳中、破壞性指令確認、斜線規則）。不等 3 秒的收回時間，但不越過前面還沒送出的。長按、IME 不多送。沒有能力時 Ctrl+Enter 照舊是一般的 Enter。分割視窗各有自己的佇列，不保證跨視窗的順序，和現在相同。
**T15** 送出結果帶回 `turn_id`、`delivery`、`steer_outcome`，佇列用 `turn_id` 對到自己的那一則。`steered` 等對話紀錄出現；`canceled`、`unconfirmed` 顯示成沒有確認；沒插進去的維持排隊的樣子。測試：事件比 HTTP 回應先到、同樣的文字連送兩次、插話被取消或沒有確認、三種能力組合、等 lease 時換輪。

## 每張 PR 的檢查

- 開發中只跑改到的套件或測試檔。合併前：Go 跑 `internal/slashcmds`、`internal/peers`、`internal/module/{conversation,nex,peers}`、`internal/execstat`，加 `cmd/pdx/...`（守門測試讀外掛檔）與 lint；SPA 跑 `vitest related`、`tsc-force`、`spa-lint`（改到語系檔用 `spa-full`）；每張都跑 `arch-guard`。
- 改壞只針對新增的測試，一次一條。T2 的訊號對象只在假的 kill 下改壞。
- 1a、1b 部署後由 lead 驗 spec §7 的清單。1b 之前斜線全擋，1a 可以先部署。
- 回滾：每一張都可以單獨撤回，沒有 schema 變動。
