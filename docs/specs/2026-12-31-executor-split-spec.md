# 拆分 executor.ts：初次對帳與 placeholder 的模組

日期：2026-12-31。Issue：#1455。狀態：待 lead 過目。
行號量自 `24cd7048a` 的 `spa/src/lib/profile/executor.ts`（1564 行，arch-guard 上限 1565）。

## 1. 目標

- 「初次對帳（period）＋空 `tabs.*` placeholder 的生命週期」搬到 `first-reconciliation.ts`，狀態只由它擁有，executor 只能透過介面讀寫。
- `executor.ts` 降到約 1,320 行。
- **行為完全不變**：事件、請求、`onProblem`、`onStatus`、`onInitialSettled` 的內容、次數與先後都一樣。

**不做**：不動 `projections.ts`、wire、daemon、同步規格的語意；不新增同步機制；不拆既有測試檔、不做新的 harness；不順手修行為。既有測試檔不改。

## 2. 切在哪裡

| 留在 executor | 搬到 `first-reconciliation.ts` |
|---|---|
| sections、stash、pump、寫入 FIFO、reindex、schema lock、重試 | `heldPlaceholders`、`pulledInThisPeriod`、`workspacesPullInFlight` |
| orphan 刪除：`sweepOrphans`、`sendOrphanDelete` 與三個 orphan Set | `indexSeen`、`periodOver`、`staleNotified` |
| `deliver`、`reportSectionSet`、`upToDate`、`gatesUpToDate`、`online` | `judgePlaceholder`、`pushReplaces`、`settleHeldPlaceholders`、`receive` 的判定部分 |
| `answerStandingLocks`（它會 dispatch）、`storedDirection`（讀 `deps`）、`previousWorkspaceIds` | `direction`、`answerFor`、`checkSettled`、`handBack`、`isUnrendered`、`isEmptyTabs` |

**orphan 刪除為什麼留下**：它用到寫入 FIFO、`request`、`shapes`、schema lock、`blocks`、`dispatch`、`answered`。搬過去要多開七個以上的埠，交界比內容還大；它也不在派工列的範圍內。

placeholder 與 period 放同一個模組：判定 placeholder 要問 `direction()`，結束 period 要問還有沒有扣著的 placeholder。分成兩個檔只會多一層互相引用。

## 3. 介面

```ts
export interface FirstReconciliationDeps {
  /** executor 的 live Map，只讀。 */
  sections: ReadonlyMap<string, SectionSyncState>
  /** 每次都經由原本的 `ExecutorDeps` 物件即時讀；不是 push／pull 的值當 null。 */
  storedDirection: () => 'push' | 'pull' | null
  /** 同樣經由原物件呼叫；丟出的例外由模組吞掉。 */
  onInitialSettled: () => void
  problem: (kind: string, detail: string) => void
  isDisposed: () => boolean
  /** profileGone、schema lock 或 blocked：開著的 period 不能結束。只在 period 還開著時才問，不是 `checkSettled` 的入口條件。 */
  isHalted: () => boolean
  /** 還有工作在排或在跑：reindexing、draining、queue、orphanPending、orphanDeferred。 */
  hasWork: () => boolean
  upToDate: (key: string) => boolean
  sweepOrphans: () => void
}

export interface FirstReconciliation {
  direction(): 'push' | 'pull' | null
  answerFor(s: SectionSyncState): 'local' | 'sot' | null
  isIndexSeen(): boolean
  markIndexSeen(): void
  /** 判定一筆報告並更新扣留；executor 依結果 deliver、pump 或要 index。 */
  judge(r: SectionReport): 'edit' | 'not-arrived' | 'unknown'
  isHolding(): boolean
  settleHeld(deliver: (r: SectionReport) => void): void
  /** 在 `workspaces` 的 apply 開始前呼叫；回傳的函式在 apply 結束時呼叫，不論結果。 */
  beginWorkspacesApply(): () => void
  checkSettled(): void
}

export function createFirstReconciliation(deps: FirstReconciliationDeps): FirstReconciliation
export function isUnrendered(key: string, s: SectionSyncState): boolean
```

### 狀態轉移

| 狀態 | 轉移 | 觸發 |
|---|---|---|
| period | 建構時依 `storedDirection()` 決定「開著」或「已結束」 | `createFirstReconciliation` |
| | 開著 → 已結束，不會再開 | `checkSettled` 的條件全部成立 |
| `indexSeen` | false → true，不會退回 | `markIndexSeen` |
| 扣留的報告（每 key 一筆） | 無 → 有，或換成較新的 | `judge` 回 `unknown` |
| | 有 → 無 | 同一個 key 的新報告；或 `settleHeld` 時它的 index 已不是 stale |
| 在途保護 | 無 → 有（apply 前的 id，或 `'all'`） | `beginWorkspacesApply` |
| | 有 → 無，同時把新出現的 id 記成「pull 帶進來的」 | 它回傳的函式 |
| `staleNotified` | period 結束後，每出現一次方向就回報一次；方向清掉後重置 | `checkSettled` |

## 4. 必須保持的先後

1. **建構的位置**：取代 1520 行 `periodOver = …`，也就是 section store 還原之後、`return` 之前。`initialDirection()` 第一次被問的時點因此不變。上面的函式宣告引用這個 `const` 沒有問題：建構前沒有路徑會走到它們。反過來，factory 自己在建構時只能呼叫 `storedDirection`，不可呼叫 `sweepOrphans` 等會讀到 `first` 的埠。
2. **`checkSettled` 每一次遞迴都要重問 `isDisposed()`**：`onInitialSettled` 是外部程式，可能同步 dispose。只在 executor 端擋第一層的話，dispose 後會多報一次 `stale-direction`。
3. **`periodOver = true` 先於 `onInitialSettled()`**：callback 裡同步重入時，period 已經結束。`checkSettled` 的先後是：`isDisposed` → 已結束就只處理 `stale-direction` 並返回 → `isHalted`。有 schema lock 時，已結束的 period 照樣要回報 `stale-direction`。
4. **`sweepOrphans()` 先於 `hasWork()`**：它排進去的刪除要讓 period 繼續開著。`hasWork` 因此是函式，不是呼叫前算好的值。它不含 `running`：那由逐節的 `upToDate` 判斷，掃描照舊略過 index 不 stale 的 unrendered section。
5. **在途保護用 begin／end，不包成 `async` 函式**：
   - 包一層會在 apply 結束與 `pull-applied` 之間多出 microtask，報告可以插進來。
   - 現在 `catch` 裡的 `problem('apply-threw')` 執行時保護還在，`finally` 才放下；包一層會反過來。
   - `beginWorkspacesApply()` 到呼叫 apply 之間沒有 `await`。end 裡「記下新 id」與「放下保護」在同一段同步程式。
6. **`settleHeld`：先複製扣留清單，再逐筆讀當下的狀態、判定、deliver**。deliver 會 dispatch、pump，也可能經 `onStatus` 重入 `onSection`。每一筆依序是：index 仍 stale 就跳過並留著；否則刪掉這個 key；沒有 state 或判定不是 `not-arrived` 就 deliver，是就丟棄（這裡不 pump）。不可改成走訪 live Map、整批先刪，也不可轉呼叫會改扣留的 `judge`。
7. **`judge` 先判定，再刪舊的扣留**，`unknown` 才存新的。executor 端照舊：`edit` → `deliver`；`not-arrived` → `pump`；`unknown` → 在線上就 `requestReindex()`。
8. **`reindex` 裡的順序**：`markIndexSeen` → `orphanDeferred.clear()` → `settleHeld` → `reportSectionSet` → `answered`。

## 5. 註解

檔頭 67–95（placeholder）、130–145 與 161–186（初次對帳）跟著搬到新檔。146–160 講 orphan 刪除與 `pull` 期間不先推 `tabs.*`，程式留在 executor，註解也留下。
`useProfileStore.ts:35`、`wizard-run.ts:52`、`start.ts:69、78` 指到 executor.ts 這一節的註解改指新檔。只改註解。

## 6. 先原樣搬走的宣告

- 231–316 的五個介面 → `executor-types.ts`。`executor.ts` 用 `export type { … } from` 轉出，約二十個 import 它們的檔（含測試）都不動。
- `localWorkspaceIds`（369–378）→ `master-world.ts`，加上 `export`。新模組與 executor 都要用；它和那裡的 `masterWorkspaceIds` 不同：後者會濾掉不能同步的 id，不能互換。

## 7. 驗證

- 既有 executor 測試與整合測試一個字不改，全部通過。
- 盤點發現幾條轉移沒有測試釘住。搬動前先在**現有程式**上補測試（計畫 PR 1），搬動時不改它們：
  - apply 前 world 未定（`'all'`）；它現在的效果和空集合相同，仍照原樣保留；
  - apply 被拒、丟例外後，新出現的 workspace 仍算 pull 帶進來的，而且保護已放下；
  - `apply-threw` 回報的當下保護還在；
  - 扣留的報告遇上 pull 帶進來的 workspace；
  - 離線時扣留，`syncNow`／`onReconnected` 會補要 index；
  - `blocked`、`profileGone` 時 period 不結束；
  - `onInitialSettled` 裡同步 dispose，不再多報；
  - apply 結束到 `pull-applied` 之間沒有多出 microtask；
  - orphan 刪除還沒回來時 period 不結束。
- 觀察不到、只能靠程式順序保證的：await 中 dispose 之後的保護狀態（dispose 後 `onSection` 直接返回）。

## 8. 完成後的行數上限

`arch-guard-tighten` 在 bump 時會把 `executor.ts` 的上限壓到當時的實際行數，所以這次騰出的空間**不會留給之後的 PR**：往後加行仍然要搬東西出去。要留空間就得在 baseline 另外寫理由，這件事由 lead 決定。
