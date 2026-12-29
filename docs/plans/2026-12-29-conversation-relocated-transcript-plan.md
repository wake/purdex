# 對話紀錄接回（#4329）計畫

- 規格：`docs/specs/2026-12-29-conversation-relocated-transcript-spec.md`（下稱 S）
- 狀態：S §8 已裁定，本版已併入；codex 已審一輪（`task-my8pkvtk-nqje7r`），處置見文末。
- 共通：先寫測試看它紅，再實作；每個 task 一個 commit。測試資料全部合成，只在 `t.TempDir()`。改壞法一次一條，只對 `TempDir` 跑。

## P1：找前段、同名檔、subagent（分支 `conversation-relocated-transcript`）

**T1 段的列舉**（新檔 `internal/convfeed/segments.go`、`segments_test.go`）

- `segmentName(name, sessionID string) bool`：剛好 `<sid>.jsonl`，或加 `.superseded-` 與 1–20 個 ASCII 數字。
- `scanDirs(ctx, root, visit func(dir string) (stop bool)) (visited int, complete bool)`：從 `lookup` 抽出，保留個數、時間、context 的限制與 `onDir` 測試接縫；`lookup` 改用它。
- 列目錄分批（每批 256 項），每批檢查 context 與項目總數上限；`segmentsIn(dir)` 給 T2 與 T4 共用。
- `firstStamp(f File) (int64, bool)`：最多讀前 1 MiB，回第一個頂層 `timestamp`；用 `ReadAt`，不移動讀取位置。
- 測試：檔名表（空後綴、非數字、21 位數、`.superseded-1.superseded-2`、別的 session、大小寫）；第一列沒有時間戳；1 MiB 內沒有時間戳。

**T2 `Resolver.Earlier`**

- `type Segment struct { File File; Identity string; Closer io.Closer }`。
- `Earlier(ctx, sessionID, cur Source) ([]Segment, error)`，規則照 S §3。請求取消回 context 錯誤；逾時或超過目錄／項目上限回空清單（記一行不帶路徑的 log）。沒有回傳出去的檔全部關掉。
- 測試：兩種檔名、三段的順序與修改時間相反、同 inode（hard link）只算一次、現用檔不算、第一列較晚的排除、symlink 與 FIFO 跳過、第 17 段、目錄上限、逾時、取消與逾時的回傳不同、每條路徑都關檔（可計數的 closer）、錯誤與 log 不帶路徑。

**T3 同名檔取最新**

- `lookup` 走完全部目錄，留修改時間最大的；同時間留先找到的；被換掉的與落選的都關檔。`.superseded-` 不列入。
- 走到上限或逾時：已找到的照用。現有的個數與時間測試要跟著改（以前找到就停）。
- 測試：兩個目錄同名、舊的先列到，仍回新的。

**T4 subagent 串接**

- `OpenSubagent` 回 `io.ReadCloser`：收集各目錄的 `<sid>` 與 `<sid>.superseded-<數字>` 底下的 agent 檔，依 `firstStamp` 排序，`io.MultiReader` 串接，缺換行時補一個。`Close` 關掉所有已開的檔，包括還沒讀到的。最多 16 個，超過留最新的。
- `internal/module/conversation/subagent.go` 只改型別。
- 測試：兩段接續、只在 superseded 目錄、目錄與檔案後綴不同、前段沒有結尾換行、`busy`、取消、達上限時全部關檔；每個檔都從第一個 byte 開始；跨檔總和超過 64 MiB／列數／項數時截斷（ccnorm 的上限是測試可調的變數）；都沒有回 404。

**改壞法**：拿掉「第一列較早」；後綴改成接受任何字元；`lookup` 改回找到就停。各要有測試變紅。

## P2：跨段讀取與搬移當下（疊在 P1 之後，另開分支）

**T5 ccnorm 的段**（`normalizer.go`、新檔 `segment_test.go`）

- `Segment(more bool)`；`seen map[[16]byte]int` 記 uuid 第一次出現在第幾段，段號比現在小就略過。`more` 為 false 時不再新增。不是標準 UUID 的列不記也不去重。
- 檢查點在 `row()`：標題列之後、壓縮摘要的等待判斷**之前**，只看 user／assistant／system／attachment。被略過的列因此不影響摘要的等待。
- 測試：重寫的 user／assistant／turn_duration 不改任何 turn；同一段內重複維持現狀；tool 結果跨段配對；boundary → 重播列 → 摘要仍接得上；帶 uuid 的標題與佇列列不去重；佇列跨段延續；沒呼叫過 `Segment` 時 `seen` 是 nil；現有 golden 全部不變。

**T6 Entry 的邏輯位移**（`entry.go`）

- 加 `segBase int64`（`newEpoch` 清零）。`Feed`／`Skip` 用邏輯位移；`ReadAt`、大小比較與指紋用檔內位移（邏輯 − `segBase`）。
- 測試：現有 `entry_test.go` 不改仍全綠；`segBase` 不為零時的增量、縮短、改寫、超長列、未完成的尾列。

**T7 前段接進來**

- `Source` 加 `Earlier func(ctx context.Context) ([]Segment, error)`，由 Resolver 填；nil 表示沒有前段。
- `Refresh` 在模型是空的、即將從 0 讀時呼叫一次。回錯誤就直接回，不改 entry。沒有前段就走現在的路。
- 有前段時走 `readAll`：context 換成 `context.WithoutCancel`；逐段 `Segment(true)`、讀完整列、`segBase = norm.Next()`，最後 `Segment(false)`、讀現用檔。前段的檔在 `Refresh` 結束時一定關掉。
- 重試範圍是整個 `readAll`：`ErrGap` 就 `newEpoch` 再從第一段讀（`ReadAt` 可重讀，不必重開），只重試一次。任何失敗都 `newEpoch` 並清掉 `identity`，讓下次從 0 重來。
- 實作時確認 daemon 停止不會被進行中的讀取卡住；會的話改用模組的 context。
- 測試：兩段、三段的 turn 編號連續且較早的在前；前段結尾是半列、整段沒有完整列；讀前段時請求取消仍讀完；掃描時取消不改 entry；前段讀取中變短則回錯誤、entry 是空的、下次成功；前段與現用檔各注入一次 gap，以及連續兩次 gap；現用檔換成新檔時 `Reset=true`、新 epoch、包含原檔內容；接好後前段被刪掉，增量照常；每條路徑都關檔。

**T8 端點**（只有測試，不預期改正式碼）

- `internal/module/conversation`：分段對話的第一頁 `total_turns`、`before=` 翻到最早、`around=` 跳到前段的項目、`…/prompts` 與 `…/search` 找得到前段的訊息；搬移後 WebSocket 收到 reset＋snapshot。交錯兩個請求（一個觸發讀取後取消），另一個只拿得到完整的模型。
- `internal/module/dialogue`：搬移前寫過的對話檔，搬移後 `TurnsFrom` 找得到原本的游標 turn，項目數與最後項目 id 相符，不觸發重建。

**T9 重量數字**：同一份內容比較「單一檔」與「分成兩檔」的首次讀取、常駐模型、快照複本與峰值，加上 S §2.4 的樣本，寫進 PR。

**改壞法**：拿掉 uuid 檢查；換段時不清指紋；讀前段時改回可取消；失敗後不清 `identity`。

## 每張 PR 的檢查

- `pdx test go-changed internal/convfeed internal/convmodel/ccnorm internal/module/conversation`，加上引用它們的 `internal/module/dialogue`；`pdx test lint`。
- P2 加 `convfeed` 的 `go-race`。
- codex R1，再 R2（攻擊 → critic），然後 `[ready]` 等點名 head。

## codex 計畫審查的處置（`task-my8pkvtk-nqje7r`，10 條）

| # | 內容 | 處置 |
|---|---|---|
| 1 | 段的起點不能用檔案大小 | 採納（T7） |
| 2、3 | 取消後續讀的狀態不完整 | 採納，改法是拿掉續讀：有前段時一次讀完（S §4.2） |
| 4 | gap 的重試要涵蓋前段 | 採納（T7） |
| 5 | 別的請求可能讀到接到一半的模型 | 採納，由同一個改法消除；加交錯測試（T8） |
| 6 | 串接讀取器要關掉全部檔案 | 採納（T3、T4） |
| 7 | 內層列舉與開檔要算進上限 | 採納（T1、T4） |
| 8 | 去重檢查點與帶 uuid 的佇列列 | 採納（T5） |
| 9 | 對話檔 intake 逾時會放棄那次 Stop | 部分採納：加游標續寫的測試。不加重試：下一次 Stop 會從游標補寫，而且跟同樣大小的單一檔相同 |
| 10 | 量測要有對照組、單一檔不該多持有 uuid | 採納（T5、T9） |
