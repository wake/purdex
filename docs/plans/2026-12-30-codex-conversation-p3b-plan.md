# Codex 對話 P3b 計畫：找檔、燈號、註冊

- 規格：`docs/specs/2026-12-30-codex-conversation-spec.md` 的 P3b 節與「要等 TUI 檔才能確認」
- 目標：`/api/conversations/codex/<session id>` 與對應的 WebSocket 讀得到 Codex 對話，只讀
- 接到哪裡為止：daemon 的讀取路由與能力宣告。SPA 不動（P4），所以畫面上還看不到
- 不能變：Claude 的輸出逐位元組不變；`convfeed` 的匯入限制不變（不匯入 `cxnorm`，由 `conversation` 傳入）
- 一個 task 一個 commit，測試先寫，由 sonnet subagent 依序實作

## 三張 PR

| PR | 內容 | 整張 diff | 合併條件 |
|---|---|---|---|
| b1b（先開） | 規格與計畫、T2 燈號查詢。沒有人呼叫 | 約 340 行 | 一般放行，不必等取樣（layla，2026-12-30） |
| b1a | T1 找檔。沒有人呼叫 | 約 630 行 | 同上 |
| b2 | T3 錯誤對應、T4 註冊與能力表、T5 能力宣告 | 估 450 行 | TUI 檔核對完 |

b1 原本是一張，連文件共 965 行，超過 800 行上限，所以拆開；b1a 與 b1b 互不相依。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 安全開檔 | `internal/transcriptpath/transcriptpath.go:Open` | reuse | root 是參數，不綁 Claude 目錄 | 逐層 `openat(O_NOFOLLOW)` |
| 檔案轉接與 inode 識別 | `internal/convfeed/resolve.go:osFile`、`identityOf` | reuse | 同套件 | 與格式無關 |
| 選哪個 owner | `internal/convfeed/resolve.go:Resolve` 內的迴圈 | extend | 抽成 `newestOwner`，兩個 resolver 共用 | 只看 `SeenAt` |
| 掃目錄 | `internal/convfeed/segments.go:scanDirs` | new | 它只看一層、不排序；rollout 是三層日期目錄，要由新到舊 | `scanDirs` 的 `visit` 只收單層 slug |
| 確認 pane 主人 | `internal/module/agent/confirmed_owners.go:ConfirmedOwners` | extend | 加 agent 種類參數，原名保留給 Claude | `resolvePaneOwners` 不看種類 |
| 便宜的燈號 | `internal/module/agent/light_status.go:LightStatus` | extend | 同上 | 只有一處 `== "cc"` |
| owner 轉接 | `internal/module/conversation/module.go:ownerAdapter` | extend | 改收查詢函式，兩個 provider 共用 | 只轉欄位 |
| provider 表 | `internal/module/conversation/provider.go:provider` | reuse | P1b 為此而做 | `others` 目前是空的 |

## b1a

### T1：`convfeed.RolloutResolver`

新檔 `internal/convfeed/rollout.go`；`resolve.go` 抽出 `newestOwner`。

```go
var ErrUnsupportedFormat = errors.New("convfeed: transcript format not supported")

type RolloutResolver struct {
	Home   string // 含 .codex 的家目錄
	Owners OwnerLookup
	// 上限與測試接縫比照 Resolver
}
func (r *RolloutResolver) Resolve(ctx context.Context, sessionID string) (Source, error)
```

- **根目錄**：兩個各自 `EvalSymlinks`；不存在的略過，都不存在回 `ErrNotFound`。
- **hook 路徑**：`Clean` 之後從檔案往上退固定層數（`archived_sessions` 一層、`sessions` 四層），那一層解開後要等於根目錄，再換算成相對路徑交給 `transcriptpath.Open`。Purdex 建立的 Codex 帳號目錄把這兩個目錄連回 `~/.codex`（`internal/accounts`），所以帳號目錄下的路徑也認得。不對整條路徑 `EvalSymlinks`，否則根目錄內的 symlink 會被接受。
- **掃描分兩步**：先列舉收集候選，再依檔案 mtime 新到舊、不分根目錄，逐一開檔核對，第一個對得上的勝出。目錄日期只決定走訪順序，不決定勝負。
- **走訪**：先 `archived_sessions`，再 `sessions` 的日期目錄由新到舊；只收日期格式的名字、真的目錄、一般檔案（`.zst` 也是）。列舉只讀名字，檔案一律經 `Open`，所以列舉後目錄被換掉也讀不到根目錄外。
- **上限**：兩個根目錄共用 2000 個目錄、50,000 個項目、1 秒。碰到上限就用已收集的候選去核對；什麼都沒有就是 `ErrNotFound`。請求取消時關掉手上的檔並回 context 的錯誤。
- **開不了、首列讀不到**（權限、I/O、還沒寫完、超過 1 MiB）一律換下一個候選，最後回 `ErrNotFound`，與 Claude 相同；daemon 和 Codex 是同一個使用者，不另分權限錯誤。
- **`Source`**：`Identity` 取自實際開啟的檔；`StatusAt` 在查 owner 之前取；有 owner 時 `Live`、`Backend=terminal`、`FrameID`、`Status` 一起填，就算檔是掃描找到的也一樣。owner 查詢失敗時 `Status` 是 `unknown`，沒有 owner 是 `ended`。`Earlier`、`Lifetime` 為 nil（只用在多檔）。
- `newestOwner` 保留現有「同時間取後者」的行為。

測試（`rollout_test.go`，暫存家目錄、手寫的首列）：

1. 兩個根目錄各放候選，目錄日期、檔名時間與 mtime 的順序刻意相反，取 mtime 最新的。
2. hook 路徑優先於 mtime 較新的掃描結果。hook 路徑在根目錄外、`..`、名字前綴相似的兄弟目錄、根目錄內的 symlink、檔名是別的 session，都退回掃描。
3. 檔名對、首列 id 錯：hook 路徑與掃描各一條，斷言實際讀到的是下一個候選。`session_id` 不同而 `id` 相同的 subagent 檔照樣讀得到。
4. `legacy`、沒有 `history_mode`、只有 `.zst`、id 錯的 `.jsonl` 加同 id 的 `.zst`，回 `ErrUnsupportedFormat`；`.jsonl` 與 `.zst` 都有時讀 `.jsonl`；較新的是 `legacy`、較舊的是 `paginated` 仍不支援；symlink 冒充的 `.zst` 不算。
5. 首列還沒寫完、超過 1 MiB、不是 `session_meta`、空檔，回 `ErrNotFound`。
6. 中間目錄是 symlink、檔案是 symlink 或 FIFO，不開也不卡住；檢查後中間目錄被換成 symlink，開檔失敗。
7. 目錄數、項目數、時間三種上限各一條；掃描途中取消；owner 查詢出錯；session id 含 `/`、`..`。
8. `Source` 各欄位：有 owner 而 hook 路徑無效、由掃描找到檔時仍是 live。
9. 關檔：候選被淘汰、不支援、取消之後，開著的描述符數與之前相同；成功時只多一個，`Closer.Close` 後歸零。
10. 同一個 `Entry`：封存後追加只多出新資料、epoch 不變；換 inode 後換 epoch 並從頭讀。

## b1b

### T2：依 agent 種類查 owner 與燈號

改 `confirmed_owners.go`、`light_status.go`。`ConfirmedOwnersOf` 在初篩、以及 owner pass 回傳後放進 `byPane` 之前，各比一次種類；`LightStatusOf` 同時比 session id、frame id 與種類。兩支都只對 `cc` 套 `overlayStatus`。測試：

1. 同一個 tmux session 的兩個 pane，一個 Claude、一個 Codex，session id 刻意相同：兩種查詢各只拿到自己的那個 pane。
2. 用另一種 agent 的 frame id 呼叫 `LightStatusOf`，回 `ok=false`。
3. 同一個 pane 裡上層是 Claude 的 Codex 沒有 owner。
4. 有 live 的 mod 燈號時，`cc` 套用、`codex` 不套用，兩支查詢都測。
5. 既有的 Claude 測試一條都不改。

## b2

### T3：不支援格式的回應

- `http.go`：`refreshOnce` 讓 `ErrUnsupportedFormat` 直接通過（現在會被包成沒有 `Unwrap` 的 `resolveError`）；`writeRefreshError` 對應 404 `provider_unsupported`。快照、prompts、search、握手都經過這兩支。
- `ws.go`：`follow` 遇到它就結束，其他錯誤照舊重試。
- `LastTurns`、`TurnsFrom` 也走同一條 refresh：保留 `errors.Is(err, ErrUnsupportedFormat)`，不另轉譯。現有呼叫者都只傳 `claude`。
- 測試：四個入口各一條，都斷言 404 與 `provider_unsupported`；讀過之後檔案變成不支援，HTTP 不回舊快取，恢復後照新檔回答；連線中改成不支援時連線關閉；連線中找不到檔時仍保持連線。

### T4：註冊 Codex

新檔 `internal/module/conversation/codex.go`：

```go
type CodexSource interface {
	ConfirmedOwnersOf(ctx context.Context, agentType, sessionID string) ([]agent.PaneOwner, error)
	LightStatusOf(agentType, sessionID, frameID string) (string, bool)
	LightGeneration() uint64
}
```

- `Init` 取不到 `CodexSource` 就回錯誤。`others` 目前是 nil，在 `Init` 裡建好整個 map，`ready` 之前一次指定；`Start` 只看當下的清單。
- `internal/module/dialogue/e2e_test.go` 有兩處直接呼叫 `conversation` 的 `Init`；其他以假 agent 服務呼叫 `Init` 的測試也要一併補上新介面。
- `readOnly: true`；cache 以 `cxnorm.New` 建立正規化器。
- 能力表照規格，每次回傳新的一份，避免共用 `reasons`。

測試用真的 `RolloutResolver` 與 `testdata/conversation/v1/codex-rollout` 的案例：

測試資料的首列 id 是 `session-1` 這類值，過不了網址檢查：複製到暫存目錄時，把首列 id、檔名與網址一起換成同一個合成 uuid。

1. 快照的 `provider` 是 `codex`、回合數相符、能力表整份比對。
2. prompts 與 search 各一次。
3. WebSocket：握手拿到快照，檔案長出新列後收到變更；燈號改變時收到標頭。
4. 活著的 Codex pane 仍沒有 `send`、`interrupt`、`answer_*`。
5. submit、interrupt、subagents 路由回 `provider_unsupported`；`/api/sessions/{code}/submit` 對 Codex pane 回 409 `not_claude`，而且沒有按任何鍵。
6. Claude 與 Codex 用同一個 session id：內容不混；Claude 有待處理的 approval 與送出階段時，Codex 的 WebSocket 收不到，也不占 remote responder。
7. `Init` 之後 `Start`，Codex 的 cache 也有清理在跑。
8. `LastTurns`、`TurnsFrom` 讀得到 Codex，`Path` 是 rollout 檔。
9. `cmd/pdx/device_scope_test.go`：裝置憑證讀得到 Codex 的快照與 WebSocket，prompts 與 search 仍是 403。

### T5：`conversations.codex.v1`

`info_handler.go` 加在 `moduleReady("conversation")` 之下。`cmd/pdx/conversation_stages_register_test.go` 用真的模組：`Init` 之前沒有、之後有、`Stop` 之後沒有；另一條用有效的 `OwnerSource` 與 team feed、只缺 `CodexSource` 的假 agent 讓 `Init` 失敗，確認不出現。

## 驗證

b1b 動到 agent 模組，連 import 它的套件測試一起跑。

每張 PR：`go-pkg`（改到的套件與反向相依）、`make lint`、`arch-guard`、618 檔擷取與基準零差異。b2 另跑 `conversation` 與 `convfeed` 的 `-race`。mutation 只針對新測試，每條分開改：

- b1a：hook 分支的首列 id 比對、掃描分支的首列 id 比對、改成不看 mtime。
- b1b：owner 初篩的種類、owner pass 之後的種類、`LightStatusOf` 的種類。
- b2：把錯誤包回 `resolveError`、拿掉 `follow` 的關線分支、`readOnly` 改成 false。

### b2 合併前的 TUI 核對

前置條件：使用者同意，而且 layla 說可以跑。只印筆數與是否相符，不印內容、路徑、檔名。

| 規格的條目 | 怎麼核對 |
|---|---|
| 1 格式 | `TestRollouts_Local` 對 TUI 檔 |
| 2 `sandbox_policy` | 數 `turn_context` 有兩個欄位的列數 |
| 3 hook 路徑與 id | 同一次執行裡，frame 記下的路徑與 id 對首列 `payload.id` |
| 4 第一句之前有沒有檔 | 開啟後、送出前查一次 |
| 5、6 計畫與開始列 | 請它更新一次計畫、跑一個指令，數 `function_call` 與完成項目的 id |

第 1～3 條不成立：先改規格與程式，重新 review，才合併。第 4 條不成立只改規格。第 5、6 條照規格的分支另開 PR，不擋 b2。

PR 說明寫一句「已配對裝置的憑證也讀得到 Codex 對話的路由，手機 App 還不會顯示」，同一句交給 lead 放進 CHANGELOG。

## codex 審查（2026-12-30，`task-my9wtry3-l5j6sn`）

12 條。1、2、4、7–12 採納，已寫進上面。部分採納的：

- **3**：`.zst` 與關檔的測試採納；不另分權限錯誤，理由見 T1。
- **5**：換檔、封存、恢復的測試採納。HTTP 已讀到新檔、WebSocket 還握著舊檔時，共用的 entry 會來回切換；Claude 現在就是這樣，下次重新找檔就恢復，另開 issue，不在這裡改。
- **6**：種類檢查的位置採納。mod 燈號依 session id 對應的另外三處不改：要兩種 agent 剛好產生同一個 uuid 才會碰到。

## 另開的 issue

- 接回 revert 之前的內容（`history_base`）。`feature`、`daemon`。
- 換檔時 HTTP 與 WebSocket 讓共用 entry 來回切換（Claude 也有）。`bug`、`daemon`。
