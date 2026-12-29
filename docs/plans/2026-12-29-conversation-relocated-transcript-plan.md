# 對話紀錄接回（#4329）計畫

- 規格：`docs/specs/2026-12-29-conversation-relocated-transcript-spec.md`（下稱 S）
- 狀態：S §8 已裁定，本版已併入；送 codex 審一輪（帶規格）。
- 共通：先寫測試看它紅，再實作；每個 task 一個 commit。測試資料全部合成，只在 `t.TempDir()`。改壞法一次一條，只對 `TempDir` 跑。

## P1：找前段、同名檔、subagent（分支 `conversation-relocated-transcript`）

**T1 段的列舉**（新檔 `internal/convfeed/segments.go`、`segments_test.go`）

- `segmentName(name, sessionID string) bool`：剛好 `<sid>.jsonl`，或加 `.superseded-` 與 1–20 個 ASCII 數字。
- `scanDirs(ctx, root, visit func(dir string) (stop bool)) (visited int, complete bool)`：從 `lookup` 抽出，保留個數、時間、context 的限制與 `onDir` 測試接縫；`lookup` 改用它。
- `firstStamp(f File) (int64, bool)`：最多讀前 1 MiB，回第一個頂層 `timestamp`。
- 測試：檔名表（空後綴、非數字、21 位數、`.superseded-1.superseded-2`、別的 session、大小寫）；第一列沒有時間戳；1 MiB 內沒有時間戳。

**T2 `Resolver.Earlier`**

- `type Segment struct { File File; Identity string; Closer io.Closer }`。
- `Earlier(ctx, sessionID, cur Source) (segs []Segment, complete bool)`，規則照 S §3；`complete=false` 表示逾時、超過上限或取消，已開的檔全部關掉。
- 測試：兩種檔名、三段的順序與修改時間相反、同 inode（hard link）只算一次、現用檔不算、第一列較晚的排除、symlink 與 FIFO 跳過、第 17 段、目錄上限、逾時、每條路徑都關檔。

**T3 同名檔取最新**

- `lookup` 走完全部目錄，留修改時間最大的；同時間留先找到的。`.superseded-` 不列入。
- 走到上限或逾時：已找到的照用。現有的個數與時間測試要跟著改（以前找到就停）。
- 測試：兩個目錄同名、舊的先列到，仍回新的。

**T4 subagent 串接**

- `OpenSubagent` 回 `io.ReadCloser`：收集各目錄的 `<sid>` 與 `<sid>.superseded-<數字>` 底下的 agent 檔，依 `firstStamp` 排序，`io.MultiReader` 串接，缺換行時補一個。
- `internal/module/conversation/subagent.go` 只改型別。
- 測試：兩段接續、只在 superseded 目錄、目錄與檔案後綴不同、前段沒有結尾換行、總和超過上限標 `partial`（端點層）、都沒有回 404。

**改壞法**：拿掉「第一列較早」；後綴改成接受任何字元；`lookup` 改回找到就停。各要有測試變紅。

## P2：跨段讀取與搬移當下（疊在 P1 之後，另開分支）

**T5 ccnorm 的段**（`normalizer.go`、新檔 `segment_test.go`）

- `NewSegment()`；`seen map[[16]byte]struct{}` 記較早段的 uuid，目前段的另外記，換段時併入。不是標準 UUID 的列不記也不去重。
- 檢查點放在 `row()`：標題列與佇列列不受影響；被略過的列也不結束 `compactID` 的等待。
- 測試：重寫的 user／assistant／turn_duration 不改任何 turn；同一段內重複維持現狀；tool 結果跨段配對；`Skipped["replayed_uuid"]`；現有 golden 全部不變。

**T6 Entry 的邏輯位移**（`entry.go`）

- 加 `segBase int64`；`feedFrom`、`restart`、指紋改用「檔內位移 = Next − segBase」。
- `beginSegment()`：設新的 `segBase`、清指紋、呼叫 `NewSegment()`。
- 測試：現有 `entry_test.go` 不改仍全綠；第二段的增量、縮短、改寫、超長列、未完成的尾列。

**T7 前段接進來**

- `Source` 加 `Earlier func(ctx context.Context) ([]Segment, bool)`，由 Resolver 填；nil 表示沒有前段。Entry 只在前段還沒讀完時呼叫。
- `Entry` 加 `segs []segMeta{identity string; size, base int64}`（第一次找到時的大小，之後不變）與 `earlierDone bool`；`newEpoch` 清掉兩者。
- `Refresh`：`earlierDone` 為 false 時呼叫 `Earlier`。清單跟 `segs` 不同就 `newEpoch`；相同就從 `norm.Next()` 所在的那一段接著讀。每段讀完整列後 `beginSegment()`，全部讀完設 `earlierDone`，再讀現用檔。每條路徑都關掉前段的檔。
- `restart` 在前段讀完之前只比對現用檔的裝置＋inode。
- `ErrGap` 重來時前段也從 0 讀，所以前段要能重新讀，不能是一次性的串流。
- 測試：兩段、三段的 turn 編號連續且較早的在前；前段讀到一半取消，再次 `Refresh` 接著讀而且結果與一次讀完相同；取消後前段清單改變則重來；現用檔換成新檔時 `Reset=true`、新 epoch、包含原檔內容；前段結尾是半列；接好後前段被刪掉，增量照常；`ErrGap` 重來仍包含前段。

**T8 端點**（只有測試，不預期改正式碼）

- `internal/module/conversation`：分段對話的第一頁 `total_turns`、`before=` 翻到最早、`around=` 跳到前段的項目、`…/prompts` 與 `…/search` 找得到前段的訊息；搬移後 WebSocket 收到 reset＋snapshot。
- `internal/module/dialogue`：搬移前寫過的對話檔，搬移後 `TurnsFrom` 找得到原本的游標 turn，不重寫已寫過的 turn。

**T9 重量數字**：照 S §2.4 量首次讀取與記憶體，寫進 PR。

**改壞法**：拿掉 uuid 檢查；換段時不清指紋；取消後不核對前段清單。

## 每張 PR 的檢查

- `pdx test go-changed internal/convfeed internal/convmodel/ccnorm internal/module/conversation`，加上引用它們的 `internal/module/dialogue`；`pdx test lint`。
- P2 加 `convfeed` 的 `go-race`。
- codex R1，再 R2（攻擊 → critic），然後 `[ready]` 等點名 head。
