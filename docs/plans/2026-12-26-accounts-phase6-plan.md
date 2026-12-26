# 第 6 期：設定頁的帳號區塊（plan）

spec：`docs/specs/2026-12-21-quota-and-accounts-spec.md` §6、§7「設定頁：每台主機一個『帳號』區塊，依供應商分組，選取樣式表示目前用的，最後一列新增。」

一張 PR，純 SPA，base 是 main；不改 daemon。daemon 沒有 `accounts.v1` 時這一頁停用，所以 5b1 合併之前併入也不會露出。

## 位置

- 主機子頁新增 `{ localId: 'accounts', labelKey: 'hosts.accounts', order: 13, component: AccountsSection }`（`spa/src/lib/register-modules/index.tsx`）。
- **不做停用**（plan review 1）：host builtin 的 adapter（`spa/src/lib/host-builtin-sections.ts`）不傳 `disabled`，停用判斷也只收到 `HostRuntime`，能力在 `useNexHostStore.byHost[hostId].daemonCapabilities`。所以子頁一律出現，元件自己讀能力：沒有 `accounts.v1` 時整頁只有一行「這台主機的 daemon 還不支援帳號」（`hosts.accounts.unsupported`），不發任何請求；主機沒連線時一行「主機未連線」。這樣不必擴充 adapter，也不會讓 HostPage 依能力重算。

## 畫面（照「不加多餘的次要標籤」）

- 兩組：Claude、Codex。組標題是供應商圖示＋名稱，沿用狀態列額度標籤用的圖示。
- 一列一個帳號，依 API 的順序（default 在前，再依建立先後）：
  - 主文字：email；沒有 email 的 default 寫「系統預設」。方案（`plan`）有值時以淡色接在後面。
  - 選取的那列用選取樣式（accent 邊框與底色），沒有「目前使用」之類的文字。
  - 點未選取、已登入的列＝`PUT /api/accounts/selection`。未登入的列不可點，主文字改成「未登入」（淡色），同列有「刪除」。
  - 非 default 的列在 hover 時出現刪除鈕（垃圾桶圖示）；按下 `window.confirm`，刪除。`409 in_use` 時在該列下方顯示「還有 N 個終端機在用這個帳號」，不刪。
- 每組最後一列「＋ 新增帳號」：`POST /api/accounts {provider}` → 回 `session.code` → `useSessionStore.getState().fetchHost(hostId)` 後用 code 找到 Session → `openSessionTab(hostId, session)`，分頁就是登入畫面。找不到（列表還沒更新）就再 fetch 一次，仍找不到就在該列顯示「登入分頁已建立，請到主機的 session 清單打開」。
- 重複帳號：`accounts.changed` 的 value 帶 `duplicate_of` 時，在那一組顯示「這個帳號已經有了」，文字不帶帳號名稱或 email；被重複的那一列（`duplicate_of` 指的那一個）加上記號（`data-duplicate`、accent 虛線邊框），看得出是哪一列。提示只放記憶體（不 persist、不進 localStorage），切分頁回來還在，直到同一組的下一個操作才清掉（2026-12-26 lead 定）。

## API（#4119 定的形狀，只限 admin token）

| 呼叫 | 成功 | 失敗（`{"error": code}`） |
|---|---|---|
| `GET /api/accounts` | 200 `{"accounts":[{id, provider, email?, plan?, logged_in, selected}]}`，順序：每家 default 在前，再依建立先後 | 403 `admin_only`、500 `list_failed` |
| `POST /api/accounts {"provider"}` | 201 `{"account":{…}, "session":{"code"}}` | 400 `bad_request`／`unknown_provider`、503 `not_ready`、500 `create_failed`／`login_session_failed` |
| `PUT /api/accounts/selection {"provider","id"}` | 204 | 400 `bad_request`／`unknown_provider`、404 `not_found`、409 `not_logged_in`、500 `select_failed` |
| `DELETE /api/accounts/{provider}/{id}` | 204 | 400 `default_account`、404 `not_found`、409 `{"error":"in_use","sessions":N}`、503 `not_ready`／`busy`、500 `list_failed`／`sessions_unreadable`／`remove_failed` |

client 回傳 `{ kind: 'ok', … } | { kind: 'error', status, code, sessions? }`：`code` 是上表的字串或 `'unknown'`（body 讀不到或不認得），`sessions` 只在 `in_use` 時帶。原始 body 不往外傳，也不進 console。介面只為 `in_use`、`not_logged_in`、`busy` 給專門的文字，其他一律「沒有成功，請再試一次」。

事件 `accounts.changed`：value 是 `{}`，或重複帳號時的 `{"duplicate_of":"<provider>/<id>"}`。

## 資料（依序做，plan review 3）

1. `spa/src/lib/accounts-api.ts`：`listAccounts`、`createAccount`、`selectAccount`、`deleteAccount`，用 `hostFetch`，回傳形狀見上。
2. `spa/src/stores/useAccountsStore.ts`（zustand，不 persist）：每台主機 `{ accounts: Account[] | null, duplicate: { provider, of } | null }`，`load(hostId)`、`noteChanged(hostId, value: string)`。
   `noteChanged` 解析 event 的 `value`（JSON 字串）：讀不出來當 `{}`；有 `duplicate_of: "<provider>/<id>"` 就記下 `duplicate`；**不管哪一種都重新 `load`**。`duplicate` 放在 store 而不是元件裡，因為事件可能在使用者切到別的分頁時到；daemon 已經刪了那個目錄，漏掉這次提示就再也看不到。它只在使用者在同一組做下一個操作（新增、選取、刪除）時清掉，一般的 `{}` 不清。
3. `lib/host-events.ts` 加 `'accounts.changed'`；`useMultiHostEventWs.ts` 照 `quota.changed` 的寫法綁連線（`connectionKey` 比對），交給 `useAccountsStore.getState().noteChanged`。
4. 元件訂閱 store；掛載時與主機重新連上時 `load`。
5. 新增後開分頁（plan review 4）：POST 拿到 `code` → `await useSessionStore.getState().fetchHost(hostId)` → 從 `useSessionStore.getState().sessions[hostId]` 用 `code` 找 Session；找不到再 fetch 一次再找；仍找不到就在那一組顯示 `hosts.accounts.login_tab_missing`。**不用 code 自己拼 Session**（`openSessionTab` 需要 `name` 與 `tmux_instance`）。`fetchHost` 遇到連線換代會不寫入，這等同「找不到」，走同一條路。

## 文字（plan review 5）

`en.json` 與 `zh-TW.json` 同步加 `hosts.accounts.*`：`title`（子頁名「帳號」）、`provider_claude`／`provider_codex`（沿用既有的供應商名稱 key 若有）、`system_default`、`not_logged_in`、`add`、`adding`、`delete`、`delete_confirm`、`in_use`（含 `{count}`）、`busy`、`not_logged_in_error`、`failed`、`duplicate`（含 `{name}`）、`login_tab_missing`、`unsupported`、`offline`。跑既有的語系完整性測試。

## 測試

- `AccountsSection.test.tsx`：分組與順序（餵交錯的輸入：codex 在前、selected 在中間、未登入在最前，畫出來每組內的順序要跟 API 一樣，不依 email、selected、logged_in 重排，plan review 6）；選取樣式只在 `selected` 那列；點列送 PUT；未登入的列不可點；刪除的 confirm 與 409 訊息；新增後開分頁（mock `openSessionTab`）；`duplicate_of` 的提示；沒有 `accounts.v1` 時子頁停用。
- `accounts-api.test.ts`：四個呼叫的路徑、方法、body；上表每個錯誤碼與「body 不是 JSON」都分類正確；`in_use` 帶 `sessions`。
- `useAccountsStore.test.ts`：`noteChanged` 對 `{}`、`duplicate_of`、壞掉的 JSON 都會重新 load；`duplicate` 在下一個 `{}` 之後還在、在同組操作後清掉；元件沒掛載時收到的 duplicate 在掛載後看得到。
- 新增開分頁：第一次 fetch 就找到、第二次才找到、兩次都找不到顯示提示、`fetchHost` 因換代沒寫入（mock 成不改 store）走找不到那條；任何情況都不會用不完整的 Session 呼叫 `openSessionTab`。
- 切分頁存活（CLAUDE.md 的 tab-hosted 清單）：這頁是設定頁，沒有草稿；`duplicate` 在 store，切走再切回仍在（用 store 測，不另寫 TabContent 測試，因為設定頁不是 tab-hosted pane）。
- 事件：`useMultiHostEventWs` 收到 `accounts.changed` 只交給該主機。

## 驗證

- PR 層：`vitest related --run <改到的檔案>`＋十個 guard 測試、tsc 送 mserv。
- 畫面：照 feedback_design_work_opus_not_sonnet，實作前先取真 App 的主機設定頁畫面當基準（寬度、列高、字級跟 CompactionSection／PairedPhonesSection 一致）。

## 給使用者的白話說明（完成時附上）

- 例：在「帳號」頁的 Claude 組按「新增帳號」，會開一個終端機分頁，在那裡用帳號乙登入。登入完那一列就會出現帳號乙。點它，之後新開的終端機分頁都用帳號乙；已經開著的分頁還是原本的帳號甲，在裡面重開 claude 也一樣。
- 守門員與 Nexen worker 一律用系統預設帳號。
