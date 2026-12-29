# 新訂閱者不得停在舊燈號（#4369）規格兼計畫

## 問題（已重現）

既有訂閱者收過 A。狀態變成 B，worker 還沒跑，新訂閱者連上，快照送 B。worker 跑之前狀態回到 A，A 等於基準（`lastEmittedLights`），worker 不送，新訂閱者停在 B，直到下一次變化或重新連線。兩種走法都確定性地重現（`snapshot_resend_test.go`）：

1. mod 事件讓狀態變成 B 再變回 A。worker 有跑這個 session，但因相等而略過。
2. mod 靜默，燈號退回 hook 的狀態（B），在同一個 tick 內又靠 heartbeat 恢復（A）。heartbeat 沒有改變狀態，session 不會被標成 dirty，worker 連看都不看。只取消相等略過救不了這一種。

## 設計

- 快照送達訂閱者、內容與既有基準不同時，`seedBaselineLocked` 在基準的 digest 設 `resendBy`（補送期限，10 分鐘後）。新算出的 digest 不會有這個標記，所以比對一定不相等。
- `agent.snapshot`（v2）會取代訂閱者手上的全部狀態，所以送達後，既有基準裡沒被列出的 session 也要標記（`syncWholeSnapshot`）。例如祖先行程暫時讀不到，frame 會無錯誤地被濾掉，恢復後 digest 相同，沒有標記就不會送。
- worker 每一輪開頭先跑 `resendOwedLights`：對每個有標記的 session 送出目前的燈號。不經過 dirty 的 sid，因為 heartbeat 恢復不會標 dirty，frame 也可能沒有 sid，或是 sid 沒有對應的 root。
- 基準的內容不變：它代表所有連線都看過的值，後來的連線不改寫。
- 「只補一次」不需要另外清除：任何一則送出的 frame（worker、hook、probe、sweep）都會由 `recordEmittedLights` 用新的 digest 蓋掉整筆基準，標記跟著消失；clear 會刪掉整筆。改名時標記跟著基準搬。
- 送不出去、session code 解析不到、投影讀取失敗時，基準沒有被蓋掉，標記留著，下一輪再試。單一 session 失敗不影響後面的 session。
- 有標記時，先在 emit slot 外強制列一次 pane。列不出來（逾時或整批失敗）這一輪就停；列表裡沒有候選 pane 的 session 不進 slot。
- 上限：過了期限、這一輪再試仍送不出去，就刪掉整筆基準，記一行只有數量的 log。session 已消失時靠這個收尾。期限只在首次標記時設定，之後的快照不延長。tmux 讀不到的輪次、投影讀取失敗的 session 都不判到期，恢復後先試送再判斷。
- 快照與基準相同、沒有基準、或沒送達訂閱者時，行為與現在相同。

## 影響

補送是廣播，既有訂閱者會再收到一次相同的燈號。SPA 的 `applyHookEvent` 只在狀態改變時標未讀；桌面與手機通知只認得具名的 hook 事件，`mod` 事件沒有通知內容。既有訂閱者不會因補送多出未讀或通知。

## 不處理

- 不為單一連線另做定向補送。
- 剛連上、快照拿到的燈號與補送不同的那個客戶端，補送是真的狀態改變：快照給 running、補送是 idle（或 waiting、error）時，它會標未讀，即使使用者先前在別處看過。這和一般的 running → idle 相同，不另做「只同步」的 frame。
- worker 的 frame 可能讓處理中的 hook Stop 時間戳變舊而不通知，是既有問題，見 #4389。
- 不立刻踢醒 worker：等下一個 tick（5 秒內）或下一個 mod 事件。
- slot 內仍可能讀 tmux：共用列表在補送途中過期或 layout 改變時會重列，pane 屬於多個 session 時會逐一查名，兩者都有 2 秒上限。這和每一則 hook 廣播相同，不為補送另開讀取路徑。
- 舊版（legacy）快照漏列的 session 不標記：它本來就容許不完整。
- 改名剛好落在快照讀投影與記基準之間：基準會記在舊名下，新名沒有標記。改名與 emit slot 不同步是既有行為。改名落在補送途中時，最多多送一則相同的燈號。
- 舊版（legacy）訂閱者的佇列滿了會靜默丟 frame，補送也可能被丟；所有廣播都是如此。
- minimal probe 會刪掉整筆基準，標記也跟著消失：它送出的狀態所有連線都收得到；它沒送成時，要等下一次 dirty 才會補。

## 計畫

1. 會紅的測試：兩種走法、只補一次、改名後仍補、解析不到 code 時留到下一輪、沒有 sid、v2 訂閱者。對照：相同燈號不補、快照沒送達不補。
2. `modworker.go`：`lightsDigest` 加 `resend`，`runModRound` 開頭呼叫 `resendOwedLights`。`modemit.go`：設標記與補送。
3. PR 層檢查：go-changed、go-race、lint、arch-guard。鎖順序不變（`emit.mu → m.mu`），補送的列 pane 在所有鎖之外。
4. 審查後補的測試：單一 session 讀取失敗不擋後面的、超過期限就放棄、tmux 卡住時不佔 slot、v2 快照漏列後補送。
