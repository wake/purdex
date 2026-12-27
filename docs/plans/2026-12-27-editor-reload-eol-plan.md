# #4173 重新載入後 Monaco model 的 EOL 與內容不一致：計畫

issue：#4173（內文就是規格）。只修這個 bug，不重構載入流程。

## 原因

`reloadBuffer` 沿用 `modelId`，所以 Monaco 沿用同一個 model。`@monaco-editor/react` 用 `executeEdits` 整份取代內容，不會重新判斷 EOL；只有 `TextModel.setValue` 會。store 端的 `eol` 會在 reload 時重新判斷，所以狀態列是對的，錯的是 model。

## 做法（只改 `spa/src/components/editor/MonacoWrapper.tsx`）

加一個 layout effect，依賴 `[content, path, mixedEol]`：
- 條件：buffer 不是混合行尾（`!mixedEol`）、`content` 至少有一個換行、model 存在，而且 `model.getEOL()` 跟 content 的 EOL 不同（含 `\r\n` 就是 CRLF，否則 LF）。
- 符合時呼叫 `model.setValue(content)`。
- 它是 layout effect，會在 wrapper 那個 passive 的 value effect 之前跑。setValue 之後 `getValue() === value`，wrapper 就不會再整份 `executeEdits`。
- 平常輸入不會觸發：沒有混合行尾時，content 就是 Monaco 自己交出來的文字，EOL 一定跟 model 一樣。
- setValue 會清掉 undo 歷史。觸發條件是「從外面放進來的內容，行尾種類跟 model 不同」，不只 reload：草稿還原（`useEditorPaneLoadState.ts:87`、`:173`）帶進不同行尾的內容時也會觸發。那些路徑現在一樣有這個不一致的 bug，一起修正是對的，代價也一樣，只有 undo 被清掉。（codex plan review 1）
- setValue 會觸發 onChange，交出來的文字跟 content 一樣，`updateContent` 比對 savedContent 之後不會變成 dirty。
- 混合行尾的檔走 #4167 的 `modelValue`／`restoreLineEndings`，這裡跳過，行為不變。

## 測試（TDD，先紅後綠；依 codex plan review task-my5lw3b7-z1mv0u 2–5 改寫）

1. **mock 照 `@monaco-editor/react` 的行為做**（`MonacoWrapper.test.tsx`，codex 2、3）：
   - 假 model 的 `setValue` 依新文字重新判斷 EOL，並且同步通知 content listener。
   - 假 model 的 `executeEdits`（整份取代）把文字轉成 model 現有的 EOL、不重新判斷，跟真的 `applyEdits` 一樣。
   - 假 Editor 照套件的寫法：mount 時訂閱 model 的變更，回呼 `onChange(model.getValue())`；自己 `executeEdits` 的期間用旗標擋掉。另有一個 **passive** `useEffect([value])`，在 `value !== model.getValue()` 時整份 `executeEdits`。
   - 斷言，CRLF→LF 和 LF→CRLF 兩個方向都要：
     - rerender 換了行尾的 content 之後，model 的 EOL 和 `getValue()` 都等於新 content；
     - passive 的 value effect 沒有再 `executeEdits`；
     - `onChange` 只被叫一次，收到的文字等於新 content。
   - 不該觸發的情況：EOL 相同（undo 保留）、混合行尾、沒有換行時，都不叫 `setValue`。
2. **整合**（新檔 `MonacoWrapper.reload-eol.test.tsx`，codex 4、5）：
   - 一個小 harness 從真的 `useEditorStore` 讀 buffer，把 `content`、`mixedEol` 交給 MonacoWrapper，`onChange` 接 `updateContent`；mock 用第 1 條那一套。
   - 流程：用 CRLF 開檔 → `reloadBuffer` 成 LF → rerender。
   - 斷言：
     - store 的 `eol === 'lf'`、`isDirty === false`；
     - 這時要存檔的 content（store 的 content）跟磁碟位元組相同；
     - 在 model 上模擬一次輸入（`applyEdits` 插入一個字，經 listener 交給 onChange），store 的 content 不出現 `\r\n`，`isDirty === true`；
     - LF→CRLF 反方向也測，輸入之後不出現孤立的 `\n`。
   - 先紅：還沒修的時候，輸入之後的 content 會帶著舊的 EOL。
3. **既有的混合行尾測試**（#4026／#4074／#4167）前後都過。
4. **真的 Monaco**（隱藏視窗，不進 repo；結果寫在 PR 說明）：
   - 掛真的 MonacoWrapper 和 store，`reloadBuffer` 換行尾；
   - 用 `editor.trigger('keyboard','type',{text:'x'})` 輸入一個字；
   - 核對 model 的 EOL、store 的 content、`isDirty`。
