# `pdx test` 不把秘密環境變數帶進測試行程（#4683）

## 起因與目標

一條測試失敗時印出測試行程的整份環境，裡面有送出者的權杖，於是寫進了 log、工作紀錄與對話。
目標：送出者環境裡名稱或格式像秘密的變數（規則見決定 1）不進測試行程，測試再怎麼印也印不出來。

**防的是意外印出，不是惡意程式**：快車道的指令以送出者的帳號、在送出者的工作樹、用真的 `HOME` 執行，本來就讀得到那個帳號的檔案。隔離不在這張的範圍。

## 現況

### 環境從哪裡來

| 路徑 | 測試行程的環境 | 依據 |
|---|---|---|
| 本機快車道（`local` 的 task、`--adhoc`） | **送出者的整份環境**，只把 task 的 `NAME=value` 蓋上去 | `cmd/pdx/test_cmd.go:46` → `internal/wwd/testcmd/run.go:174`、`adhoc.go:56` → `internal/wwd/fastlane/fastlane.go:156`、`:407`（`withTaskEnv`）→ `direct.go:89` |
| 本機排隊 | wwd 行程的環境，經**放行清單** | `cmd/wwd/worker.go:215` → `internal/wwd/worker/jobexec/jobexec.go:293` → `internal/wwd/run/env.go:59`（`buildEnv`） |
| 遠端 worker | 同上，是那台主機的 wwd 的環境；送件內容沒有環境欄位 | 同上；`internal/wwd/wire/jobs.go:133`（`JobSubmission`） |

`buildEnv` 只給 `PATH`、`TERM`、`USER`、`LOGNAME`、指到工作區裡的 `HOME`／`TMPDIR`／`XDG_*`、工作標記、兩個 `PDX_*` 目錄，加上 task 的 `env` 列出的名字。所以**只有本機快車道有這個問題**，它的程式在 `pdx` 執行檔裡，例行出版就會更新，不必動 wwd 伺服端。

wwd 下載 Go 模組與問工具版本時用自己的整份環境（`deps_gomod.go:48`、`deps.go:299`）。那是 wwd 自己的子行程，不是測試行程，不在範圍。

### `.wwd/tasks.toml` 的 `env`

已經可以宣告（`internal/wwd/manifest/manifest.go:101`）：`"NAME"` 是放行，`"NAME=value"` 是固定值。快車道目前忽略 `"NAME"`，因為本來就全帶。

本 repo 沒有任何 task 宣告 `env`，也沒有 task 需要秘密變數。另外查了本機用快車道的其他 repo（只查程式裡的變數名稱）：沒有找到測試需要送出者的秘密；其中一個 repo 有一支測試檔提到一個密碼變數，實作時由 lead 轉告該 repo 確認即可，需要的話在它的 `env` 列名字。

### 測試輸出落在哪裡

| 位置 | 內容 | 依據 |
|---|---|---|
| `local-runs/<run>/log`、`stdout`、`report.json`、`junit.xml` | 完整輸出與測試報告（每檔有上限） | `cmd/pdx/test_cmd.go:51`、`fastlane.go` 的 `OpenCapture` |
| wwd 的工作 log | 上傳的 log，最多最後 8 MiB | `internal/wwd/localrec/localrec.go`（`maxLog`、`PutLog`）、`internal/wwd/queue/log.go:222` |
| `jobs.result` | 摘要：失敗訊息每則 2000 bytes、最多 50 則，加上末幾行 | `internal/wwd/summary/summary.go:25`、`:142`；`internal/wwd/queue/claim.go:202` |
| 送出者的對話 | 報告裡的摘要；`--adhoc` 是即時全文，`--adhoc --json` 是末段 | `internal/wwd/testcmd/fastrun.go` |

## 決定

### 1. 用名稱判斷濾掉，不用放行清單

| | 濾掉像秘密的 | 放行清單 |
|---|---|---|
| 會弄壞 | 名字像秘密但不是的變數（例如 `*_KEY_ID`） | 沒列到的一切：`GOFLAGS`、`GOPATH`、`PLAYWRIGHT_BROWSERS_PATH`、proxy、各 repo 的工具設定，以及寫在指令前面的 `UPDATE_GOLDEN=1`、`WWD_MSERV_E2E=1` |
| 會漏掉 | 名字看不出來的秘密 | 幾乎沒有 |
| 弄壞時看得出來嗎 | 每次都列出沒帶的名字與補救寫法，測試因此跳過也看得到 | **常常看不出來**：靠變數開啟的測試會直接 skip，結果是綠的 |

建議濾掉像秘密的。快車道存在的理由就是用送出者現成的工具設定；放行清單要替每個 repo、每種 `--adhoc` 指令維護，漏列時給的是假綠。殘餘風險是名字看不出來的秘密，寫在文件裡。

要乾淨環境的工作本來就有佇列可用，那條路徑已經是放行清單。

規則（不分大小寫；任一成立就不帶）：

1. 名稱含 `TOKEN`、`SECRET`、`PASSWORD`、`PASSWD`、`PASSPHRASE`、`CREDENTIAL`、`APIKEY`、`COOKIE`、`BEARER`、`SSHPASS`、`WEBHOOK`（秘密在網址路徑裡）。
2. 以 `_` 切開後有一段是 `KEY`、`KEYS`、`PASS`、`PWD`、`PAT`、`AUTH`。例外：`PWD` 本身（目前目錄）與 `SSH_AUTH_SOCK`（socket 路徑，拉私有模組要用）。用整段比對，`GIT_AUTHOR_NAME`、`GIT_ASKPASS`、`OLDPWD` 才不會誤中；`internal/redact` 現有的 `namesSecret` 是含字比對，`auth` 會中 `GIT_AUTHOR_*`，不能直接用。
3. `GIT_CONFIG_COUNT`、`GIT_CONFIG_KEY_<n>`、`GIT_CONFIG_VALUE_<n>`、`GIT_CONFIG_PARAMETERS` 整組不帶：值可以是 `http.extraHeader`，而且只拿掉其中一個會讓 git 直接報錯。
4. 值是帶帳密的網址：`scheme://user:pass@…`，`http(s)://…@…`，或查詢參數的名稱中了規則 1、2（`postgresql://db/app?user=a&password=…`）。例如 `DATABASE_URL`、`HTTPS_PROXY`。

5. 值裡有 `internal/redact` 已認得的權杖格式：`Bearer …`、`sk-…`、`gh?_…`、`xox?-…`、`AKIA…`／`ASIA…`、`pdx?_…`。名字看不出來的權杖靠這條擋。

只用 `redact` 的格式樣式，不用它的長字串規則（`redact.String` 的後半）：那條把 32 個以上的英數混合字串都當秘密，會誤中 macOS 的 `TMPDIR` 這類路徑。

### 2. 在本機執行端濾

放在 `fastlane` 組環境的那一處（`withTaskEnv`）。task 與 `--adhoc`、有沒有登記到 wwd 都經過它，而且 task 的 `env` 就在手上。`pdx` 自己仍保有完整環境（找 session、跑 git）。wwd 伺服端不動。

### 3. 放行

兩種寫法，都只認名稱；放行的變數不遮，列出來就是接受它可能被印出，文件要寫明。

- **task 的 `env`**（長期宣告）：`"NAME"` 照送出者的值帶入，`"NAME=value"` 是固定值、不受過濾。manifest 不加新鍵，舊版 wwd 照樣讀得懂。佇列讀的是執行那台的 wwd 環境與它的 `[jobs.env]`，不是送出者的，這點不變。
- **`--env NAME`**（這一次，可重複）：`pdx test --adhoc --env NAME -- 指令`，走快車道的 task 也可以用。
  - 不收 `NAME=value`：值會進 argv。拒絕時的錯誤訊息不重印那個字。
  - 送出者的環境沒有那個名字時照跑，在 stderr 說一聲。
  - 要進佇列的 task 用了 `--env` 以結束碼 4 拒絕：送出者的值到不了佇列的工作，不能讓人以為帶到了。
- `GIT_CONFIG_COUNT` 這一組要放行就整組列出；只列一部分時 git 會直接報錯。

**沒帶的那一行**：數量、**名稱**（不列值）、補救寫法 `pdx test --adhoc --env 名稱 -- …`（task 是 `--env 名稱` 或 task 的 `env`）。成功與失敗都印，因為靠變數開啟的測試少了變數會跳過並回報成功。位置要讓長輸出擠不掉：

- 報告裡緊接在第一行（狀態）之後，在失敗清單與末段輸出之前；`--json` 是 `summary` 之前的 `withheld` 欄位。
- `--adhoc` 的輸出是即時串的，所以指令開始之前先印一次；失敗時結尾的報告再印一次。

### 3a. 外掛改寫的指令

`gate.js` 只替換指令本身那一段文字，前面的字原樣留著：`X_TOKEN=… go test ./a` 會變成 `X_TOKEN=… pdx test go-pkg ./a`。所以行首的賦值會進到 `pdx` 的環境，而 `pdx` 分不出它是這一行寫的還是繼承的，名稱像秘密的就會被濾掉（`UPDATE_GOLDEN=1` 這類不受影響）。

- **這次呼叫裡明寫的賦值要帶得進去**：改寫時替每個賦值補 `--env 名稱`。算數的有行首的 `NAME=value`（含 `env NAME=value 指令`），以及同一次呼叫裡前面的 `export NAME=value`。（`+=` 一樣算。）`export` 只算確定執行過、而且在同一個 shell 的那幾個：依序執行（`;`、換行）的往後有效，接在 `&&` 後面的只在一路都是 `&&` 時有效；管線、`||`、重導向、控制結構（`if`、`for`、`{` 等）之後的不算。不在外掛裡判斷名稱像不像秘密，規則只留 Go 一份；替不像秘密的名稱補 `--env` 沒有作用也沒有害處。
- 指令裡有反引號或 `$'…'` 時不列任何名稱：在本機跑的改寫不補 `--env`，排隊的沒有提示。外掛讀不準這兩種寫法，值的片段可能被當成名稱，或沒執行的 `export` 被算進來。引號裡的 `$`（`-run '^TestA$'`）不算 `$'…'`，名稱照列；但指令裡有 `#` 或 `<<` 時，引號可能是註解或 heredoc 裡的，只要出現 `$'` 就當作讀不準。
- 改寫成進佇列的 task 時不補：送出者的環境本來就到不了那裡。改寫照舊，每個 task 另加一條提示列出帶不到的**名稱**（同一份名單，不列值）與替代寫法（#4688）。自己打 `NAME=value pdx test <進佇列的 task>` 時 `pdx` 分不出來，不提示，只寫在 `pdx-test` skill。
- **只是繼承來的秘密變數照濾**，靠上面那一行告訴人怎麼補。

外掛有改，所以部署這一版時要跑 `pdx setup`。

### 4. 不做第二層遮罩

同意 lead 的看法。送出者的值進不了測試行程，落地前再遮同一批值，只多擋「測試自己從檔案讀到同一個秘密」，代價是要把秘密的值留在記憶體裡，改寫 log、stdout、報告檔與即時輸出四條路，還要處理值被切在兩次寫入之間的情況。

### 5. 不加 arch-guard 規則，直接修剩下的兩處

`_test.go` 提到環境的有 109 行。逐一看過會印出環境的斷言，多數印的是測試自己寫的假環境或 `buildEnv` 的結果。失敗時會印出**繼承來的**環境的有：

- `internal/module/git/gh_test.go` 的兩處：已由 PR #4684 修掉。
- `internal/tmux/claude_env_test.go:105`、`:134`：失敗時印 `tmux show-environment -g`，那個測試用的 server 是帶著 `os.Environ()` 起的。這張一起修，只報變數名稱。

規則抓不到這種事：上面每一處都不是把 `os.Environ()` 直接放進斷言，而是經過子行程的檔案或 tmux 的輸出。看語法的規則一處也不會紅，卻會讓人以為有防守。

## 部署

部署前要通知其他使用 `pdx test` 的專案，並等靠繼承變數執行發佈或部署指令的專案確認流程已調整。

## 殘餘

- 名字與值都看不出來的秘密仍會帶入（lead 已接受）。
- wwd 下載 Go 模組失敗時，輸出末 400 bytes 會跟著錯誤回到送件的主機，那個子行程帶的是 wwd 自己的環境。在 wwd 伺服端，另開 #4686。
- 測試自己讀到的秘密（設定檔、鑰匙圈、另起 login shell）不在範圍。
- 已經寫下的紀錄與權杖輪替由使用者決定，這張不碰。
- 各台要換上新版 `pdx` 才生效。
