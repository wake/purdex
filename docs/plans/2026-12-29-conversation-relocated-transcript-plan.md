# 對話紀錄接回（#4329）計畫

- 規格：`docs/specs/2026-12-29-conversation-relocated-transcript-spec.md`（下稱 S）
- 狀態：草稿。S §8 還沒裁定；P3 依建議案寫，裁定不同就改。裁定後送 codex 審一輪（帶規格）。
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

**T7 搬移當下延續**

- `Source` 加 `Earlier func(ctx) ([]Segment, bool)`，由 Resolver 填；Entry 只在現用檔換了時呼叫。
- 條件照 S §4.3；讀完原檔剩下的完整列，再 `beginSegment()`。不成立就照舊換 epoch。
- 測試：epoch 與 turn 編號不變、`Reset=false`、`ChangesSince` 只有新東西；原檔有未完成的尾列；原檔被改寫則重來；沒有前段則重來（現有測試）。WebSocket 層：搬移後收到 `conversation.changes`，沒有 `conversation.reset`。

**改壞法**：拿掉 uuid 檢查；換段時不清指紋；延續條件不檢查指紋。

## P3：打開已分段的對話（疊在 P2 之後）

**T8 背景接合**（新檔 `internal/convfeed/join.go`）

- Entry 狀態：`none → pending → joining → joined`，失敗回 `pending`；完成用 channel 通知等待者。
- 在鎖外用另一個 Entry 的讀取程式依序讀前段與現用檔；完成後在 `mu` 內核對現用檔的裝置＋inode、大小、指紋，補讀新增部分，換上模型與新 epoch，帶過 live／status／backend／background。
- 現用檔在接合期間又換了：丟掉結果重來，最多 2 次。
- 同時最多一個；生命週期用模組的 context；entry 被淘汰就取消。

**T9 端點**

- 第一頁與 WebSocket：觸發，不等。
- `before=`、`around=`、prompts、search：等到完成、失敗或請求取消；等待時不持有 `Exclusive` 與 `mu`。search 在取得 `searchSem` **之前**等。
- `LastTurns`、`TurnsFrom`：不觸發、不等。
- 測試：第一頁在接合被卡住時仍回應；prompts 等到全部；取消即返回；WebSocket 收到 reset 後的 snapshot `has_more_before=true`；停止時沒有殘留 goroutine；失敗時等待者拿到現用檔的內容。
- 對話檔（`dialogue`）：接合前後 `TurnsFrom` 找得到同一個游標 turn，而且不重寫已寫過的 turn。

**改壞法**：等待改成不等；換模型時不核對 inode；拿掉同時一個的限制。

**T10 重量數字**：照 S §2.4 量第一頁、接合時間、記憶體，寫進 PR。

## 每張 PR 的檢查

- `pdx test go-changed internal/convfeed internal/convmodel/ccnorm internal/module/conversation`，加上引用它們的 `internal/module/dialogue`；`pdx test lint`。
- P2、P3 加 `convfeed` 的 `go-race`；P3 再加 `internal/module/conversation` 的。
- codex R1，再 R2（攻擊 → critic），然後 `[ready]` 等點名 head。
