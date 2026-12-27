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
