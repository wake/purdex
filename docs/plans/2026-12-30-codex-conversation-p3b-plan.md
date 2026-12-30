# Codex 對話 P3b 計畫：找檔、燈號、註冊

- 規格：`docs/specs/2026-12-30-codex-conversation-spec.md` 的 P3b 節與「要等 TUI 檔才能確認」
- 目標：`/api/conversations/codex/<session id>` 與對應的 WebSocket 讀得到 Codex 對話，只讀
- 接到哪裡為止：daemon 的讀取路由與能力宣告。SPA 不動（P4），所以畫面上還看不到
- 不能變：Claude 的輸出逐位元組不變；`convfeed` 的匯入限制不變（不匯入 `cxnorm`，由 `conversation` 傳入）
- 一個 task 一個 commit，測試先寫，由 sonnet subagent 依序實作

## 兩張 PR

| PR | 內容 | 估計（程式＋測試） | 合併條件 |
|---|---|---|---|
| b1 | T1 找檔、T2 燈號查詢。沒有人呼叫 | 200＋330 | 一般放行；是否等取樣由 layla 決定 |
| b2 | T3 錯誤對應、T4 註冊與能力表、T5 能力宣告 | 120＋330 | TUI 檔核對完 |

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

## b1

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

- 兩個根目錄各自 `EvalSymlinks`；不存在的略過，都不存在回 `ErrNotFound`。
- `Source.Earlier` 為 nil。owner 查詢失敗時 `Status` 是 `unknown`，照樣找檔；沒有 owner 是 `ended`。
- hook 回報的路徑也要符合檔名規則，並在解開 symlink 之後落在兩個根目錄之一。
- 掃描只收日期格式的目錄名與真的目錄。碰到上限時用已找到的；什麼都沒找到就是 `ErrNotFound`。請求取消時回 context 的錯誤。
- 每條失敗路徑都要關檔。

測試（`rollout_test.go`，暫存家目錄、手寫的首列）：

1. 只有 `sessions`、只有 `archived_sessions`、兩邊都有時取較新的。
2. owner 路徑優先於較新的掃描結果；owner 路徑在根目錄外、是 symlink、檔名是別的 session、首列 id 不符時，退回掃描。
3. 首列 id 不符時換下一個候選；`session_id` 不同而 `id` 相同的 subagent 檔照樣讀得到。
4. `legacy`、沒有 `history_mode`、只有 `.zst` 回 `ErrUnsupportedFormat`；`.jsonl` 與 `.zst` 都有時讀 `.jsonl`；較新的是 `legacy`、較舊的是 `paginated` 時仍不支援。
5. 首列還沒寫完、超過 1 MiB、不是 `session_meta`、空檔，回 `ErrNotFound`。
6. 中途目錄或檔案是 symlink、FIFO，不開也不卡住。
7. 目錄數上限；掃描途中取消；owner 查詢出錯；session id 含 `/`、`..`。
8. 同一個檔從 `sessions` 搬到 `archived_sessions`，`Identity` 不變。

### T2：依 agent 種類查 owner 與燈號

改 `confirmed_owners.go`、`light_status.go`。測試：

1. Codex 的 pane 由 `ConfirmedOwnersOf("codex")` 找得到、由 `ConfirmedOwners` 找不到；反向亦然。
2. 同一個 pane 裡上層是 Claude 的 Codex 沒有 owner。
3. 同一個 session id 有 live 的 mod 燈號時，`cc` 套用、`codex` 不套用，兩支查詢都測。
4. 既有的 Claude 測試一條都不改。

## b2

### T3：不支援格式的回應

- `http.go`：`refreshOnce` 讓 `ErrUnsupportedFormat` 直接通過（現在會被包成沒有 `Unwrap` 的 `resolveError`）；`writeRefreshError` 對應 404 `provider_unsupported`。快照、prompts、search、握手都經過這兩支。
- `ws.go`：`follow` 遇到它就結束，其他錯誤照舊重試。
- 測試：四個入口各一條；連線中改成不支援時連線關閉；連線中找不到檔時仍保持連線。

### T4：註冊 Codex

新檔 `internal/module/conversation/codex.go`：

```go
type CodexSource interface {
	ConfirmedOwnersOf(ctx context.Context, agentType, sessionID string) ([]agent.PaneOwner, error)
	LightStatusOf(agentType, sessionID, frameID string) (string, bool)
	LightGeneration() uint64
}
```

- `Init` 取不到 `CodexSource` 就回錯誤。`others["codex"]` 要在 `ready` 之前填好，`Start` 才會替它的 cache 跑清理。
- `internal/module/dialogue/e2e_test.go` 有兩處直接呼叫 `conversation` 的 `Init`；其他以假 agent 服務呼叫 `Init` 的測試也要一併補上新介面。
- `readOnly: true`；cache 以 `cxnorm.New` 建立正規化器。
- 能力表照規格，每次回傳新的一份，避免共用 `reasons`。

測試用真的 `RolloutResolver` 與 `testdata/conversation/v1/codex-rollout` 的案例：

1. 快照的 `provider` 是 `codex`、回合數相符、能力表整份比對。
2. prompts 與 search 各一次。
3. WebSocket：握手拿到快照，檔案長出新列後收到變更；燈號改變時收到標頭。
4. 活著的 Codex pane 仍沒有 `send`、`interrupt`、`answer_*`。
5. submit、interrupt、subagents 路由回 `provider_unsupported`；`/api/sessions/{code}/submit` 對 Codex pane 回 409 `not_claude`，而且沒有按任何鍵。
6. Claude 與 Codex 用同一個 session id 時內容不混。

### T5：`conversations.codex.v1`

`info_handler.go` 加在 `moduleReady("conversation")` 之下。`cmd/pdx/conversation_stages_register_test.go` 用真的模組：`Init` 之前沒有、之後有、`Stop` 之後沒有；另一條讓 `Init` 失敗，確認不出現。

## 驗證

每張 PR：`go-pkg`（改到的套件與反向相依）、`make lint`、`arch-guard`、618 檔擷取與基準零差異。b2 另跑 `conversation` 與 `convfeed` 的 `-race`。mutation 只針對新測試：b1 拿掉首列 id 比對、拿掉種類比對；b2 把錯誤包回 `resolveError`。

b2 合併前：用 `TestRollouts_Local` 核對真的 TUI 檔，並回填規格「要等 TUI 檔才能確認」的六條。PR 說明寫一句「手機從這一版起也讀得到 Codex 對話」，同一句交給 lead 放進 CHANGELOG。

## 另開的 issue

- 接回 revert 之前的內容（`history_base`）。`feature`、`daemon`。
