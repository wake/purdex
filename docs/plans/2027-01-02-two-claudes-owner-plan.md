# 計畫：送鍵給指名的那個 Claude（#4635）

規格：`docs/specs/2027-01-02-two-claudes-owner-spec.md`。兩張 PR，都先紅再改。

## PR 1：daemon

| 步驟 | 檔案 | 內容 | 測試 |
|---|---|---|---|
| 1 | `internal/module/agent/session_owners.go`（新） | `SessionOwners(ctx, code) ([]PaneOwner, error)`：一次 `OwnerPass`，回這個 tmux session 全部已確認的擁有者，最近的排最前（`betterOwner`）。錯誤規則同 `resolveSessionOwnerErr`：走不完就是錯誤，不回部分結果 | 兩個 pane、同一個 pane、pane 中途搬走、逾時是錯誤；第一個等於 `ResolveSessionOwner` 的答案 |
| 2 | 同上 | `ForegroundOf(ctx, pids) (map[int]bool, error)`：第 4 節的 `ps`，經 `execstat`，有期限。沒列出的 pid 不在 map 裡 | 解析用合成輸出；一條用真的 `ps` 讀測試自己 |
| 3 | `internal/module/conversation/typed_owner.go`（新） | 從 `typed_submit.go` 搬出 `resolveClaudeOwner`、`paneIsUnique`（純搬移，獨立 commit），再改成：`resolveClaudeOwner(…, named)` 依第 2 節選；`inFront` 在同 pane 有別的擁有者時才查前景 | 下表 |
| 4 | `typed_submit.go`、`typed_sendnow.go`、`typed_recall.go` | 傳入指名；拿掉「跟最近的那個比對」那一段；`/recall` 收 `expected_session_id` | 下表 |
| 5 | `internal/core/info_handler.go` | `sessions.named_owner.v1` | 真模組註冊後 `/api/info` 有它；模組停掉就沒有 |

`typedDeps` 的 `owners`（`agent.OwnerResolver`）改成步驟 1 的介面，前景查詢是另一個接縫，測試都用假的。送鍵一律用假的 executor。

三條路徑各測一次：

1. 兩個 pane，B 較新，指名 A → 鍵送到 A 的 pane；不指名 → 送到 B（今天）。
2. 指名的對話不在 → `owner_changed`，沒有任何鍵、沒有填字。
3. 等鎖期間 B 變成最新：指名 A 照送；不指名 → `owner_changed`（今天）。
4. 等鎖期間 A 搬到別的 pane 或結束 → `owner_changed`。
5. 同一個 pane：選定的在前景 → 照送；別的在前景 → `other_agent_in_front`，沒有任何鍵；查不出來 → 503，沒有任何鍵。
6. pane 裡只有一個 agent → 前景查詢一次都不叫。
7. 前景的是 Codex → 同第 5 條拒絕。
8. 最近的是 Codex、指名的是 Claude → 送給 Claude；不指名 → `not_claude`（今天）。

## PR 2：App（PR 1 出版後）

| 步驟 | 檔案 | 內容 |
|---|---|---|
| 1 | `useNexHostStore.ts` | 能力的 selector，照 `submit_reset` 的寫法 |
| 2 | `send.ts` | `typedSendPort` 與 `typedRecall`：daemon 有能力時一律帶 `expected_session_id`，沒有時照今天 |
| 3 | `send-refusal.ts`、兩份語系檔 | `other_agent_in_front`，`terminal: true` |

測試：有能力時一般送出與收回都帶；沒有時請求內容和今天逐字相同；新代碼有專用的字與到終端機的動作。`send-queue.ts` 不動。

## 檢查

PR 1：`go-changed`（`module/agent`、`module/conversation`、`core`）、`execstat-guard`（新增了外部指令）、`lint`、`arch-guard`。PR 2：`spa-full`（改到語系檔）、`spa-lint`、`tsc-force`、`arch-guard`。
