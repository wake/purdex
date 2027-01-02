# git 變更檢視第 7 期 plan：Gitea

spec：`docs/specs/2026-12-21-git-change-review-spec.md` §6「第 7 期，Gitea」。前兩期：`2026-12-21-git-change-review-phase5-plan.md`、`2026-12-22-git-change-review-phase6-plan.md`；這裡沒寫的規則都照那兩份。

使用者看到的：origin 在 Gitea 上的 repo，變更面板也有 PR 那一行（編號、標題、狀態、草稿）。有 checks 或未解決的留言時，同樣顯示數量、可以送回 agent。

## PR 切分

| PR | 內容 | 預估 | Task |
|---|---|---|---|
| 7a | daemon：認出 Gitea、執行 `tea`、`…/git/review` | 程式約 300 行＋測試約 450 行 | 1～4 |
| 7b | App：Gitea 不跟著檔案清單自動重查；兩句錯誤文字改成不指名 GitHub | 程式約 50 行＋測試約 120 行 | 5 |
| 7c | daemon：`…/git/review/feedback` 的 Gitea 版 | 程式約 180 行＋測試約 300 行 | 6 |

7a 與 7b 要進同一版：只出 7a 時，現有的 App 會在每次檔案清單更新時重查。7c 可以晚一版，之前 Gitea 的 feedback 回 `remote_unsupported`。

## 推翻的條文（原文 → 新文，隨 7a 改 spec §6）

- 原文：「由 `tea` 提供。動工前先驗證 `tea` 的輸出夠不夠；不夠就回報，不自行改用 REST。」
- 新文：「由 `tea api` 提供（只讀的固定路徑，登入留在 `tea` 手上，與 GitHub 那一半用 `gh api` 是同一種做法）。daemon 不自己拿權杖、不自己連 Gitea。」
- 理由（lead 判定）：那句要防的是 daemon 自己拿權杖打 API。`tea pulls list` 沒有草稿、checks 與分支篩選，不夠用。

## 依據：哪些量過、哪些是推論

**量過**（2027-01-02，伺服器 28.4.0，唯讀）：

- PR 的 `state` 只有 `open`、`closed`；合併看 `merged`（boolean）；草稿看 `draft`（boolean）；`html_url` 是 https；`head`、`base` 各有 `ref`、`sha`、`repo_id`。
- 沒有任何 check 的 commit，`/status` 回 `state: pending`、`total_count: 0`、`statuses: null`。**不能當成進行中。**
- `tea api` 遇到 HTTP 錯誤時**結束碼仍是 0**，錯誤內容在 stdout（404 是 JSON；429 是 HTML，由前面的代理回的）。加 `-i` 才有狀態碼，寫在 stderr。
- 登入名稱不存在、沒有設定檔：結束碼 1。
- `tea logins ls --output json`：陣列，鍵是 `name`、`url`、`ssh_host`、`user`、`default`；沒有登入時是空陣列、結束碼 0。
- 約 73 秒內 178 次請求就收到 429。這是下面「頻率」的依據。

**推論**（只讀過 Gitea v28.4.0 與 tea 主線的公開原始碼，**沒有用真資料驗過**）：

- check 的狀態值、`context`、`target_url` 的格式；review 與留言的結構、怎麼算已解決；429 有沒有帶 `Retry-After`。
- tea 裝的是開發版，原始碼與執行檔可能有差。

動工與驗收都**不對公司的 Gitea 發請求**。實作完要對一次真的伺服器時先問 lead，同意的那次最多 5 個請求、每個隔 10 秒以上。

## 怎麼判定 origin 是 Gitea

| 做法 | 好處 | 壞處 |
|---|---|---|
| **A. 看 `tea logins ls`（建議）** | 不用設定；登入過就能用，沒登入本來就查不到；不寫死網域 | 多一個本機行程（不連網，快取 60 秒） |
| B. 加設定項列出主機 | 明確 | 多一個要填的欄位；填了但沒登入還是不能用 |

建議 A。規則：

- `github.com` 照舊走 `gh`，不執行 `tea`。
- 其他主機：登入清單裡有 `url` 的主機或 `ssh_host` 與 origin 的主機相同（不分大小寫、不比 port）就是 Gitea。同一台有多個登入時取 `default`，沒有就取第一個。`url` 不是 `https://` 的登入不算。
- 沒有相符的登入、沒裝 `tea`、清單讀不出來：照舊回 `remote_unsupported`，App 不畫任何東西。**不回 `cli_missing`**，否則每個 GitLab 或自架 repo 都會多一行錯誤。
- origin 只決定「用哪個登入」；請求一律送到那個登入的 `url`，所以偽造的 origin 不能把權杖帶去別的主機。

## 登入、權杖與頻率

沿用第 5、6 期的規則（stderr 不記 log、origin 原始網址不進 log 與回應、只給管理權杖、外部文字清過才回、不寫檔）。另外：

1. **只執行兩種指令**：`tea logins ls --output json`，以及 `tea api -i --login <名稱> <路徑>`。路徑只有下面五種，都是 GET，不帶 `-X`、`-f`、`-F`、`-d`、`-H`、`-o`。不執行 `tea login`。
2. 工作目錄是 `/`（`tea` 會從所在目錄的 repo 猜登入）。環境照 `ghEnv` 的清法，再拿掉所有 `GITEA_` 開頭的變數（`tea` 會優先用環境變數裡的登入）。沒有 stdin。
3. **stderr 有回應標頭，可能含 cookie**：只在記憶體裡取狀態碼與 `Retry-After`，其餘丟掉。標頭的順序是隨機的，現有的 500 bytes 上限會切到，這個呼叫用 16 KiB。登入名稱與帳號也不進 log。
4. `tea` 的登入是 OAuth 而且快到期時，它會自己更新權杖並寫回自己的設定。這是 `tea` 的行為，daemon 不碰。
5. **頻率**：
   - 同一個分支 60 秒內不重查，成功與失敗都算（沿用 `cached`）；同時只有一個查詢。
   - 一次 PR 查詢最多 3 個請求；一次 feedback 最多再 6 個。全部依序送，不平行。
   - **每台主機任意 60 秒內最多 12 個請求**，獨立於上面各條的總上限；超過就回 `busy`，不排隊。
   - 收到 429：回 `rate_limited`，照 `Retry-After` 暫停（秒數或日期都認，夾在 1 分鐘到 1 小時之間），沒有就 15 分鐘。暫停期間不執行 `tea`。**任何失敗都不自動重試。**
   - App 不輪詢 Gitea（Task 5）。

## Reuse

| Need | Existing path:symbol | Decision | Reason |
|---|---|---|---|
| 找執行檔 | `gh.go:ghRunner.look` | extend：抽成 `lookCLI(name, bin, probe)`，兩邊共用 | 找法相同 |
| 執行、逾時、輸出上限 | `run.go:execCapped` | extend：多一個 stderr 上限的參數 | `tea` 要 16 KiB |
| 失敗分類 | `gh.go:ghRunner.run` | 另寫 `teaRunner.get` | `gh` 看結束碼，`tea` 看狀態碼，判斷沒有共通處 |
| 快取、單次查詢、64 筆上限 | `review.go:cached` | extend：鍵加上主機 | 現在只有 owner/repo，兩台主機同名的 repo 會混到 |
| 限流暫停 | `module.go:limitedUntil`、`ghPaused` | extend：改成每台主機一個時間 | Gitea 的 429 不該停掉 `gh`，反過來也是 |
| 同時執行的名額 | `ghSem` | reuse | 總共 2 個，兩邊合用 |
| 清理文字與連結 | `clean.go:clean`、`cleanURL` | reuse | 同一種外部內容 |
| 回應型別 | `Review`、`Checks`、`Feedback`、`Thread` | reuse，只有 `provider` 不同 | 契約相同 |
| App 的那一行 | `ReviewLine.tsx` | 不改 | 沒有寫 GitHub 字樣或圖示 |

## Task 1：契約與 spec（7a）

- `provider` 多一個值 `"gitea"`，其餘欄位不變。沒有 check 時**不帶 `checks`**。能力名不變。
- 更新 spec §6（上面的原文 → 新文，加上判定規則與頻率）。

錯誤碼，全部沿用：

| 情況 | 錯誤碼 |
|---|---|
| 沒有相符的登入、沒裝 `tea` | `remote_unsupported` 404 |
| 狀態碼 401 | `cli_unauthenticated` 503 |
| 狀態碼 429，或暫停中 | `rate_limited` 503 |
| 超過每分鐘上限、等不到名額 | `busy` 503 |
| 逾時 | `provider_timeout` 504 |
| 403、404、5xx、其他狀態碼、結束碼不是 0、沒有狀態碼、本文不是預期的 JSON、輸出超過上限 | `provider_failed` 502 |

## Task 2：認出 Gitea（7a）

- `gitea_login.go`：`teaLogin{name, base string}`；`(teaRunner) login(ctx, host) (teaLogin, bool)`。清單快取 60 秒，讀失敗也算（當成沒有登入）。
- `locate` 不再自己擋非 GitHub 的主機，改回傳 `remoteInfo` 加上 `provider` 與登入；名額照舊先放掉 git 的，再執行 `tea`。

測試：`url` 主機相符、`ssh_host` 相符、大小寫、帶 port；多個登入取 `default`；`http://` 的登入不算；沒有相符、空陣列、壞 JSON、找不到 `tea` 都是 `remote_unsupported`；`github.com` 不執行 `tea`；60 秒內只讀一次清單。

## Task 3：執行 `tea` 與解析（7a）

`tea.go`：`(teaRunner) get(ctx, tag, login, path string, out any) error`。單次 15 秒，一次查詢合計 20 秒。狀態碼取 stderr 裡第一個符合 `HTTP/<版本> <三位數>` 開頭的行（前面可能有 `tea` 自己的提示）。

`review(ctx, login, owner, repo, branch)`，依序：

1. `repos/<o>/<r>/pulls?state=open&limit=50&head=<分支>`
2. 沒找到才問 `repos/<o>/<r>/pulls?state=all&sort=recentupdate&limit=50&head=<分支>`
3. 找到才問 `repos/<o>/<r>/commits/<head.sha>/status?limit=50`

- `head` 篩選在 28.4.0 **沒有**（會被忽略），較新的版本才有。所以不管有沒有篩過，都自己比對 `head.ref` 等於分支、`head.repo_id` 等於 `base.repo_id`，取編號最大的。
- 分支與 owner、repo 都做網址編碼；`sha` 只接受 40 或 64 個十六進位字元，否則 `provider_failed`。
- `state`：`merged` 為真是 `merged`，否則照 `state`；`draft` 照搬。標題與連結經 `clean`、`cleanURL`。
- 第 3 步失敗時整個請求失敗，與 GitHub 一致。

check 的歸類（推論，依 v28.4.0 原始碼；同一個 `context` 伺服器只回最新一筆）：

| `status` | 算成 |
|---|---|
| `success` | passed |
| `pending`、`running`（較新版本才有） | pending |
| `failure`、`error`、`warning` | failed（Gitea 自己合併狀態時，`warning` 也算失敗） |
| `skipped`、不認得的值 | 不計 |

- 名稱是 `context`。Gitea Actions 的 `target_url` 是相對路徑：`/` 開頭而且不是 `//` 的，前面補上登入 `url` 的協定與主機；再過 `cleanURL`。
- `total_count` 是 0，或 `statuses` 是空的：不帶 `checks`。

測試（假的 `tea` 是測試寫的 shell script，不連網；資料全是手寫的假資料）：參數、環境（`GITEA_` 開頭的都不見）、工作目錄；錯誤碼表每一列，含「結束碼 0 但狀態碼 404／429／500」與 HTML 本文；狀態碼前面有其他行；標頭超過 500 bytes 時仍讀得到 `Retry-After`；開著的優先、沒有才問全部；fork 的同名分支不算；草稿、已合併、已關閉；歸類表；相對、`//`、`http`、`javascript:` 連結；`total_count` 0 不帶 `checks`；假權杖放在 stderr 標頭、本文與 origin 網址，回應與 log 都找不到。

## Task 4：頻率與接線（7a）

- `limitedUntil` 改成以主機為鍵；`cached` 的鍵加主機；`errRateLimited` 可帶暫停時間。
- 每台主機 60 秒 12 個請求的計數，在 `get` 執行前檢查，**不看是哪個功能呼叫的**。
- `execstat` 標籤：`tea.logins`、`tea.pulls`、`tea.status`、`tea.reviews`、`tea.comments`。

測試：Gitea 被限流不影響 `gh`，反過來也是；兩台主機同名的 repo 不共用結果；`Retry-After` 是秒數、日期、過大、過小、沒有；暫停期間不執行 `tea`；第 13 個請求不送出；失敗後不重試；同一分支同時來兩個只查一次。時間用注入的時鐘，不睡。

## Task 5：App（7b）

現況：PR 那一行在檔案清單每次更新時都會重查（agent 做完一輪就會更新），有 check 進行中時另外每 60 秒重查。GitHub 維持不變。

上一次的結果是 `provider: "gitea"` 時：

- 只在這些時候查：面板開啟或分頁回到前面、換了分支、使用者按重新整理。檔案清單自動更新時不查，也不設 60 秒的計時器。
- 第一次還不知道是哪一家，照現在的時機查一次。回錯誤時沿用上一次知道的 provider；還不知道的話也不自動重查。

錯誤文字（兩份語系檔）。`cli_missing` 只會出現在 GitHub，不改：

| 鍵 | 現在 | 改成 |
|---|---|---|
| `cli_unauthenticated` | 這台主機的 gh 還沒登入 | 這台主機還沒登入 Git 服務 |
| `rate_limited` | GitHub 暫時限流，稍後再試 | Git 服務暫時限流，稍後再試 |

圖示與版面不改。

測試：`useGitReview` 在兩種 provider 下，清單更新、換分支、回到前面、按重新整理、有進行中的 check 各會不會查；切分頁再切回；語系檔齊全。改到語系檔，PR 層跑 `spa-full`。

## Task 6：feedback（7c）

`feedback` 先拿 PR（共用快取），再依序：

1. `repos/<o>/<r>/pulls/<編號>/reviews?limit=50`
2. 有行內留言（`comments_count` 大於 0）、不是還沒送出的（`PENDING`）review，取最新 5 個，各問一次 `repos/<o>/<r>/pulls/<編號>/reviews/<id>/comments`

（28.4.0 沒有「一次拿全部留言」的端點。）

- 一串留言＝同一個 review、同一個檔案、同一行（`position`，是 0 就用 `original_position`）。回覆與原留言在同一個 review 裡。依建立時間排序；伺服器回的順序是隨機的。
- 串裡任一則有 `resolver` 就是已解決，不列。
- 數量與長度上限照第 6 期。
- **checks 只給名稱與連結，`log` 一律空字串。** Gitea 有依 job 下載 log 的端點，但回的是整份 log，失敗段落怎麼標記沒有真資料可以確認，不猜。
- `outdated` 一律 `false`：這一版的 API 不說留言是否過時。

測試：歸串、排序、已解決、`PENDING` 不列、只問最新 5 個、回覆、`position` 為 0、作者是 null；請求數不超過 6；控制字元與假權杖；沒有 PR 時不多問。

## 已知限制

- checks、留言、`Retry-After` 都沒有用真資料驗過，有資料時才會顯示。
- 28.4.0 沒有分支篩選：只看最新 50 個開著的與最近更新的 50 個。更舊的 PR 會顯示成沒有 PR。程式裡標 `shortcut:`。
- 超過 50 個 check 時只算前 50 個；超過 50 個 review 時只看得到最舊的 50 個。
- 只看最新 5 個有行內留言的 review；過時的留言分不出來。
- 從別的 fork 開的 PR 不算，與 GitHub 相同。
- 走反向代理子路徑的 Gitea（`https://host/git/`），相對連結可能補不對，這時會是打不開的連結。

## 驗證

- 每個 task 先寫失敗的測試。Go：`internal/module/git` 與直接使用它的套件、`./internal/execstat/`、lint、arch-guard；快取與計數改到鎖，這個套件加 `-race`。
- 真的伺服器：見上，先問 lead。沒有同意就照實寫「沒有對過真的伺服器」。

## 不做

- 在 Gitea 上建立、回覆、標成已解決、重跑：這條線只讀。
- GitLab、Bitbucket、Forgejo 的特別處理。
- 設定介面。
