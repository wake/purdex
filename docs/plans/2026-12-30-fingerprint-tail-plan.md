# 指紋只複製尾端：計畫

規格：`docs/specs/2026-12-30-fingerprint-tail-spec.md`。一張 PR，兩個 task，各一個 commit。

## Task 1：對照測試（新檔 `internal/convfeed/fingerprint_test.go`）

1. `wholeLineFingerprint`：把現在的 `rollFingerprint` 照抄成純函式，輸入舊指紋、舊結束位移、`off`、`line`、新結束位移，回傳新指紋與新結束位移。
2. 用 `Entry.feedHook` 接在每一列前面：進 hook 時 `e.fp`、`e.fpEnd` 是上一列之後的狀態，先跟對照值比，再呼叫 `e.norm.Feed`，再用這一列推進對照值。`Refresh` 結束後再比一次最後一列。新 epoch 與換檔時對照值跟著歸零。每個案例都核對比對過的列數，避免空過。
3. 案例照規格「測試」一節。隨機案例用固定種子，長度集中在 0～130，另含幾 KB 的長列。
4. 這些測試在改程式之前就要全過，因為比的是同一個算法。
5. `TestFingerprint_KeepsNoCopyOfTheLine`：讀一列 1 MB 的資料後，`cap(e.fp)` 不超過 `4*fingerprintBytes`。改之前要紅。

## Task 2：改 `rollFingerprint`

1. 函式開頭加一行：`line = line[max(0, len(line)-fingerprintBytes):]`，註解寫理由。
2. Task 1 的測試全過。
3. 改壞法，一次一條：截成 `fingerprintBytes-2`；截前段而不是尾段。對照測試都要紅。
4. 量前後的 CPU：同一支量測程式、同一個 284 MB 的檔，背景與一般層級各跑，寫進 PR 說明。

## PR 層

`pdx test go-changed -- ./internal/convfeed ./internal/module/conversation`、`pdx test lint`、併入最新 main 後 `pdx test arch-guard`。沒有動到鎖或 goroutine，不跑 `-race`。
