# 同一個 tmux session 有兩個 Claude：送鍵給指名的那個（#4635）

## 1. 問題

daemon 送鍵前，用「整個 tmux session 裡最近一次回報 hook 的 Claude」當收件人。App 刻意停在它先顯示的對話。兩者不同時：

| 情況 | 今天 |
|---|---|
| A、B 在兩個 pane，App 顯示 A，B 比較新 | 一般送出不指名 → **文字打進 B**。收回 → 收的是 B 的佇列。立即送出指名 A → `owner_changed`，A 明明可以送 |
| A、B 在同一個 pane（例如 Ctrl-Z 暫停 A 再開 B） | 依 hook 新舊選，不看誰在前景。選到背景的那個時，文字由它的 mod 填，Enter 卻打到前景的那個 |

從 A 裡面開的 Claude（A 的子行程）不算第二個：`resolvePaneOwners` 只留沒有上層 agent 的行程，它也拿不到終端機。

第二種沒有在真的 Claude Code 上重現；「誰收到按鍵」在私有 tmux 上用一般行程量過（第 4 節）。

## 2. 規則

1. **指名**（請求帶 `expected_session_id`）：在這個 tmux session 裡「已確認的擁有者」中找這個對話。找到就是它，不管誰比較新。找不到 → `owner_changed`，不打任何字。
2. **不指名**：照今天選最近回報的那個。舊的 App 不變。
3. **前景**：選定的 pane 裡有兩個以上已確認的 agent（任何種類）時，只有選定的那個在前景才送。別的在前景 → 新代碼 `other_agent_in_front`，不打任何字。查不出來 → `owner_lookup_failed`（503，今天查擁有者失敗就是這個）。pane 裡只有一個 agent 時不查，不多花時間。
4. 三條路徑（`/submit` 與 `/submit-reset`、`/send-now`、`/recall`）用同一套。`/recall` 新增可省略的 `expected_session_id`，格式不對 → 400 `bad_expected_session_id`。

不採用 issue 提的「同一個 pane 有第二個 Claude 就拒絕」：暫停 A、在 B 裡工作時，送給 B 今天是通的，那樣會擋掉。

## 3. 鎖與再核對

順序不變：先找擁有者 → 取 pane 鎖、session 鎖 → **在鎖內用同一條規則再找一次** → `SessionID` 與 `TmuxPaneID` 必須和第一次相同，否則 `owner_changed` → `paneIsUnique`（不變）→ 前景檢查 → 其餘檢查。

- 指名時兩次都找同一個對話，所以等鎖期間 B 回報 hook 不會讓請求失敗。不指名時照今天，換了人就拒絕。
- 鎖的對象是指名那個的 pane 與 session，和今天一樣只由擁有者決定。
- 前景檢查在鎖內，和今天的 `paneIsUnique` 同一個位置。填字到 Enter 之間前景仍可能被人切走，這段今天也沒有保護，不在這張處理。

## 4. 怎麼知道誰在前景

`ps -o pid=,pgid=,tpgid= -p <pids>`，pid 是已確認擁有者的行程。`pgid == tpgid` 就是終端機的前景行程群組，tty 的輸入只給它。

量過：私有 tmux 裡暫停一個 `sleep` 再開另一個，暫停的 `pgid ≠ tpgid`（狀態 `T`），前景的相等（`S+`）；真的 Claude Code（2.1.358）在前景時 `pgid == tpgid == 自己的 pid`。Linux 的 `ps` 有相同欄位。

選定的 pid 沒有出現在輸出、欄位讀不懂、`ps` 失敗或逾時，都算查不出來。

## 5. App 要不要跟著指名

要，但分成第二張 PR，而且只對宣告新能力的 daemon 指名。

- **要**：今天不指名的送出會把給 A 的文字打進 B，使用者在 A 的畫面上看不到。
- **只對新 daemon**：舊 daemon 把指名比對「最近的那個」，A 不是最近的就拒絕。同一個 pane 或兩個 pane 有第二個 Claude 時，那個畫面就送不出去，比今天差。
- 新能力：`sessions.named_owner.v1`，和 `sessions.submit_reset.v1` 同樣的宣告方式與條件。
- App 顯示 `other_agent_in_front` 的文字：「沒有送出：終端機前景是另一個對話」，附既有的「到終端機處理」。在第二張之前，App 不認得這個代碼，顯示既有的「沒有送出，請看終端機」，意思仍對。

行為改變：剛 `/clear`、App 還沒跟上的那一小段時間，一般送出今天會進新對話，指名後變成 `owner_changed`：那則留在畫面、看得到原因。App 跟上後換成新對話的畫面，舊對話的訊息不會自動改送。

## 6. 相容

| | 舊 daemon | 新 daemon |
|---|---|---|
| 舊 App | 今天 | 立即送出與帶指名的重送改成找得到 A；其他不指名的不變，只多了前景檢查 |
| 新 App（第二張） | 沒有能力就不指名：今天 | 都指名 |

## 7. 沒涵蓋

- 填字到 Enter 之間前景被切走（同今天）。
- 同一個對話在兩個 pane 各跑一個：照今天 `ambiguous_pane`。
- App 該顯示哪個對話（`useConversationOfPane`）不變。
- 停止（interrupt）走對話自己的 mod，本來就指名，不受影響。
