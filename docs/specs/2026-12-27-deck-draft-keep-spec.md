# Deck 輸入保留：App 重開後接續上次沒送出的輸入

2026-12-27。使用者需求：「現在的 deck 模式，無論 Mac App / iOS，都應該要把輸入 / 上傳 keep 在系統內。當 App 重開時，還能繼續跟著前一次的未完全輸入接續處理。」

## 1. 現況

| | 沒送出的文字 | 已上傳完成的附件 | 送出佇列 |
|---|---|---|---|
| Mac App | 只在記憶體（`lib/conversations/draft-memory.ts`；worker 的在 `lib/nex/worker-draft-memory.ts`） | 只在記憶體（`lib/conversations/attachment-memory.ts`） | 只在記憶體 |
| iOS App | 只在記憶體，而且只有離開畫面時才存進 `WorkbenchStore.drafts` | 同左（`draftAttachments`，含縮圖的 `UIImage`） | 已存檔（`FilePendingStorage`） |

兩邊都是：App 一關（正常結束、被系統收掉、當機），輸入框裡的字和附件就沒了。附件的檔案本身早就存在主機上（daemon 的上傳目錄，不會自動清），丟掉的只是 App 這邊「這段草稿裡有哪幾個附件」的紀錄。

## 2. 行為（兩個 App 相同）

1. 輸入框裡**還沒送出的文字**，與**已上傳完成的附件**（縮圖列上的項目，以及它在文字裡的標記），App 關掉再開之後還在，可以接著打、接著送。包含正常結束、被系統收掉與當機。
   例外：整個 App 被強制終止（或主行程當機）的那一刻，最後幾秒打的字可能還沒落到磁碟（Mac App 的 `localStorage` 由瀏覽器引擎延後幾秒寫入；iOS 延後 0.5 秒合併寫檔，離開前景時立刻寫）。
2. 每個輸入框各存各的，沿用現在區分輸入框的方式，不改：
   - Mac App：pane＋主機＋對話（`draftKey`）；worker 的文字是主機＋execution（`workerDraftKey`）。
   - iOS：分頁（`tabID`）。
3. 送出、清空之後就不再留。對話換了（`/clear`、接力、pane 改接別的 session）、pane 或分頁關掉，照各自現有的規則丟掉。
4. **只存在這台裝置上**。不同步到別的裝置，不進 profile 同步、不進裝置狀態備份。Mac 打到一半的字不會出現在 iPhone 上。
5. **上傳到一半的檔案不接續**。檔案本體只在 App 的記憶體裡，重開後沒有了；文字裡也不會留下標記（標記是上傳完成那一刻才放進去的）。已上傳完成的照第 1 點保留。
6. 30 天沒有動過的草稿，下次開 App 時清掉。
7. 還原之後的縮圖：Mac App 從主機讀回來（現有的 `useFsImage`）；iOS 用跟草稿存在一起的小縮圖。

## 3. 不在這次範圍

- **Mac App 的送出佇列**（已經按了送出、還沒確認送達的訊息）重開後不保留。iOS 已經有（重開後標成「上次沒確認送出」，不自動重送）。Mac 要比照的話另開一張。
- 輸入歷史（按上鍵叫回已送出的訊息）、清空後 5 秒內的復原、右側面板與捲動位置。
- 跨裝置共用同一份草稿。
- daemon 不改。

## 4. Mac App

### 4.1 儲存方式

- 存在 `localStorage`，**一個輸入框一筆**（key＝`<前綴>:<輸入框的 key>`，值＝`{"v": …, "at": <毫秒>}`），不是一整包。理由：每次打字只重寫自己那一筆；兩個視窗各寫各的輸入框，不會互相蓋掉。
- 記憶體裡的 `Map` 仍然是執行期的真相（讀取是同步的，`useState(() => readDraft(key))` 不用改），`localStorage` 是它的影子：讀不到記憶體才讀 `localStorage`，每次寫入兩邊都寫。
- 不走 `purdexStorage`／`syncManager`／profile 投影：這些資料是裝置本機的，而且 key 帶著這台裝置才有意義的 pane id。
- 寫入失敗（額度滿、`localStorage` 不能用）不擋輸入：記憶體照常運作，只是那一筆這次沒存到。
- 新的 `STORAGE_KEYS`（都是「手動管理、非 Zustand」）：

  | 名稱 | 值 | 內容 |
  |---|---|---|
  | `DECK_DRAFTS` | `purdex-deck-drafts` | 前綴。一個輸入框的文字 |
  | `DECK_ATTACHMENTS` | `purdex-deck-attachments` | 前綴。一個輸入框的附件清單 |
  | `DECK_ATTACHMENT_SEQ` | `purdex-deck-attachment-seq` | 整個 App 共用的圖片編號（`[Image #N]` 的 N），十進位整數 |
  | `WORKER_DRAFTS` | `purdex-worker-drafts` | 前綴。一個 worker 輸入框的文字 |

### 4.2 存什麼、不存什麼

- 文字：原樣。空字串＝刪掉那一筆。
- 附件：`Attachment` 的每個欄位，**除了 `previewUrl`**（那是這次執行才有效的 blob 網址；還原後縮圖走 `ChipThumb` 現有的「沒有 `previewUrl` 就從主機讀」）。
- 圖片編號：`nextAttachmentSeq()` 每次發號都寫回；讀的時候取「記憶體」與「已存的」較大者再加一。模組載入時另外把起點墊高到「已存的每一份附件清單裡最大的編號」：編號那一筆沒寫成功（額度滿）而清單寫成功時，重開後也不會重複發號。所以新上傳的圖不會撞到還原回來的 `[Image #N]`。
- 不存：上傳中的項目（`attachment-upload`）、清空後的復原（`draft-clear`）、輸入歷史、送出佇列。

### 4.3 什麼時候丟掉

- 現有的三個入口照舊，而且要連 `localStorage` 裡的一起清：`forgetDraft`／`forgetDraftsWhere`、`forgetAttachmentsWhere`／`removeAttachment`／`takeAttachments`、`forgetWorkerDraft`。
  「連這次執行沒讀過的 key 也要清得到」：`forgetDraftsWhere` 與 `forgetAttachmentsWhere` 比對的對象是「記憶體裡的 key ∪ `localStorage` 裡這個前綴底下的 key」。
- 建立時清一次：清掉信封讀不懂的與超過 30 天的；信封讀得懂但內容不合格的（可能是較新版本寫的）留著，當作沒有，滿 30 天才清。另一個視窗寫入或刪除同一個 key 時，這個視窗丟掉記憶體裡的舊值，下次讀取重讀 storage。寫入 storage 失敗的值只在記憶體，另一個視窗的事件不會丟掉它。
- **worker 的輸入框**：文字跟著 worker 走（key 是主機＋execution，pane 關了還在，worker 結束才丟：現有設計，`useWorkerSession.ts:31-34`），附件跟著 pane 走。所以 pane 放掉、或 pane 改讀另一個對話而丟掉附件時，**先把那些附件在 worker 文字裡的標記拿掉**，再丟附件。否則會留下一段寫著 `[Image #N]`、卻沒有對應附件的文字（這個落差原本就有，只是以前重新整理就消失，現在會被存下來）。
- 開機時不會被誤清：`installPaneRelease` 只放掉「這次執行曾經看到、後來消失」的 pane，而且等三個 store 都還原完才判斷；`retireStaleSessions` 只在對話讀到 `ready` 時、用真正的對話 id 呼叫。這兩點是現有行為，這次用測試釘住。

### 4.4 已知限制

- 主機 id 被重新解析（`host-reresolve`）之後，舊 key 底下的草稿讀不到，30 天後清掉。
- 使用者在設定頁把主機上的上傳檔刪掉之後，還原回來的附件縮圖讀不到、送出去的路徑也不存在。
- 同一個輸入框同時開在兩個視窗時，已掛載的輸入框不會即時跟著另一個視窗變；切走再切回才讀到最新的。兩邊都在打字時後寫的為準。
- 兩個視窗在同一瞬間各上傳一張圖時，可能拿到同一個圖片編號（這次之前兩個視窗本來就各數各的）。
- worker 的 pane 在這次執行從沒掛上過就被關掉時（沒有綁 adapter），上一條的「先拿掉標記」做不到：文字裡會留下沒有對應附件的 `[Image #N]`，送出時是純文字。

## 5. iOS App（repo：purdex-ios）

- 新的草稿存檔（比照 `FilePendingStorage`：Application Support 底下一個目錄、一個分頁一份 JSON、空了就刪檔、寫入失敗只記 log）。內容：文字、附件清單（編號、檔名、主機上的路徑、是不是圖片、小縮圖的 JPEG）、最後修改時間。
- `WorkbenchStore` 的 `drafts`／`draftAttachments` 改成經過這份存檔讀寫；`Composer` 在文字或附件變動時存（合併到下一輪 main queue，跟送出佇列的做法一樣），App 離開前景時立刻寫，回到畫面時讀回來**但不從存檔拿掉**（現在是 `removeValue`：讀回來那一刻存檔就空了，這時被系統收掉就沒了）。
- 還原的附件沒有大圖：點縮圖看到的是小縮圖放大。
- 開 App 時清掉 30 天沒動的。
- 文字與附件內容不寫進 log。

## 6. 分期

| 期 | repo | 內容 | PR |
|---|---|---|---|
| 1 | purdex | Mac App：§4 | 一張 |
| 2 | purdex-ios | iOS：§5 | 一張 |

兩張互不相依，可以平行做、各自出版。

## 7. 測試

- Mac：小工具的單元測試（讀寫、刪除、30 天清理、讀不懂的值、寫入失敗、列出沒讀過的 key）；三個記憶各自的「重開」測試（寫入 → `vi.resetModules()` 重新載入模組 → 讀得回來；送出／清空／放掉之後重開讀不到）；圖片編號重開後接續；用真的 `SessionInput` 的一條：打字、附一張圖、卸載、重新載入模組、再掛上，文字與縮圖都在，而且 `previewUrl` 沒有被存下來；`installPaneRelease` 開機後不清掉現有 pane 的草稿；`retireStaleSessions` 用目前的對話 id 呼叫時留下目前這份、清掉別的對話的（含這次執行沒讀過的）；worker pane 重開後文字與附件都在；pane 放掉時 worker 文字裡的標記被拿掉。
- iOS：草稿存檔的單元測試（存取、空了刪檔、讀壞的檔案改名留著、30 天清理）；`WorkbenchStore` 的草稿讀寫；附件存取的往返（含縮圖）。
- 實機：Mac App 與 iPhone 各做一次「打字＋附圖 → 完全關掉 App → 重開」。
