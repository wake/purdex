# 計畫：送鍵給指名的那個 Claude（#4635）

規格：`docs/specs/2027-01-02-two-claudes-owner-spec.md`。兩張 PR，都先紅再改。

## PR 1：daemon

| 步驟 | 檔案 | 內容 | 測試 |
|---|---|---|---|
| 1 | `internal/module/agent/session_owners.go`（新） | `SessionOwners(ctx, code) ([]PaneOwner, error)`：一次 `OwnerPass`，回這個 tmux session 全部已確認的擁有者，最近的排最前（`betterOwner`）。錯誤規則同 `resolveSessionOwnerErr`：走不完就是錯誤，不回部分結果 | 兩個 pane、同一個 pane、pane 中途搬走、逾時是錯誤；第一個等於 `ResolveSessionOwner` 的答案 |
| 2 | `internal/module/conversation/foreground.go`（新） | `inForeground(ctx, pid) (bool, error)`：第 4 節的 `ps`，經 `execstat`，有期限 | 解析用合成輸出；真的 `ps` 一條，放在私有 tmux（`-L`）：暫停的為 false、前景的為 true；清掉 `TMUX`、`TMUX_PANE`，等條件成立不用 sleep，結束只關那個 server |
| 3 | `internal/module/conversation/typed_owner.go`（新） | 從 `typed_submit.go` 搬出 `resolveClaudeOwner`、`paneIsUnique`（純搬移，獨立 commit），再改成 `resolveClaudeOwner(…, named)` 依第 2 節選 | 下表 |
| 4 | `typed_submit.go`、`typed_sendnow.go`、`typed_recall.go` | 傳入指名；拿掉「跟最近的那個比對」那一段；`/recall` 收 `expected_session_id` | 下表 |
| 4b | `typed_keys.go` | 打字前查前景；拒絕時 `keysSeen.forget`，重試安全 | 下表 |
| 5 | `internal/core/info_handler.go` | `sessions.named_owner.v1` | 真模組註冊後 `/api/info` 有它；模組停掉就沒有 |

`typedDeps` 的 `owners`（`agent.OwnerResolver`）改成步驟 1 的介面，前景查詢是另一個接縫（`typedDeps` 的一個函式），測試都用假的。送鍵一律用假的 executor。

三條路徑各測一次：

1. 兩個 pane，B 較新，指名 A → 鍵送到 A 的 pane；不指名 → 送到 B（今天）。
2. 指名的對話不在 → `owner_changed`，沒有任何鍵、沒有填字。
3. 等鎖期間 B 變成最新：指名 A 照送；不指名 → `owner_changed`（今天）。
4. 等鎖期間 A 搬到別的 pane 或結束 → `owner_changed`。
5. 只測盲打：在前景 → 照打；不在 → `not_in_front`，沒有任何鍵，同一個 id 可再送；查不出來 → 503，沒有任何鍵。一個 agent 與兩個 agent 各一次，指名與不指名各一次。
6. 有 mod 的三條路徑：前景查詢一次都不叫。
7. 指名的 A 不回答 mod 的讀取（被暫停）→ 沒有任何鍵。三條路徑各一條；既有測試已涵蓋的就引用，不重寫。
8. 最近的是 Codex、指名的是 Claude → 送給 Claude；不指名 → `not_claude`（今天）。

連同純搬移超過 800 行或 20 檔時，步驟 3 的純搬移拆成獨立 PR。

## PR 2：App（PR 1 合併後）

| 步驟 | 檔案 | 內容 |
|---|---|---|
| 1 | `useNexHostStore.ts` | 能力的 selector，照 `submit_reset` 的寫法 |
| 2 | `send.ts`、`terminal-adapter.ts` | `typedSendPort` 與 `typedRecall`（adapter 要把 session id 傳給收回）：一律帶 `expected_session_id`，只有明確沒宣告能力的 daemon 照今天 |
| 3 | `send-refusal.ts`、兩份語系檔 | `not_in_front`，`terminal: true`（只有一般送出會遇到） |
| 4 | `send.ts` 的 `RECALL_REASONS`、語系檔 | 收回的 `owner_changed`：「沒有拉回：終端機目前是另一個對話」 |

測試：有能力時一般送出與收回都帶；沒有時請求內容和今天逐字相同；新代碼有專用的字與到終端機的動作。`send-queue.ts` 不動。

## 檢查

PR 1：`go-changed`（`module/agent`、`module/conversation`、`core`）、`execstat-guard`（新增了外部指令）、`lint`、`arch-guard`。PR 2：`spa-full`（改到語系檔）、`spa-lint`、`tsc-force`、`arch-guard`。
