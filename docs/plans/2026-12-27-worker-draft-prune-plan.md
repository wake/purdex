# #4143 已結束的 worker，回覆框草稿在 localStorage 留到 30 天（計畫）

## 現況

- `spa/src/lib/nex/worker-draft-memory.ts`：`persistedMemo(STORAGE_KEYS.WORKER_DRAFTS)`，key 是 `${hostId}:${executionId}`。
- 唯一會丟掉草稿的地方是 `useWorkerSession.ts:31-34`：只有掛著那個 worker 的 pane，看到 worker 已結束（`workerEndedKind(summary)` 非 null）時才丟。
- 所以，只要 worker 結束時沒有 pane 掛著它，草稿就會一直留到 30 天後才被清掉。這包括兩種情況：App 關著的時候結束，以及 App 開著但分頁切走、pane 已經卸載。

## 修法

在 `lib/nex/worker-draft-prune.ts` 新增 `startWorkerDraftPrune()`，由 `main.tsx` 在 `startWorkerTitlePrefetch()` 旁邊啟動，App 整個生命週期只啟動一次。它訂閱 `useExecutionListStore`：`byHost` 一變，就逐台檢查 `phase === 'ready'` 的主機清單。清單裡已有那一列、而且 `workerEndedKind(row)` 非 null（已結束或啟動失敗），就丟掉 `workerDraftKey(hostId, row.id)` 那份草稿。

- `worker-draft-memory.ts` 新增 `workerDraftKeys(): string[]`，內容就是 `drafts.keys()`，啟動時與每次檢查時各讀一次，只拿它和清單比對。比對用 `workerDraftKey(hostId, row.id)` 完全相等，不去解析 key，所以 host id 裡有 `:` 也不會出錯。
- 丟草稿的規則跟 `useWorkerSession` 相同，都用 `workerEndedKind`。差別只在這裡是清單觸發，那邊是 pane 觸發。

**清單裡沒有那一列的情況，不丟**（列為 `shortcut`）。這份清單只列出還沒封存的 execution。在清單完整（`complete`）的前提下，缺了某一列通常代表它已封存或不在了。但是剛建立的 worker，在清單下一次更新前，也可能還沒出現：pane 已經開了、使用者已經在打字，清單還停在建立之前。這時丟掉，會丟掉使用者正在打的字。封存的 worker 留下的草稿，仍然交給 30 天的清理。

**哪些主機的清單會載入**：開著 worker 分頁的主機（`useWorkerAgentProjection` 會訂閱），以及側欄或主機頁正在顯示的主機。草稿原本就是從 worker 分頁打出來的，所以分頁還開著時，重開 App 後一定會載入那台主機的清單。分頁已經關掉、也沒有任何畫面顯示那台主機時，不會載入，同樣交給 30 天的清理。不另外為了清草稿去載入清單。

## 測試（新增 `worker-draft-prune.test.ts`）

1. 清單 ready，某列 `state: 'terminated'`：那份草稿被丟掉；同一台主機其他還活著的列，草稿留著。
2. `state: 'failed'`／`'rejected'`：丟掉。`archived: true` 的列（例如包含封存列的清單）：丟掉。
3. 清單裡沒有那一列，而且清單是 `complete`：草稿留著。
4. 清單還沒 ready（`loading`／`error`）：不動。
5. 另一台主機上同一個 executionId 的草稿：不受影響（比對時連 host 一起比）。
6. 啟動當下清單已經 ready：立刻檢查一次，不必等下一次變動。
7. 停止（呼叫回傳的 stop）之後，清單再怎麼變都不動。

突變：(a) 拿掉 `workerEndedKind` 判斷，改成「在清單裡就丟」，測試 1 會紅；(b) 不比 host，只比 executionId，測試 5 會紅；(c) 拿掉 phase 判斷，測試 4 會紅；(d) 啟動時不先檢查一次，測試 6 會紅。

`main.tsx` 的接線：比照其他 `start*()`，不另外寫測試。PR 說明會寫清楚這一點。
