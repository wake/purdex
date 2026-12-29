# 指紋只複製尾端：計畫

規格：`docs/specs/2026-12-30-fingerprint-tail-spec.md`。一張 PR，兩個 task，各一個 commit。

## Task 1：對照測試（新檔 `internal/convfeed/fingerprint_test.go`）

1. `wholeLineFingerprint`：把現在的 `rollFingerprint` 照抄成純函式，輸入舊指紋、舊結束位移、`off`、`line`、新結束位移，回傳新指紋與新結束位移。
2. 取樣有兩處，缺一處就會漏掉每一段的最後一列：
   - `Entry.feedHook`：進 hook 時 `e.fp`、`e.fpEnd` 是上一列之後的狀態，先跟對照值比，再呼叫 `e.norm.Feed`。回傳它的錯誤，成功時才用這一列推進對照值。
   - 測試用的 `File` 包一層：`Size()` 會在換下一個檔之前被呼叫，`Refresh` 返回後也再取一次，這兩個時間點跟最後一列的對照值比。取樣點不夠時（例如 `Size()` 在 `segment` 之後才呼叫），改成在測試裡直接照 `readAll` 的順序呼叫 `segment` 與 `feedFrom`，每段之間比一次。
3. 每個案例都核對實際比對過的列數，避免空過。案例（固定亂數種子）：
   - 全部既有 fixture；隨機長度的列（集中在 0～130 位元組，另含幾 KB 的長列）；剛好 62、63、64、65 位元組；空列；短列跨多列才湊滿；沒有結尾換行，補完後第二次 `Refresh`。
   - 跳過的超長列：一列嚴格大於 `maxLine`、中間沒有換行、以換行結束。跳過前後 `fp`、`fpEnd` 不變，`norm.Next()` 已跨過它，`Skipped["line:oversize"]` 是 1。下一列必須短於 63 位元組，否則漏掉重新開始也看不出來。
   - 多個檔案接續：列要有時間戳，否則不會去找更早的檔。核對 `Earlier` 被呼叫、各檔的列數、`segBase`，而且換檔前的指紋不是空的。
   - 新 epoch：同一個 `Entry` 的檔案被改寫後重讀，核對 `Reset` 為真、epoch 不同、重讀前的指紋不是空的。
   - 讀到一半失敗：第一塊至少成功讀進一列，下一塊取消（context）與短讀（`ErrFileChanged`）各一例。核對錯誤、列數，以及返回時的 `fp`、`fpEnd`。
4. 以上在改程式之前就要全過，因為比的是同一個算法。
5. `TestFingerprint_KeepsNoCopyOfTheLine`：讀一列 1 MB、有結尾換行的資料，先核對 `fpEnd` 等於檔案大小，再核對讀完並強制 GC 後，heap 比讀之前多的量不超過列長的一半。改之前要紅。（原本寫的是看 `cap(e.fp)`，實作時發現舊程式也會過，所以換掉。）

## Task 2：改 `rollFingerprint`

1. 函式開頭加一行：`line = line[max(0, len(line)-fingerprintBytes):]`，註解寫理由。
2. Task 1 的測試全過。
3. 改壞法，一次一條：截成 `fingerprintBytes-2`；截前段而不是尾段。對照測試都要紅。
4. 量前後的 CPU：同一支量測程式、同一個 284 MB 的檔，背景與一般層級各跑，寫進 PR 說明。

## PR 層

`pdx test go-changed -- ./internal/convfeed ./internal/module/conversation`、`pdx test lint`、併入最新 main 後 `pdx test arch-guard`。沒有動到鎖或 goroutine，不跑 `-race`。
