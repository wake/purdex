# #4111 deck 上傳落在草稿尾端時補分隔字元（計畫）

## 規則（lead 定案，引用使用者原話「應該要是移動在插入圖片標記的後方一個空白處」）

落地的文字後面一定有分隔字元：圖片標記後面是一個空白，路徑後面是換行。後面已經有分隔字元就不重複補。游標停在分隔字元後面。落在文字中間的行為不變。

## 改法

`spa/src/lib/conversations/insertion-anchor.ts` 的 `insertAt`：`post` 拿掉 `after !== ''` 這個條件，`end` 不動。
- `after === ''` 時 `!/^\s/.test('')` 為真，所以會補上 `sep`，`end = at + put.length`，也就是分隔字元後面。
- `after` 開頭已經是分隔字元時，跟現在一樣不補，`end` 跨過原本就在的那一個。

這條規則只有一個入口：`landAnchor` 是唯一的呼叫者（`attachment-upload.ts:86`），沒有 caret 的上傳也走 `insertAt(draft, draft.length…)`。`image-placeholder.ts` 的 `insertPlaceholderText` 已經沒有產品程式在用，只剩它自己的測試，不動。

## 既有測試

試改那一行後跑 spa-related（j_01MAVF6G750QY2QBG5XD8TTHFS），7 個檔共 30 條變紅：

| 檔 | 紅的條數 |
|---|---|
| SessionInput.attach.test.tsx | 12 |
| SessionInput.placeholder.test.tsx | 7 |
| attachment-upload.caret.test.ts | 5 |
| SessionInput.attach.tab-switch.test.tsx | 3 |
| SessionInput.caret.test.tsx | 1 |
| SessionInput.restart.test.tsx | 1 |
| WorkerDeckPane.restart.test.tsx | 1 |

逐條看：凡是斷言「草稿剛好等於 `…[Image #1]`」或「`…\n/up/…/doc.pdf`」、而且標記落在尾端的，都改成新規則（尾端多一個 `' '` 或 `'\n'`，游標在它後面）。斷言本身就是在講「尾端沒有分隔字元」、或是在測別的事卻剛好釘到尾端的，在 PR 說明逐條列出改了什麼、為什麼。如果有哪一條看起來是刻意要「尾端沒有分隔字元」，就停下來回報。

## 新測試（每條對應 brief 第 3 點）

1. **insertAt 單元測試**：尾端的 inline 補空白、尾端的 line 補換行，`end` 都在分隔字元後面；草稿是空的時候也一樣（`[Image #1] `）；後面已經有空白或換行就不重複補；落在文字中間的結果跟現在相同。
2. **送出的文字**：只上傳一張圖就送出，`planSend(expandPlaceholders(draft, shown)).text` 跟改之前一樣，沒有尾端的空白或換行；路徑也一樣。現有的 `normalizePrompt` 會去掉每行尾端的空白和最後的空行，只需寫測試釘住，不改送出那一層。
3. **連續上傳**：圖片接圖片得到 `[Image #1] [Image #2] `；路徑接路徑是每個路徑各一行、最後一個換行；圖片接路徑各寫一條。都不會出現兩個連續的分隔字元。
4. **佇列保留的草稿、Up 取回、Esc 清空**：草稿帶著尾端分隔字元走過這三條路徑，結果符合預期。Esc 清空後是空字串；佇列裡的文字以送出時的文字為準。
5. **807 的草稿保留**：App 重開還原後，草稿含尾端分隔字元，游標位置照現有的還原規則。
6. **Backspace 整塊刪除標記**：維持現在的行為。現在 `removePlaceholderText` 刪 token 時會連後面那個空白一起刪，所以不會留下孤兒空白；寫一條測試釘住。路徑不是 placeholder，沒有整塊刪除。

新增的測試各做一次突變：把 `insertAt` 改回原本的條件，或改壞對應的那一處，確認會紅；一次一條，前後 `git status --short` 都是空的。

## 不做

- iOS：原始碼不在 mlab 上（`purdex-ios` 只有 docs），從這裡看不出有沒有同樣的現象，PR 說明註明。
- `insertPlaceholderText` 這段死碼的清理不在這張。

## codex plan 審閱（task-my5ondlx-ilf5rn）之後的定案（lead：A1＋B1）

1. **inline 插在 `\n` 前面**：屬於文字中間，行為不變：不補空白，`end` 停在 token 後面。寫一條測試釘住這一側，跟「後面已經有空白」那條分開寫。
2. **同一次拖進圖片＋路徑、落在尾端**：
   - 圖片先傳完，結果是 `[Image #1] \n/path\n`，接受這個看不見的行尾空白。brief 那句「不會出現兩個連續的分隔字元」改讀成：同一種分隔字元不重複，空白不接空白、換行不接換行。
   - 測試釘住兩件事：這個草稿的樣子，以及送出的文字裡沒有那個空白。
   - 「路徑先傳完時路徑不獨占一行」是 #3393 起就有的 bug，另開 #4188，這張不碰。
3. **Up／Undo 取回**（`draft-recall.ts`）：`recallHeld` 串接多則、`prependToDraft` 接在現有草稿前面時，前一段已經以 `\n` 結尾就不再加 `\n`。佇列存的內容不動。測試：
   - 兩則都以換行結尾的訊息一起取回；
   - 取回放到現有草稿前面；
   - 前一段不以換行結尾時照舊加一個（行為不變的那一側）。
4. **移除路徑 chip**（`attachment-memory.ts` 的 `removeAttachmentText`）：路徑那一行是最後一行、後面只剩尾端換行時，連它前面的換行一起拿掉，刪完的結果跟現在逐字相同。例如 `文字\n/path\n` 刪完是 `文字`。在現有測試加尾端的案例：只有路徑、接在文字後、接在另一個附件後。
