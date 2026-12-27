# #4091 同一個 workspace 拆出／併回時被送兩次（計畫）

## 原因（`spa/src/hooks/useWorkspaceWindowActions.ts`）

1. **沒有未存內容**的那條路，是先 `await send(payload)`，成功後才 `removeWorkspaceFromStore`。這段期間沒有任何進行中的標記，IPC 回來之前再觸發一次，就會拿到同一份 payload 再送一次。
2. 另外，`prepareWorkspacePayload` 讀的是 hook 閉包裡的 `workspaces`／`tabs`，也就是 render 當下的值。即使是有未存內容、會先移除的那條路，在重新 render 之前的第二次呼叫，仍然讀得到舊的 workspace。

## 修法

- 模組層加一個 `const moving = new Set<string>()`：`moveWorkspace` 一進來，`wsId` 已經在裡面就直接 return；否則先加進去，在 `finally` 裡移除。兩條路都適用。放在模組層而不是 `useRef`：hook 若有兩個實例，也共用同一份。
- `prepareWorkspacePayload` 改讀 `useWorkspaceStore.getState()`／`useTabStore.getState()`，不再依賴閉包。依賴陣列跟著清掉。
- 不改成「一律先移除再送」：沒有未存內容的那條路，現在的行為是 IPC 失敗時什麼都不動，維持不變。

## 測試（先紅，`useWorkspaceWindowActions.test.ts`）

1. 沒有未存內容：`send` 還沒 resolve 時連呼叫兩次 `handleWsTearOff(ws)`，`tearOffWorkspace` 只被呼叫一次；resolve 之後，workspace 已經移除。
2. 同上，改用 `handleWsMergeTo`，跟 tear-off 交錯呼叫：只送一次。
3. 有未存內容的那條路，同一個 tick 裡連呼叫兩次：只送一次，草稿只交出一次。
4. 第一次失敗之後（IPC reject），可以再送一次：`finally` 有把進行中的標記清掉。
5. 不同的兩個 workspace 同時移動：各送一次，互不影響。

每條新測試各做一次突變：拿掉 `moving` 的判斷；不在 `finally` 清除；`prepare` 改回讀閉包。

## codex plan 審閱（task-my5xcoim-97h7j6）之後的補充

- **外層 try/finally**（codex 3）：`moving.add(wsId)` 之後的所有程式都包在同一個外層 `try/finally` 裡，包括 `prepareWorkspacePayload`、`dirtyKeysLostBy`、`handOverEditorDrafts` 與兩條傳送路徑，同步拋錯時也會清掉標記。hook 卸載不清標記：卸載前送出的那次還沒結束，就仍然擋住別的實例重送。
- **測試補充**：
  6. 讀最新資料，不讀閉包（codex 5）：拿第一次 render 的 handler，之後直接改 store（把 workspace 移掉，或改它的 tabs），再呼叫那個舊 handler。workspace 已經不在時不送；tabs 改過時，送出的 payload 是新的內容。這條要在沒有 `moving` 介入的情況下驗證，也就是只呼叫一次。
  7. 兩個同時掛載的 hook 實例，對同一個 workspace 各呼叫一次：只送一次（codex 6）。
  8. 第一個 hook 在 IPC 還沒回來時卸載，重新掛載新的實例再呼叫：不重送；IPC 回來之後才能再送（codex 6）。
  9. 有未存內容那條路的 IPC reject（或交出草稿失敗）之後重試：會再送一次，證明外層 `finally` 涵蓋草稿的例外路徑（codex 6）。
- 突變：(a) 拿掉 `moving` 的判斷，測試 1、2、3、7、8 會紅；(b) 不在 `finally` 清除，測試 4、9 會紅；(c) `prepare` 改回讀閉包，測試 6 會紅。
