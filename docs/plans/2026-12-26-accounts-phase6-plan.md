# 第 6 期：設定頁的帳號區塊（plan）

spec：`docs/specs/2026-12-21-quota-and-accounts-spec.md` §6、§7「設定頁：每台主機一個『帳號』區塊，依供應商分組，選取樣式表示目前用的，最後一列新增。」

一張 PR，純 SPA，base 是 main；不改 daemon。daemon 沒有 `accounts.v1` 時這一頁停用，所以 5b1 合併之前併入也不會露出。

## 位置

- 主機子頁新增 `{ localId: 'accounts', labelKey: 'hosts.accounts', order: 13, component: AccountsSection }`（`spa/src/lib/register-modules/index.tsx`），`disabled`：主機的能力清單沒有 `accounts.v1`，停用原因用既有的「這台主機的 daemon 還不支援」寫法。

## 畫面（照「不加多餘的次要標籤」）

- 兩組：Claude、Codex。組標題是供應商圖示＋名稱，沿用狀態列額度標籤用的圖示。
- 一列一個帳號，依 API 的順序（default 在前，再依建立先後）：
  - 主文字：email；沒有 email 的 default 寫「系統預設」。方案（`plan`）有值時以淡色接在後面。
  - 選取的那列用選取樣式（accent 邊框與底色），沒有「目前使用」之類的文字。
  - 點未選取、已登入的列＝`PUT /api/accounts/selection`。未登入的列不可點，主文字改成「未登入」（淡色），同列有「刪除」。
  - 非 default 的列在 hover 時出現刪除鈕（垃圾桶圖示）；按下 `window.confirm`，刪除。`409 in_use` 時在該列下方顯示「還有 N 個終端機在用這個帳號」，不刪。
- 每組最後一列「＋ 新增帳號」：`POST /api/accounts {provider}` → 回 `session.code` → `useSessionStore.getState().fetchHost(hostId)` 後用 code 找到 Session → `openSessionTab(hostId, session)`，分頁就是登入畫面。找不到（列表還沒更新）就再 fetch 一次，仍找不到就在該列顯示「登入分頁已建立，請到主機的 session 清單打開」。
- 重複帳號：`accounts.changed` 的 value 帶 `duplicate_of` 時，在那一組顯示一次「這個帳號已經有了」，指出是哪一列（用列的 email 或「系統預設」），幾秒後不消失，直到下一次操作。

## API（#4119 定的形狀，只限 admin token）

| 呼叫 | 成功 | 失敗（`{"error": code}`） |
|---|---|---|
| `GET /api/accounts` | 200 `{"accounts":[{id, provider, email?, plan?, logged_in, selected}]}`，順序：每家 default 在前，再依建立先後 | 403 `admin_only`、500 `list_failed` |
| `POST /api/accounts {"provider"}` | 201 `{"account":{…}, "session":{"code"}}` | 400 `unknown_provider`、503 `not_ready`、500 `create_failed`／`login_session_failed` |
| `PUT /api/accounts/selection {"provider","id"}` | 204 | 404 `not_found`、409 `not_logged_in`、500 `select_failed` |
| `DELETE /api/accounts/{provider}/{id}` | 204 | 400 `default_account`、404 `not_found`、409 `{"error":"in_use","sessions":N}`、503 `busy`、500 其他 |

事件 `accounts.changed`：value 是 `{}`，或重複帳號時的 `{"duplicate_of":"<provider>/<id>"}`。

## 資料

- `spa/src/lib/accounts-api.ts`：`listAccounts`、`createAccount`、`selectAccount`、`deleteAccount`，用 `hostFetch`；回傳分 ok／錯誤碼，不丟原始 body。
- `accounts.changed`：`lib/host-events.ts` 加型別；`useMultiHostEventWs.ts` 照 `quota.changed` 的寫法綁連線，交給區塊內的訂閱（module 內的小 store 或事件匯流），收到就重新 GET。
- 狀態不必跨分頁保存（設定頁，沒有草稿）；正在新增中的「處理中」狀態放元件內即可。

## 測試

- `AccountsSection.test.tsx`：分組與順序；選取樣式只在 `selected` 那列；點列送 PUT；未登入的列不可點；刪除的 confirm 與 409 訊息；新增後開分頁（mock `openSessionTab`）；`duplicate_of` 的提示；沒有 `accounts.v1` 時子頁停用。
- `accounts-api.test.ts`：四個呼叫的路徑、方法與錯誤分類。
- 事件：`useMultiHostEventWs` 收到 `accounts.changed` 只交給該主機。

## 驗證

- PR 層：`vitest related --run <改到的檔案>`＋十個 guard 測試、tsc 送 mserv。
- 畫面：照 feedback_design_work_opus_not_sonnet，實作前先取真 App 的主機設定頁畫面當基準（寬度、列高、字級跟 CompactionSection／PairedPhonesSection 一致）。

## 給使用者的白話說明（完成時附上）

- 例：在「帳號」頁的 Claude 組按「新增帳號」，會開一個終端機分頁，在那裡用帳號乙登入。登入完那一列就會出現帳號乙。點它，之後新開的終端機分頁都用帳號乙；已經開著的分頁還是原本的帳號甲，在裡面重開 claude 也一樣。
- 守門員與 Nexen worker 一律用系統預設帳號。
