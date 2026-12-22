# git 變更檢視第 5 期 plan：GitHub PR 與 checks

spec：`docs/specs/2026-12-21-git-change-review-spec.md` §6（這份 plan 同時把第 5 期的契約定稿，見 Task 1）。codex 帶 spec 審過一輪（job `task-mxx3dr7x-mm16r1`，6 條），全部採納，已寫進各 task。測試照專案三層，每個 task 先寫失敗的測試，一個 commit。

## PR 切分

| PR | 內容 | Task |
|---|---|---|
| 5a | daemon：`GET …/git/review` | 1～4 |
| 5b | App：控制列下的 PR 一行 | 5～6 |

## 登入、權杖與頻率（lead 要求先回答）

1. **用什麼身分**：執行主機上現成的 `gh`，用它目前的登入帳號。daemon 不讀 `gh` 的設定檔、不讀鑰匙圈、不自己存權杖。
2. **權杖在哪裡**：只在 `gh` 自己的行程裡，連 daemon 都拿不到。`gh` 的錯誤輸出不記 log、不進回應，只用來分類；log 只寫分類與結束碼。origin 網址可能內含帳密（`https://token@github.com/…`），所以原始網址也不進 log、回應與錯誤訊息，只取出 owner 與 repo。
3. **傳到 App 的內容**：PR 的編號、標題、連結、狀態、是否草稿，checks 的數量，失敗項目的名稱與連結。不傳：GitHub 帳號、原始網址、PR 內文與留言、`gh` 的輸出。整個端點只給管理權杖：不加進手機的允許清單（`cmd/pdx/device_scope.go`），handler 自己也檢查一次。
4. **頻率與限流**：
   - 同一個 repo＋分支的結果快取 60 秒，成功與失敗都算；同時只有一個請求在跑，其他人等同一個結果。「重新整理」也不越過快取。
   - 一次查詢是一個 GraphQL 請求（沒有 open 的 PR 時兩個），實測每個 1 點，每小時額度 5,000。一個分支一小時最多 60 次查詢。
   - App 只在面板開著、分頁在前、而且有 pending 時每 60 秒問一次；其他時候跟著清單的重新整理問，多數落在快取裡。
   - 被限流時，這台主機 15 分鐘內不再執行 `gh`，直接回 `rate_limited`。`gh` 不把 `Retry-After` 交出來，所以用固定時間。
5. **不跳授權視窗**：只執行 `gh pr list`，不執行 `gh auth` 的任何指令；`GH_PROMPT_DISABLED=1`、沒有 stdin。權杖存在鑰匙圈的主機由 `gh` 自己讀；額度線實測過 launchd 底下讀不跳視窗，從 SSH 起的 daemon 讀不到，結果就是 `cli_unauthenticated`。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 執行外部程式：逾時、輸出上限、計數 | `internal/module/git/run.go:runner.run` | extend：把「啟動並收輸出」抽成 `execCapped`，git 與 gh 共用 | 行為相同，差在固定參數與 stderr 能不能記 | `run.go:61-100` |
| 對話的工作目錄、repo | `handler.go:ownerCwd`、`repo.go:openRepo` | reuse | 同一套定址與檢查 | `handler.go:handleWorktrees` |
| git 的名額 | `module.go:begin` | reuse，只包住讀分支與 origin | 網路請求不能占住兩個 git 名額 | `module.go:101` |
| 同一個查詢只跑一次 | `module.go:status` 的 `flight` | 照樣另寫：結果型別不同，而且要留 60 秒 | `flight` 綁 `*Status`、完成即刪 | `module.go:116-138` |
| 只給管理權杖 | `internal/module/jobs/control.go:adminOnly` | 照樣寫一份 | 各模組各自一份是現有做法（jobs、pool、devices） | `jobs/control.go:34`、`pool/control.go:37` |
| 找得到 `gh` | 沒有合用的 | new：先查 PATH，再查 `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin` | `tmuxenv.Prepare` 只在找不到 tmux 時才補 PATH；`dev/toolpath.go:lookTool` 是 dev 模組的內部函式，還會帶進 nvm 的目錄 | `tmuxenv.go:119`、`toolpath.go:lookTool` |
| App 的狀態放在元件外 | `lib/git-review/changes-memory.ts` | 照樣寫一個小的 `review-memory.ts` | 失敗與更新時機跟清單無關，混進去會讓清單的狀態機更複雜 | `changes-memory.ts` |
| 開連結 | `lib/link-open.ts:openLinkByClick` 加 `appLinkDeps` | reuse | 協定檢查在 `openLinkByClick`，`openExternal` 本身不檢查；一般點擊開 App 內的瀏覽器分頁，按 Shift 或 ⌘ 開系統瀏覽器，跟 App 其他連結一致 | `link-open.ts:10-20` |
| pane 釋放時清掉記憶 | `lib/conversations/pane-release.ts` | extend：多清 `review-memory` | `changes-memory` 已接在這裡 | `pane-release.ts` |

## Task 1：契約定稿（5a）

`GET /api/conversations/{provider}/{session_id}/git/review`

```json
{"provider": "github",
 "pr": {"number": 12, "url": "https://github.com/o/r/pull/12", "title": "…", "state": "open", "draft": false},
 "checks": {"passed": 5, "failed": 1, "pending": 0, "failing": [{"name": "ci / lint", "url": "https://…"}]}}
```

- `state`：`open`、`merged`、`closed`。沒有 PR 或 detached：`"pr": null`，沒有 `checks`。PR 沒有任何 check：三個數字都是 0。
- 用 `gh pr list --head=<分支> --state open --limit 30 --json number,url,title,state,isDraft,isCrossRepository,statusCheckRollup -R <owner>/<repo>`；沒有 open 的才再問一次 `--state all --limit 10`。只問一次 `all` 會在分支重用很多次時漏掉較舊但仍 open 的 PR。取代 spec 草稿的 `pr view` 加 `pr checks`：PR 與 checks 一起回來，沒有 PR 時是空陣列而不是要解析的錯誤；帶 `-R` 時 `gh` 不看工作目錄，repo 自己的設定影響不到它；分支名是旗標的值，`-` 開頭或純數字都不會被當成別的東西。
- 只算同一個 repo 的 PR（別人的 fork 可能有同名分支），取最新的一個。
- 所有連結（PR 與 check）不是 `https://` 開頭的一律給空字串，App 對空字串不畫成連結。
- 錯誤碼：`cli_missing` 503、`cli_unauthenticated` 503、`rate_limited` 503、`remote_unsupported` 404（沒有 origin，或不是 github.com）、`provider_timeout` 504、`provider_failed` 502；等不到名額是 `busy` 503。定址與 repo 的錯誤（`bad_session_id`、`session_not_live`、`owner_lookup_failed`、`not_a_repo`、`git_timeout` 等）與其他 git 端點相同，另加 `forbidden` 403。草稿裡的 `provider_unsupported` 改名，因為對話的 provider 不支援時已經用了這個字。
- 能力名 `git.review.v1`。

同一個 commit 更新 spec §6。

## Task 2：origin 與分支（5a）

`internal/module/git/remote.go`：`parseRemote(url) (host, owner, repo string, ok bool)`。支援 `git@host:o/r(.git)`、`ssh://[user@]host[:port]/o/r`、`https://[user[:pw]@]host[:port]/o/r`。owner 與 repo 只接受 `^[A-Za-z0-9_][A-Za-z0-9._-]*$`；路徑不是剛好兩段就不支援。host 比對不分大小寫。

讀取：`git config --get remote.origin.url` 會漏掉 `insteadOf`，用 `git remote get-url origin`；分支用 `git symbolic-ref --short -q HEAD`。

測試：各種寫法、帶帳密的網址只留下 owner 與 repo、`-` 開頭、多一段路徑、空字串、非 GitHub 主機、`insteadOf`、detached、沒有 origin。

## Task 3：執行 gh 與解析（5a）

- `run.go` 抽出 `execCapped(ctx, tag, exe, dir, env, args) (out, stderr []byte, err error)`；`runner.run` 的行為與現有測試都不變。
- `gh.go`：`ghRunner{bin string}`。工作目錄是 `/`。環境是 `gitenv.Clean` 之後拿掉 `GH_REPO`、`GH_HOST`、`GH_DEBUG`、`DEBUG`，加上 `GH_PROMPT_DISABLED=1`、`GH_NO_UPDATE_NOTIFIER=1`、`GH_NO_EXTENSION_UPDATE_NOTIFIER=1`、`GH_PAGER=cat`、`NO_COLOR=1`。15 秒逾時。
- 錯誤分類：找不到執行檔 → `cli_missing`；結束碼 4，或 stderr 有 `HTTP 401` → `cli_unauthenticated`；stderr 有 `rate limit`（不分大小寫）或 `HTTP 429` → `rate_limited`；逾時 → `provider_timeout`；其他（包含 JSON 解析失敗、輸出超過上限）→ `provider_failed`。
- checks 的歸類：`CheckRun` 沒有 `COMPLETED` → pending；`SUCCESS` → passed；`NEUTRAL`、`SKIPPED` 不計；其餘結論 → failed。`StatusContext`：`SUCCESS` → passed；`PENDING`、`EXPECTED` → pending；其餘 → failed。同一個 workflow＋名稱有多筆時只算開始時間最晚的（重跑會留下舊的）。`failing` 最多 50 筆，名稱最長 200 字元。

測試（假的 `gh` 是測試寫出來的 shell script，不碰網路與真的登入）：參數、環境、工作目錄；每一種錯誤；歸類表；重跑；有 open 時不問第二次，沒有時才問；fork 的同名分支不算；非 `https` 的 PR 與 check 連結是空字串；PATH 找不到但在探測目錄裡的 `gh` 用得到。**以可辨識的假權杖出現在 stderr 與 origin 網址裡，檢查回應與擷取到的 log 都沒有它。**

## Task 4：快取、限流與路由（5a）

- `review.go`：以 `owner/repo` 加分支為鍵，60 秒，最多 64 筆，過期的先清。同鍵的請求共用一個進行中的查詢；查詢用自己的 context，某個呼叫者離開不影響其他人。同時執行的 `gh` 最多 2 個，等待超過 5 秒回 `busy`。
- 限流：記一個「這之前不再問」的時間，15 分鐘；期間新的查詢直接回 `rate_limited`，還在快取裡的成功結果照常回。
- 讀分支與 origin 用 git 名額，讀完就放掉再執行 `gh`。
- `adminOnly`；`module.go` 註冊路由；`info_handler.go` 加能力名；真模組註冊後 `/api/info` 看得到的測試。

測試：60 秒內只執行一次、過期再執行、錯誤也快取、並行只執行一次、呼叫者取消不影響其他人、限流期間不執行、`gh` 卡住時 `git/status` 照樣有回應；裝置、主機身分、一次性票證都是 403。並行的測試帶 `-race`。

## Task 5：App 的資料（5b）

- `api.ts`：`fetchGitReview`。
- `review-memory.ts`：每個 pane＋對話一份 `{review?, error?}`，切分頁回來先顯示舊的。同時只有一個請求，過期的回應丟掉。
- `useGitReview`：面板在前時，每次清單拿到新的狀態就問一次；有 pending 時每 60 秒問一次；分頁在背景或面板關閉就停。主機沒有 `git.review.v1` 就不問。
- `pane-release.ts`：釋放 pane 時取消進行中的請求並清掉記憶，跟 `changes-memory` 同一處。

測試：上述每一個時機、背景時計時器停止、過期回應、能力不存在、pane 釋放後狀態與請求都清掉。

## Task 6：App 的一行（5b）

控制列下方一行，有 PR 才出現：狀態圖示（open、draft、merged、closed 用 Phosphor 的 `GitPullRequest`、`GitMerge`，顏色照 token）、`#12` 連結、標題（截斷）、通過與失敗與進行中的數字（0 的不畫）。點失敗的數字，下方展開失敗項目的名稱，各是一個連結。

錯誤：`remote_unsupported` 與沒有 PR 時什麼都不畫；其他錯誤一行淡色文字，說明是沒裝 `gh`、沒登入、被限流，或讀不到。舊的結果還在時只顯示舊的結果。

測試：四種狀態、數字為 0、展開與收起、連結走 `openLinkByClick`、空連結只有文字、每一種錯誤、兩份語系檔。最後用隱藏的 Electron 視窗截寬窄各一張。

## 已知限制

- 只支援 origin 在 github.com，而且 PR 開在同一個 repo。從 fork 開到上游的 PR 看不到。
- 用本地分支名找 PR；推上去時改了名字就找不到。
- 超過 100 個 checks 的 PR 只算 `gh` 回的前 100 個。
- `gh pr list --head` 不能指定「哪個 repo 的分支」，fork 的同名分支是拿到結果之後才排除的。同名分支在 fork 上比我們新的 PR 有 30 個以上還開著（或不分狀態 10 個以上）時，同一個 repo 的那一個排不進結果，會顯示成沒有 PR。
- 失敗項目清單的展開狀態放在元件裡，切分頁回來會收起。
- 「被限流後不再執行 `gh`」從 daemon 記下限流的那一刻起算：當時已經在執行的另一個 `gh`（同時最多兩個），或剛好在那一瞬間通過檢查的一個，不會被擋下，最多多送出一次查詢。

## 依 review 補的（5a 第一張）

- 環境多拿掉 `CLICOLOR_FORCE`、`GH_FORCE_TTY`：它們會蓋過 `NO_COLOR`，讓 `--json` 的輸出帶顏色碼而解析失敗。
- stderr 有 `abuse detection` 也算 `rate_limited`（GitHub 舊版的次級限流訊息；新版的 `secondary rate limit` 本來就含 `rate limit`）。
- checks 去重的鍵多一個種類：同名的 `StatusContext` 與 app 貼的 `CheckRun`（沒有 workflow）是兩個 check。開始時間用時間比，不用字串比。

## 依 review 補的（5a 第二張）

- 每啟動一個 `gh` 行程之前都看一次限流（`ghRunner.paused`）：查詢等名額的期間、或它的兩次查詢（open、all）之間別的查詢被限流時，它不再啟動 `gh`，直接回 `rate_limited`。
- 15 分鐘從 `gh` 回報限流的那一刻起算：暫停期間被擋下的查詢不會把它往後推。
- 快取滿了而且每一筆都還在跑時，新的鍵不加進去，回 `busy`：64 筆的上限在任何時候都成立，等名額的 goroutine 也跟著有上限。

## 依 review 補的（5b）

- 記憶多記一個「位置」（repo 根目錄＋分支）：換了分支或換了 repo，舊的 PR 與錯誤立刻丟掉，不等新的答案。原本換分支後新的查詢失敗時，會繼續顯示舊分支的 PR。
- 面板回到前景、主機的能力資訊晚到時，也各問一次。
- 失敗的數字只有在有失敗項目名稱時才是按鈕；只有 `https://` 開頭的網址才畫成連結，其他只有文字。
- 狀態圖示的提示文字掛在外層的 `span`（掛在 svg 上不會出現提示）；沒有連結的文字與截斷記號要有自己的顏色（截圖時發現深色主題下看不見）。
- 沒有列出的錯誤碼（斷線、權限不足、其他）一律顯示「讀不到」，只有 `remote_unsupported` 不畫：空白會被讀成「沒有 PR」。（R1）
- 「位置」在畫的時候也核對：面板把目前狀態的位置交給這一行，記住的答案不是這個位置就不畫。只在發問時核對的話，換分支後會有一個畫面先畫出舊分支的 PR。（攻擊輪）
- 網址不是字串（別種形狀的回應）時當成沒有連結，不讓整個面板因此壞掉。回應的其他欄位照 `git.review.v1` 的契約直接使用，不另外寫驗證器，跟 `fetchGitStatus` 一樣。（攻擊輪）
- 輪詢失敗後一分鐘再試：舊的答案還留著、裡面還有進行中的 checks 就繼續每 60 秒問。原本失敗一次就停到下一次檔案清單更新，與 spec §6「有 pending 時每 60 秒重查」不合。請求還在路上時不另外再問。（critic）

## 不做

- 自己呼叫 GitHub API、自己存權杖、Webhook。
- 在 App 裡合併、關閉、重跑：這條線只讀。
- 手機。
