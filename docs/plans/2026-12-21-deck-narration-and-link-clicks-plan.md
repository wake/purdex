# Plan — deck 兩項修正：進度說明顯示成文字、連結點擊比照終端機

Spec：`docs/specs/2026-12-21-deck-narration-and-link-clicks-spec.md`。一個 PR，四個 task，每個 task 一個 commit，TDD（先寫會失敗的測試）。

codex 已審過一輪（job `task-mxwj1bb9-fk22tr`，9 條，無 critical），本版已全部納入：#1 worker 納入範圍、#2 #3 `dialogue` 略過進度說明（Task 2）、
#4 #5 #9 連結的測試缺口（Task 3）、#6 #7 #8 正規化的測試缺口（Task 1）。

## 測試分層（照專案 CLAUDE.md）

- 開發中：只跑改到的測試檔或套件。`pdx test go-pkg ./internal/convmodel/... ./internal/module/dialogue/`、`pdx test spa-file <測試檔…>`。
- PR merge 前：`pdx test go-changed`（改到的套件）、`pdx test lint`、`pdx test spa-related <改到的來源檔…>`、`pdx test tsc`。
- 完整套件留給發版，不在這張 PR 跑。重指令一律走 `pdx test`，被排隊就照提示等。

## Task 0 — 文件

把 spec 與本 plan 放進 `docs/specs/`、`docs/plans/`（檔名同上），並照 spec §1.6 改 `docs/specs/2026-10-08-interface-u1-spec.md`：
§8.1「Agent text and thinking」那一段後面加例外句；項目清單的 `item agent_text` 加 `progress?` 與一行說明。
commit：`docs(spec): deck progress updates and link clicks`。

## Task 1 — 進度說明產出 agent_text（convmodel／ccnorm）

檔案：`internal/convmodel/item.go`、`internal/convmodel/ccnorm/{row.go,readfields.go,assistant.go,content_test.go,helpers_test.go,subagent_test.go,worker_transcript_test.go}`，
必要時 `fixtureguard_test.go`。

1. 測試（`content_test.go`，放在既有 `TestThinking_*` 旁；用 `helpers_test.go` 既有的 `with("thinkingDisplay", "updates")` opt，不必新增 helper）：
   - `TestThinking_UpdatesTextIsProgressAgentText`：`assistantThinking("a1", 2, "found it\n\n", 2, with("thinkingDisplay","updates"))` →
     該項目是 `AgentText`，`Markdown == "found it"`、`Progress == true`、`ID == "a1"`、`At == ms(2)`，`Thinking == nil`。
   - `TestThinking_UpdatesEmptyStaysThinking`：同列文字為空、時長 653 → `Thinking != nil`、`DurationMS == 653`、`AgentText == nil`。
   - `TestThinking_UpdatesBlankTextStaysThinking`：文字 `" \n\n"`、時長 5 → `Thinking != nil`，`Text` 原樣、`DurationMS == 5`。
   - `TestThinking_OtherDisplayStaysThinking`：`thinkingDisplay` 為 `"summarized"` 加文字 → `Thinking != nil`，文字原樣。
   - 既有的 `TestThinking_TextKept`（沒有 `thinkingDisplay`）維持通過，不改。
   - `TestThinking_UpdatesCappedAfterTrim`：兩個子案例。(a) 可見內容超過 64 KiB → `Truncated`，長度規則同 `TestAgentText_CappedAt64KiB`。
     (b) 可見內容剛好 `convmodel.MaxText` 位元組、後面再接 `"\n\n"` → `Truncated == false`、`len(Markdown) == convmodel.MaxText`。
   - 一般 `text` 區塊的 `AgentText.Progress` 是 false（在既有的 agent text 測試加一行斷言即可）。
   - `subagent_test.go`：一個 subagent 檔案裡的 updates 列，經 `NormalizeSubagent` 後是 `Progress` 的 `AgentText`。
   - `worker_transcript_test.go`：worker transcript 裡的 updates 列同樣成立。
2. 實作：
   - `item.go`：`AgentText` 加 `Progress bool` 欄位，tag `json:"progress,omitempty"`，註解一行：進度說明，不是這一輪的回覆。
   - `row.go`：列結構加 `ThinkingDisplay json.RawMessage // "thinkingDisplay"`，解碼處加 `o["thinkingDisplay"]`。
   - `readfields.go`：assistant 區加 `{Row: "assistant", Path: "thinkingDisplay"}`。
   - `assistant.go` 的 `case "thinking":` 開頭加一個分支：列的 `thinkingDisplay` 是 `"updates"` 且 `strings.TrimSpace(b.text) != ""` →
     `text, cut := capText(strings.TrimRightFunc(b.text, unicode.IsSpace), convmodel.MaxText)`（先去尾端空白再截斷），
     以 `next()` 為 id 附加 `ItemAgentText`（`Progress: true`），`continue`。其餘照舊。
     讀列上字串的寫法照同檔 `n.effort = l.str(l.PerTurnEffort)` 那一行。
3. `TestReadFields_CoversDecoderKeys`、`TestScrubber_KeepsEveryReadField` 等守門測試若因新欄位失敗，照它們的錯誤訊息補上。
   golden case 不新增、`testdata/conversation/v1/**/expected.json` 不應有任何變動；有變動就停下回報。
4. commit：`fix(convmodel): a progress update written as a thinking block is agent text`。

## Task 2 — dialogue 略過進度說明

檔案：`internal/module/dialogue/{intake.go,summary_input.go,render.go}` 與對應的 `_test.go`。

目標：這個模組今天的行為完全不變（進度說明還是 `thinking` 時它本來就看不到）。

1. 測試：
   - `intake_test.go`（`findTarget`）：newest turn 是 running，項目是「user、progress agent_text、step」，Stop 帶 `Text: "final"` →
     `(-1, false)`（還沒追上）。對照組：同樣的項目但那段 `agent_text` 不是 progress → 現行結果 `(last, true)` 不變。
   - `intake_test.go`：項目是「user、progress agent_text、step、agent_text "final"」，Stop 帶 `"final"` → 命中該 turn。
   - `summary_flow_test.go` 或 `summary_input_test.go`（`buildSummaryPrompt`）：turn 只有 progress agent_text、`hookText` 是 `"final from hook"` →
     `assistant_text` 是 hook 的文字；turn 同時有 progress 與一般 agent_text → 用一般的那段。
   - `render_test.go`：progress agent_text 不產生 `agent:` 行；一般 agent_text 照舊。
   - `summarisable`：只有 progress agent_text、沒有 step 的 turn → false。
2. 實作：四處判斷各加一個條件 `!it.AgentText.Progress`：`intake.go` 的 `lastWords` 與 `summarisable`、`summary_input.go` 的 `buildSummaryPrompt`、
   `render.go` 的 `renderItem`。不抽 helper。
3. commit：`fix(dialogue): a progress update is not the turn's reply`。

## Task 3 — 連結點擊（SPA）

檔案：新增 `spa/src/lib/link-open.ts`、`spa/src/lib/link-open.test.ts`；改
`spa/src/lib/terminal-link/openers/{url.ts,url.test.ts}`、`spa/src/lib/register-modules/index.tsx`、
`spa/src/components/room/{RoomProse.tsx,RoomProse.test.tsx}`。

1. 測試：
   - `link-open.test.ts`，`openLinkByClick(url, mods, deps)`：
     `https://…` 與 `http://…` 一般 → `openBrowserTab`；`shiftKey` → `openExternal`；`metaKey` → `openExternal`；
     `mailto:`、`javascript:`、`data:`、`file:`、相對路徑（`docs/a.md`）、空字串 → 兩者都不呼叫且回傳 `false`。
   - `link-open.test.ts`，`appLinkDeps`（正式接線）：mock `./open-browser-tab`，設 `window.electronAPI = { openExternalUrl: vi.fn() }`；
     `appLinkDeps.openBrowserTab(u)` 呼叫到 `openBrowserTab(u)`、`appLinkDeps.openExternal(u)` 呼叫到 `openExternalUrl(u)`，兩者不互換；
     沒有 `electronAPI` 時 `openExternal` 不丟例外。
   - `url.test.ts`：加一條 `cmd+click: openExternal`；既有幾條維持通過。
   - `RoomProse.test.tsx`：渲染 `[x](https://example.com)` 與 `[y](docs/a.md)`、`[m](mailto:a@b.c)`，mock `../../lib/link-open` 的 `appLinkDeps`
     （保留真的 `openLinkByClick`）。逐一斷言：
     一般點擊 → 開分頁；Shift → 外部；Cmd → 外部；中鍵（`auxclick`、`button: 1`）→ 開分頁；
     相對連結與 `mailto:` 的一般點擊與中鍵 → 兩者都不呼叫。
     **以上每一個事件都要斷言 `defaultPrevented === true`**（用 `fireEvent` 的回傳值或 `createEvent`）。右鍵（`auxclick`、`button: 2`）不攔。
   - `spa/src/lib/nex/markdown-text.test.tsx` 維持通過（連結元件不得增加文字節點）。
   - `register-modules`：若已有測試檔涵蓋 `urlOpener` 的接線就擴充成斷言傳入的是 `appLinkDeps`；沒有就不新增，由 tsc 與 review 把關，並在 PR 內文註明。
2. 實作：
   - `link-open.ts`：
     ```ts
     export interface LinkOpenDeps { openBrowserTab: (url: string) => void; openExternal: (url: string) => void }
     /** Where a clicked http(s) link opens: a plain click → an in-app browser tab beside the active one; Shift or Cmd → the OS default browser. Any other scheme opens nothing (false). */
     export function openLinkByClick(url: string, e: { shiftKey: boolean; metaKey: boolean }, deps: LinkOpenDeps): boolean
     export const appLinkDeps: LinkOpenDeps // openBrowserTab + window.electronAPI?.openExternalUrl
     ```
   - `openers/url.ts`：`open` 改成 `openLinkByClick(token.text, event, deps)`（scheme 檢查搬進共用函式，行為不變；`UrlOpenerDeps` 直接換用 `LinkOpenDeps`）。
   - `register-modules/index.tsx`：`urlOpener: appLinkDeps`。
   - `RoomProse.tsx`：`COMPONENTS` 加 `a`：保留 react-markdown 給的 props 與 `href`；`onClick` 一律 `preventDefault()`；
     `onAuxClick` 在 `button === 1` 時 `preventDefault()`；兩者之後呼叫 `openLinkByClick(href ?? '', e, appLinkDeps)`。
     `COMPONENTS` 是模組層常數，`markdown-cache` 的快取鍵不受影響。
3. commit：`fix(spa): links in agent prose open like terminal links; Cmd+click opens the system browser`。

## 交付

- push 分支、開 PR（標題 `fix(deck): show progress updates as text; link clicks follow the terminal`），PR 內文附每個 task 的測試指令與通過數。
- PR 層測試跑完後回報 head SHA 與各指令的結果。不要自己 merge。
