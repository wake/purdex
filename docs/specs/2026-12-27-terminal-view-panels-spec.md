# 終端機 view 也能開「變更」與「檔案」面板（#4118，連同 #4117）

## 現況

- 「變更」鈕（`ChangesButton`）和「檔案」鈕（`FilesButton`）都放在 deck／chat 的狀態列（`components/deck/SessionStatusRow.tsx`）。按下去會在窗格內打開右側面板（`SessionPanelSplit` → `SessionRightPanel`）。
- 終端機 view（`SessionPaneContent` 的 terminal 層）沒有狀態列，所以兩個面板都打不開。
- 「變更」面板用的 git API 掛在 `/api/conversations/claude/{sessionId}/git/...` 底下，一定要有 Claude Code 的對話。「檔案」面板只需要 `hostId` 和 `sessionCode`。
- 終端機 view 一樣拿得到對話：`SessionPaneContent` 的 `readSession`、`readyDoc`，跟 deck／chat 用的是同一份。

## 做法

1. **入口**：終端機下方放同一條 `SessionStatusRow`（cwd／branch／model／花費／用量環＋兩顆鈕），跟 deck／chat 的狀態列是同一個元件、同樣高 24 px。不另外做終端機版的入口，也不加標籤或說明字。
2. **面板**：terminal 層改成用同一個 `SessionPanelSplit` 包住「終端機＋狀態列」。寬的窗格面板停靠在旁邊，窄的疊在上面，行為跟 deck／chat 一樣。面板開著、view 切走再切回來，面板照樣開著（`panel-memory` 本來就以窗格為單位）。
3. **沒有對話的終端機**（純 shell、對話還沒讀到）：狀態列照樣顯示，「變更」鈕不出現（沒有對話就沒有 git API），「檔案」鈕照常，綁定用 `hostId`＋空的 sessionId。之後在 shell 裡啟動 claude、對話出現時，**開著的檔案面板留著**：檔案樹只靠 `hostId`＋`sessionCode`，所以綁定換了也不關，只有「變更」鈕從無到有。這條規則 deck／chat 一樣適用（/clear、接力之後檔案樹還開著）；「變更」與步驟面板換對話照舊關掉；tmux session 換了，檔案面板也照舊關掉。
4. **#4117**：`StoragePane.tsx`、`EditorPane.tsx` 各自那份 `resolveWorkspaceId` 刪掉，改成 import `lib/resolve-pane-workspace.ts` 那份共用版，規則不變。

截圖基準（隱藏視窗、假資料，不進 repo）：`~/.local/share/purdex-lead/editor/shots-4118/`
- `deck.png`：現在的 deck 狀態列。
- `term.png`：候選做法，終端機下方加同一條狀態列。
- `term-files.png`：寬的窗格，檔案面板停靠在旁邊。
- `term-files-narrow.png`：窄的窗格，面板疊在上面。
- `term-changes.png`：「變更」面板。

## 已定案（lead，2026-12-27）

- D1：寬的停靠、窄的疊上，跟 deck／chat 同一套判斷，不加設定項。
- D2：沒有對話的終端機也顯示狀態列。
- 另需各有一條測試：面板開、關各只改一次 tmux 尺寸；列數扣掉狀態列；關掉後焦點回終端機；面板開著時切走分頁再切回來；對話出現時檔案面板留著。

## 2026-12-28 改動（使用者指示：拿掉終端機底下那一排）

那一排讓 cwd、模型、花費、用量在同一個畫面出現三次，使用者要求拿掉。下列條文被推翻，其餘照舊。

| 條文 | 原文 | 現在 |
|---|---|---|
| 做法 1 | 終端機下方放同一條 `SessionStatusRow` | 終端機 view 不畫狀態列；「檔案」「變更」兩顆鈕只在 deck／chat 的狀態列 |
| 做法 2 | `SessionPanelSplit` 包住「終端機＋狀態列」 | 只包終端機。面板的停靠／疊上、切 view 後仍開著，都不變 |
| 做法 3、D2 | 沒有對話的終端機也顯示狀態列，「檔案」鈕照常 | 不顯示。沒有對話的分頁目前沒有檔案面板的入口，按鈕的新位置等使用者決定（#4285） |
| 測試清單 | 列數扣掉狀態列 | 不再適用 |

不變的兩條規則：對話出現時開著的檔案面板留著；tmux session 換了，檔案面板關掉。後者原本由「檔案」鈕執行，終端機 view 沒有按鈕之後，改由窗格本身對每個 view 執行（`lib/conversations/panel-memory.ts` 的 `useCloseStaleFilesPanel`）。

## 當時的待決

**D1. 寬的窗格裡，面板要停靠在終端機旁邊（終端機變窄），還是一律疊在上面？**
- 停靠：看得到整個終端機的輸出，但終端機變窄就會讓 tmux 視窗跟著縮小。同一個 session 的其他連線（例如另一台機器 attach 的）也會看到，裡面跑的全螢幕程式（例如 Claude Code）會重新排版；關掉面板就恢復原寬。
- 疊上：不會改 tmux 的尺寸，但右邊 42%（320～640 px）的輸出會被蓋住，要關掉面板才看得到。
- **建議：跟 deck／chat 一樣，寬的停靠、窄的疊上。** 拖拉窗格分割線一樣會改 tmux 尺寸，這是使用者已經熟悉的行為；只有這樣才能一邊看變更、一邊看終端機的輸出。

**D2. 沒有對話的終端機，要不要顯示狀態列？**
- **建議：顯示。** 只放 cwd／branch 和「檔案」鈕，「變更」鈕不出現。一來檔案面板用得到，二來 deck／chat 和終端機的版面一致，view 切來切去時，下緣那一條不會一下有一下沒有。
- 另一種做法是只在有對話時才顯示，純 shell 就跟現在一樣，什麼都沒有。

## 不做

- 不改 daemon：純 shell 也要能看變更，得先有一個不靠對話的 git API，這張不做。
- 不改 Electron、不改 mod。
