# 歷史視窗往後載入，接回最新（#4567 第二步）

從右側欄「我的發言／搜尋」跳到舊訊息後，畫面是一段歷史視窗（`detached`）。第一步（分支 `deck-detached-window`）讓送出訊息時回到最新，並在結尾放一列「後面還有較新的訊息｜跳到最新」。這一步讓讀者可以一路往下讀到最新。只改 `spa/`，daemon 不動。

## 行為

- 在歷史視窗捲到接近底部，自動載入後面 20 個回合，接在下面。正在看的內容不移動，也不會被帶到新的底部。
- 載入中，那一列的文字換成「載入中…」；「跳到最新」一直可按。
- 接到最新回合後，那一列消失，之後的新內容即時出現。讀者仍停在原處；捲到底才開始跟著新內容走。
- 載入失敗時留在原處，照往前載入的規則退避重試。
- 載入途中點了別的跳轉、按「跳到最新」或送出訊息：後來的動作贏，這一頁作廢。
- deck 與 chat 相同；切走分頁 30 秒內切回，已載入的內容與位置都在（和現在的保留時間一樣）。

## 怎麼拿後面的回合

daemon 只有 `before`＋`turns`。手上最後一個回合是 `L`，要後面 N 個就問 `before = L+1+N, turns = N`（N＝20）。超過總數沒關係，daemon 會從最新往前取，多拿的回合以索引去重。

daemon 有回應大小上限，超過時丟掉**較舊**的回合，所以回來的第一個回合可能大於 `L+1`，中間有洞。有洞就不套用，N 減半再問（20→10→5→2→1）；N＝1 時拿到的一定是 `L+1`，或是錯誤。沒有前進（回來的都是手上已有的，而且也沒到最新）當成失敗。

## 怎麼接回即時（#4310）

歷史視窗期間，即時變更只前進 `cursor`，不併進回合，所以手上的回合可能是舊的，不只最後一頁有落差。

- doc 加一個欄位 `windowCursor`：`applyAround` 記下那份快照的游標。之後往前、往後載入的頁都比它新，所以**從它續接，就能補齊視窗裡所有漏掉的變更**。
- 這一頁到達最新回合時，同一次更新裡：併入回合、`detached = false`、`cursor = windowCursor`。接著走既有的 `connect()`：關掉舊串流、讀 `after=cursor` 的增量、從新游標開串流。
- 每筆變更帶的是項目的完整狀態，重複套用沒有關係。舊串流的訊息由 `attempt` 擋掉，不會有較舊的狀態蓋回來。
- daemon 對每個項目都記著版本，同一個 epoch 內沒有保留期限（`convfeed/entry.go` 的 `changesSinceLocked`）。epoch 變了或增量太大時，daemon 會回一份最新視窗，等同「跳到最新」；這時閱讀位置會換掉，接受。
- 增量讀取失敗時，既有的重連迴圈會從同一個游標再試。
- 頁的 epoch（游標最後一個 `:` 之前）和 `windowCursor` 不同：索引可能已經對不上，不套用，改走 `rereadNewest`。

不用「游標相同就直接接上、不同就重讀最新視窗」：重讀會把前面載入的回合丟掉，讀者位置會跳。

## 先後（#4273）

- `loadAfter` 和 `loadBefore` 一樣是「頁」：用 `rt.nav`／`rt.page`，一次一個；跳轉與 `returnToLive` 會中止它；`generation` 變了就不套用，也不接回即時。
- 有別的 nav、`rt.returning` 未結束、`cursor` 是空的、不是 `detached`：直接不做，由畫面在狀態改變後再問。
- 接回即時的 `connect()` 要登記成 `rt.returning`，這段期間的跳轉等它結束才讀，不會被它蓋掉。
- 往後載入時若有人要往前載入，`pageWanted` 會被設起來；現在只有跳轉結束時會處理它，`loadAfter` 結束時也要處理。

## 改動

### T1　資料（`model.ts`、`useConversationStore.ts`）
- `model.ts`：`windowCursor`；`applyNewerPage(doc, snap, generation)` 回傳新 doc，有洞、世代不同、epoch 不同時回原 doc；替換視窗的快照把 `windowCursor` 清空。
- store：`loadAfter(hostId, sessionId)`；entry 加 `pagingNewer`。
- `rereadNewest` 的後半（登記 `returning`、等 `connect`）抽成一個小函式，兩邊共用。

### T2　畫面
- `useOlderTurns.ts` 裡「什麼時候問、失敗怎麼退避」抽成共用 hook `usePageRequest.ts`（靠近哪一端、邊緣回合是哪一個由呼叫端給）；`useOlderTurns` 行為不變，既有測試不改。
- 新 hook `useNewerTurns.ts`：用共用的問法（距底 120 px 內）；新頁落下時，在 `follow()` 之前呼叫 `scroll.release()`，讓在底部的讀者留在原處。只在「上一次畫面是 `detached`、世代相同、最後回合變大」時這樣做，即時內容照舊跟隨。
- `NewerBelowRow` 加 `loading`；文字用既有的 `deck.loading`，不加新鍵。
- `DeckView`、`ChatView`（經 `ChatPane` 傳入）接上。

## 測試

store（假 fetch、假 socket）：
- 接一頁：回合連續、去重、仍是 `detached`；`before`／`turns` 的值。
- 回應有洞 → 減半再問，不套用有洞的那份；N＝1 仍失敗就停。
- 到達最新：`after=` 帶的是跳轉當時的游標；視窗期間漏掉的變更（舊回合的項目、最後一個回合結束）補上；舊串流遲到的訊息不生效；之後的即時變更會併入。
- 頁讀取期間又有即時變更先到，不漏（#4310 的情境）。
- 途中跳轉、`returnToLive`、被快照取代：頁作廢，結果是後來那個；接回即時途中跳轉，跳轉的視窗最後留下。
- epoch 不同 → 重讀最新；增量回 `reset` 快照 → 最新視窗；增量失敗 → 重連後補齊。
- 往後載入期間要求往前載入，結束後會補問。

畫面（deck、chat 各一）：捲到底才問、一頁只問一次、失敗退避；新頁落下 `scrollTop` 不變、沒有呼叫捲到底；接回後那一列消失，讀者捲到底才跟隨；載入中的文字；真的 `TabContent` 切走再切回，回合與位置都在。

改壞至少：續接用 `cursor` 而不是 `windowCursor`、有洞仍套用、不登記 `returning`、拿掉 `release()`、世代不檢查、`pageWanted` 不處理。

## 大小與檢查

預估 550 行、14 檔，一張 PR。第一步合併後才從 main 開始實作。PR 層：`spa-full`（改到共用 hook）、`tsc-force`、`spa-lint`、`arch-guard`、`lint`。審查：R1、攻擊、critic。
