# 對端資料列的 token 抹除：補齊欄位與路徑

Issue：#4363。前情：#1152（對端拿得到我們的 outbound token，可以把它放進任何回傳的文字）。

## 1. 問題

`redactRecord` 逐欄列舉要抹的字串，漏了沒有測試會紅。目前漏掉：

| 漏掉的 | 會出現在 |
|---|---|
| `PeerRecord.PreviousRefs` | `/api/peers?scope=all`、`pdx peers --all` 的 `(was …)` |
| `AgentInfo.Context.ModelID`、`Effort` | `/api/peers?scope=all` |
| `HostCaller.PeerRecords` 整條路徑：直接回傳 `env.Peers`，沒有呼叫 `redactRecord` | team 模組 `readRemoteHost` 取用的標題、model、effort，進到 `/api/team` 與 `pdx team show` |

正常的 daemon 不會這樣回。由讀程式得出。

## 2. 要求

1. 對端資料列的每個字串，離開 `internal/module/peers` 之前都已抹掉該筆 host 條目的 outbound token。取得資料列的三條路徑都適用：`fetchHostResult`、`handleSend`、`HostCaller.PeerRecords`。
2. 抹法和其他欄位相同：把 token 換成 `[redacted]`，其餘文字與元素個數不變。不改成「丟掉不像 ref 的值」：那是另一種規則，而且 model、effort 沒有固定形狀可驗。
3. `redactRecord` 不改動呼叫端另外持有的 `Agent`、`Context` 與 `PreviousRefs` 底層資料（`Agent` 現在就是先複製再改）。
4. `PeerRecord` 之後加字串欄位（包含巢狀 struct、指標、slice）而沒有抹，測試要紅。加了測試不認得的種類（例如 map、interface），測試也要紅，不可默默略過。
5. `normalizeRemoteRows` 組完 `Address` 之後要再抹一次。兩段各自乾淨的字（`tmux:` 與 session 名）接起來可能剛好是自訂的 token。`handleSend` 組地址前那一次保留：名字含 token 的列抹完不合地址規則，會被丟掉而不是顯示出來。`fetchHostResult` 本來就在之後抹；`PeerRecords` 不組地址，抹一次就夠。
6. `fetchHostResult` 清單超過大小上限的失敗列，`HostID` 也要抹：沒記錄過 `HostID` 的條目用的是對端自報的值。

### 已知限制

抹除在比對之前，所以 token 若短到是 `_` 加 6 碼 ref 或 session id 的一部分，舊 ref 會比對不到，team 也會查不到那位成員的標題與 context。標準產生的 token 是 `pdxp_` 加 32 碼十六進位，不會發生；只有手動設定的短 token 會。`Ref`、`Name`、`SessionName` 一直都是這樣。

## 3. 範圍外

- 正式程式不改用反射：逐欄列舉配上反射測試就夠。
- `Envelope` 的其他欄位：`Error`、`Alias`、`DaemonVersion`、`UnknownRegistryFiles` 已抹，`HostID` 除了第 6 點那一處也已抹；`TeamCaps` 的字串只拿來比對，`Names.Familiar` 只留 2～16 個小寫字母的代碼。
- 本機自己的資料列不經過這裡。
