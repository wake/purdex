# internal/module/agent：已付過代價的坑

每條都出過事。改這裡之前先看；某條不再成立時，在同一張 PR 裡刪掉它。

1. **讀取失敗不是「沒有 agent」。** 讀不到就回錯誤或保留原狀，不可拿空結果廣播 clear 或蓋掉記憶體狀態。pane snapshot 逾時曾回空集合，把燈號全清掉。
   `25109b0b5`、`5b31d7dc9`；`pane_snapshot.go`、`emitSlotFrom`。測試 `TestBatchTimeout_NoPathBroadcastsAndRecoveryRestoresState`。
2. **`hook` frame 只能經 emit slot 送，內容用 slot 給的投影組。** 讀取、廣播、記 baseline 分開做時，舊的投影會晚於新的送出。鎖順序是 `emit.mu → m.mu → modMu`；slot 不可重入，持有後兩把鎖時不可呼叫 `emitSession`。
   `02345dbe1`、`db763183c`；`hookemitter.go`。測試 `TestEmitSlot_AllHookFramesGoThroughIt` 只擋繞過 slot，鎖順序沒有測試。
3. **subagent 的事件帶的是主 session 的 id，不可讓它動主對話的燈號或回合。** 改了要同時看 tmux 與 non-tmux 兩條路，曾只修一條又補一次。
   `16f1b31e8`、`afcd0db34`、`d6652b13b`、`9ca7c594e`；`handleEvent`、`nontmux.go`、`isSubagentToolUse`。測試 `TestHandler_SubagentPostToolUse_DoesNotMoveMainLight` 與 `TestHandleEvent_NonTmuxSubagentPostToolUse_DoesNotBroadcastRunning`。
4. **結束 frame 一定走條件式 claim；claim 成功後，讀取失敗也要照送 exit。** 曾經送兩次 exit、讓遲到的 SessionEnd 刪掉新 run 的 frame，也曾刪列後提早 return，exit 永遠沒送。
   `37a80b89a`、`5eb72e824`、`8c524ea1d`、`eafd7b55f`；`claimFrameEnd`、`afterFrameCleared`。測試 `TestExit_*`。
5. **只帶 detail 的事件不可落進一般的 `applyFrameEvent`。** 空的 status 會被當成 idle 並新建 frame，把已拆掉的復活。
   `248561401`；`handleEvent`。測試 `TestHandleEvent_CCPostToolUseFailureDetailOnly_DoesNotCreateFrameWhenMissing`。
6. **不可用「多久沒收到 hook」判定 agent 死掉。** 只看 PID 與 start time，讀不到就保留。一小時的 `idle_timeout` 曾把閒置但活著的燈號全清掉。
   `9d8e94291`（#788）；`sweepOnce`。測試 `TestSweep_PreservesAliveFrameRegardlessOfLastSeen`。
7. **事件的先後序號在 `handleEvent` 入口就取。** 不可在驗證之後取，也不可用時鐘。驗證要跑 `ps` 與 tmux，先到但驗得慢的事件曾蓋掉新事件。
   `9d15efb9c`、`8705b7b3e`；`identitySeq`。測試 `TestSessionIdentity_SlowVerificationDoesNotOvertakeANewerEvent`。
8. **查某個 pane 的 PID 用 `ActivePanePID`，不可用 `PanePID`。** 後者對 `%N` 會回整個 window 的第一個 pane，分割視窗的第二個 pane 因此拿不到 frame。
   `7f8c2e29b`（#638 已踩過一次）；`resolvePanePID`。測試 `TestResolvePanePID_UsesActivePanePID`。
