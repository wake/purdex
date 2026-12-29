# 遲到的 hook 不得寫回舊狀態（#4359）規格兼計畫

## 問題（已重現）

同一個 frame 的兩個 hook 同時在處理時，先到的可能後寫入，把 `idle` 蓋回 `running`。兩種交錯都確定性地重現（`late_hook_test.go`）：

1. 舊事件取得 `broadcastTs` 之後、寫入之前被超車。
2. 舊事件卡在驗證（`ps`、tmux）。`broadcastTs` 在驗證後才取，所以舊事件的時間反而比較新。

不採用 issue 提的 `last_seen_at <= ?`：擋不住第 2 種；proxy、subagent、probe 也會推進 `last_seen_at`，會誤擋正常的 hook。

## 設計

- 新欄位 `agent_frames.status_seq`：設定目前狀態的 hook 的到達序號（既有的 `identitySeq`，`handleEvent` 入口取得）。只加欄位，預設 0。
- `UpdateHookPath` 帶狀態時只在 `status_seq <= 本事件序號` 才寫；沒寫到時分辨 `sql.ErrNoRows`（frame 不在）與 `ErrHookOutOfOrder`（過時）。
- 不帶狀態的 hook 保留資料列目前的狀態，不受限，也不寫 `status_seq`。
- 新建 frame、SessionStart、Esc 中斷寫入時以 `MAX` 記下序號，讓更早的一般 hook 蓋不過它們。
- 開機時計數器從 `identity_seq` 與 `status_seq` 兩欄的最大值接續。
- **分界：發生過的事（回合結束、回合結論）照送；現況（狀態、燈號、未讀、通知）只收到達序號最新的。**
  - 照送：遲到的 Stop 仍結束了它那一回合，丟掉會遺失回覆文字；OpenCode 的 abort 可能比 Stop 晚到，結論由 `noteHookTurn` 依自帶的序號記錄。
  - 不收：記憶體狀態、背景工作符號、hook edge、probe 寬限、activity watch 都不動，事件的狀態、detail、事件名不廣播、不進通知，只記一行 log（frame、pane、事件名、序號）。
  - 結論若改變了燈號，補送一次目前的現況（`emitCodeState`，session 代碼照一般 hook 用 tmux session id 解析；與名稱指向不同 session 時不送）；燈號與線上最後一次相同就不送。
- subagent 等待紀錄（`subWaits`）記下登記它的 hook 的序號；`dropWait` 的刪除比對序號，遲到的 hook 不刪比它晚到的那筆。主對話自己進入等待時，`noteWaiting` 的刪除不比對（#4381 第 6 項）。`dropWait` 少了這個比對，紀錄被刪、狀態又被擋下，核准之後等待燈號就沒有人解除。登記、解除與先後順序都與修正前相同。
- `last_seen_at` 仍直接寫入、不取 `MAX`：其他寫入者靠它改變來發現衝突，不動它會讓它們用舊狀態蓋回來。

## 會更新 `last_seen_at` 的路徑

| 路徑 | 改 status | 寫 `status_seq` | 之後的 hook 會被誤擋嗎 |
|---|---|---|---|
| 一般 hook `UpdateHookPath`，帶狀態 | 是 | 是 | 否：只擋序號較小的 |
| 一般 hook，不帶狀態 | 否 | 否 | 否 |
| 新建 frame `Upsert` | 是 | 是 | 否 |
| SessionStart `UpsertIfUnchanged` | 是 | 是 | 否：只擋更早到的 |
| Esc 中斷 `idleInterruptedFrame` | 是 | 是 | 否：只擋更早到的 |
| probe `UpdateStatusAndLastSeen`（兩處） | 是 | 否 | 否：hook 照樣寫入，與現在相同 |
| proxy、subagent、delegating 增減，含 sweep 把 proxy 掛到祖先（七處 `UpsertIfUnchanged`） | 否（寫回同一次讀到的值，受 CAS 保護） | 否 | 否 |

probe 不是 hook，沒有到達序號；它不寫 `status_seq`、讓之後的 hook 一律寫得進去是刻意的。
sweep 不改 status。`UpdateHookPathAndResetSubagents` 只剩測試在呼叫。mod 的燈號疊在投影上，不寫這張表。

## 回合結束事件的消費者

| 消費者 | 做什麼 | 被擋下的 Stop 送達時 |
|---|---|---|
| team `onTurnEnd` | 把回覆第一句寫成成員的「最後一回合」 | 與修正前相同；依 `(at, seq)` 只收較新的，不判斷閒置 |
| dialogue `OnTurnEnd` | 記下該回合的對話，排摘要與 recap | 與修正前相同；依文字對應回合，不判斷閒置 |

接力、壓縮、閒置通知與 team 的閒置提醒都不訂閱這個事件。

## 不處理

- hook 送達 daemon 時順序就已顛倒：序號看不出來。序號在請求內容解碼後才取，解碼前的顛倒也算在內。
- SessionStart、Esc 中斷自己遲到時仍以 `last_seen_at` 判斷；兩個 hook 同時搶著新建同一個 frame；SessionEnd 遲到時仍會刪掉 frame；寫入成功後、廣播前被超車時，記憶體狀態短暫是舊值（廣播時會重新同步）。都是既有行為，另開 issue 追蹤。
- 等待紀錄的其他順序問題：紀錄在記憶體、狀態在 frame，分兩次寫，靠補條件補不齊。根治要把等待的擁有者與 prior 跟狀態同一次寫入，另開一張。已知的六項記在 #4381，含補送的瞬間 session 改名、舊名被接手。
- tmux 以外的 session 沒有 frame，也就沒有這道檢查；只有等待紀錄的刪除同樣依序號。

## 退版

舊版對 `agent_frames` 的讀寫都列出欄位，多一欄不影響；退版期間新建的列 `status_seq` 為 0，再升級時照兩欄最大值接續。
