# internal/module/team：已付過代價的坑

每條都出過事。改這裡之前先看；某條不再成立時，在同一張 PR 裡刪掉它。

1. **session 死了沒，只有 `PresenceGone` 才能動手；`Unknown` 留到下一輪。** registry 讀不到曾被當成已死，誤關請求、解掉 hook 鎖、誤標 member。
   `6bd897c0f`、`b6340c763`、`51e096030`（#1857）；`sessionGone`。測試 `TestPresence_*`。
2. **交易裡要先讀再寫時，先拿寫鎖：用 `immediateTx`，或讓第一句就是寫入。** `db.Begin()` 是 deferred，中途別人 commit 就會 `SQLITE_BUSY_SNAPSHOT`，`busy_timeout` 救不了；檢查與寫入之間也會被插隊。
   `17f59d33f`、`e7f090eaa`、`797210c7b`；`task_store.go`、`MarkRemoteMemberGone`。沒有通用的守門測試。
3. **relay 的核准列和它的 op 要一起動。** op 還在 `awaiting_approval` 時，只有 `cancelled` 回報可以先關核准列，`failed` 不行；member 的 op 兩種都拒絕。核准已生效、op 還沒跟上時，`failed` 仍要成立。
   `ee01e0f12`、`1473fd81e`、`4aa94d8bc`；`handleRelayReport`、`closeRelayCard`。測試 `TestRelayReport_FailedOnAnAwaitingOpTouchesNothing` 與 `TestRelayReport_FailedOverAnApproveNotYetAppliedEndsTheOp`。
4. **kill 先把列改成 `killing` 再送訊號；`killing` 仍佔席位，新增 member 只經過 `insertMemberRowIn`。** 進行中的 session 曾能被 release、relay，或再收成第二個 member。
   `53b0cdab3`、`ca2e18270`、`2985dc3cf`（#2152）；`killAdopted`。測試 `TestKillClaim_*`、`TestOneMemberIndex_ItCoversActiveAndKilling`。
5. **「讀 DB 後改 hook flag 檔」與「讀 unattended 開關後建立請求」整段持有 `createMu`，但不可帶著它呼叫遠端主機。** 用舊讀值刪 flag，會刪掉同時新開那筆的 flag。
   `85a9a0c2d`、`35d767b9b`；`refreshAskFlag`、`handleCreateAdopt`。測試 `TestObserve_CloseRefreshDoesNotRemoveAConcurrentOpensFlag`。
6. **跨主機收到不認得的 kind，回 `unsupported_kind` 但不要存；其他拒絕要存。** 存了的話，升級後重送會拿到舊的拒絕，那筆事實永久遺失。
   `39b5318b0`、`3d4fa35c4`；`facts_handler.go`、`commands_handler.go`。測試 `TestFacts_AnUnsupportedKindIsNotStoredSoAResendAfterTheUpgradeCompletes`。
7. **跨主機命令在套用前與送 kill 訊號前，要重讀 peer 綁定與 `AllowTeam`。** 解析目標要花時間，期間同意可能已收回，或 alias 已指向另一台主機。中途才給的同意不算數。
   `913092877`、`621be0c64`、`0d297e858`；`handleTeamCommand`。測試 `TestCommands_ConsentAndBindingAreReadAgainBeforeTheApply`。
8. **sweeper 關逾期請求用 `CloseIfExpired`，過期條件寫在同一句 UPDATE。** 讀完判斷再關的話，中間剛續租的請求也會被關掉。
   `f925ff29e`；`closeExpired`。測試 `TestTick_RenewBetweenReadAndCloseKeepsTheRequestOpen`。
