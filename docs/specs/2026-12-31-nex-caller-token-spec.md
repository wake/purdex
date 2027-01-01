# 內建 Nexen：有範圍的呼叫者權杖

日期：2026-12-31。狀態：lead 已同意方向與分期，2026-12-31 依意見修訂。
依據：Purdex `f1af38660`；Nexen `v0.28.0`（以下寫 `N/`）。本文的「現況」都是讀程式得到的，沒有實跑。

## 1. 要做什麼

讓同一台主機上的另一個後台程式，用自己的權杖對內建 Nexen 下委派：把聊天訊息包成 brief，在一個專用目錄裡用 `confined` 跑 Claude Code，拿回回答。

這把權杖只能做這件事。它不能要求別的等級、不能碰別的目錄、看不到別人的 execution，也用不到 daemon 的其他 API。可以單獨撤銷，有自己的用量上限。

名詞：**呼叫者**（caller）＝持有這種權杖的程式。**管理權杖**＝daemon 現有的那一把。

## 2. 決定一覽

| 題目 | 決定 | 章節 |
|---|---|---|
| 沿用配對裝置那套嗎 | 沿用做法，不共用表、型別與路由名單 | §3 |
| 怎麼擋住其他 API | 呼叫者的請求進一個獨立的小路由器，永遠到不了 daemon 的主路由器 | §5 |
| 權杖與目錄 | 一把權杖登記一個目錄 | §4.2 |
| 來源位址 | 只准本機連線，固定規則，不做成選項 | §5.3 |
| 擁有者記在哪 | Nexen 列上的 `principal_id`，由伺服端填 | §7 |
| lease 的寫入者名稱 | `pdx:<hostID>/caller:<呼叫者 id>` | §7.1 |
| 上限 | 同時執行數、每小時輪數、單輪時間，三個都要 | §8 |
| 事件 | 只給白名單內的種類 | §7.5 |
| 撤銷時還在跑的 | 停掉 | §4.4 |

## 3. 現況，以及為什麼不直接延伸

### 3.1 配對裝置那套

它已經有我們要的骨架：權杖只存 SHA-256、建立時只回一次、每次請求都查資料庫所以撤銷立即生效、預設拒絕的路由表。這些做法照抄。

不共用同一張表與同一個 `devices.Principal`，理由有三：

1. **語意不同。** 裝置列帶配對編號、設定檔編號、「多久內要第一次使用」。呼叫者帶的是目錄、等級、上限。塞在一起，兩邊都有一半欄位沒意義。
2. **現有的檢查只分「是不是裝置」。** `internal/module/profiles/handler.go:115`、`internal/module/fs/tree.go:56`、`internal/core/events.go:641` 只問「是裝置嗎」，不是就照管理者處理。新身分若走進主路由器，這些地方會把它當成管理者。所以要在更外面就擋住（§5.1）。
3. **路由形狀不同。** 整個引擎在主路由器上只有一個樣式 `/api/nex/`，裝置那邊是另外用一條正規表示式補的，而且只准 GET。呼叫者要的是十幾條有寫入的路由，還要逐條查擁有者與改寫內容，名單表達不了。

### 3.2 Nexen 獨立 daemon 的 `principals`

`N/config/config.go:85` 的 `Principal` 只有 `id` 與 `token` 兩個欄位，由 `api.BearerAuthenticator` 比對（先雜湊、比完全部才決定，做法可以照抄）。

- **能不能接**：技術上可以，`nexen.Options.Auth` 收任何 `Authenticator`。
- **接了夠不夠**：不夠。它只回答「你是誰」。所有 principal 權限相同：都能要求任何等級、任何 root 底下的目錄，也能讀所有 execution。權杖以明文寫在設定檔，增減要重啟。而且請求在 Purdex 外層就先被 401 擋下，到不了它。

所以不接。Nexen 這一層只用到它既有的一點：`Authenticator` 回的名字會寫進每一列與每個事件。

## 4. 權杖的生命週期

### 4.1 格式與儲存

- 權杖：`pdxn_` 加 64 位小寫 hex（32 個隨機位元組）。前綴和裝置的 `pdxd_`、peer 的 `pdxp_` 區分。
- 呼叫者 id：`nc_` 加 12 位小寫 hex。**身分是 id，不是名稱。** 撤銷後用同一個名稱重建，是另一個呼叫者，拿不到前一個的 execution。
- 新檔 `<data_dir>/nex_callers.db`，權限 0600（連同 `-wal`、`-shm`，做法照 `internal/module/devices/store.go`）。只存 SHA-256。

`callers` 的欄位：`id`、`name`、`token_hash`、`dir`、`models`、`efforts`、`writable_paths`、`max_running`、`max_turns_per_hour`、`max_turn_seconds`、`created_at`、`last_used_at`、`revoked_at`。

### 4.2 一把權杖一個目錄

對方需要兩個目錄，就發兩把。

- 每把的可寫檔案、模型、上限都只對一個目錄有意義，不必再發明「哪個目錄配哪份名單」。
- 可以只撤一個目錄，不影響另一個。
- 外流一把時，碰得到的只有一個目錄。

代價：對方要保管兩個秘密，而且總上限是兩把相加，發的時候要把這點算進去。

目錄在建立時就解析成真實路徑再存，並且要同時符合：

- 存在，而且是目錄。
- 在 `[nex]` 的 `repo_roots` 或 `service_roots` **底下**，不能就是某個 root 本身，也不能包含任何一個 root。service root 可以放在 repo root 底下，包住它的目錄等於也拿到那個 service root。
- 不在 daemon 的 `data_dir` 裡，也不包含它。
- 和其他有效呼叫者的目錄不相同，也不互為上下層（409 `dir_overlaps`）。否則「其他人」的目錄放在「本人」的目錄底下時，後者就讀得到前者。比對與寫入在同一個交易裡，兩個同時建立的請求不會都通過。

撤銷之後，那個目錄就可以再登記。

root 與 `data_dir` 在 daemon 啟動時解析一次，引擎和這裡用同一份 root。啟動時有任何一個 root 解析不了，就不能登記新的呼叫者（400 `dir_not_allowed`），要等 root 就緒後重啟 daemon；列出與撤銷不受影響。

### 4.3 建立、列出

只有管理權杖能用。沿用 `devices.IsAdmin` 的判斷，ticket 與呼叫者自己都是 403 `admin_only`；裝置在更外層就被擋下，是 403 `device_forbidden`。管理者簽的 ticket 會帶管理者身分，但只在 WebSocket 握手時有效，所以這幾條路由另外拒絕握手形狀的請求。

| 動作 | API | CLI |
|---|---|---|
| 建立 | `POST /api/nex-callers` | `pdx nex caller create --name <名稱> --dir <目錄> --model <m> --effort <e> [--writable <相對路徑>] [--max-running N] [--max-turns-per-hour N] [--max-turn-seconds N] --out <檔案>` |
| 列出 | `GET /api/nex-callers` | `pdx nex caller list [--all]`，不加 `--all` 只列有效的 |
| 撤銷 | `DELETE /api/nex-callers/{id}` | `pdx nex caller revoke <id>` |
| 看稽核 | `GET /api/nex-callers/{id}/audit?limit=&before=`，列號大的在前（和發生的先後可能略有不同，§10），一次 1～500 筆，預設 100 | `pdx nex caller audit [--limit N] [--before <列號>] <id>` |

- `--writable` 的路徑以登記的目錄為基準，建立時就用 Nexen 的 `sandbox.ValidateWritablePaths` 檢查，不等到委派才失敗。
- `--model`、`--effort`、`--writable` 可重複。`--model` 與 `--effort` 至少各一個。
- 名稱符合 `^[a-z0-9][a-z0-9-]{0,31}$`，在有效的呼叫者之間不可重複（409 `name_in_use`）。
- 建立的回應是權杖唯一出現的一次，帶 `Cache-Control: no-store`。列出與稽核永遠不含權杖或雜湊。
- CLI 只把權杖寫進 `--out` 指定的檔：用「檔案必須不存在」的方式建立、權限 0600，螢幕只印 id、名稱、路徑與權杖長度。沒有 `--out` 就拒絕；`--out` 落在 `--dir` 底下（照實際位置比對，連結也算）也拒絕，因為呼叫者的 worker 讀得到那裡的檔。不提供印到螢幕的選項，因為執行 CLI 的常是 agent，螢幕輸出會留在對話紀錄裡。
- 順序：先建好空檔，再呼叫 API。寫檔失敗就立刻撤銷剛建立的那一筆並刪掉空檔。建立只送一次；逾時、斷線、回應讀不懂或 5xx 時結果未知，CLI 刪掉空檔，並提示到 `list` 查名稱再撤銷。
- `pdx nex` 現在把子指令原樣交給 Nexen 的 CLI。`caller` 在那之前攔下，其餘不變。

### 4.4 撤銷

撤銷的順序固定：

1. 寫入 `revoked_at`。從這一刻起，新的請求一律 401。每次請求都查資料庫，所以不必重啟 daemon。
2. 關掉它開著的事件串流。串流先登記、再查一次是否仍有效，所以和撤銷同時發生的連線也會被關掉（和 `devices.ConnRegistry` 同樣的順序）。
3. 等它正在處理的建立與送訊息結束（同一把呼叫者鎖，見 §8.1），再找出它有輪次在跑或等著跑的 execution（含 `queued`），同時終止。這兩種請求拿到鎖之後會再查一次是否有效，所以第 3 步之後不會再冒出新的一輪。引擎收下訊息後、開始跑之前若剛好逾時，execution 仍是 `idle`，但有一輪等著跑，下次有人送訊息時會先跑它；這種也要停掉。attach 系列與 archive 不等：它們不會讓任何東西開始跑，撤銷當下剛好做完也無妨，拿到的控制權沒有有效的權杖就用不了。

**為什麼停掉而不是讓它跑完**：會撤銷，多半是懷疑外流或失控，這時最要緊的是別再花額度。沒有輪次的 `idle` 不動，它們不花額度，也沒有人能再對它們送訊息。所有列都保留，不封存，方便事後查。

等停止確認最多 20 秒：其中等鎖最多 10 秒、讀候選最多 5 秒。加上寫資料庫，正常都在 `pdx` 的 45 秒時限內回應；一次最多 20 筆。終止失敗不影響撤銷本身，之後由 §8.3 的巡查繼續重試。回應列出 `stopped` 與 `failed`，時間到還沒確認停掉的算 `failed`，它之後仍可能自己停成。等鎖逾時（可能還有一筆正在建立、還沒有 id）、讀不到執行中的輪次、或超過 20 筆時，回 `pending: true`。CLI 在 `failed` 不為空或 `pending` 為真時以非零結束，並說明巡查會接手。對已撤銷的再撤銷一次，會再停一次。

只有建立與送訊息拿這把鎖。`interrupt` 與 `terminate` 都要 `lease_id`，控制權過期後得先 attach 才能停，所以 attach 也不能被一筆正在建立的擋住。因此 attach 系列、archive、`interrupt`、`terminate` 都不拿鎖，同時進行的數量（4 個）與查擁有者用的讀取名額也另外算，不和建立、送訊息或讀取排隊。引擎的資料庫只有一條連線，這點閘道改不了：列表正在掃整張事件表時（§12），停止仍要等它，超過 10 秒回 503 `nex_busy`，要重送。引擎沒起來時，撤銷照樣能做，回應註明沒有檢查 execution。

終止用現有的 `takeControl`＋`terminateExecution`，不經 `exitWorker`（它會順便封存）。

## 5. 驗證與路由

### 5.1 在鏈的哪一層

```
CORS → IPWhitelist → PairingGuard → TokenAuth ─┬─ 管理權杖／裝置／ticket → 現有的鏈，不變
                                               └─ 呼叫者 → 呼叫者閘道（獨立路由器）
```

`TokenAuthWith` 在裝置那一步之後多認一種權杖：形狀符合 `pdxn_…` 才查。通過後 context 帶呼叫者身分，**不帶**管理者標記，也不帶裝置身分。

緊接著分流：context 有呼叫者身分的請求交給**呼叫者閘道**，不會再往下走。閘道是 nex 模組自己的 `http.ServeMux`，只登記 §5.2 的樣式，其餘落到 `/`，回 403 `caller_forbidden`。

這樣「擋住其他 API」不靠一張要跟著主路由器更新的名單。日後 daemon 加新路由，呼叫者自動碰不到。

這個保證的範圍是「被認出是呼叫者的請求」。有幾條路由本來就不看 bearer，帶不帶呼叫者權杖都一樣：`/api/health`、配對領取，以及配對期間的 verify／setup。它們各有自己的檢查，不因這次改變。`OPTIONS` 由 CORS 直接回答，不碰任何路由；`HEAD` 視同 `GET`。

nex 沒啟用時，沒有人能查這種權杖，一律 401。引擎沒起來時，閘道回 503 `nex_unavailable`。

**和其他憑證的關係**

| 憑證 | 關係 |
|---|---|
| 管理權杖 | 先比對，行為不變。管理權杖為空時，所有人都是 401，呼叫者也是 |
| 裝置權杖 | 前綴不同，互不相認 |
| ticket | 呼叫者換不到：`/api/ws-ticket` 不在閘道裡。ticket 的內容也沒有呼叫者這個身分 |
| peer 權杖 | `/api/peers` 走另一條鏈，不認 `pdxn_`，回 401 |

**固定時間比對**：把送來的權杖雜湊成 32 位元組，和每一筆有效的雜湊用 `subtle.ConstantTimeCompare` 比，比完全部才決定，不提早結束。呼叫者只有幾筆，沒有效能問題。

### 5.2 可用的路由

| 方法與路徑（前面都是 `/api/nex`） | 擁有者檢查 |
|---|---|
| `POST /v1/executions` | 建立（§6） |
| `GET /v1/executions` | 只回自己的（§7.3） |
| `GET /v1/executions/{id}` | 是 |
| `GET /v1/executions/{id}/events` | 是 |
| `GET /v1/events` | 是，`execution_id` 必帶（§7.4） |
| `POST /v1/executions/{id}/attach`、`/attach/renew`，`DELETE …/attach` | 是 |
| `POST /v1/executions/{id}/messages` | 是（§6.3） |
| `POST /v1/executions/{id}/interrupt`、`/terminate`、`/archive` | 是 |
| `GET /v1/capabilities` | 內容改寫（§9） |

寫入請求回 504（`engine_timeout` 或引擎的 `interrupt_unconfirmed`）時結果未知：引擎可能已經做了，或稍後才做到。先查單筆 `state` 再決定。`interrupt` 建議第一次就帶 `turn_id`，重送時帶同一個，才不會停到下一輪。

明確不開的引擎路由：`/v1/host`（帳號與額度）、`/prelude`、`/tasks`、`/attachments/{sha256}`、`/messages/void`、`/peer-messages`、`/permissions/{request_id}`，以及 Purdex 掛在 `/api/nex` 底下的 `take-to-terminal`、`uploads`、`exit`、`worker-rebuild`、`conversations`。

### 5.3 只准本機連線

建議：做，而且是固定規則，不是選項。

來源 IP 是 loopback，或等於這條連線的本機端 IP，才算本機。對方從 `100.64.0.2` 連 `100.64.0.2` 屬於後者，所以不必設定任何位址。不符合就回 401，內容和權杖錯誤時一樣，不讓人從回應看出權杖有效。

理由：對方本來就在同一台，成本是一個判斷；換到的是權杖就算外流，也要先能在 mlab 上執行程式才用得了。

mlab 上若有反向代理把外部請求轉到 daemon 的埠，那些請求看起來就是本機來的。所以再加一道：呼叫者的請求帶有 `X-Forwarded-For`、`Forwarded` 或 `Via` 標頭（空值也算），一律 401，內容同樣和權杖錯誤相同。

IP 白名單在認證之前，不在名單裡的來源照舊得到 403，和權杖是否有效無關。

這一道只擋得住會加標頭的代理。發權杖前仍要人工確認沒有這種設定。

### 5.4 送進引擎的請求是重建的

閘道不轉送原始請求，而是照檢查過的值重新組一份：

- **路徑**：`{id}` 必須是 ULID 的形狀，用它組出路徑。
- **查詢參數**：嚴格解析，只留白名單內的參數，重新編碼。解析失敗回 400。
- **body**：上限 512 KiB。只認白名單欄位，鍵名大小寫須完全相同，出現不認得或重複的欄位回 400 `field_not_allowed`（`labels` 裡重複的鍵回 `label_not_allowed`）。§6.1 列出名字的禁用欄位才寫出欄位名，其他一律不回顯，因為鍵名也是呼叫者送來的內容。檢查完重新序列化。
- **標頭**：只帶 `Content-Type` 與 `Last-Event-ID`。`Authorization` 與 `X-Pdx-Client` 不往下傳。

理由：Go 的 JSON 解碼不分大小寫，重複鍵取最後一個，Nexen 也會略過不認得的欄位。若檢查的是一份、執行的是另一份，就能用 `Sandbox_Profile` 這類寫法繞過。重建之後，引擎看到的就是檢查過的那一份。

## 6. 建立委派時的限制

### 6.1 欄位

| 欄位 | 規則 | 違反時 |
|---|---|---|
| `provider` | 必帶，`claude` | 400 `provider_not_allowed` |
| `sandbox_profile` | 必帶，`confined` | 400 `profile_not_allowed` |
| `mounts` | 剛好一個，`role` 為 `cwd`，路徑見 §6.2 | 400 `cwd_not_allowed` |
| `brief` | 必帶，不可空白，長度由 Nexen 檢查（64 KiB） | 400 `invalid_brief` |
| `model`、`effort` | 必帶，要在登記的名單裡 | 400 `model_not_allowed`、`effort_not_allowed` |
| `writable_paths` | 可不帶；每一項都要在登記的名單裡 | 400 `writable_path_not_allowed` |
| `title` | 可帶 | |
| `labels` | 可帶，鍵不可用 `pdx.` 或 `purdex.` 開頭。後者是 Purdex 自己寫的：使用者把 execution 接到終端機時，模型與 effort 會先看 `purdex.model`、`purdex.effort`。`source` 可帶，它只決定 App 列表裡的分組 | 400 `label_not_allowed` |
| `resume_session_id`、`start_idle`、`attachments`、`permission_timeout_s`、`origin`、`disable_auto_memory`，以及其他任何欄位 | 不准帶 | 400 `field_not_allowed` |

等級不降級也不套預設：漏帶、空字串、別的名稱都直接拒絕。`confined` 在 Nexen 那邊也不會被降級，主機沒列出時回 400（`N/sandbox/profile.go` 的 `Clamp`）。所以就算這層檢查寫錯放過 `confined` 以外的值，那是我們的 bug，Nexen 不會替我們擋，這條一定要有測試。

三個要不要限制的欄位：

- **`writable_paths`：要，逐把登記名單，預設空的（不能寫任何檔）。** Nexen 以執行時的工作目錄解讀相對路徑，所以只有 `cwd` 剛好是登記的目錄時才准帶；選了子目錄又帶它（空陣列不算），回 400 `writable_path_not_allowed`。否則同一個名稱在子目錄會變成另一個檔。 Nexen 只擋 `CLAUDE.md`、`.claude`、`.mcp.json` 這幾個名字，其他檔都能列。brief 是別人推過來的，不限制的話，拿到權杖的人可以覆寫目錄裡的任何資料檔。
- **`model`：要。** 它直接決定花費。漏帶時 CLI 會用自己的預設，那可能是最貴的，所以必帶。
- **`effort`：要，理由同上。**

伺服端另外填兩個值：`origin` 填 `purdex://host/<hostID>/caller/<id>`，`labels` 加上 `pdx.caller=<id>`。後者只用來讓列表查得快，不當成權限依據（§7.3）。

### 6.2 目錄比對

每次建立都做：

1. 先只比名稱：`filepath.Clean` 之後必須等於登記的目錄，或以「登記的目錄＋`/`」開頭。所以 `/a/chat-2` 不算在 `/a/chat` 底下。不符就拒絕，不碰檔案系統，範圍外有沒有那個路徑因此問不出來。
2. 再用 `filepath.EvalSymlinks` 解析，結果必須和第 1 步的字串完全相同。路徑上有任何 symlink 都拒絕，不管它指向哪裡、解不解析得了。
3. 它必須是目錄。把這個字串交給 Nexen。

也就是：必須是登記的目錄或其下的真目錄，路徑上不可有 symlink。登記時存的是解析過的路徑，照登記值送就會過。登記的目錄不見了或換成 symlink 時一律拒絕，不採用新位置。

Nexen 自己會再解析一次，並在每一輪啟動前重查（`N/execution/admission.go` 的 `recheckCwd`）。第 2 步和 Nexen 解析之間，本機上能改目錄的人仍可能換掉它。呼叫者自己做不到，因為 `confined` 只有讀檔、搜尋、寫檔、改檔這幾個工具，不能建立 symlink。

比對的是名稱，不是目錄的身分。登記的位置換成另一個同名的真目錄時擋不住，例如磁碟卸載後，掛載點底下剛好有同名的目錄。這要本機上有人先放好那個目錄。

所有失敗回同一個代碼，不說明路徑是否存在。

### 6.3 送訊息

`POST …/messages` 會再跑一輪，等於再花一次額度，所以同樣受管：

- 只准 `lease_id`、`text`、`client_msg_id`。`mode` 與 `attachments` 不准。
- **只有 `idle` 的 execution 能收訊息，其他狀態回 409 `execution_busy`。** Nexen 允許對執行中的 execution 一直送，訊息會排隊逐一執行，沒有數量上限。不擋的話，同時執行數 1 也能排進上百輪。
- 計入每小時輪數與同時執行數。

副作用：

- 回應遺失後用同一個 `client_msg_id` 重送，若那一輪還在跑，會先得到 `execution_busy`，等它結束再重送才會得到「已收過」。重送也算一次輪數，額度用完時一樣回 429。查單筆與事件只看得出 execution 有沒有進展，確認不了某一則有沒有收到：新的一輪可能是使用者在 App 裡送的。要確定，留著同一個 `client_msg_id`，等有額度再重送；回應的 `duplicate` 是 `true` 就是先前已收過。
- 看到 `execution.terminal` 就馬上送下一則，可能還是 `execution_busy`：引擎先發這個事件，才把狀態改成 `idle`。要等 `execution.state_changed` 的 `to` 是 `idle`。
- 閘道讀到 `idle` 之後、引擎收下之前，使用者可能剛好在 App 裡對同一個 worker 送了訊息。這時呼叫者的訊息會排在後面跑，回 200，`delivery` 是 `queued`。同一個呼叫者一次只有一則在處理，所以最多多排一則，也照樣計入輪數。要完全擋住得由引擎在收下時一起檢查（§12）。

目錄、等級、可寫檔案在建立時就固定了，後續訊息改不了。

## 7. 擁有者

### 7.1 名稱

呼叫者在 Nexen 眼中的名稱是 `pdx:<hostID>/caller:<id>`。

- **兩個呼叫者不會互搶 lease**：id 不同，名稱就不同。Nexen 只有名稱相同才會直接換發 lease。
- **不會和管理權杖的用戶端混在一起**：那些用戶端的名稱是 `pdx:<hostID>/<X-Pdx-Client>`，而 `X-Pdx-Client` 不准有冒號（`clientIDPattern`），湊不出 `caller:`。呼叫者自己帶的 `X-Pdx-Client` 在 §5.4 就被丟掉。
- **App 仍能結束這些 worker**：名稱留在 `pdx:<hostID>/` 底下，`isPdxPrincipal` 會成立，使用者在 App 按結束時照現有規則接手 lease。若換成別的開頭，使用者會被 `held_by` 擋住，最長要等 lease 過期。

`principalAuth` 改成先看 context：有呼叫者身分就回這個名稱，沒有才走原來的邏輯。

### 7.2 記在哪裡、為什麼偽造不了

記在 Nexen `executions.principal_id`。它在建立時由 `Authenticator` 的回傳值填入，請求裡沒有對應欄位，之後也沒有 API 能改。Purdex 不另外記一份，免得兩邊不一致。

單筆路由都先用 `store.Get` 讀那一列，`principal_id` 完全相同才往下。不是自己的，和不存在的，回**一樣的** 404 `execution_not_found`，不讓人用回應的差別猜 id。

### 7.3 列表

Nexen 的列表沒有 `principal_id` 這個過濾條件，所以分兩步：

1. 查詢強制加上 `label.pdx.caller=<自己的 id>`。
2. 回傳前逐筆核對 `principal_id`，不符的拿掉。拿管理權杖的人可以自己建一筆帶同樣 label 的 execution，所以 label 不能當依據。拿掉之後一頁可能是空的但還有下一頁，要看 `next_cursor` 而不是筆數。`next_cursor` 就是頁尾那筆的 id，可能是被拿掉的那一筆；這不給出任何內容，拿它去查一樣是 404。

只准 `limit`、`cursor`、`state`、`include_archived`、`label.<鍵>`（不含 `pdx.`）。回應不帶 App 用的 `pdx` 版本欄位，也不佔 App 列表用的讀取名額。

用途：後台當掉或回應遺失時，用自己的 label（例如訊息編號）查出已經建立的 execution，不必重跑一次。建立本身不是冪等的，對方重試前要先查。

### 7.4 事件串流

- `GET /v1/events` 必須帶剛好一個 `execution_id`，而且是自己的。沒帶、空字串、帶兩個都回 400 `execution_id_required`。
- 不提供「自己全部的事件」。Nexen 的訂閱只有單筆或全站兩種，要做就得在 Purdex 解析並過濾全站的串流。寫錯一次就會漏別人的內容，而對方一次只關心一筆。
- 每個呼叫者最多同時 4 條，超過回 429 `too_many_streams`。Nexen 在沒帶 `Last-Event-ID` 時會從頭掃過整張事件表，不只是這一筆的，所以要限制。建議對方先用 `attach` 的 `observe` 拿到 `cursor`，再帶著它連。
- 每個呼叫者 60 分鐘內最多開 120 次，超過回 429 `too_many_streams` 並帶 `Retry-After`（同時 4 條那種沒有）。原因見 §12：每開一條、每關一條，引擎都會往整台共用的事件表寫一筆。只算通過擁有者檢查、要交給引擎的；被擋下的不算，也不會到引擎。記在記憶體，daemon 重啟或撤銷時清掉。
- `HEAD` 和其他沒開放的方法一樣回 403：它沒有本文可以串流，卻會占住連線與名額。
- 帶本文的請求回 400 `body_not_allowed` 並關閉連線：Go 在送出第一個位元組前會先讀完本文，對方不送完就會一直占著名額，撤銷也中斷不了。
- 撤銷回應之後，串流不再開始送新的事件；撤銷當下已經在送的那一個可能送完，卡住的會中斷。daemon 關閉時先結束所有呼叫者的串流，之後來的回 503 `nex_unavailable`。

### 7.5 回應裡的帳號與內部資訊

既有規則：帳號的 email 與 label 只給管理權杖。

**單筆查詢與列表**改成白名單欄位，引擎日後新增的欄位預設不出現：

`id`、`state`、`provider`、`cwd`、`brief`、`labels`、`requested_profile`、`effective_profile`、`terminal_reason`、`last_turn_reason`、`created_at`、`updated_at`、`duration_ms`、`event_count`、`turn_count`、`live_turn_id`、`lease`、`archived`、`cost_usd`、`last_tool`、`running_tasks`、`activity`、`session_title`。

所以沒有 `account_id`、`transcript_path`、`pid`，也沒有 `principal_id`、`session_id`、`origin`。

- `lease` 只留 `expires_at` 與新增的 `mine`（是不是自己的），不給持有者名稱。
- `reject_reason` 是引擎的錯誤原文，可能帶帳號 uuid，所以不給。被拒絕看 `state` 是 `rejected`，原因由管理者查。建立的 200 回應也可能是 `rejected`，同樣處理。

**事件**只給白名單內的種類，內容不改寫，唯一例外是 `execution.terminal`：只留 `turn_id`、`reason`、`state`。它的 `detail` 和 `reject_reason` 一樣是引擎的錯誤原文，可能帶主機路徑或帳號識別碼；這一種又不能不給，`reason` 是固定詞彙，夠判斷怎麼結束。事件內文裡的 session id 不處理，它不是憑證。事件頁（`/v1/executions/{id}/events`）與串流（`/v1/events`）套同一份名單。Nexen 的這兩條路由本來就支援 `kind` 過濾，閘道每次都帶上名單；呼叫者自己帶的 `kind` 只能縮小它，帶名單外的回 400 `kind_not_allowed`。

- 給：`assistant`、`user`、`result`、`tool_use`、`tool_result`、`stream_event`、`stream_snapshot`、`execution.terminal`、`execution.interrupted`、`execution.turn_stalled`、`execution.state_changed`、`execution.title_changed`。
- 「等結束、拿回答」需要的都在名單裡：

| 要做的事 | 看哪一種 |
|---|---|
| 這一輪結束了沒、怎麼結束的 | `execution.terminal`（只有 `turn_id`、`reason`、`state`） |
| 最後的回答 | `result`；逐段的內容是 `assistant`，邊跑邊顯示用 `stream_event` |
| 被停掉 | `execution.interrupted`；`source` 是 `terminated` 代表整筆執行被終止 |
| 一開始就被拒絕 | 不看事件：建立的回應 `state` 就是 `rejected` |

- 不給，理由各異：

| 種類 | 內容 |
|---|---|
| `execution.delegated` | 帶 `account_id` |
| `execution.running` | 帶 `transcript_path`、`pid`、`session_id` |
| `execution.credential_repaired` | 帶帳號的 uuid 與憑證狀態 |
| `execution.message_accepted`、`execution.terminated`、`execution.archived`、`execution.unarchived` | 帶操作者名稱，可能是使用者的 App |
| `execution.turn_orphaned` | 帶 `pid`。只在 daemon 重啟後出現，那時連線已斷，對方本來就要查 `state` |
| `execution.interrupt_requested` | 可能帶錯誤原文 |
| `execution.rejected`、`execution.error` | 錯誤原文，可能帶帳號 uuid |
| `lease.*` | 帶持有者名稱，可能是使用者的 App |
| `rate_limit_event` | 帳號的用量 |
| `system`、`control_request`、`control_response`、`control_cancel_request` | CLI 的原始內容，Nexen 原樣轉送，欄位隨 CLI 版本而變，沒辦法保證沒有帳號資料 |
| 其餘（觀察者、permission、task、peer、steer） | 呼叫者用不到 |

**逐一確認的結果**（讀程式，未實跑）：

- email：Nexen 只在兩處用到它，一是 `GET /v1/host`（不開放），二是挑選帳號時的內部比對。沒有任何事件或列帶它。
- label：帳號在 Nexen 裡沒有 label 這個欄位。最接近的是設定檔裡取的 `account_id`，內嵌版沒有接帳號設定，所以它永遠是代表主機登入的固定值。就算日後接了，上面兩張名單也都不含它。
- 引擎回非 2xx 時，閘道只留狀態碼與 `code`，丟掉錯誤文字。那段文字可能帶帳號 id、別的用戶端名稱或主機路徑。
- 明確准許留下的：`result` 與 `assistant` 裡 CLI 回報的 API 錯誤原文。這兩種非給不可，內容也不改寫。
- `execution.error` 只在引擎寫不進自己的資料庫時出現，那時不會有 `execution.terminal`。對方要自己設等待上限，再查單筆的 `state`。

**已確認：模型看得到帳號 email，閘道擋不住。** lead 在 2026-12-31 用 Claude Code 2.1.358 實測：照 `N/sandbox/confined_args.go` 的旗標與環境變數，在空目錄用 haiku 跑兩輪短的 `claude -p`。模型直接答出帳號 email。

- 它的上下文裡有：工作目錄、平台、OS 版本、日期、模型名稱、email、shell。
- 沒有：帳號名稱、組織、git user、主機名稱、時區。
- 和正式路徑的差別：實測用的是主機登入，不是 Nexen 注入的權杖，`HOME` 相同。這個差別會不會改變結果，沒有另外驗。

所以能觸發委派的人，直接問就問得出來。洩漏點在模型的上下文，不在回應的欄位：

- 上面的欄位名單與事件種類名單都擋不住，因為答案就在回答裡，而回答一定要給。
- 比對回答裡有沒有 email 再遮掉也不算解法：要求 agent 倒著寫或拆開寫就繞過了。
- Purdex 改不了子行程的環境或參數，要從源頭拿掉得由 Nexen 做（§12）。

**這一項要先解決，或由使用者明確接受**（例如先只開給他本人用），才能發正式權杖。由 lead 去問使用者。不影響實作開工。

## 8. 上限

三個都要。同時執行數擋不住「一輪接一輪」，頻率擋不住「一次開很多」，這兩個都擋不住「一輪跑很久」。

### 8.1 同時執行數

- 預設 2，建立時可改。
- 算的是這個呼叫者 `queued` 與 `running` 的 execution（含已封存的，Nexen 准許封存排隊中的），每次直接從 Nexen 讀，不自己維護計數，所以重啟不會歸零。排隊中與執行中各讀一頁（500 筆），裝不下就算滿：跨頁時列會變動，數不準。
- **約束的是權杖發起的動作。** 使用者在 App 裡替這個 worker 送的訊息不會被擋，也不計入每小時輪數；但它跑起來時會佔一個同時執行的名額，單輪時限也管它。
- 建立與送訊息時，先拿這個呼叫者的鎖，重查權杖仍有效，再數、轉送，引擎回應後才放。兩個同時到的請求不會都通過。等鎖最多 10 秒，逾時回 503 `nex_busy`。
- 鎖被拿著的時間包含引擎啟動那一輪，不含跑完它。平常很短，引擎或資料庫卡住時約一分鐘：讀取最多兩次、每次等名額 2 秒加引擎 10 秒，稽核庫最多兩次、每次 5 秒，引擎啟動 30 秒。這段時間只有同一個呼叫者的建立、送訊息，以及撤銷要等，停止不用（§4.4）。
- 數執行中的數量和其他讀取共用一個名額（§8.5），等不到就回 503，不放行。
- 超過回 429 `caller_busy`，帶 `limit` 與 `running`。不排隊，由對方決定要等還是放棄。
- 引擎那一步脫離客戶端的連線，並套用現有的 `delegateTimeout`。客戶端斷線不會留下做到一半的委派。

### 8.2 每小時輪數

- 預設 30，建立時可改。過去 60 分鐘內「建立」加「送訊息」的次數，滑動計算。
- 從稽核表數（§10），所以 daemon 重啟不會歸零。
- 送進引擎就算一次，不論結果。
- 超過回 429 `caller_rate_limited`，帶 `Retry-After`：最舊那一輪滿 60 分鐘還要幾秒，無條件進位，1 到 3600。時鐘被往回調時，「未來」的那些輪也算，寧可多擋。

### 8.3 單輪時間

每把權杖一個 `max_turn_seconds`，預設 300，建立時可改。超過就停掉那一輪，稽核記 `turn_timeout`。

mlab 沒有設 `[nex.timeouts]`，所以現在任何 worker 的一輪都沒有時間上限。那個設定是全主機的，改了會影響所有 worker，因此由 Purdex 只對呼叫者的 execution 計時。

做法是一個每 5 秒跑一次的巡查，不是每輪一個計時器：

1. 從引擎讀出正在跑的輪次，以及有輪次等著跑的 execution（不論狀態、是否封存，§4.4 第 3 步），只留 `principal_id` 屬於呼叫者的。這兩個查詢只讀輪次，不翻整份列表。
2. 呼叫者已撤銷，或查不到這個呼叫者：終止整個 execution。這也接住撤銷當下沒停成功的。
3. 目前那一輪從開始算起超過上限：停掉**那一輪**。起點用 Nexen 記在那一輪上的開始時間，沒有就用那一輪的建立時間。還在排隊的不計時。execution 本身的建立時間不能用：它可能是昨天建的，剛剛才收到新訊息。
4. 沒停成就等下一次巡查再試。讀不到資料（資料庫或引擎出錯）時什麼都不做，記 log。「讀不到」不能當成「查不到這個呼叫者」。

**停掉那一輪，而不是終止整個 execution。** 使用者可以在 App 裡對同一個 worker 送訊息，不經過我們的鎖。Nexen 的 `Terminate` 停的是當下那一輪，沒辦法指定，所以判斷之後、動手之前若換了一輪，就會停錯。`Interrupt` 可以指定輪次，那一輪已經結束就什麼都不做（`N/execution/interrupt.go` 的 `TurnID`）。效果同樣是停止花費，execution 回到 `idle`，對方可以接著送訊息或自己終止。撤銷時仍用終止：那時任何一輪都該停，沒有停錯的問題。

**停不掉時**：每次巡查都再中斷同一輪，並記 log，不改用終止。引擎的終止走的是和中斷同一套停止程式（`N/execution/lifecycle.go` 的 `Terminate` → `interruptInternal`），中斷停不掉的，終止也停不掉；而終止不能指定輪次，剛好換了一輪就會停錯。

- 同一輪第一次中斷沒被確認時，稽核記一筆 `turn_timeout_unconfirmed`（狀態 504），之後的重試只記 log；沒寫成的下一次再寫。daemon 重啟後會再記一次。拿不到 lease 不算。
- 停不掉的那一輪，引擎裡仍是 `running`，所以照樣算在同時執行數裡（§8.1），對方不能靠它多開。
- 停不掉的還在花額度，應該通知使用者，但現有的通知路徑接不上，另開 #4544。
- 第一輪太早被中斷，execution 可能變成 `failed` 而不是 `idle`。可以接受。

- **為什麼用巡查**：狀態都從 Nexen 讀，daemon 重啟後不必重建計時器，使用者在 App 裡送的訊息也一樣受限。
- **誤差**：平常最多晚 5 秒。巡查是逐筆停的，前面有停不下來的時，後面的會再晚一點；一次最多處理 20 筆，下一次從沒處理到的接著做，所以不會有人一直輪不到。
- 使用者的 App 握有 lease 時用現有的 `takeControl` 接手。它可能退而借用對方的 lease，這時事件上的署名是 App，不是 daemon。是誰停的以稽核為準。
- 呼叫者看到的是 `execution.interrupted` 與 `execution.terminal`。
- 巡查與撤銷不同時處理同一個 execution，免得互相搶 lease：撤銷會等，巡查跳過它，下一次再看。
- daemon 開始關閉後，巡查與撤銷都不再送出新的停止。已送出的照引擎關閉的流程走。
- **兩種不再重試的情況**，因為都沒有東西會跑：只有待跑輪次的 `idle`，終止到一半失敗時引擎已把那一輪標成 `stalled`；建立到一半失敗、沒有任何輪次的 `queued`。
- 時鐘可注入，測試直接呼叫單次巡查，不真的等。

### 8.4 這些上限管不到的

金額與 token 數。上限管的是輪數與時間，能壓低單輪花費的是模型與 effort 名單。

### 8.5 讀取

- 每個呼叫者同時最多 4 個請求（讀取、建立、送訊息合計；控制動作另有 4 個，見 §4.4），超過回 429 `too_many_requests`。開著的串流另外算（§7.4），串流在交給引擎之前算一個請求，包括檢查參數與查擁有者。
- 所有呼叫者合計同時一個引擎讀取。等名額 2 秒、等引擎 10 秒，逾時都回 503 `nex_busy`。名額要等引擎那次呼叫真的返回才放，所以引擎卡住時，其他讀取會一直拿到 503，不會疊上去。
- 每個回應（含拒絕）從開始送起 30 秒內要收完，否則斷線。只有已經開始的串流不受這個限制。
- 帶本文的請求不等本文送完，回應後關閉連線。引擎沒起來時也一樣。

## 9. capabilities

要反映限制，否則對方照著回應去做會被拒絕。以引擎的回應為底，只留白名單欄位，並改寫：

| 欄位 | 值 |
|---|---|
| `verbs` | 實際可用的 |
| `providers` | `["claude"]` |
| `sandbox_profiles` | `["confined"]`；主機沒開放 `confined` 時是 `[]` |
| `sandbox_default_profile`、`sandbox_max_profile` | 空字串 |
| `roots` | 只有登記的目錄 |
| `events`、`provider_events`、`transient_events` | 只有 §7.5 名單內的 |
| `delegate` | `model_effort`、`title` 為 true；`writable_paths` 看名單是否為空；其他 false |
| `send` | `client_msg_id` 為 true，`steer`、`steer_now` 為空，沒有 `attachments` 與 `void` |
| `caller`（新增） | `name`、`models`、`efforts`、`writable_paths`、`max_running`、`max_turns_per_hour`、`max_turn_seconds` |

引擎日後新增的欄位預設不會出現，要有人決定才加。

## 10. 稽核

`nex_callers.db` 的 `audit` 表：時間、呼叫者 id 與名稱、動作、execution id、HTTP 狀態、錯誤代碼。

- **記**：寫入動作（成功的續租除外，那是例行的），所有被拒絕的請求，建立與撤銷權杖，以及主機主動停掉的（`turn_timeout`、`turn_timeout_unconfirmed`、`revoked`）。
- **記不到**：在認證就被擋下的 401（錯誤或已撤銷的權杖、來源不對）。那時還不知道、或不該說出是哪個呼叫者。
- **不記**：brief、訊息內容、label、title、路徑、權杖、雜湊。成功的讀取只更新 `last_used_at`（最多每分鐘一次），不逐筆記，否則輪詢會灌滿。
- **先記再做**：建立與送訊息在送進引擎前先寫一筆，結束後補上結果。寫不進去就不做，回 503 `audit_unavailable`。因為頻率上限靠這張表，不能在它壞掉時放行。
- **做完才記**：attach 系列、`interrupt`、`terminate`、`archive`。它們不花額度，由背景寫入，寫不進去只記 log，免得稽核庫忙碌時拖住停止。成功的和被拒絕的有同樣的筆數上限（下一條），兩者分開算，大量被拒絕的請求用不掉做過的事的額度。超過的只累計數量，看不出各是哪個動作。等著寫的佇列是共用的，滿了都只記 log。
- 被拒絕的請求每個呼叫者每分鐘最多記 60 筆、每天（UTC）最多 1,000 筆，之後只累計數量，免得有人用它塞滿磁碟。數量先放在記憶體，等下一筆要記的、有人查稽核或 daemon 關閉時才寫回最後一筆，免得一直送請求的人占住資料庫、拖到撤銷；daemon 被強制結束時會少掉這些數量。
- 每筆的時間是事情發生的當下，不是寫入的當下：被拒絕的請求可能晚一點才寫，所以列的順序（id）不等於發生的順序，要看先後就比時間。每分鐘與每天的上限也照發生的時間算。
- 被拒絕的請求由背景依序寫入，資料庫忙碌時不拖慢回應。最多 64 筆等著寫，再多的只記 log；daemon 關閉時先等 2 秒寫完，沒寫完的放棄。只有別的程式正鎖著這個檔時，已經在寫的那一筆會讓關閉再多等幾秒（SQLite 每次最多等 5 秒）。比關閉還晚結束的請求可能漏記。
- 稽核表是加在既有檔案上的，不升 schema 版號：退回沒有這張表的版本，權杖照樣能用、能撤銷。
- 保留 90 天，每小時清一次。每次巡查最多刪一批 1,000 筆，沒清完的下一次巡查接著清，出錯就一分鐘後再試，免得長時間鎖住資料庫、拖到撤銷與停止。清理掛在巡查上，引擎沒起來時不清，起來後再清。

daemon 的 log 只寫呼叫者 id、名稱、動作與結果。

## 11. 對現有功能的影響

- **手機通知**：現在不受影響，因為手機通知還沒有接上任何 worker：狀態變化只發到 nex 模組內部，沒有訂閱者（#2142）。接上時，呼叫者擁有的 worker 只推「失敗」、不推「完成」，否則後台每處理一則訊息就會響一次。這條規則記在 #2142，由那邊實作。
- **App 的 worker 清單**：會看到這些 worker，不隱藏，使用者才能查看與結束。
- **累積**：每個問題一個 execution，App 的 worker 清單與 Claude Code 的對話紀錄檔會一直增加。使用說明要寫明「讀完回答後先 terminate 再 archive」，封存後清單預設不顯示。
- **等結束**：使用說明要寫明對方自己設等待上限。逾時或斷線時，先用單筆查詢看 `state`，因為被拒絕與錯誤的事件不會送過去（§7.5）。
- **對話紀錄檔**：terminate 與 archive 都不會刪它，見 §16。
- **出版備份**：備份腳本的資料庫清單是固定的，要加上 `nex_callers.db`，由 lead 處理。
- **管理權杖、裝置、peer 的行為**：不變。

## 12. 需要上游配合

沒有在 Purdex 繞過。都不擋實作。第一項擋發正式權杖，除非使用者明確接受那個風險（§7.5）。

| 項目 | 現在的限制 |
|---|---|
| `confined` 啟動時讓 CLI 拿不到帳號身分 | 已確認模型看得到帳號 email（§7.5）。可能的做法是給子行程獨立的設定目錄，可行性未驗 |
| 委派可帶單輪時限 | 只有全主機一個設定，現在由 Purdex 巡查代替（§8.3） |
| 列表可用 `principal_id` 過濾 | 現在靠 label 查、再逐筆核對（§7.3）。數同時執行數時也一樣（§8.1）：管理者若建了超過 500 筆帶某個呼叫者 label、又在排隊或執行中的 execution，那個呼叫者會一直收到 `caller_busy`。呼叫者自己造不出這種列（§6.1） |
| 列表只算當頁的事件數 | 現在每次列表都掃整張事件表。Purdex 只限制呼叫者合計同時一個讀取、等不到名額回 503 `nex_busy` |
| 事件頁有位元組上限 | 現在只限筆數，整頁先進記憶體。超過 32 MiB 回 502 `response_too_large`，要縮小 `limit` |
| 引擎自己的 log 不寫錯誤原文 | 標題刷新失敗等會寫出路徑。只在主機的 log 裡，不會給呼叫者 |
| 送訊息可以要求「只在 `idle` 時收」 | 現在由閘道先讀狀態再轉送，和使用者在 App 裡送訊息同時發生時，可能多排一則（§6.3） |
| 每個 execution 自己的事件序號 | 事件的 `seq` 與事件頁的 `next_cursor` 是整台主機共用的序號，呼叫者看差值可以推知主機上其他 execution 的事件量，看不到內容。接受 |
| 更強的停止手段，終止可以指定輪次 | 中斷沒被引擎確認時，Purdex 只能再中斷一次（§8.3） |
| 唯讀的事件串流不寫事件表 | 帶 `execution_id` 的串流每開、每關一條，引擎各寫一筆 `execution.observer_attached`／`observer_detached`。呼叫者看不到，但反覆連斷會灌大整台共用的表，所以限制每小時次數（§7.4），一天最多約 5,760 筆 |
| 單筆事件的重播只掃那一筆 | 現在會掃整張事件表（§7.4） |

## 13. 威脅模型

### 13.1 權杖外流時最多能做什麼

前提是攻擊者已經能在 mlab 上執行程式（§5.3）。他可以：

- 在登記的目錄裡用 `confined` 跑任意 brief。
- **讀登記目錄裡的所有檔案**，內容會出現在回答裡。
- 寫 `writable_paths` 名單裡的檔。
- 使用登記目錄的 `.mcp.json` 列出的 MCP 伺服器，權限等同那份設定。
- 讀、中斷、終止、封存這個呼叫者的所有 execution，包含過去的對話內容。
- 花額度到上限為止：每小時輪數 × 單輪花費，單輪最長 `max_turn_seconds`。
- 從回答裡問出帳號的 email 與工作目錄的路徑（已確認，§7.5）。

**不必外流也成立的一點**：聊天訊息本來就是不可信輸入，任何能發訊息的人都可能讓 agent 做到前四項，加上最後一項。所以登記的目錄裡**不可以放秘密**，包括 `.mcp.json` 的 `headers`。`confined` 准許讀目錄裡的所有檔案。

### 13.2 做不到的，以及由誰保證

| # | 做不到 | 檢查 | 測試 |
|---|---|---|---|
| T1 | 用 daemon 的其他 API | 獨立路由器（§5.1） | 從原始碼收集每個登記到路由器的樣式，用呼叫者權杖打真的 daemon 處理鏈，除 §5.2 外全部 403，且主路由器一次都沒被呼叫 |
| T2 | 要求其他等級 | §6.1 | 漏帶、空字串、`null`、`trusted`、`Confined`、`Sandbox_Profile`、重複鍵，都是 400 且引擎沒被呼叫 |
| T3 | 離開登記的目錄 | §6.2 | `..`、指向外面的 symlink、前綴相似的鄰居目錄、相對路徑、登記目錄本身被換成 symlink；建立權杖時，和現有目錄相同、在它底下、在它上面都被拒，撤銷後可再登記 |
| T4 | 接手既有對話，或用其他被禁的欄位 | §6.1 | 每個禁用欄位各一條，加一個不認得的欄位 |
| T5 | 寫名單外的檔 | §6.1 | 名單外、名單為空、加 `./` 前綴 |
| T6 | 看到或動到別人的 execution | §7.2 | 對每條單筆路由，用別的呼叫者與管理者建立的 id，都得到和不存在時逐位元組相同的 404 |
| T7 | 從列表看到別人的 | §7.3 | 管理者建立一筆帶偽造 `pdx.caller` label 的，不出現；跨頁也不出現 |
| T8 | 從串流看到別人的 | §7.4 | 沒帶、空的、兩個 `execution_id`、壞掉的百分號編碼，都拒絕，且沒有開始串流 |
| T9 | 偽造身分 | §7.1、§5.4 | 自帶 `X-Pdx-Client`、`origin`、`pdx.caller` label；建立後列上的 `principal_id` 是伺服端給的 |
| T10 | 搶走別人的 lease | §7.1 | 兩個呼叫者名稱不同；任何合法的 `X-Pdx-Client` 都組不出呼叫者的名稱 |
| T11 | 超過同時執行數 | §8.1 | 同時送 N 個建立，只有上限數量通過；建立與送訊息混合；對執行中的送訊息是 409 |
| T12 | 超過頻率 | §8.2 | 到上限後 429；重開資料庫後仍是 429；稽核寫不進去時 503 且引擎沒被呼叫 |
| T13 | 撤銷後繼續用 | §4.4 | 下一個請求 401；開著的串流被關；撤銷與建立同時發生時，不留下還在跑的 execution |
| T14 | 換成別的憑證 | §5.1 | 換 ticket 是 403；`/api/peers` 是 401；管理呼叫者的 API 是 403 |
| T15 | 從別台使用 | §5.3 | 來源不是本機時 401；來源是本機但帶 `X-Forwarded-For`、`Forwarded`、`Via` 任一個（含空值）時 401。內容都和錯誤權杖逐位元組相同 |
| T16 | 從紀錄撈到權杖或內容 | §4.3、§10 | 跑完建立、使用、出錯、撤銷後，在 log、錯誤回應、`nex_callers.db` 裡找不到合成的權杖與 brief。正常讀取的回應與 Nexen 自己的資料庫本來就有 brief，不在此列 |
| T17 | 一輪跑超過時限 | §8.3 | 超過時那一輪被停掉且稽核有 `turn_timeout`；剛好未超過的、別的呼叫者的、管理者的都不受影響；判斷後、動手前換了一輪就不停；第一次失敗，下一次巡查會重試；連續三次沒被確認後改用終止 |
| T18 | 從回應或事件拿到帳號資料 | §7.5 | 引擎回應放入合成的 email、`account_id`、`transcript_path`、`pid` 與一個未知欄位，單筆、列表、capabilities 都不出現；名單外的事件種類，在事件頁與串流都拿不到 |

T1 不用手寫的路由清單。§5.1 列出的不看 bearer 的路由排除在外，各自斷言。Go 的 `ServeMux` 沒辦法列出已登記的樣式，所以從原始碼收集，新增路由時自動涵蓋。真正的保證是「主路由器一次都沒被呼叫」這個斷言，它不靠清單完整。

### 13.3 剩下的風險

- **能觸發委派的人，問得出帳號 email 與工作目錄的路徑**（§7.5）。不必拿到權杖，發一則聊天訊息就可以。
- `confined` 靠 Claude Code 的權限規則，不是作業系統的隔離。Nexen 的規格註明 CLI 升級後要重跑它的 smoke 腳本。
- 本機上能改登記目錄的人，不在防範範圍內。
- 能讀 mlab 上使用者家目錄的程式，本來就讀得到管理權杖。這把權杖防的是那個後台本身出錯或被利用，不是防同一個帳號底下的其他程式。

## 14. 交付方式

由 lead 執行，不經 `pdx msg`。

1. 確認 §7.5 的 email 問題已解決或使用者已接受。確認主機的 `extra_profiles` 有 `confined`，且沒有代理把外部請求轉到 daemon 的埠。
2. 確認目錄符合 `confined` 的條件：最多 4,096 個項目、8 層深、沒有 hardlink，也沒有秘密。
3. 執行 `pdx nex caller create … --out <路徑>`。兩邊在同一台，直接寫到後台設定目錄裡的檔，例如 `<後台的設定目錄>/nex-caller-token`，權限 0600，目錄 0700，不在任何 repo 裡。
4. 告訴對方的只有檔案路徑、呼叫者名稱與 id。
5. 後台啟動時從檔案讀，不放進環境變數的定義檔、指令參數或 log。
6. 換權杖：先停掉後台，等進行中的跑完，撤銷舊的，建立新的，再啟動。同一個目錄不能同時有兩把有效的（§4.2），所以會有一小段停用。新的呼叫者看不到舊的 execution。
7. 確認出版備份清單已經有 `nex_callers.db`。

## 15. 分期

P1 實作時拆成三張 PR（資料庫、管理 API、CLI），見實作計畫。其餘一期一張。

一期一張 PR，都在 800 行與 20 檔以內。閘道預設拒絕，所以中途任何一期合併後，都不會有開了口卻沒檢查的狀態。

| 期 | 內容 | 測試 |
|---|---|---|
| **P1 權杖與管理** | `internal/nexcallers`（格式、雜湊、context 身分、資料庫）；nex 模組的管理 API；`pdx nex caller create／list／revoke` | T3 的登記與重疊、T14 的管理 API、T16 的建立。此時權杖還不能用在任何地方 |
| **P2 認證與讀取** | `TokenAuthWith` 認呼叫者、分流、閘道、來源檢查、名稱、單筆查詢、事件、列表、串流、capabilities；撤銷時關串流 | T1、T6（讀取）、T7、T8、T10、T13（請求與串流）、T14、T15、T18 |
| **P3 稽核與上限** | 稽核表、頻率與同時執行數的計算、每個呼叫者的鎖；還沒有路由用到 | T12 的計數與重開、T16 的稽核表 |
| **P4 寫入** | 建立、送訊息、attach 系列、interrupt、terminate、archive | T2–T5、T6（寫入）、T9、T11、T12 |
| **P5 停止** | 巡查：單輪時限、撤銷時停掉 execution | T13（執行中的）、T17 |
| **P6 收尾** | 看稽核的 API 與 CLI、保留期限清理、capability `nex.callers.v1`、使用說明 | capability 用真模組驗證 |

capability 最後才宣告，呼叫端看不到它就不該使用。

**發正式權杖前要全部成立**：六期都已合併並部署；模型看得到 email 這一項已解決，或使用者明確接受（§7.5）；有一次真的 Claude Code 驗收，用 haiku、短的一輪、合成的呼叫者與測試目錄，走完建立、串流、拿到回答、逾時、撤銷。驗收要先得到 lead 同意。

## 16. 不在這次範圍

- 換權杖但保留身分（rotate）。用「建新的、撤舊的」代替。
- 改已建立的呼叫者的設定。同樣用重建代替。
- 權杖的到期日。
- 手機通知：完成不推的規則（#2142）、停不下來時通知（#4544）。
- 舊 execution 與對話紀錄檔的保留期限與自動清理。
- `confined` 以外的等級、`claude` 以外的 provider。
- 依金額或 token 數設上限。
- 從別台主機使用。
- App 裡的管理介面。
- 排隊。超過上限就拒絕。
- 配對裝置那套的任何改動。

## 17. 已定的事（lead，2026-12-31）

1. 單輪時限由 Purdex 計時，每把權杖一個 `max_turn_seconds`，預設 300。全主機的設定不動。
2. 預設同時 2、每小時 30 輪；實際發的時候逐把決定。
3. 呼叫者擁有的 worker 不推「完成」，只推「失敗」。通知接上 worker 時才有作用（#2142）。

4. 事件只給名單內的種類，事件頁與串流同一份。
5. 單輪時限用 5 秒一次的巡查，獨立一期。
6. 超時用指定輪次的中斷；同一輪連續三次沒被確認就改用終止，稽核分開記（§8.3）。撤銷仍是終止。
7. 換權杖有一小段停用，可以接受（§14）。
8. `execution.terminal` 拿掉 `detail`（§7.5；2027-01-01 改，原本不濾）。

還沒定：模型看得到帳號 email 要怎麼處理（§7.5）。lead 去問使用者。
