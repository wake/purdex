# 結果未知的訊息留在主行程記憶體 — 計畫（#4554）

規格：`docs/specs/2027-01-02-unresolved-sends-spec.md`。TDD，每個 task 一個 commit。

| PR | 內容 | 預估 |
|---|---|---|
| 1 | 規格、計畫、主行程那份、IPC、preload | 750 行／8 檔 |
| 2 | 純搬移一塊型別；頁面接上 | 500 行／10 檔，搬移另算 |

PR 1 先合併，使用者看不到變化。兩張都要更新 App 才有；PR 2 遇到沒有 PR 1 的 App 時行為等於今天。

## 全域限制

- `main.ts` 只加 import 與註冊；`preload.ts`、`electron.d.ts` 只加自己的那幾行。
- `send-queue.ts` 不得超過現在的 752 行，不摺行。
- 訊息文字不進 log、例外、斷言以外的輸出；測試用合成文字。
- 時間一律注入（`now`），測試不真的等。
- 改壞法一次手動一條，各一個 job，前後 `git status --short` 為空。

## Review Focus

1. 重新載入（同一個 `webContents`、新編號）與關窗（已銷毀）之後讀，都拿得到；還在的視窗那份不被搬走。
2. 主行程正常時，請求發出去之前已存好那則；主行程不回時，訊息仍送得出去。
3. 回覆遲到、逾時後又重新載入，A 都還讀得到。迷你視窗讀寫都被拒。
4. 上限與期限和頁面怎麼挑無關；上限被打到時不會刪到別的對話以外不該刪的東西。
5. 文字從哪條路都不會進 log 或例外訊息。

## PR 1

### T1：主行程那份（純邏輯）

檔案：新 `electron/unresolved-sends.ts`、`electron/unresolved-sends.test.ts`

```ts
export interface HeldEntry { id: string; ids: string[]; text: string; state: 'sending' | 'sent' | 'maybe' | 'failed' | 'superseded'; createdAt: number; undoUntil: number; startedAt: number; settledAt?: number; handedAt?: number; mode?: 'fill' | 'keys'; matched?: boolean; claimAt?: number; claimText?: string; stage?: HeldStage; lost?: { from: number; at: number; sawQueued: boolean } }
export interface HeldSends { entries: HeldEntry[]; owned: string[]; spent: { text: string; at: number }[] }
/** Who wrote: the webContents, compared by identity. */
export interface PageOwner { isDestroyed(): boolean }

export class UnresolvedSends {
  constructor(now?: () => number)
  take(owner: PageOwner, page: unknown, conversation: unknown): HeldPart[] | null // HeldPart = { page: string; gone: boolean; held: HeldSends }
  put(owner: PageOwner, page: unknown, conversation: unknown, held: unknown, adopted: unknown): boolean
  sweep(): void
}
```

- 現在的頁面編號存在 `WeakMap<PageOwner, string>`；`take` 先更新它再判哪些份已不在；`put` 全部驗證通過後才更新。
- 驗證與上限是分開的函式。上限在每次寫入之後套用。
- 驗證之前先限住工作量：`entries` 超過 200 筆整筆拒絕，`owned`、`spent` 先截到 500、100。50 則的上限在寫入之後套用。

先紅：先放只有型別、`take` 回 `null`、`put` 回 `false` 的空殼，測試紅在斷言。

測試：
- 寫了再讀；同一 `webContents` 換編號後讀到 `gone`；已銷毀後讀到 `gone`；還在的另一個視窗讀到 `gone: false`。
- `take` 不改任何東西：讀兩次結果相同。
- `put` 帶 `adopted`：已不在的那份刪掉；還在的列了也不刪；沒列的已不在份保留。
- 甲有 50 則，乙讀取後再寫自己的：甲的 50 個 id 都在，別的對話也在。
- 新的 `put` 取代這一頁自己的那份。
- 空的 `entries` 刪掉那份（`adopted` 照樣處理）。
- 不同對話互不影響。
- 每個上限一條：對話 101、訊息 51（分散在兩份）、`owned` 501、`spent` 101、總字串量超過 8 MB。
- 期限：差 1 ms 還在、到了就沒有；`startedAt` 在未來時從現在起算；沒有讀寫時 `sweep` 也清。
- 驗證：規格第 5 節的表逐列一條不合的輸入 → 整筆拒絕、原份還在、`console.warn` 的參數只有固定字串與代碼；多餘欄位被丟掉；`take` 對不合的參數回 `null`；讀欄位會丟例外的物件也不丟出來。

### T2：IPC、preload、型別

檔案：新 `electron/unresolved-sends-ipc.ts`（`registerUnresolvedSendsIpc(windowManager)`）、`electron/main.ts`、`electron/preload.ts`、`spa/src/types/electron.d.ts`，測試 `electron/unresolved-sends-ipc.test.ts`

```ts
takeUnresolvedSends?: (page: string, conversation: string) => Promise<HeldPart[] | null>
putUnresolvedSends?: (page: string, conversation: string, held: HeldSends, adopted: string[]) => Promise<boolean>
```

- 兩個都用 `ipcRenderer.invoke`。
- 來源檢查：`appIpc.handle` 加 `isSpaMainFrame`。
- 每小時一次 `sweep`，計時器 `unref()`。
- 型別在 `electron.d.ts` 宣告成選用，頁面以此判斷舊 App。

測試：來源是子 frame、別的 session、已銷毀的 `webContents`、**預設 session 但不在 `getAllWindows()` 的視窗（迷你視窗）**時，`take` 沒有內容、`put` 不留下任何東西；正常來源讀寫得到；處理函式不丟例外。

### T3：真的 Electron（不進 repo）

隱藏視窗、獨立 userData，不連 daemon。開跑前先送 lead 一行。載入最小頁面與正式 preload：寫入 → 重新載入 → 讀回；關掉視窗、開新的 → 讀回；迷你視窗頁讀到 `null`；iframe 沒有這組方法；量一次讀、一次寫的耗時。

## PR 2

### T4：純搬移

`send-queue.ts` 的 `HeldDraft`、`StageMark`、`EntryState`、`QueueEntry`、`HeaderRow` 搬到 `send-queue-types.ts`，原檔 `export type … from` 保持匯入處不變。逐宣告位元組比對。

### T5：回歸測試先紅

新 `spa/src/lib/conversations/send-queue.reload.test.ts`。主行程用記憶體內的假物件，照規格第 5 節的語意。「頁面記憶清空」是 `clearAllSendQueues()` 加換新的頁面編號。

fixture（stages 模式，缺一項就不會紅）：

1. A 送出，階段 `queued`，有 `entered_at`。清空。
2. 新佇列送出 B，階段 `entered`、有 `entered_at`，回答是 `unknown`（B 成為 `maybe`）。
3. 完整且 live 的帳裡 A、B 都沒有了（B 得到 `lost`）。
4. 一個不帶 id、同文字的項目到，時間晚於兩者的 `entered_at`。

斷言：B 還在，而且那個項目沒有被 B 認領。現在的程式必須紅在「B 還在」；不紅就停下回報。

### T6：接上

- `send-queue-departed.ts`：把挑選的部分抽成寫入指定 `Departed` 的函式，`recordDeparted` 與快照共用；加 `adoptDeparted(conversation, held, knownIds)`。
- 新 `send-queue-main-memory.ts`：頁面編號、每對話的狀態（讀取中、待刪的 `adopted`、上次送的內容、最後一次寫入的 promise）；`openMemory`、`memoryPending`、`saveMemory`、`storedBeforeSend`（沒有這組方法時回 `undefined`）。快照與「讀完了」由 `send-queue.ts` 以回呼提供；它不匯入 `send-queue.ts`（型別除外），避免循環相依。
- `send-queue.ts`：`sendQueueFor` 第一次建立某對話的佇列時讀；`dispatch` 等 `storedBeforeSend`，回 `undefined` 就照今天同步呼叫；規格第 7 節的四個時機寫；讀取中 `judge` 帶 `live: false`；競爭者加上還在的頁面的份。

測試：
- T5 轉綠。
- 寫在請求之前：寫入沒回覆時 `submit` 還沒被呼叫；回覆後才呼叫，而且主行程已有那則 `sending`。
- 寫入 500 毫秒沒回、回 `false`、失敗 → 照樣送出，只送一次。
- 讀取期間送出：等讀完、存好才發；A 與新的那則主行程都有。
- 讀取期間到的不帶 id 的項目不結清 B；讀完後 B 仍在。
- 讀取期間只在一個 frame 出現的 `rawRows`：`sawQueued` 有記下，一分鐘後不判「沒有送到」。
- 2 秒沒回 → 照今天判、照樣送、補寫；之後回覆才到 → A 併入並再寫。逾時後、回覆前又重新載入 → 下一頁仍讀得到 A。
- 讀取失敗、回 `null` → 照今天。
- 等待期間分頁關閉或換對話 → 請求照樣發一次，回答進 `Departed`。
- 讀到的 `sending` 變 `maybe`；重複 id 不加兩次；每頁每對話只讀一次。
- 還在的頁面的份參與判定、不寫回。
- 同一頁連續開著跨過 24 小時：讀回來的 A 不再參與判定，也不再寫回。
- `owned`、`spent` 各一條：少了它會認錯的情境。
- 結清後主行程那份被刪；內容沒變不重送；超長文字那則略過、其餘照送。
- 超長 `owned` id 與正常訊息並存時，其餘照送。
- `adopted` 只含讀到而且已併入的 `gone` 份。
- 超過 50 則時，頁面只送 `startedAt` 最新的 50 則。
- 佇列離開、離開後的請求得到回答之後都有寫。
- 沒有這組方法：沒有任何呼叫，`submit` 同步呼叫，三步情境的結果和今天相同。
- 既有的 send-queue 測試全部不改期望。

### T7：兩邊的格式一致

`electron/tsconfig.json` 的 `rootDir` 是 `electron/`，兩邊不能互相匯入。用一份共用的 `electron/unresolved-sends.fixture.json`（每種狀態各一則，合成文字），兩邊都用讀檔取得：

- SPA 的測試：頁面真正的快照函式產生的內容等於這份。
- electron 的測試：主行程的驗證接受這份，讀回後欄位相同。

### T8：真的 Electron（不進 repo）

同 T3 的條件，用打包後的頁面程式重跑：寫入、重新載入、讀回。

## 收尾

- 規格第 9 節第 1 點與第 7 點各開一張 issue（`feature`、`spa`、`electron`、Backlog）。
- PR 層：`tsc-electron`、受影響的 electron 測試檔、`spa-lint`、`tsc-force`、`spa-related`、`arch-guard`。
- 兩張都走 R1＋R2（攻擊、critic）與彙整表。
