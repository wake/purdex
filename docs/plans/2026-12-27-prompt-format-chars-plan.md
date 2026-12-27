# #4109 送出前的清理拿掉整個 format 類別（計畫）

## 現在各處拿掉哪些字元

| 位置 | 用途 | 拿掉的看不見字元 |
|---|---|---|
| daemon `internal/module/conversation/submit.go` `hidden` | 送出的 prompt（權威） | 固定清單：U+202A–202E、U+2066–2069、U+200E、U+200F、U+061C、U+200B、U+2060、U+FEFF |
| App `spa/src/lib/conversations/send-plan.ts` `HIDDEN` | 送出前先擋 | 同上（同一份清單） |
| daemon `internal/module/git/clean.go` `hidden` | gh 回來的外部文字（#4108） | 整個 Cf 類別，只留 ZWNJ（U+200C）、ZWJ（U+200D） |
| daemon `internal/convmodel/ccnorm/user.go` `cleanName` | 寄件人名稱的顯示 | 整個 Cf 類別（連兩個 joiner 也拿掉）、Zl、Zp |
| daemon `internal/gitbranch/gitbranch.go` `validBranchName` | 分支名稱 | 不是拿掉，是拒收：bidi 控制、U+200E、U+200F |

**差在哪**：送出這條路徑（前兩列）只拿掉固定清單。清單以外的 Cf 字元會原樣送出，例如 tag 字元（U+E0001、U+E0020–E007F）、看不見的運算符號（U+2061–2064）、soft hyphen（U+00AD）、U+180E、U+FFF9–FFFB 等。

## 以哪一側為準

以 `git/clean.go` 的規則為準：**整個 Cf 類別都拿掉，只留 ZWNJ 與 ZWJ**。理由：
- 它是最新、也最完整的一份，而且是 issue 建議的做法；
- `git/clean.go` 的註解本來就寫著「它涵蓋送出時會拿掉的字元」，兩邊對齊之後這句話才會成立；
- 兩個 joiner 要留：emoji 序列與幾種文字需要它們。`cleanName` 連 joiner 也拿掉，是因為名稱只用來顯示，用途不同，不動。

`gitbranch` 是拒收而不是拿掉，用途也不同，不動。四份寫法收成一處不在這張：用途不同的那兩份本來就不該共用，剩下兩份各自只有一行。

## Go 與 JS 的 Cf 是否相同

在 mlab 上逐一列舉：Go 1.26 內建的表是 Unicode 15.0.0，Node 24 是 Unicode 17.0，兩邊的 Cf 都是 170 個字元，逐一比對完全相同。之後版本更新若出現差異，daemon 是權威，會再清一次，App 端最多只是預覽跟實際送出的文字差幾個字元。

## 改法

- Go：`submit.go` 的 `hidden` 改成 `unicode.Is(unicode.Cf, r) && r != 0x200C && r != 0x200D`，跟 `git/clean.go` 一樣。註解改寫，指向 `git/clean.go`。
- TS：`HIDDEN` 改成 `new RegExp('(?![\\u200C\\u200D])\\p{Cf}', 'gu')`。照舊用字串組出 regex，原始碼裡不放看不見的字元。

## 測試（先紅）

兩邊各加同一組案例（Go 在 `submit_test.go` 既有的表格，TS 在 `send.test.ts` 的 `normalizePrompt`／`planSend`）：
1. tag 字元：`a` + U+E0001 + U+E0041 + U+E007F + `b` → `ab`；
2. U+2061–2064、U+00AD、U+180E、U+FFF9–FFFB → 都拿掉；
3. ZWJ、ZWNJ 留下：例如 👨‍👩‍👧 這種 emoji 序列原樣不變；
4. 用 tag 字元藏住開頭的 `/`：U+E0001 + `/clear` → `needs_terminal`；
5. 舊清單裡的字元仍然拿掉（既有的案例保留）。

另外加一條：U+0000–10FFFF 裡所有 Cf 字元，除了兩個 joiner，都會被拿掉。Go 用 `unicode.Cf` 列舉，TS 用 `\p{Cf}` 列舉。

每條新測試各做一次突變：把規則改回舊清單，或拿掉保留 joiner 的條件。

## PR 層

- Go：改到的套件 `./internal/module/conversation/`，加上 `pdx test lint`。
- SPA：spa-related、tsc-force、十個守門測試。

## codex plan 審閱（task-my5wf59n-he0bi5）之後的修正

1. **規則加一個例外：Cf 裡看得見的那 13 個字元留下**（codex 2、7）。
   - 這 13 個是 Unicode 的 Prepended_Concatenation_Mark：U+0600–0605、U+06DD、U+070F、U+0890–0891、U+08E2、U+110BD、U+110CD。它們是阿拉伯文、敘利亞文、凱提文的數字前置符號，畫面上看得見，拿掉會改掉正常文字。
   - 這張的規則是拿掉**看不見的**字元，所以它們留下。兩邊都用明列的清單：JS 的 regex 不支援這個屬性。
   - 規則變成：Cf 減兩個 joiner，再減這 13 個字元。
   - `git/clean.go` 不動，它仍拿掉全部 Cf。它清的是 gh 回來的外部文字，預覽就是實際送出的內容，多拿掉幾個也不會讓兩邊不一致。PR 說明會寫明這個差異。
   - soft hyphen（U+00AD）只在斷行時才看得見，照樣拿掉，並用測試釘住。
2. **`normalizePrompt` 的其他使用者**（codex 1）：
   - `useReviewCommentsStore.ts:79`、`CommentCard.tsx:36`、`feedback-message.ts:19`：review 留言與 feedback 訊息，也會跟著多拿掉一些看不見的字元，這正是這張要的效果；
   - `send-queue.ts:394`：回音比對兩邊都過 `normalizePrompt`，規則一起變，比對結果一致。
   - PR 層的 spa-related 會涵蓋這些檔的測試。
3. **送出路徑**（codex 4、5）：
   - 已經涵蓋：一般輸入、quick reply、worker 輸入都走 `planSend`；daemon 的兩個 submit route（`submit.go`、`typed_submit.go`）都走 `sanitizePrompt`。
   - 刻意不涵蓋：peer 訊息、agent 回覆不是「人送出的草稿」，維持現有的契約。
   - repo 裡沒有 iOS 的程式碼。
4. **孤立的 surrogate**（codex 6）：JS 不會把它當成 Cf；經 JSON 送到 Go 之後，會變成 U+FFFD。這是現有的行為，不在這張處理，PR 說明註明。

## 測試補充（codex 3、8、9）

- **ZWNJ**：直接用 U+200C 夾在兩個字中間，確認留下；**ZWJ**：用 emoji 序列確認留下。
- **全 Cf 列舉**：確認兩個 joiner 與 13 個前置符號留下，其他全部拿掉。
- **variation selector**：U+FE0F 與 U+E0100 不在 Cf，確認留下。
- **前置符號**：U+0600、U+06DD、U+070F 留下；soft hyphen U+00AD 拿掉。
- **只有新加入的 Cf 字元**：Go 得到 `empty_text`，TS 得到 `empty`。
- **超過 4000 bytes、清掉之後回到上限內**：會接受，確認是先清理、再算長度。
