# Deck 輸入保留：第 1 期計畫（Mac App）

spec：`docs/specs/2026-12-27-deck-draft-keep-spec.md` §2、§4、§7。第 2 期（iOS）在 purdex-ios repo 另有計畫。

## PR 切分

一張 PR。估計：程式約 110 行（小工具 60、三個記憶各改幾行、keys 4 筆），測試約 300 行。檔案 12 個上下。

## 量到的事實（都在 `d3deee66f` 上看過）

| 事實 | 位置 |
|---|---|
| 文字存在模組層的 `Map`，註解寫明「Memory only … a reload starts empty」；worker 綁了 adapter 時讀寫轉給 adapter 自己的 draft | `spa/src/lib/conversations/draft-memory.ts:1-34` |
| worker 的文字是另一個 `Map`，key＝`hostId:executionId` | `spa/src/lib/nex/worker-draft-memory.ts:9-30`；接線在 `lib/conversations/worker-adapter.ts:64,94` |
| 附件清單是 `Map<string, readonly Attachment[]>`；`previewUrl` 的註解已經寫了「Absent after a reload」；圖片編號 `lastSeq` 是模組變數、「Never reset」 | `spa/src/lib/conversations/attachment-memory.ts:6-50` |
| 改動附件清單的地方：`addAttachment`、`removeAttachment`、`takeAttachments`、`forgetAttachmentsWhere`、`reconcileAttachments`、`clearAllAttachments` | 同檔 `:54-126` |
| 縮圖沒有 `previewUrl` 時從主機讀：`useFsImage(hostId, a.path, image && !a.previewUrl)` | `spa/src/components/deck/SessionInput.tsx:85-90` |
| 上傳完成那一刻才把標記寫進草稿、才 `addAttachment`；上傳中草稿裡沒有任何東西 | `spa/src/lib/conversations/attachment-upload.ts:74-92` |
| 輸入框掛上時同步讀：`useState(() => readDraft(dKey) ?? '')`、`useState(() => readAttachments(dKey))` | `SessionInput.tsx:101,108` |
| 每次打字：`writeDraft` ＋ `reconcileAttachments` | `SessionInput.tsx:169` |
| pane 放掉：`releasePane`（`forgetDraftsWhere`、`forgetAttachmentsWhere`…）；對話換了：`retireStaleSessions`，只在 `conversation.state === 'ready'` 時用真的對話 id 呼叫 | `lib/conversations/pane-release.ts:47-90`；`components/SessionPaneContent.tsx:140-141`、`components/execution/WorkerDeckPane.tsx:70-71` |
| `installPaneRelease` 只放掉「曾經看到、後來不見」的 pane，三個 store 還原完才判斷 | `pane-release.ts:115-150` |
| 直接用 `localStorage`、一個 key 一筆、key 是前綴的先例（含列出某前綴底下所有 key 的寫法） | `spa/src/lib/profile/section-store.ts:244-260`；`STORAGE_KEYS.PROFILE_SECTIONS` 的註解 |
| 沒有任何程式會刪掉或匯出「不認得的 `purdex-*` key」：`legacy-residue-cleanup` 只刪點名的三個；會走訪全部 key 的只有 `section-store` 與 `sync-status`，各自只看自己的前綴 | `lib/legacy-residue-cleanup.ts:19,54`；`rg 'localStorage\.key\('` |
| 守門：storage key 不得含 `.` | `lib/profile/projections.test.ts:279-285` |
| 測試的全域清理只清 worker 草稿 | `spa/src/test-setup.ts:8,20` |
| daemon 的上傳目錄沒有自動清理，只有設定頁的手動刪除 | `internal/module/agent/upload_mgmt.go:92-96` |

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 同步讀寫的裝置本機儲存 | `localStorage`（直接用），先例 `lib/profile/section-store.ts`、`lib/team/adoption-wait.ts` | reuse | 輸入框掛上時要同步讀到值；zustand persist 也是同步，但整包重寫，兩個視窗會互蓋 | `section-store.ts:244-260` |
| 一個 key 一筆、帶時間、可列出、可清理的小工具 | 沒有現成的：`section-store` 的 `keysUnder` 是模組私有，而且綁著 profile 的世代檢查 | new：`lib/persisted-memo.ts` | 三個使用者（文字、附件、worker 文字）共用同一套讀寫與清理 | `rg -n 'keysUnder' spa/src` 只有 `section-store.ts` |
| 列出某前綴底下的 key | `section-store.ts:keysUnder`（私有） | new（在小工具裡自己寫 5 行） | 匯出它會讓 profile 的模組多一個不相干的使用者 | 同上 |
| key 的登記 | `lib/storage/keys.ts:STORAGE_KEYS` | extend | 所有 key 都在這裡登記，註解寫明是不是 Zustand、是不是前綴 | `keys.ts:96-110` |
| 還原後的縮圖 | `components/deck/SessionInput.tsx:ChipThumb` ＋ `useFsImage` | reuse | 已經處理「沒有 `previewUrl`」 | `SessionInput.tsx:85-90` |
| 丟掉的時機 | `pane-release.ts:releasePane`／`retireStaleSessions` | reuse | 不新增任何時機，只讓既有的 forget 也清到 `localStorage` | `pane-release.ts:47-90` |
| 30 天期限 | `stores/useReviewCommentsStore.ts:KEEP_MS`（同樣是「沒送出的內容留 30 天」） | reuse 這個數字，不共用常數 | 兩者沒有共同的模組可以放 | `useReviewCommentsStore.ts:24` |

## 契約：`spa/src/lib/persisted-memo.ts`

```ts
export const PERSISTED_MEMO_KEEP_MS = 30 * 86_400_000

export interface PersistedMemo<T> {
  get(key: string): T | undefined
  set(key: string, value: T): void
  delete(key: string): void
  /** Every key that has an entry: the ones read or written this run AND the ones only storage holds. */
  keys(): string[]
  clear(): void
}

/**
 * `name` is a STORAGE_KEYS value; an entry is the localStorage item `<name>:<key>` holding `{"v": <stored value>, "at": <ms>}`.
 * `valid` says whether a value read back is usable; `toStored` drops what must not outlive this run.
 */
export function persistedMemo<T>(name: string, valid: (v: unknown) => v is T, toStored?: (value: T) => unknown): PersistedMemo<T>
```

- 記憶體的 `Map` 是真相；`get` 記憶體沒有才讀 `localStorage`，讀到（而且 `valid`）就放進記憶體。沒有的 key 不記「沒有」。
- `set` 兩邊都寫，`at` 取當下；`setItem` 丟例外時吞掉（那一筆只留在記憶體）。
- `delete` 兩邊都刪。`clear` 清記憶體，並刪掉這個前綴底下的每一筆。
- `keys()`＝記憶體的 key ∪ `localStorage` 裡這個前綴底下的 key（去掉前綴）。
- 建立時清一次：這個前綴底下 `at` 超過 30 天的、JSON 讀不懂的、形狀不對的（沒有數字 `at`、`valid(v)` 是 false）一律刪掉。
- 所有碰 `localStorage` 的地方都包 try/catch（它可能不存在或被停用）。
- 前綴用 `:` 接，所以 `purdex-deck-attachments:` 不會吃到 `purdex-deck-attachment-seq`。

## Task

每個 task 一個 commit；先寫測試看到紅再實作。

### Task 1：`persisted-memo.ts`

- 新檔 `spa/src/lib/persisted-memo.ts`、`spa/src/lib/persisted-memo.test.ts`。
- 測試：`set` 後用新的 `persistedMemo(同名)` 讀得到（模擬重開）；`toStored` 拿掉的欄位不在 `localStorage` 裡、但同一次執行的 `get` 還拿得到原值；`delete` 後新的 memo 讀不到；`keys()` 含只在 `localStorage` 的 key、不含別的前綴（用 `a` 與 `a-b` 兩個名字驗）；建立時刪掉超過 30 天的（`vi.setSystemTime`）、JSON 壞掉的、`valid` 不過的，留下期限內的；`setItem` 丟例外時 `set` 不丟、`get` 仍回值；`clear` 只清自己的前綴。

### Task 2：文字

- `lib/storage/keys.ts`：加 `DECK_DRAFTS`、`DECK_ATTACHMENTS`、`DECK_ATTACHMENT_SEQ`、`WORKER_DRAFTS`（值見 spec §4.1），註解照該檔的寫法（中文；寫明手動管理、非 Zustand、是不是前綴、哪個檔在用、不註冊 `syncManager`）。
- `lib/conversations/draft-memory.ts`：`drafts` 換成 `persistedMemo<string>(STORAGE_KEYS.DECK_DRAFTS, isString)`。`readDraft`／`writeDraft`／`forgetDraft`／`forgetDraftsWhere`（改成走 `drafts.keys()`）／`clearAllDrafts`（`drafts.clear()`）。adapter 那條分支不動。檔頭註解改掉「Memory only … a reload starts empty」。
- 新檔 `lib/conversations/draft-memory.test.ts`：寫入 → `vi.resetModules()` 後重新 import → 讀得到；寫成空字串後重開讀不到；`forgetDraftsWhere` 清得到「這次執行沒讀過」的 key（先直接在 `localStorage` 放一筆）；綁了 adapter 的 key 不寫進 `localStorage`。

### Task 3：附件

- `lib/conversations/attachment-memory.ts`：`chips` 換成 `persistedMemo<readonly Attachment[]>(STORAGE_KEYS.DECK_ATTACHMENTS, isAttachmentList, (list) => list.map(({ previewUrl: _, ...rest }) => rest))`。`isAttachmentList`：陣列，每項的 `id`、`name`、`path`、`text` 都是字串。六個改動點照舊的邏輯，只是改用 memo 的 `get`／`set`／`delete`／`keys`／`clear`。
- 圖片編號：`nextAttachmentSeq()` 讀 `STORAGE_KEYS.DECK_ATTACHMENT_SEQ`（整數；讀不懂當 0），`lastSeq = Math.max(lastSeq, 已存的) + 1`，寫回。`clearAllAttachments` 連這個 key 一起刪。讀寫都包 try/catch。
- 檔頭註解改掉「Memory only」。
- `attachment-memory.test.ts` 加：加一個帶 `previewUrl` 的附件 → 重開 → 讀得到、欄位都在、沒有 `previewUrl`；`localStorage` 裡的那一筆也沒有 `previewUrl`；`removeAttachment` 拿掉最後一個、`takeAttachments`、`forgetAttachmentsWhere`（含沒讀過的 key）之後重開讀不到；`reconcileAttachments` 蓋的 `hiddenSince` 重開後還在；發過號 3 之後重開，下一個是 4；`localStorage` 裡形狀不對的清單讀成空的。

### Task 4：worker 的文字

- `lib/nex/worker-draft-memory.ts`：`drafts` 換成 `persistedMemo<string>(STORAGE_KEYS.WORKER_DRAFTS, isString)`；`clearAllWorkerDrafts` 用 `clear()`。檔頭註解改掉「Memory only」。
- 新檔 `lib/nex/worker-draft-memory.test.ts`：寫入 → 重開讀得到；空字串與 `forgetWorkerDraft` 之後重開讀不到。

### Task 5：整條路徑與開機

- 新檔 `components/deck/SessionInput.restart.test.tsx`（照 `SessionInput.attach.tab-switch.test.tsx` 的掛法，用真的三個記憶，不 mock 它們）：打字、附一張圖等它落地 → 卸載 → `vi.resetModules()` 後重新 import `SessionInput` → 掛上：輸入框有原來的文字（含 `[Image #N]`）、縮圖列有那個附件、`useFsImage`（mock）被要求讀那個路徑（代表沒有用舊的 blob 網址）。再送出 → 重開 → 輸入框是空的、沒有附件。
- `lib/conversations/pane-release.test.ts` 加兩條：(1) `localStorage` 裡有某個 pane 的草稿與附件、tab store 裡有這個 pane，`installPaneRelease()` 並等一個 microtask 之後兩筆都還在；(2) 把那個 tab 關掉（且不在 `closedTabs`）之後兩筆都從 `localStorage` 消失。
- `lib/conversations/pane-release.ts` 檔頭的表：draft 與 attachments 兩列註明「也在 `localStorage`」。

## 不必改、但要確認仍然綠的現有測試

`SessionInput.tab-switch.test.tsx`、`SessionInput.attach.tab-switch.test.tsx`、`SessionInput.caret.tab-switch.test.tsx`、`WorkerDeckPane.tab-switch.test.tsx`、`SessionInput.recall.test.tsx`、`pane-release.test.ts`、`worker-adapter.test.ts`。同一個檔裡前一個測試留下的草稿現在也會留在 `localStorage`：已經有 `clearAllDrafts()`／`clearAllAttachments()` 的測試不受影響（`clear` 連 `localStorage` 一起清）；沒清而互相干擾的，在那個測試檔補清理，不改 `test-setup.ts` 的全域行為。

## 檢查

- 開發中：`pdx test spa-file --json -- <測試檔>`。
- PR 層（做完後各跑一次，一次一個）：
  - `pdx test spa-related --json -- <改到的每個檔>`
  - 守門測試：`pdx test spa-related --json -- $(cd spa && git ls-files 'src/**/*guard.test.ts' | tr '\n' ' ')`
  - `pdx test tsc-force --json`
  - `pdx test --adhoc --json -- pnpm -C spa exec eslint <改到的每個檔>`
- 突變（一次一條，跑完還原，`git status` 要空）：
  1. `persistedMemo.set` 不寫 `localStorage` → 各「重開」測試紅。
  2. `persistedMemo.delete` 不刪 `localStorage` → 「送出後重開是空的」紅。
  3. `keys()` 只回記憶體的 key → 「沒讀過的 key 也清得到」紅。
  4. 建立時不清理 → 30 天測試紅。
  5. 附件的 `toStored` 不拿掉 `previewUrl` → 附件重開測試紅。
  6. `nextAttachmentSeq` 不讀已存的值 → 編號測試紅。
  7. `get` 不做 `valid` 檢查 → 形狀不對的測試紅。

## 已知限制

見 spec §4.4。另：`localStorage` 的寫入由瀏覽器引擎延後幾秒落到磁碟，App 被強制終止（不是正常結束）時最後幾秒打的字可能沒存到。

## 不做

- Mac App 的送出佇列、輸入歷史、清空後的復原。
- `lib/pool/worker-draft-memory.ts`、`lib/watch/draft-memory.ts`、`lib/relay-prompt-draft-memory.ts`（設定表單的草稿，不是 deck 輸入框）。
- 不改 `test-setup.ts` 的全域清理、不改 `SessionInput.tsx` 的行為、不改 daemon、不改 Electron main。
