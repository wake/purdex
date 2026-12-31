# 拆分 executor.ts：實作計畫

**Goal:** 初次對帳與 placeholder 的狀態移到 `first-reconciliation.ts`，`executor.ts` 降到約 1,320 行，行為不變。

**Spec:** `docs/specs/2026-12-31-executor-split-spec.md`。Issue #1455。

## Global Constraints

- 三張 PR 依序疊：先補測試、再原樣搬、最後抽模組。每張 ≤ 800 行、≤ 20 檔。
- 既有測試檔不改。PR 1 新增的測試檔，在 PR 2、PR 3 也不改。
- 不改 `projections.ts`、wire、daemon。看到可疑的行為只記下來回報，不順手修。
- **合併時間由 lead 通知（837 切版之後）**，每張都等 lead 點名 head。
- 開發中只跑改到的測試檔；改壞驗證一次一條，各有 job id。
- PR 層：`vitest related`＋tsc＋arch-guard，在併入最新 main 的 head 上跑。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 假 daemon | `spa/src/lib/profile/test-fake-daemon.ts:FakeDaemon` | reuse | 已有 CAS 語意 | direction 整合測試在用 |
| 這台有哪些 workspace（未濾） | `spa/src/lib/profile/executor.ts:localWorkspaceIds` | reuse（搬到 `master-world.ts`） | `masterWorkspaceIds` 會濾掉不能同步的 id，語意不同 | `master-world.ts:146-149` |
| 物件判斷 | `spa/src/lib/profile/sections.ts:isRecord` 等數份，都沒有 export | new（`isEmptyTabs` 內直接判斷，不另開函式） | 只用一處；`isPayload` 在 executor 還有兩處使用，留在原處。有 export 的 `sections.ts:isPlainObject` 另查 prototype，接受範圍較窄，不能換 | `rg -n '^(export )?function (obj\|asRecord\|isObject\|isRecord\|isPlainObject)\b' spa/src/lib` |
| period 與 placeholder 的狀態 | `executor.ts:checkSettled`、`judgePlaceholder`、`pushReplaces`、`settleHeldPlaceholders`（閉包內） | new `first-reconciliation.ts`，內容由這些搬過去 | 沒有別的模組擁有這些狀態 | 規格 §2 |

## Review Focus

- `checkSettled` 遞迴時重問 disposed（規格 §4.2）。
- 在途保護沒有多出 microtask，catch 執行時仍在（§4.5）。
- `settleHeld` 先複製清單、逐筆讀當下狀態（§4.6）。
- `sweepOrphans` 先於 `hasWork`（§4.4）。

---

## PR 1：釘住沒有測試的轉移（只加測試）

**Files:** Create `spa/src/lib/profile/executor.first-reconciliation.test.ts`

- [ ] mock 的範圍比照 `executor.test.ts`（api、apply-to-stores、section-store、hash、projections 的 `shapeTable`），只寫這個檔用得到的部分。`applySectionToStores` 由各測試給可控制的 promise。
- [ ] 測試，全部在現有程式上直接通過。凡是斷言「不推」的 `tabs.<id>`，SOT 都要有非空內容而且本機沒有 base，否則會走一般 edit，保護壞了也是綠的：
  1. apply 前 world 未定：apply 期間 world 變成已定並出現 `w1`，`push` 下 `tabs.w1` 的空報告不推；apply 結束後、tabs 的 pull 建立 base 之前再報一次，也不推。
  2. apply 回 `invalid`：期間出現的 `w1` 之後仍是 placeholder；同一個 executor 上，結束後才在本機建立的 `w2`（SOT 有非空內容、無 base）空報告會送出 PUT。不需要第二次 `workspaces` apply。
  3. apply 丟例外：同 2。
  4. reject 時 world 仍未定；`onProblem('apply-threw')` 裡同步把 world 定成含 `w1` 並送入它的空報告：不推。end 若提早執行會讀不到 `w1`，這樣才分得出先後。
  5. 第一次 index 只有 `workspaces`，pull 帶進 `w1`；重連，第二次 index 還沒回來時報空的 `tabs.w1`（扣留）。index 揭露 `tabs.w1` 有內容：不推，改為 pull。對照組：index 仍沒有它，就送出 PUT。period 全程開著。
  6. 空的 section store，離線時送一筆無 state 的空報告：零次 list。上線後 `syncNow()` 要一次；另一個新的 executor 用 `onReconnected()`（`autoSync` 為 true）也要一次。
  7. 先接受一次 index，用扣留的報告觸發第二次 index；請求在途時把扣留與其他工作都消掉，讓 `reindexing` 是唯一剩下的障礙。第二次回 `unauthorized`：不結束；重連並收到成功的 list 後才結束，一次。另一例第二次回的清單沒有這個 profile：`syncNow()` 之後仍不結束。
  8. `onInitialSettled` 裡同步 `dispose()` 而且方向沒清：callback 正好一次，沒有 `stale-direction`。
  9. apply resolve 時排一個相鄰的 microtask，記錄它與 `pull-applied` 的先後，釘住現在的順序。
  10. 兩筆扣留的報告：第一筆 deliver 引起的 `onStatus` 裡，重入 `onSection` 送第二個 key 的新報告；釘住現在實際處理了哪些報告、順序為何。
  11. `push` 的 orphan 刪除還在途：不結束；回來後才結束。
  以下是對照規格 §4 八條先後時發現沒有測試守住的，layla 要求在這一張補齊：
  12. （§4.1）建構時依序是 `loadSectionStore`、退休節的 `dropSection`、第一次問 `initialDirection()`；建構期間只問一次。
  13. （§4.3）`onInitialSettled` 裡先清掉方向再同步 `syncNow()`：callback 仍然只有一次，沒有 `stale-direction`。
  14. （§4.5）`workspaces` 的 apply 是在讀到 payload 的同一段同步程式裡呼叫的：讀 payload 時排的 microtask 晚於 apply 被呼叫。
  15. （§4.6）扣留的報告判定為 `not-arrived` 時只丟棄，不 pump：後續 `getSection` 的順序仍照 `sections` 的順序。第 5 條的對照組另外斷言 PUT 成功後 period 會結束，證明 deliver 過的報告沒有又被扣住。
  16. （§4.8）index 落地時的先後，用寫入的順序與事件紀錄釘住：扣留的報告 deliver 時就掃得到 orphan（`indexSeen` 已為 true）；上一次沒送成的 orphan 也一樣（`orphanDeferred` 已清）；deliver 引起的 `onStatus` 先於 `sections-unrendered`，後者先於帶新 `lastSuccessAt` 的 `onStatus`。
  codex 攻擊方指出、同樣補在這一張的：
  17. （§4.6）deliver 第一筆時同步 `onReconnected()`，第二筆的 index 又變 stale：第二筆留著，等新的 index 確認後恰好 deliver 一次。
  18. （§4.5）成功的 `workspaces` apply 引起的 `onStatus` 裡，同步建立本機 `w2` 並送空報告：送出 PUT；pull 帶進來的 `w1` 同時仍是 placeholder。
  19. （§4.7）已扣留一筆，重入送第二筆時讀方向丟例外：第一筆還在，照樣 deliver。
  20. （§4.3）period 已結束、有 schema lock 時方向再次出現：仍回報 `stale-direction` 並交還一次。
- [ ] 改壞驗證，每條至少讓對應的一條測試變紅：
  - `'all'` 改成 `null`（1）。不用「改成空集合」：兩者行為相同，任何測試都分不出來。
  - end 不記新 id（1、2、3）；end 記了但不清掉保護（2、3 的 `w2`）；end 移到 catch 之前（4）。
  - `pushReplaces` 不看 `pulledInThisPeriod`（5）；分別拿掉兩處扣留後補要 index（6）。
  - `checkSettled` 不看 `blocked`、不看 `profileGone`（7，各一條）；只在第一層檢查 disposed（8）。
  - apply 外多包一層 `async`（9）；`settleHeld` 改成整批先刪（10）；先取工作狀態再 sweep（11）。
  - `periodOver` 的初值移到 section store 還原之前（12）；`periodOver = true` 移到 `handBack()` 之後（13）；設好保護到呼叫 apply 之間多一個 `await`（14）；丟棄時多一次 `pump`（15）；`settleHeld` 對沒有 state 的報告改走會重新扣留的判定（5 的對照組）。
  - `reindex` 裡：`indexSeen = true` 移到 `settleHeld` 之後；`orphanDeferred.clear()` 移到之後；`reportSectionSet` 移到 `settleHeld` 之前；`answered` 移到 `reportSectionSet` 之前（16，各一條）。
  - `settleHeld` 對整批先算好 index 是否 stale（17）；清掉在途保護排進 `queueMicrotask`（18）；`receive` 先刪扣留再判定（19）；`checkSettled` 把 profileGone／schema lock／blocked 的檢查移到 `periodOver` 分支之前（20）。
  測試若在某條改壞下仍是綠的，修測試，不改正式碼。若確認是等價的改法，寫下理由並回報 lead。
- [ ] commit，開 PR，codex 兩輪。

## PR 2：原樣搬移（不派 codex）

**Files:** Create `spa/src/lib/profile/executor-types.ts`；Modify `spa/src/lib/profile/executor.ts`、`spa/src/lib/profile/master-world.ts`

- [ ] 五個介面 `ExecutorDeps`、`SectionLock`、`SectionDetail`、`ExecutorStatus`、`Executor` 連同註解搬到 `executor-types.ts`；`executor.ts` 轉出型別。
- [ ] `localWorkspaceIds` 連同註解搬到 `master-world.ts`，唯一的差別是加 `export`。
- [ ] 逐宣告位元組比對：從搬移前後的 commit 各取出每個宣告（含緊鄰的註解），比對相同，`localWorkspaceIds` 只容許多 `export `；兩個檔剩下的部分只差 import、轉出與被移走的行。比對輸出貼在 PR 說明。
- [ ] PR 層檢查。`executor.ts` 預期約 1,470 行。

## PR 3：抽出 `first-reconciliation.ts`

**Files:** Create `spa/src/lib/profile/first-reconciliation.ts`；Modify `spa/src/lib/profile/executor.ts`；只改註解：`spa/src/stores/useProfileStore.ts`、`spa/src/components/settings/profile/wizard/wizard-run.ts`、`spa/src/lib/profile/start.ts`

- [ ] **Commit 1**：建立新模組並接上，介面照規格 §3，先後照 §4。舊的狀態與函式同一個 commit 移除，不留兩份。
  - 其餘接線逐點核對：`dispatch` 與 `answerStandingLocks` 的 `answerFor`；`sendOrphanDelete` 在 `await shapes()` 之後重讀方向；`pump` 的 `pull` 方向 gate；`receive` 的三種分派；`reindex` 的 `markIndexSeen`、`settleHeld`；`onReconnected` 與 `syncNow` 各自的 `isHolding()`。`previousWorkspaceIds` 不動。
  - `storedDirection`、`onInitialSettled` 用箭頭函式經原本的 `deps` 呼叫，不把函式值直接交過去。
  - `isEmptyTabs`、`isUnrendered` 是新檔的模組層級函式，後者 export 給 orphan 刪除用。
  - executor 端：`checkSettled()` 的呼叫點改成 `first.checkSettled()`；`sweepOrphans` 用 `first.isIndexSeen()`、`first.direction()`；`pull()` 用 `const applied = key === 'workspaces' ? first.beginWorkspacesApply() : null`，在 `finally` 呼叫 `applied?.()`。
- [ ] **Commit 2**：檔頭註解搬移（規格 §5），原處各留一行指向新檔；其他檔的指向更新。
- [ ] 跑 `spa/src/lib/profile/` 的 `executor*.test.ts` 全部（含 `executor.direction.integration.test.ts` 與 PR 1 的檔）、`hosts-retired`、`pool-hosts`、`tab-group`、`tabs-local-only`、`task-groups` 的 `.integration.test.ts`、`start*.test.ts`，確認結果裡看得到這些檔；`git diff` 確認測試檔沒有改動。
- [ ] 在新程式上重跑 PR 1 的改壞清單，每條仍然變紅。
- [ ] 確認 `executor.ts` 約 1,320 行、新檔在 500 行以內；baseline 不動。
- [ ] PR 層檢查；codex 兩輪，攻擊方的重點用上面的 Review Focus。

## 完成

三張都合併後關 #1455，留言註明「方向 attach 的測試檔拆分與新 harness」沒有做，由 lead 決定要不要另開 issue。
