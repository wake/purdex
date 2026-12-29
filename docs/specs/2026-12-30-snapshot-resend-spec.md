# 新訂閱者不得停在舊燈號（#4369）規格兼計畫

## 問題（已重現）

既有訂閱者收過 A。狀態變成 B，worker 還沒跑，新訂閱者連上，快照送 B。worker 跑之前狀態回到 A，A 等於基準（`lastEmittedLights`），worker 不送，新訂閱者停在 B，直到下一次變化或重新連線。兩種走法都確定性地重現（`snapshot_resend_test.go`）：

1. mod 事件讓狀態變成 B 再變回 A。worker 有跑這個 session，但因相等而略過。
2. mod 靜默，燈號退回 hook 的狀態（B），在同一個 tick 內又靠 heartbeat 恢復（A）。heartbeat 沒有改變狀態，session 不會被標成 dirty，worker 連看都不看。只取消相等略過救不了這一種。

## 設計

- 快照送達訂閱者、內容與既有基準不同時，`seedBaselineLocked` 在基準的 digest 設 `resend`。新算出的 digest 不會有這個旗標，所以比對一定不相等。
- worker 每一輪開頭先跑 `resendOwedLights`：對每個有旗標的 session 送出目前的燈號。不經過 dirty 的 sid，因為 heartbeat 恢復不會標 dirty，frame 也可能沒有 sid，或是 sid 沒有對應的 root。
- 基準的內容不變：它代表所有連線都看過的值，後來的連線不改寫。
- 「只補一次」不需要另外清除：任何一則送出的 frame（worker、hook、probe、sweep）都會由 `recordEmittedLights` 用新的 digest 蓋掉整筆基準，旗標跟著消失；clear 會刪掉整筆。改名時旗標跟著基準搬。
- 送不出去、session code 解析不到、投影讀取失敗時，基準沒有被蓋掉，旗標留著，下一輪再試。投影讀取失敗時這一輪就停，不讓每個 session 各等一次逾時。
- 快照與基準相同、沒有基準、或沒送達訂閱者時，行為與現在相同。

## 影響

補送是廣播，既有訂閱者會再收到一次相同的燈號。SPA 的 `applyHookEvent` 只在狀態改變時標未讀；桌面與手機通知只認得具名的 hook 事件，`mod` 事件沒有通知內容。兩者都不會因補送多出一則。

## 不處理

- 不為單一連線另做定向補送。
- 不立刻踢醒 worker：等下一個 tick（5 秒內）或下一個 mod 事件。
- 改名剛好落在快照讀投影與記基準之間：基準會記在舊名下，新名沒有旗標。改名與 emit slot 不同步是既有行為。改名落在補送途中時，最多多送一則相同的燈號。
- 舊版（legacy）訂閱者的佇列滿了會靜默丟 frame，補送也可能被丟；所有廣播都是如此。
- minimal probe 會刪掉整筆基準，旗標也跟著消失：它送出的狀態所有連線都收得到；它沒送成時，要等下一次 dirty 才會補。

## 計畫

1. 會紅的測試：兩種走法、只補一次、改名後仍補、解析不到 code 時留到下一輪、沒有 sid、v2 訂閱者。對照：相同燈號不補、快照沒送達不補。
2. `modworker.go`：`lightsDigest` 加 `resend`，`runModRound` 開頭呼叫 `resendOwedLights`。`modemit.go`：設旗標與補送。
3. PR 層檢查：go-changed、go-race、lint、arch-guard。鎖順序不變（`emit.mu → m.mu`），補送時不持有任何鎖。
