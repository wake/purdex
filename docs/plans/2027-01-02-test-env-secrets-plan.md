# 計畫：`pdx test` 不把秘密環境變數帶進測試行程（#4683）

規格：`docs/specs/2027-01-02-test-env-secrets-spec.md`。一張 PR，估計 300 行以內、約 8 個檔。（2027-01-02 加入 Task 6、7 後約 600 行、15 個檔，仍是一張。）

## 測試資料的規矩

- 環境一律手寫（`FAKE_TOKEN=fake-do-not-leak`），由測試明確傳給 `Request.Env`，不用 `os.Environ()`。
- 斷言只報變數名稱，不印環境、不印子行程輸出。
- 改壞之前先讀那條測試的失敗訊息會印什麼。

## Task 1：判斷一個環境項目是不是秘密

檔案：`internal/redact/env.go`、`env_test.go`。

`func SecretEnv(kv string) bool`，規則照規格第 1 節。沿用 `argv.go` 的 `urlPassword` 與 `redact.go` 的 `prefixed` 樣式（同一個套件，直接用變數，不複製），不用 `longRun`。

測試（表格）：
- 中：`GITEA_TOKEN`、`X_MCP_TOKEN_CODEX`、`OPENAI_API_KEY`、`FAL_KEY`、`MYSQL_PWD`、`PGPASSWORD`、`SSHPASS`、`GITHUB_PAT`、`NPM_CONFIG__AUTH`、小寫 `npm_token`、`GIT_CONFIG_COUNT`／`KEY_0`／`VALUE_0`、`DATABASE_URL=postgres://u:fake@h/d`、`HTTPS_PROXY=http://fake@h`、`SLACK_WEBHOOK_URL`、名字看不出來的 `PLAIN=sk-fake00000000` 與其他五種格式各一個假值、`DATABASE_URL=postgresql://h/d?user=u&password=fake`。
- 不中：`PATH`、`HOME`、`PWD`、`OLDPWD`、`SSH_AUTH_SOCK`、`GIT_AUTHOR_NAME`、`GIT_ASKPASS`、`GIT_CONFIG_GLOBAL`、`GOFLAGS`、`TMPDIR`（長的英數路徑）、`KEYTIMEOUT`、沒有帳密的網址（含一般查詢參數）、`ssh://git@h/r`。

## Task 2：快車道不帶秘密，`env` 的名字可放行

檔案：`internal/wwd/fastlane/fastlane.go`、`fastlane_test.go`。

- `withTaskEnv(env, taskEnv)` 改成回傳 `(out, withheld []string)`：先濾（`env` 列了 `"NAME"` 的留下；`WWD_*`、`PDX_*` 照舊不接受 manifest 指定），再蓋固定值。固定值蓋掉的名字不算沒帶。
- `Result` 加 `Withheld []string`（排序、不重複的名稱）。
- 更新 `Request.Env`、`withTaskEnv`、`testcmd.Options.Env` 與 `manifest.Task.Env` 的註解。

測試：
- 沒列的 `FAKE_TOKEN` 不在指令的環境裡、名稱在 `Withheld`；`GOFLAGS` 留著。
- `env = ["FAKE_TOKEN"]` 時帶入；`env = ["FAKE_TOKEN=fixed"]` 時是固定值；兩者都不在 `Withheld`。
- 用真的 `Direct` 跑一個子行程，確認它看不到 `FAKE_TOKEN`（子行程只回報有或沒有）。

改既有期望：`TestTaskFixedEnvIsSetOverTheCallersAndTheRestOfItStays` 原本要求 `SECRET=s` 留著，改成不帶（規格決定 1），失敗訊息改成只印名稱。

## Task 3：報告說出哪些沒帶

檔案：`internal/wwd/testcmd/fastrun.go`、`testcmd_test.go`、`adhoc_test.go`。

`Withheld` 非空時，`runFast` 在 `Notes` 加一行短的：數量、變數名稱、放行方法（task 與 `--adhoc` 說法不同），成功與失敗都加。測試：兩種都有名稱、沒有值；沒有濾掉任何變數時沒有這一行。

## Task 4：兩處會印出繼承環境的斷言

檔案：`internal/tmux/claude_env_test.go`。失敗訊息不再帶 `show-environment -g` 的輸出。

## Task 5：說明文件

`cmd/pdx/plugin/purdex/skills/pdx-test/SKILL.md`：快車道與 `--adhoc` 不帶像秘密的變數；需要時在 task 的 `env` 列名字，列了就可能出現在 log。

## Task 6：`--env NAME` 與沒帶的那一行（規格第 3 節）

檔案：`internal/wwd/testcmd/{args,run,adhoc,fastrun,report}.go`、`internal/wwd/fastlane/fastlane.go` 與各自的測試。

- `Args.Env []string`；`--env NAME`／`--env=NAME`，在 `--` 之前；名稱要合 `run.ValidEnvName`，否則報用法錯誤且不重印那個字。`--list` 不收。
- `fastlane.Request.AllowEnv []string`：名單與 task 的 `"NAME"` 併用，但不套 `WWD_*`／`PDX_*` 的限制（那是給 manifest 的）。
- 要進佇列時有 `--env`：結束碼 4，不送出。
- `Report.Withheld []string`（在 `Summary` 之前）取代 Task 3 的 `Notes` 那一行；`Print` 印在第一行之後。即時串流的 `--adhoc` 在指令開始前先印到 stderr，成功時結尾不重複。

測試：放行後帶得進去且不在 `Withheld`；`NAME=value` 被拒而且訊息裡沒有那個值；佇列 task 被拒、沒有送出；環境沒有那個名字時照跑；失敗訊息很多時那一行仍在第二行；即時輸出時它在指令輸出之前；登記的工作內容裡沒有 `--env`。

## Task 7：外掛補 `--env`（規格 3a）

檔案：`cmd/pdx/plugin/purdex/hooks/gate.js`（現在 404 行，不必先搬）、`gate.test.ts`，以及 `SKILL.md` 的那一段。

- `headOf` 收集跳過的賦值名稱；`entryCandidates` 累計前面 `export` 的名稱。task（不進佇列的）與 `--adhoc` 的改寫補 `--env 名稱`，去重。
- 既有期望會變：`FOO=1 … spa-file` 與 `FOO=1 … --adhoc` 那兩條（約第 95、318 行）多出 `--env FOO`。

測試：行首一個與多個賦值、`env X=1 指令`、前面的 `export`；前一段指令自己的行首賦值不算到後一段；進佇列的改寫不補。

## 檢查

- 每個 Task 先紅再修，各一個 job；每條新測試改壞一次，一次一個 job。
- 合併前：`pdx test go-changed` 跑 `./internal/redact/`、`./internal/wwd/fastlane/`、`./internal/wwd/testcmd/`、`./internal/wwd/manifest/`、`./internal/tmux/`；`mod-changed` 與 `mod-hooks`（動到外掛）；`lint`；`arch-guard`。沒有新增鎖或 goroutine，不跑 `go-race`。正式碼沒有新增 `exec.Command`，不跑 `execstat-guard`。
- codex R1、攻擊、critic。
