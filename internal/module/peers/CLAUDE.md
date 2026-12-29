# internal/module/peers：已付過代價的坑

每條都出過事。改這裡之前先看；某條不再成立時，在同一張 PR 裡刪掉它。

1. **盤點不完整或讀不到時回 503 `not_ready`，不可回定論**（`target_gone`、`origin_unknown`、`replier_unknown`）。對方收到定論就回收了其實還活著的 helper。
   `e2b171d24`（#1006）；`deliverToLocalTarget`、`handleSend`。測試 `TestDeliver_UnknownRegistryFileIsNotReady`。
2. **不可逆或使用者看得到的動作只認 `PresenceGone`。** 讀取失敗、目錄不見、檔案解不開都是 `Unknown`；快照裡的 Gone 要再讀一次確認。lead 的檔一時讀不到，曾讓整個 team 被結束。
   `9e73ef9c0`、`3e1911897`、`6bd897c0f`、`06497fe21`；`origin_resolver.go`。測試 `TestPresenceSnapshot_EachGoneIsConfirmedFromItsOwnRead`。
3. **`/deliver` 送出後才逾時，回 `delivery_uncertain`，不可回失敗。** 各層逾時只從 `internal/peers/wire.go` 的推導鏈改，不可單獨寫死一層；外層曾比內層先逾時，已送達的訊息被當成失敗。
   `06661b1b2`、`56aac4523`、`16c7e1bfe`（#1009）；`postDeliver`。測試 `TestBudgetChain_*`。
4. **對端回傳的字串，先抹掉我們給它的 outbound token，再截長度，才能進回應、audit 或 log。** `redactRecord` 是逐欄列舉，`PeerRecord` 加字串欄位時要一起加。新增取得對端資料列的路徑時也要呼叫它，而且在 `normalizeRemoteRows` 組完地址之後；漏了整條路徑沒有測試會紅。
   `c7ddf675b`、`6b8d110b9`、`26400e6ec`、`0e9493e71`（#1152）；`boundRemote`。測試 `TestRedactRecord_EveryStringField`、`TestSend_PeerEchoesOurTokenIsRedacted`。
5. **host 條目在鎖外驗證之後，寫入時要在 `UpdateConfig` 內重查同一筆。** 不可沿用鎖前的 index 或快照；同名條目曾在途中被刪掉重建，舊的 token 與 team 同意落到新條目上。
   `3e30c8497`、`d5d705e56`、`d81987605`、`d0c848eb8`、`cfc4a2cb5`；`handleAddHost`、`handlePutHost`。測試 `TestHandlePutHost_ConcurrentRecreateSameURL_409NothingRecreated`。
6. **挑名字時，占用中與可用的名單要在同一次 `poolGen.RLock` 內讀。** 分兩次讀曾讓已占用的名字看起來是空的。已持鎖就用 `inputForLocked`，不可再 RLock：有 writer 在等會死鎖。
   `07691d26b`、`710c64f9b`、`3df29b70a`；`namepool_rules.go`、`RenameForLead`。測試 `TestPoolGeneration_TheHeldNamesAreReadUnderTheGenerationLock`，死鎖那半沒有測試。
7. **舊 alias：盤點不完整就不可讓它過期；已知 alias 找不到活的 session 時，不可退到 tmux 名稱比對。** ref 只有 6 碼，兩個 session 可能共用，要連 session id 一起比。
   `184477b9d`、`271a76536`、`da68fc020`、`f94c5afca`；`alias_retention.go`、`internal/peers/address.go`。測試 `TestRetainAliases_AnInventoryThatCannotVouchDeletesNothing`。
8. **host token 的比對與記錄在同一次 `CfgMu.RLock` 內完成。** 鎖順序是 `CfgMu → rotMu`，`noteInboundFP` 裡不可再拿 `CfgMu`。舊 token 的請求剛通過驗證，輪替就把它丟掉，對端曾因此被鎖在外面。
   `f5f3a1c6e`；`HostMatcher`、`rotation.go`。測試 `TestRotateCommit_RequestMatchedOnOldTokenBeforeHandler_Is409`。
