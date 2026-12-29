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
- 被擋下的事件：記一行 log（frame、pane、事件名、序號）；不動記憶體狀態、probe 寬限、activity watch；自己的狀態、detail、事件名不廣播、不進通知。只在目前燈號與線上最後一次不同時補送現況（`emitSessionState`）。
- 仍保留的兩件事：回合結束事件（遲到的 Stop 仍結束了它那一回合，丟掉會遺失回覆文字）；回合結論（`noteHookTurn` 自帶序號，OpenCode 的 abort 可能比 Stop 晚到）。
- subagent 等待紀錄（`subWaits`）帶序號，較舊的 hook 不得清掉或蓋掉較新的紀錄。

## 會更新 `last_seen_at` 的路徑

| 路徑 | 改 status | 寫 `status_seq` | 之後的 hook 會被誤擋嗎 |
|---|---|---|---|
| 一般 hook `UpdateHookPath`，帶狀態 | 是 | 是 | 否：只擋序號較小的 |
| 一般 hook，不帶狀態 | 否 | 否 | 否 |
| 新建 frame `Upsert` | 是 | 是 | 否 |
| SessionStart `UpsertIfUnchanged` | 是 | 是 | 否：只擋更早到的 |
| Esc 中斷 `idleInterruptedFrame` | 是 | 是 | 否：只擋更早到的 |
| probe `UpdateStatusAndLastSeen`（兩處） | 是 | 否 | 否：hook 照樣寫入，與現在相同 |
| proxy、subagent、delegating 增減（七處 `UpsertIfUnchanged`） | 否（寫回同一次讀到的值，受 CAS 保護） | 否 | 否 |

sweep 只刪除或重掛 frame，不改 status。mod 的燈號疊在投影上，不寫這張表。

## 不處理

- hook 送達 daemon 時順序就已顛倒：序號看不出來。
- SessionStart、Esc 中斷自己遲到時仍以 `last_seen_at` 判斷；兩個 hook 同時搶著新建同一個 frame。都是既有行為，不在本 issue。
- tmux 以外的 session 沒有 frame，也就沒有這道檢查。

## 退版

舊版對 `agent_frames` 的讀寫都列出欄位，多一欄不影響；退版期間新建的列 `status_seq` 為 0，再升級時照兩欄最大值接續。
