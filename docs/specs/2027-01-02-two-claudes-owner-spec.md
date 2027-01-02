# 同一個 tmux session 有兩個 Claude：送鍵給指名的那個（#4635）

## 1. 問題

daemon 送鍵前，用「整個 tmux session 裡最近一次回報 hook 的 Claude」當收件人。App 刻意停在它先顯示的對話。兩者不同時：

| 情況 | 今天 |
|---|---|
| A、B 在兩個 pane，App 顯示 A，B 比較新 | 一般送出不指名 → **文字打進 B**。收回 → 收的是 B 的佇列。立即送出指名 A → `owner_changed`，A 明明可以送 |
| A、B 在同一個 pane（Ctrl-Z 暫停 A 再開 B） | 依 hook 新舊選，不看誰在前景。有 mod 時不會誤送（下面），沒有 mod 時會打進前景的程式 |

**有 mod 時為什麼不會誤送**：填字後按 Enter、收回、立即送出，都在按鍵前（Enter 前最多 600 毫秒）向選定對話的 mod 讀過輸入框。不在前景的 TUI 會被系統暫停（背景行程讀寫終端機設定會收到 `SIGTTIN`／`SIGTTOU`），暫停的行程不會回答，所以一個鍵都不按。量過（Claude Code 2.1.358，私有 tmux，zsh）：Ctrl-Z 之後下 `bg`，它被叫醒後馬上又停住（shell 印 `suspended (tty output)`；0.25 秒一次取樣 60 次，`stat` 都是 `T`、`tpgid` 都是 shell 的、畫面沒有再變）。

**沒有 mod 時**（`keysSubmit`）：燈號閒置、10 秒沒看到 mod 就盲打文字再按 Enter。被暫停的 Claude 剛好符合這兩個條件，所以**只有一個 Claude 也會中**：暫停 A 超過 10 秒、前景是 shell 時，從 App 送出會把文字打進 shell 並按 Enter。這是讀程式推得的，沒有重現。

從 A 裡面開的 Claude（A 的子行程）不算第二個：`resolvePaneOwners` 只留沒有上層 agent 的行程，它也拿不到終端機。

## 2. 規則

1. **指名**（請求帶 `expected_session_id`）：在這個 tmux session 裡「已確認的擁有者」中找這個對話。找到就是它，不管誰比較新。找不到 → `owner_changed`，不打任何字。
2. **不指名**：照今天選最近回報的那個。舊的 App 不變。
3. **盲打前查前景**：`keysSubmit` 打字之前，選定的 Claude 必須在終端機前景，不論 pane 裡有幾個 agent、有沒有指名。不在 → 新代碼 `not_in_front`，不打任何字。查不出來 → `owner_lookup_failed`（503）。有 mod 的路徑不查，不多花時間。文字打完、按 Enter 之前再查一次：不在或查不出來 → 不按 Enter，回 `text_left_in_terminal`（文字已經打出去了）。
4. 三條路徑（`/submit` 與 `/submit-reset`、`/send-now`、`/recall`）用同一套。`/recall` 新增可省略的 `expected_session_id`，格式不對 → 400 `bad_expected_session_id`。

不採用 issue 提的「同一個 pane 有第二個 Claude 就拒絕」：暫停 A、在 B 裡工作時，送給 B 今天是通的，那樣會擋掉；而有 mod 時本來就不會誤送。

## 3. 鎖與再核對

順序不變：先找擁有者 → 取 pane 鎖、session 鎖 → **在鎖內用同一條規則再找一次** → `SessionID` 與 `TmuxPaneID` 必須和第一次相同，否則 `owner_changed` → `paneIsUnique`（不變）→ 其餘檢查。盲打的前景檢查也在鎖內，在登記這個 id 與最後一次讀燈號、mod 之前：查詢要花時間，燈號與 mod 要用查完之後的；還沒登記就拒絕，同一個 id 可以再送。

- 指名時兩次都找同一個對話，所以等鎖期間 B 回報 hook 不會讓請求失敗。不指名時照今天，換了人就拒絕。
- 鎖的對象是指名那個的 pane 與 session，和今天一樣只由擁有者決定。
- 請求 id 每個動作一個，只有同一個動作重試才重用，所以重播紀錄不必加上對話。

## 4. 怎麼知道誰在前景

`ps -o pgid= -o tpgid= -p <pid>`（分開寫：POSIX 模式的 GNU `ps` 會把逗號後面當成欄名），pid 是選定擁有者的行程（`PaneOwner.PID`）。`pgid == tpgid` 就是終端機的前景行程群組，tty 的輸入只給它。

量過：私有 tmux 裡暫停一個 `sleep` 再開另一個，暫停的 `pgid ≠ tpgid`（狀態 `T`），前景的相等（`S+`）；真的 Claude Code（2.1.358，私有 tmux）在前景時 `pgid == tpgid`（`S+`），按 Ctrl-Z 之後整個行程暫停（`T`），`tpgid` 變成 shell 的。Linux 的 `ps` 有相同欄位。

pid 沒有出現在輸出、欄位讀不懂、`ps` 失敗或逾時，都算查不出來。

它證明行程群組在前景，不證明 Claude 的輸入框正在收鍵：從 Claude 開的編輯器、`sudo` 另開的 pty 分不出來，和今天一樣。

## 5. App 要不要跟著指名

要，但分成第二張 PR，而且只對宣告新能力的 daemon 指名。

- **要**：今天不指名的送出會把給 A 的文字打進 B，使用者在 A 的畫面上看不到。
- **只對新 daemon**：舊 daemon 把指名比對「最近的那個」，A 不是最近的就拒絕。同一個 pane 或兩個 pane 有第二個 Claude 時，那個畫面就送不出去，比今天差。
- 新能力：`sessions.named_owner.v1`，和 `sessions.submit_reset.v1` 同樣的宣告方式與條件。
- **還不知道 daemon 有沒有這個能力時也指名**（`/api/info` 還沒讀到，或剛好讀失敗）：只有明確沒宣告的 daemon 才不指名。猜錯時，指名最壞是被舊 daemon 拒絕、沒有送出；不指名會送進別的對話。
- App 顯示 `not_in_front` 的文字：「沒有送出：這個對話在終端機裡不在前景（可能被暫停）」，附既有的「到終端機處理」。在第二張之前，App 不認得這個代碼，顯示既有的「沒有送出，請看終端機」，意思仍對。

行為改變：剛 `/clear`、App 還沒跟上的那一小段時間，一般送出今天會進新對話，指名後變成 `owner_changed`：那則留在畫面、看得到原因。App 跟上後換成新對話的畫面，舊對話的訊息不會自動改送。

## 6. 相容

| | 舊 daemon | 新 daemon |
|---|---|---|
| 舊 App | 今天 | 立即送出與帶指名的重送改成找得到 A；其他不指名的不變，只多了盲打前的前景檢查 |
| 新 App（第二張） | 明確沒宣告就不指名：今天 | 都指名 |

同一個位址的 daemon 降版、App 還記著舊能力的那一小段：送出會被舊 daemon 拿去比對「最近的那個」，A 不是最近的就被拒（不會送錯）；收回的欄位被忽略，等於今天。

## 7. 沒涵蓋

- 讀完輸入框到按鍵之間前景被切走（同今天）。
- 同一個對話在兩個 pane 各跑一個：照今天 `ambiguous_pane`。在同一個 pane 各跑一個：照今天當成一個。
- App 該顯示哪個對話（`useConversationOfPane`）不變。
- 停止（interrupt）走對話自己的 mod，本來就指名，不受影響。
