# 新訂閱者不得停在舊燈號（#4369）規格兼計畫

## 問題（已重現）

既有訂閱者收過 A。狀態變成 B，worker 還沒跑，新訂閱者連上，快照送 B。worker 跑之前狀態回到 A，A 等於基準（`lastEmittedLights`），worker 不送，新訂閱者停在 B，直到下一次變化或重新連線。兩種走法都確定性地重現（`snapshot_resend_test.go`）：

1. mod 事件讓狀態變成 B 再變回 A。worker 有跑這個 session，但因相等而略過。
2. mod 靜默，燈號退回 hook 的狀態（B），在同一個 tick 內又靠 heartbeat 恢復（A）。heartbeat 沒有改變狀態，session 不會被標成 dirty，worker 連看都不看。只取消相等略過救不了這一種。

## 設計

- 快照送達訂閱者、內容與既有基準不同時，`seedBaselineLocked` 做兩件事：
  - 在基準的 digest 設 `resend`。新算出的 digest 不會有這個旗標，所以下一次比對一定不相等，會送出目前的燈號。
  - 把該投影的 sid 標成 dirty（已經 dirty 就保留原因），保證 worker 下一輪會看它。沒有 sid 就不標。
- 基準的內容不變：它代表所有連線都看過的值，後來的連線不改寫。
- 「只補一次」不需要另外清除：任何一則送出的 frame（worker、hook、probe、sweep）都會由 `recordEmittedLights` 用新的 digest 蓋掉整筆基準，旗標跟著消失；clear 會刪掉整筆。改名時旗標跟著基準搬。
- 送不出去、投影讀取失敗時基準沒有被蓋掉，旗標留著，下次再補。
- 快照與基準相同、沒有基準、或沒送達訂閱者時，行為與現在相同。

## 影響

補送是廣播，既有訂閱者會再收到一次相同的燈號。SPA 的 `applyHookEvent` 只在狀態改變時標未讀，不會因此多一個未讀。

## 不處理

- 不為單一連線另做定向補送。
- 投影沒有 sid 時只設旗標，等下一次 emit 才補上。
- 不立刻踢醒 worker：等下一個 tick（5 秒內）或下一個 mod 事件。

## 計畫

1. 會紅的測試：上面兩種走法、只補一次、相同燈號不補、改名後仍補。
2. `modworker.go` 的 `lightsDigest` 加 `resend`；`modemit.go` 的 `seedBaselineLocked` 設旗標並標 dirty。
3. PR 層檢查：go-changed、go-race（多了一處 `m.mu → modMu`，符合既有鎖順序）、lint、arch-guard。
