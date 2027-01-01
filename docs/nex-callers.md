# 用呼叫者權杖委派 Claude Code

給要從自己的後台，對這台主機的 Purdex 下委派的人。設計與理由見 `docs/specs/2026-12-31-nex-caller-token-spec.md`；發權杖的人另外看最後一節。

## 1. 先知道這些

- 權杖只能在**同一台主機**上用，而且不能經過代理。
- 一把權杖只能在登記的那個目錄（或底下的真目錄）跑 `confined`：讀檔、搜尋，以及改名單裡的檔。
- **目錄裡不要放秘密**，包括 `.mcp.json` 的 `headers`。委派讀得到裡面所有檔案，內容可能出現在回答裡。
- **能把訊息送進 brief 的人，問得出這台主機登入的帳號 email 與工作目錄的路徑。** 閘道擋不住，因為答案就在回答裡。
- 每次建立、每次送訊息都花額度。預設同時 2 個、每小時 30 輪、每輪 300 秒。

## 2. 權杖

- 你會拿到一個檔案路徑、呼叫者名稱與 id。啟動時從檔案讀權杖，放進 `Authorization: Bearer …`。
- 不要放進環境變數的定義檔、指令參數、log 或 repo。
- 換權杖：停掉後台、等進行中的跑完、請管理者撤銷舊的並發新的、再啟動。同一個目錄不能同時有兩把有效的，所以一定有一小段停用。**新權杖看不到舊權杖建立的 execution。**

先確認這台支援，並看自己的限制：

```
GET /api/nex/v1/capabilities
```

`sandbox_profiles` 要含 `confined`；`caller` 裡有可用的 `models`、`efforts`、`writable_paths` 與三個上限；`roots` 是登記的目錄。

## 3. 最短流程

以下路徑前面都是 `/api/nex/v1`。

**建立**

```
POST /executions
{"provider":"claude", "sandbox_profile":"confined", "model":"haiku", "effort":"low",
 "mounts":[{"path":"<登記的目錄>","role":"cwd"}],
 "brief":"……", "labels":{"msg":"<你的訊息編號>"}}
```

`provider` 到 `brief` 都必帶，`labels`、`title`、`writable_paths` 可不帶，其他欄位一律拒絕。`path` 是登記目錄底下的子目錄時，不能帶 `writable_paths`。回應有 `id` 與 `state`。`state` 是 `rejected` 或 `failed` 就是沒跑起來，原因請管理者查。

**等結束**：每隔幾秒查一次，直到 `state` 不是 `queued` 也不是 `running`。

```
GET /executions/{id}
```

**自己設等待上限**，比 `max_turn_seconds` 長一點。

| `state` | 意思 |
|---|---|
| `idle` | 沒有在跑了，去讀回答 |
| `rejected`、`failed` | 沒跑成 |
| `terminated` | 已終止 |

**讀回答**

```
GET /executions/{id}/events?kind=result&kind=execution.terminal
```

事件由舊到新。`next_cursor` 不是 0 就帶 `after=<next_cursor>` 讀下一頁。

- **第一個 `execution.terminal` 就是你建立的那一輪的結尾，回答是它前面最後一筆 `result` 的 `payload.result`。** 不要直接拿最後一筆 `result`：使用者可能在 App 裡接著問過，那是別輪的。
- `execution.terminal` 的 `payload.reason` 是 `final_response` 才是正常答完。`interrupted` 是被停掉，可能是超過時限；`auth_failed` 是主機的登入有問題，重試沒有用，找管理者；其他（`error`、`session_expired`、`orphaned`）當成失敗。
- `result` 的 `payload.is_error` 是 `true` 時，那段文字是錯誤訊息，不是回答。
- `payload.parent_tool_use_id` 有值的 `result` 是子代理的，略過。正常答完但沒有其他 `result`，就是沒有回答，當成失敗。

**收尾**：讀完就先終止、再封存，否則使用者的 App 清單會一直變長。

```
POST /executions/{id}/attach      {"mode":"control"}      → lease_id
POST /executions/{id}/terminate   {"lease_id":"…"}
POST /executions/{id}/archive     {"archived":true}
```

封存不會刪掉對話紀錄檔。

## 4. 邊跑邊顯示

不需要逐字顯示就用上面的輪詢，不必開串流。

1. `POST /executions/{id}/attach`，body 是 `{"mode":"observe"}`，拿到 `cursor`。
2. `GET /events?execution_id={id}`，標頭 `Last-Event-ID: <cursor>`。之後的事件不會漏。
3. **串流開好後馬上查一次單筆的 `state`**，已經不是 `queued`、`running` 就直接讀回答。它可能剛好在拿 `cursor` 之前結束，那個事件不會再來。等待中每隔一段時間也再查一次。
4. `stream_event` 是逐字的片段，`assistant` 是一段完整的訊息。等到 `execution.state_changed` 的 `to` 是 `idle`，再照上面讀回答。

要注意：

- **被拒絕與出錯的事件不會送來。** 逾時或斷線時，先查單筆的 `state`，不要一直等。
- 斷線重連時帶最後收到的 `id`。沒有 `id` 的片段不會重送。
- 同時最多 4 條，60 分鐘內最多開 120 條。不要用反覆重連代替等待。

## 5. 接著問

```
POST /executions/{id}/attach     {"mode":"observe"}   → cursor
POST /executions/{id}/attach     {"mode":"control"}   → lease_id、expires_at
POST /executions/{id}/messages   {"lease_id":"…", "text":"……", "client_msg_id":"<你的訊息編號>"}   → turn_id
```

- **送之前才拿 `cursor`，而且那次回應的 `state` 要是 `idle`**，不是就等一下重拿。太早拿的會讀到上一輪的回答。
- 只有 `idle` 時能送。看到 `execution.terminal` 就馬上送，可能還是 `execution_busy`，要等 `idle`。
- **留著回應的 `turn_id`。** 使用者可能剛好也在 App 裡送了訊息，你的會排在後面（`delivery` 是 `queued`），所以看到 `idle` 或新的 `result` 不代表是你的。
- 讀回答時從 `after=<cursor>` 開始，照第 3 節的規則讀 `result`、`execution.terminal`，再加上 `execution.turn_stalled`。找 `payload.turn_id` 等於它的那一個 `execution.terminal`。回答是它前面、上一個 `execution.terminal` 之後的最後一筆 `result`。還沒有就繼續等到你的上限。
- 有 `payload.turn_id` 等於它的 `execution.turn_stalled`，代表這一則被撤下、不會跑了，不用再等。
- daemon 中途重啟時，可能兩種都等不到。到了上限、`state` 又是 `idle`，就當成**結果未知**：那一輪可能做過事、也可能沒答完。用同一個 `client_msg_id` 重送（第 6 節）只能確認有沒有收到過。不要自動換編號重跑，除非能接受重複。
- 控制權有期限（`expires_at`，毫秒）。過期前用 `POST …/attach/renew` 續，body 是 `{"lease_id":"…"}`；或要用時再拿一次。
- **逾時被停掉之後，原本的控制權會失效，要重新 attach。** 使用者在 App 裡接手時也一樣。
- 要停掉一輪：`POST …/interrupt`，帶 `lease_id` 與 `turn_id`（單筆查詢的 `live_turn_id`）。帶了 `turn_id` 才不會停到下一輪。

## 6. 重試

**建立沒有防重複。** 沒收到回應、或收到 500、502、504 時，委派可能已經建立了。重試前先用自己的 label 查：

```
GET /executions?label.msg=<你的訊息編號>&include_archived=true
```

一頁可能是空的但還有下一頁：`next_cursor` 不是空的就帶 `cursor` 繼續查。

**第一次查不到還不能重送**：斷線之後，原本那個請求可能還在主機上進行，最久約一分鐘。隔一分鐘再查一次。這樣只是讓重複很少發生，不能保證不會：還是查不到時結果仍算未知，**能接受偶爾重複跑一次的才自動重送**，否則交給人決定。

送訊息可以用同一個 `client_msg_id` 重送，已收過的不會再跑一次，回應的 `duplicate` 是 `true`，`turn_state` 是那一輪現在的狀態；`done` 只代表結束了，不代表答完了。另外：

- 要等到 `idle` 才送得進去，之前會得到 `execution_busy`。已經終止的送不進去，也就確認不了。
- 重送也算一次輪數，額度用完時一樣是 429。
- `turn_state` 是 `stalled` 代表那一則不會跑了，要用新的 `client_msg_id`。

`interrupt`、`terminate` 收到 504 時也是結果未知：先查 `state`，再決定要不要重送。

## 7. 錯誤

錯誤是 JSON，看 `code`。例外：來源不在名單裡的 403 是純文字，401 多半也是，所以 401 只看狀態碼。

| 狀態與 `code` | 怎麼辦 |
|---|---|
| 401 | 權杖錯誤、已撤銷，或請求不是從本機直接來的（含帶著 `X-Forwarded-For`、`Forwarded`、`Via`）。不要重試，找管理者 |
| 403，純文字 | 來源 IP 不在主機的名單裡。找管理者 |
| 403 `caller_forbidden` | 這條路由或方法不開放 |
| 404 `execution_not_found` | 沒有這筆，或不是這把權杖建立的 |
| 400 `provider_not_allowed`、`profile_not_allowed`、`model_not_allowed`、`effort_not_allowed`、`cwd_not_allowed`、`writable_path_not_allowed` | 值不在登記的範圍內。對照 `capabilities` |
| 400 `field_not_allowed`、`label_not_allowed`、`kind_not_allowed`、`bad_query`、`bad_request`、`execution_id_required`、`bad_last_event_id`、`body_not_allowed` | 請求寫錯。修程式，不要重試 |
| 400 `invalid_…`、`empty_message` | 內容的格式或長度不對。brief 最多 64 KiB |
| 413 `body_too_large` | 整個請求超過 512 KiB |
| 429 `caller_busy` | 同時執行數已滿（回應有 `limit`、`running`）。等一個結束再送 |
| 429 `caller_rate_limited` | 這個小時的輪數用完。等 `Retry-After` 秒 |
| 429 `too_many_requests` | 同時開著的請求太多。等前面的回來 |
| 429 `too_many_streams` | 串流太多。有 `Retry-After` 就等那麼久，沒有就先關掉一條 |
| 409 `execution_busy` | 不是 `idle`，不能送訊息。先查 `state`：還在跑就等，已經 `terminated`、`failed` 或 `rejected` 就建立新的 |
| 409 `lease_required`、`lease_expired`、`lease_mismatch` | 控制權沒了。重新 `attach` |
| 409 `lease_held` | 使用者正在 App 裡控制它。等一下再試 |
| 409 `no_live_turn`、`turn_not_live` | 要停的那一輪已經結束 |
| 409 `execution_archived` | 已封存。還要用就先 `POST …/archive`，body 是 `{"archived":false}` |
| 409 `execution_terminal`、`execution_orphaned` | 這一筆不能再用。建立新的 |
| 409 `turn_failed_to_launch`、`turn_stalled` | 這一輪沒有跑。查 `state`：`idle` 就用新的 `client_msg_id` 再送一次，不行就建立新的 |
| 409 其他 | 查單筆的 `state` 再決定 |
| 503 `nex_busy`、`audit_unavailable` | 主機正忙。隔幾秒再試，一次一次拉長間隔 |
| 503 `nex_unavailable`、`draining` | 引擎沒起來，或 daemon 正在關閉。隔久一點再試，持續就找管理者。`draining` 時沒有跑，但那次仍算一次輪數 |
| 502 `response_too_large` | 這一頁太大。把 `limit` 調小 |
| 500、502 `engine_error`，504 | 結果未知。先查再重試（§6） |

## 8. 給管理者

**發正式權杖之前**

- 已經部署到這台，而且用真的 Claude Code 驗收過：建立、串流、讀回答、逾時、撤銷（規格 §15）。
- **帳號 email 問得出來這件事（第 1 節）已經解決，或使用者明確接受。**
- 這台的 `/api/info` 有 `nex.callers.v1`，而且 `[nex.sandbox]` 的 `extra_profiles` 有 `confined`。
- **這台沒有「不加轉送標頭的代理或轉送」指到 daemon 的埠。** 經過它的外部請求看起來就是本機來的。逐一看：nginx 的站、`tailscale serve`、`ssh -L`／`-R`、`socat`、舊設定的 vite dev／preview。
- 目錄裡沒有秘密，也沒有 hardlink，最多 4,096 個項目、8 層深。

**建立、查看、撤銷**

```
pdx nex caller create --name chat --dir <目錄> --model haiku --effort low --out <權杖檔>
pdx nex caller list [--all]
pdx nex caller audit [--limit N] [--before <列號>] <id>
pdx nex caller revoke <id>
```

- 權杖只寫進 `--out` 的檔（0600），不會印出來，之後也查不到。`--out` 不能在 `--dir` 底下。
- 撤銷會停掉它正在跑的 execution。`failed` 不是空的或 `pending` 是 `true`，代表**還不能確定全部停了**：指令以非零結束，daemon 每 5 秒再試。`engine` 是 `false` 是引擎沒在跑、沒有查過，指令會說明，但結束碼是 0。

**看稽核時要知道**

- 保留 90 天，沒有 brief、訊息、label 或路徑。
- **成功的控制動作共用一個額度，一天超過 1,000 筆之後的 `interrupt`／`terminate` 只剩數量。** 一分鐘內超過 60 筆的也一樣。要查是哪一個 execution，得看引擎自己的事件。被拒絕的請求另有一份同樣大小的額度。
- 認證沒過的請求（401）不在稽核裡。
- 一輪超過時限被停掉是 `turn_timeout`，停不掉是 `turn_timeout_unconfirmed`。**停不掉的輪次不會主動通知**，只看得到稽核、daemon 的 log 與撤銷的回應；它還在花額度，也還占著名額。
