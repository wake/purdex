# Spec — deck 兩項修正：進度說明顯示成文字、連結點擊比照終端機

日期：2026-12-21。一個 phase、一個 PR。使用者 2026-12-21 指定兩項都要做。

## 1. 進度說明要顯示成文字（daemon）

### 1.1 為什麼

Claude Code 在工具呼叫之間寫給使用者看的進度說明（例：「原因找到了：……我接下來只讀取……」），在 transcript 裡不是 `text` 區塊，
而是**帶文字的 `thinking` 區塊**，列上有 `thinkingDisplay: "updates"`。終端機把它畫成一般的「●」文字行（行尾標 `· summary`）。

Purdex 的正規化（`internal/convmodel/ccnorm/assistant.go`）對所有 `thinking` 區塊一視同仁，產出 `thinking` 項目。結果：

- deck：畫成預設收合的「▸ 思考 · 1 秒」，文字要點開才看得到。
- 聊天檢視：夾在兩個工具步驟之間的 `thinking` 被併進工作列，完全不顯示。

這違反「終端機有的 deck 都要顯示得出來」。

### 1.2 判斷條件的依據

盤點 mlab 上最近 40 天的 transcript（Claude Code 2.1.31x～2.1.35x，主對話的 assistant 列）：

| thinking 區塊 | 列數 | `thinkingDisplay` | 內容 |
|---|---|---|---|
| 有文字 | 2,592 | 全部是 `updates` | 全部是進度說明 |
| 沒文字 | 25,127 | `updates`（1 列沒有這個欄位） | 一般思考，文字被隱去 |

較新的版本（2.1.32x 尾段起）另外在這些列上帶 `staysIfReplyIsCut: true`，但舊列沒有，所以**不拿它當條件**。

### 1.3 規則

assistant 列的 `thinkingDisplay` 等於 `"updates"`，且它的 `thinking` 區塊的文字去掉頭尾空白後不是空的 →
這個區塊產出一個 **`agent_text`** 項目，不產出 `thinking`：

- `progress: true`：新欄位，標明這段文字是進度說明、不是這一輪的回覆（見 §1.5）。
- `markdown`：區塊文字**先**去掉尾端空白字元（Unicode 空白，與「不是空的」的判斷同一套定義；這類文字固定以兩個換行結尾），**再**照既有的 64 KiB 上限截斷（`truncated`）。順序不能反：可見內容沒超過上限時，不能因為尾端空白而被標成截斷。
- `id`、`at`：與原本的 `thinking` 項目相同的規則（列的 `uuid`；同一列第 n 個之後是 `<uuid>#<n>`）。
- 列上的 `thinkingDurationMs` 不使用（這類列固定是 1～2 毫秒，沒有意義）。

其餘情況完全不變：沒有 `thinkingDisplay`、或它是別的值、或文字是空的，一律照現行規則產出 `thinking`（有文字帶文字、有時長帶時長、兩者皆無則丟掉）。

subagent 檔案（`NormalizeSubagent`）與 headless worker（Nexen）的 transcript 都走同一個正規化器（`convfeed` 找到檔案後交給 `ccnorm`），規則一併適用。

### 1.4 使用者看得到的變化

- deck：進度說明以一般回覆文字出現在它在終端機的位置（兩個工具步驟之間）。
- 聊天檢視：進度說明是一個回覆氣泡，前後的工具步驟各自成一條工作列——與 agent 在工具之間寫一般文字時的現行行為相同。
- **回合摘要、recap 與對話檔（`dialogue` 模組）的行為不變。** 這個模組把一輪裡最後一段 `agent_text` 當成「這一輪的結語」：用它比對 Stop hook 帶來的文字、判斷 transcript 追上了沒有（`intake.go` 的 `findTarget`／`lastWords`），也把它當成摘要的 `assistant_text`（`summary_input.go`）。進度說明若被算進去，就會在真正的結語寫進檔案之前誤判成「已追上」，並拿進度說明去產摘要。所以 `dialogue` 模組四處讀 `agent_text` 的地方（`lastWords`、`summarisable`、`buildSummaryPrompt`、對話檔的 `renderItem`）一律略過 `progress` 為 true 的項目，等同於它們今天還是 `thinking` 時的行為。把進度說明寫進對話檔是另一個題目，這次不做。

### 1.5 契約

- `agent_text` 增加一個選填欄位 `progress`（布林，false 時不輸出）。只增不改：契約 README 已要求用戶端忽略不認得的欄位，SPA 沒有嚴格的結構驗證，所以舊的 App 與 iOS 會把它當一般回覆文字顯示，這正是要的結果。`Streaming` 的規則不變。
- `ReadFields` 增加 `{Row: "assistant", Path: "thinkingDisplay"}`（正規化讀了新的鍵就必須登記）。
- 既有 golden case 的 `expected.json` 不變：它們的 `input.jsonl` 是照舊的 `ReadFields` 洗過的，沒有 `thinkingDisplay`。
- **不新增 golden case**，以單元測試涵蓋；Apps 不必重新 pin。理由：既有 case 的輸出不變，新欄位是選填的，Apps 解碼不受影響。U1 規格的項目清單同步補上這個欄位（§1.6）。

### 1.6 推翻的既有條文

`docs/specs/2026-10-08-interface-u1-spec.md` §8.1「Agent text and thinking」，同一 PR 一併改：

- 原文：`Each non-empty text block is one agent_text (markdown verbatim). Each thinking block is one thinking item with text when non-empty and duration_ms from thinkingDurationMs; a block with neither is dropped.`
- 新文：在原文後面加一句——`Exception (2026-12-21): on a row whose thinkingDisplay is "updates", a thinking block whose text is not blank is the agent's progress update, which the terminal shows as ordinary text; it is one agent_text with progress: true (markdown = the text without trailing white space, then capped), not a thinking item, and the row's thinkingDurationMs is not used.`
- 同一份規格的項目清單（`item agent_text  { id, at, markdown, truncated?, streaming? }`）改成 `{ id, at, markdown, truncated?, streaming?, progress? }`，並在其下說明：`progress` 為 true 表示這段文字是進度說明而不是這一輪的回覆；用戶端照一般回覆文字顯示即可。

### 1.7 不在範圍

- 不替這類文字加獨立的項目型別，介面上也不加「summary」之類的標示。
- 不把進度說明寫進對話檔或回合摘要。

## 2. 連結點擊比照終端機（SPA）

### 2.1 為什麼

終端機裡的網址有專門的開啟規則（`spa/src/lib/terminal-link/openers/url.ts`）：一般點擊開 App 內的瀏覽器分頁，Shift＋點擊開系統預設瀏覽器。

deck、聊天檢視與 worker 對話裡的回覆文字由同一個元件 `spa/src/components/room/RoomProse.tsx` 用 react-markdown 畫出來，
連結是沒有任何處理的原生 `<a href>`。點擊後落到 Electron 的預設行為（主視窗沒有 `setWindowOpenHandler`、沒有 `will-navigate` 處理），
使用者看到的是連結開在 Purdex 自己的子視窗裡。

### 2.2 規則（終端機與 `RoomProse` 相同）

| 操作 | 行為 |
|---|---|
| 一般點擊 | 開 App 內的瀏覽器分頁，位置沿用現有的 `openBrowserTab`（目前分頁右側最近的瀏覽器分頁之後；沒有就接在目前分頁之後） |
| Shift＋點擊 | 系統預設瀏覽器 |
| **Cmd＋點擊** | 系統預設瀏覽器（新增，終端機與 `RoomProse` 都有） |

- 只處理 `http://` 與 `https://`。
- `RoomProse` 裡的連結**一律**攔下瀏覽器的預設行為：非 http(s) 的連結（相對路徑、`mailto:` 等）點了不做任何事，App 視窗不會被導走，也不會開出子視窗。
- `RoomProse` 的中鍵點擊視同一般點擊（瀏覽器對中鍵的預設行為也是開新視窗，同一個漏洞）。
- 終端機的檔案路徑連結不變。

### 2.3 做法

- 新檔 `spa/src/lib/link-open.ts`：一個純函式決定「這次點擊開在哪」，以及一份 App 用的預設 deps（`openBrowserTab`、`window.electronAPI?.openExternalUrl`）。
- `openers/url.ts` 的判斷改成呼叫它（多了 Cmd）；`register-modules` 改用同一份預設 deps。
- `RoomProse` 的 `COMPONENTS` 增加 `a`：`onClick`／`onAuxClick` 攔下並呼叫同一個函式。不增加任何文字節點（`lib/nex/markdown-text.ts` 的對照測試要維持通過）。

### 2.4 不在範圍

- Electron 主視窗層的全面防護（`setWindowOpenHandler`、`will-navigate`）。
- 其他地方的連結：設定頁 persona 出處的 `target="_blank"`、瀏覽器分頁工具列的「以外部開啟」（目前是 `window.open`）。
- 非 Electron 環境（dev server 用一般瀏覽器開）：沒有 `electronAPI` 時 Shift／Cmd＋點擊不做事，與終端機現況相同。

## 3. 驗收

1. 帶 `thinkingDisplay: "updates"` 且有文字的 thinking 列 → `agent_text`，`progress` 為 true，`markdown` 無尾端空白；同列沒文字或只有空白 → 照舊是 `thinking`（文字與時長原樣）；沒有 `thinkingDisplay` 的有文字 thinking → 照舊是 `thinking`。主對話、subagent 檔案、worker transcript 三個入口都成立。
1a. `dialogue`：一輪裡只有進度說明、結語還沒寫進檔案時，`findTarget` 回報「還沒追上」；強制寫入時摘要用 Stop hook 的文字，不用進度說明；對話檔不出現進度說明。
2. `RoomProse` 的 http(s) 連結：一般點擊與中鍵 → `openBrowserTab`；Shift 或 Cmd → `openExternal`；兩者都 `preventDefault`。非 http(s) 連結 → 只 `preventDefault`。
3. 終端機網址：Cmd＋點擊 → `openExternal`；一般與 Shift 行為不變。
4. 真機（部署後）：e7gs 那個對話的那段文字在 deck 直接看得到；deck 裡點連結開在相鄰分頁。
