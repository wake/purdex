# 對端資料列的 token 抹除：實作計畫

**Goal:** 對端資料列的每個字串都抹掉我們的 outbound token，之後漏加欄位測試會紅。

**Spec:** `docs/specs/2026-12-30-redact-peer-record-spec.md`

## Global Constraints

- 測試只用假的 token 字串，不讀真的設定檔。
- `module.go` 已在 `file-lines` 的上限（1404），不可再長：`redactRecord` 搬到新檔 `internal/module/peers/redact_record.go`。baseline 不動。
- 先看到測試紅，再實作。

## Review Focus

- 反射測試真的走到每個字串，而且不認得的種類會失敗，不是略過（Task 1）。
- 抹除不改到呼叫端手上的底層陣列與指標（Task 1）。

---

### Task 1: `redactRecord` 補齊欄位

**Files:** Create `internal/module/peers/redact_record.go`、`internal/module/peers/redact_record_test.go`；Modify `internal/module/peers/module.go`（移出 `redactRecord`）、`internal/module/peers/CLAUDE.md`

- [ ] **Step 1: 寫失敗的測試**
  - `TestRedactRecord_EveryStringField`：`fillStrings(t, v reflect.Value, path, s)` 走過型別，指標配置新值、slice 放兩個元素、string 設成 `"a-" + tok + "-b"`；bool 與數字略過；其他種類 `t.Fatalf` 並印出路徑。抹除後 `eachString` 走過同一個值，每個字串都要等於 `"a-[redacted]-b"`，錯誤訊息帶欄位路徑。另確認走過的路徑包含 `PreviousRefs[1]` 與 `Agent.Context.Effort`，避免走訪提早停下而空過。
  抹除後走到的路徑清單要和填值時完全相同，欄位消失也會紅。
  - `TestRedactRecord_LeavesTheCallersDataAlone`：複製一份 struct 後抹除，原本那份的 `PreviousRefs`、`Agent`、`Agent.Context` 不變。
  - `TestRedactRecord_NilPartsStayNil`：`PreviousRefs`、`Agent` 是 nil 時維持 nil；`Agent` 有值而 `Context` 是 nil 時維持 nil。
- [ ] **Step 2:** `pdx test go-pkg -- ./internal/module/peers/`，預期第一條紅在 `PreviousRefs[0]`、`PreviousRefs[1]`、`Agent.Context.ModelID`、`Agent.Context.Effort`，而且只有這四個。
- [ ] **Step 3: 實作**：搬到新檔，補 `PreviousRefs`（配新的 slice）與 `Context`（複製後改）。
- [ ] **Step 4:** 更新 `internal/module/peers/CLAUDE.md` 第 4 條：「漏了沒有測試會紅」不再成立，改寫成由哪條測試守。
- [ ] **Step 5:** 測試通過，commit。

### Task 2: `HostCaller.PeerRecords` 也抹

**Files:** Modify `internal/module/peers/hostcaller.go`、`internal/module/peers/hostcaller_records_test.go`

- [ ] **Step 1: 寫失敗的測試** `TestHostCaller_PeerRecordsRedactsToken`：假對端在標題、`previous_refs`、model、effort 放 token；兩列整筆比對，只有 token 被換掉。
- [ ] **Step 2:** 確認紅。
- [ ] **Step 3:** 回傳前對每一列呼叫 `redactRecord(&env.Peers[i], entry.Token)`。
- [ ] **Step 4:** 測試通過，commit。

### Task 3: `handleSend` 組完地址再抹一次

**Files:** Modify `internal/module/peers/send.go`、`internal/module/peers/send_test.go`

- [ ] `TestSend_PeerEchoesOurTokenIsRedacted` 加一例：token 是 `tmux:sample`，對端兩列的 session 名是 `sample`，歧義回應的候選地址不含 token。確認紅，再於 `normalizeRemoteRows` 之後加一次 `redactRecord`；之前那一次保留。

### Task 4: 路由層的回歸

**Files:** Modify `internal/module/peers/module_test.go`

- [ ] `TestHandlePeers_ScopeAll_PeerEchoesOurTokenIsRedacted` 的假資料列加上 `PreviousRefs` 與 `Context`，解碼後確認那一列還在，逐欄比對。逐一撤掉三個新欄位的抹除，每次都要紅，還原後 commit。

## PR 層

`pdx test go-changed -- ./internal/module/peers/`、`pdx test lint`、`pdx test arch-guard`。反向相依的 `internal/module/team` 只透過函式型別取用 `PeerRecords`，簽名不變，不另跑。沒有動到鎖或 goroutine，不跑 `-race`。
