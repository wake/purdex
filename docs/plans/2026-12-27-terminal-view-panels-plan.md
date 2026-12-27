# 終端機 view 的「變更」「檔案」面板：實作計畫（#4118＋#4117）

spec：`docs/specs/2026-12-27-terminal-view-panels-spec.md`。D1、D2 已定案：寬的窗格停靠、窄的疊上；沒有對話也顯示狀態列。
一張 PR，只動 `spa/`。

## T1. 面板換綁定時，「檔案」面板留著（lead 第 5 點）

- `lib/conversations/panel-memory.ts` 新增 `rebindPanel(paneId, binding)`：
  - 存著的 state 綁定不同，而且 `content.kind === 'files'`：把 binding 改成新的，`back` 清掉（back 可能是舊對話的步驟），scroll 留著。
  - 其他種類照舊 `closePanel`。
- `SessionPanelSplit`、`SessionRightPanel` 原本的「綁定不同就 `closePanel`」改呼叫 `rebindPanel`。`SessionPanelSplit` 那一份改成 `useLayoutEffect`，換綁定的那一刻不閃。
- 對 deck／chat 一樣適用：/clear、接力之後檔案樹還開著。檔案樹是用 `hostId`＋`sessionCode` 開的，不靠對話。tmux session 換了，`FilesButton` 原有的 stale 判斷還是會把它關掉。
- 測試（`panel-memory.test.ts`、`SessionPanelSplit.test.tsx`）：
  - files 換綁定後還在，back 被清掉；
  - changes 和步驟面板換綁定照舊被關掉；
  - 純 shell 的綁定（`h\0`）換到有對話的綁定（`h\0s`），檔案面板還開著。

## T2. 終端機層加上狀態列與面板（lead 第 2、3 點）

- `SessionStatusRow`：`ctx.sessionId` 是空字串時不渲染 `ChangesButton`（沒有對話，git API 打不到）。`FilesButton` 照常。
- `SessionPanelSplit` 加 prop `shown?: boolean`（預設 true），傳給 `SessionSplit` 的是 `open && shown`。
  - 原因：終端機層在 deck／chat view 時也一直掛著（D2 的 swap），不能讓它在背後也開一份面板。不加這個，「變更」面板會在看不見的地方多抓一次資料。
- `SessionPaneContent` 的 terminal 層改成：
  ```
  <SessionPanelSplit paneKey binding={conversationBinding(hostId, readSession)} turns={readyDoc?.turns ?? []}
      active={isActive && isFocusTarget && showTerminal} visible={isActive && showTerminal} shown={showTerminal}
      status={readyDoc?.header?.status ?? 'unknown'} capabilities={readyDoc?.capabilities ?? undefined}>
    <div className="relative min-h-0 flex-1"><AskStrip …/><TerminalView …/></div>
    <SessionStatusRow sessionCode cwd ctx={{ paneKey: pane.id, hostId, sessionId: readSession, usage: … }} />
  </SessionPanelSplit>
  ```
  - `split-chat` 本來就是 `flex-1 flex-col`。終端機放在 `min-h-0 flex-1` 的盒子裡，狀態列在盒子外面，所以 fit 量到的高度已經扣掉 24 px（第 2 點）。
  - `usage` 跟 deck 的 footer 取自同一個來源（`readyDoc` 的 model／effort）。讀不到時就是 undefined，`StatusRow` 會退回 statusLine 快照。
- 焦點（第 3 點）：`TerminalView` 加 prop `refocus?: number`，值變了而且 `visible` 時呼叫 `termRef.current?.focus()`。
  - terminal 層記下面板是否開著，開著→關掉時，如果 `document.activeElement` 是 body，或者落在這個 pane 裡，就把計數加一。
  - 疊上模式下 `SessionSplit` 會把焦點還給開啟的那顆鈕，這裡接在它後面，焦點最後落在終端機。
- 測試（`SessionPaneContent.terminal-panel.test.tsx`，新檔）：
  - 終端機 view 有狀態列；有對話時兩顆鈕都在，沒有對話時只有「檔案」；
  - 狀態列不在 TerminalView 的容器裡，而且終端機盒子是 `min-h-0 flex-1`；
  - view 切換（codex plan review 4）：
    - 按「檔案」開了面板，換到 deck view：終端機層的面板收起來，deck 的面板顯示；
    - 再換回 terminal view：只有終端機層那一份（`session-right-panel` 只有一個）；
    - 按 Esc 只會關一次，`panel-memory` 確實清掉；
  - 焦點（codex plan review 3）：
    - 停靠模式下，✕、FilesButton 再按一次、Esc 三種關法，關掉之後都只叫一次終端機的 `focus`；
    - 疊上模式下，✕、scrim、Esc 三種關法，關掉之後 `document.activeElement` 最後都落在終端機（mock 的 focus 會把 activeElement 設成假的 textarea）；
    - deck view 時，終端機層的 split 是隱藏的，在 deck 開關面板都不會叫到終端機的 `focus`；
  - 純 shell 開著檔案樹，對話出現之後面板還在，而且多了「變更」鈕（第 5 點，整合層再驗一次）。

## T3. 面板開合只改一次 tmux 尺寸（lead 第 1 點）

- 現況：`useTerminal` 的 ResizeObserver 一個 frame 內 `cancelAnimationFrame` 合併成一次 `fit()`。xterm 只在 cols／rows 真的變了才發 `onResize`，`conn.resize` 接在 `onResize` 上。`SessionSplit` 是在已經量好寬度後才決定停靠或疊上，開關都只改一次版面；疊上模式完全不改寬度。
- 要補的只有測試，不改程式：
  - `useTerminal` 的測試裡，同一個 frame 送三次 ResizeObserver 回呼，`fit` 只被叫到一次；
  - `SessionSplit` 從關到開（停靠寬度），`split-chat` 的寬度條件只換一次，不經過 `measuring`；疊上寬度下 `split-chat` 不變。
  - **直接數 `conn.resize`**（codex plan review 1）：`SessionPaneContent` 整合測試。用假的 ResizeObserver（測試自己觸發回呼）、假的 FitAddon（`fit()` 依測試設定的寬度算出 cols 後呼叫 `term.resize`）、假的 xterm（只有 cols／rows 真的變了才發 `onResize`），`conn` 換成 spy。
    - 開面板：同一個 frame 觸發三次 RO 回呼，跑完 rAF 之後 `conn.resize` 正好多一次；
    - 關面板：同樣多一次；
    - 疊上寬度：開、關都是零次。
- **列數扣掉狀態列**（codex plan review 2）：jsdom 沒有版面，算不出真的列數，單元測試只能鎖住結構（T2 那條）。真的列數改用隱藏視窗驗證：
  - 掛真的 `TerminalView`＋xterm＋FitAddon，不接 WebSocket；
  - 量 `term.rows × 每列高度 ≤ 終端機盒子高度`，而且狀態列的 rect 跟 xterm 畫面的最後一列不重疊；
  - 結果與截圖附在 PR 說明。App 打包期間不跑。

## T4. 切走分頁再切回來（lead 第 4 點）

- 用真的 `TabContent`，參考 `components/execution/WorkerDeckPane.tab-switch.test.tsx`：
  - 終端機 view 開著檔案面板，切到別的分頁（pane unmount），再切回來，面板還開著（`panel-memory` 在元件外）；
  - TerminalView 重新 mount 之後，`fit` 至少被呼叫一次，而且最後一次 `conn.resize` 的參數等於 mock 的 cols／rows。

## T5. #4117：`resolveWorkspaceId` 只留一份

- `StoragePane.tsx`、`EditorPane.tsx` 刪掉各自那份，改 import `lib/resolve-pane-workspace.ts`。
- 已核對：三份的寫法不同，行為一樣。都是先在 `useTabStore` 的 tabs 裡找出含這個 pane 的 tab，再交給 `findWorkspaceByTab`，找不到就回 null。EditorPane 是經過 `findTabIdForPane` 找的，那個函式在檔內如果還有別的呼叫者就留著。
- 不另外寫測試：沿用兩個檔案既有的測試。

## 順序與驗證

- T5 → T1 → T2 → T3 → T4，每個 task 一個 commit。TDD：先紅後綠，開發中用 `pdx test spa-file` 一次跑一個檔。
- PR 層：
  - `pdx test spa-related` 跑改到的檔；
  - 守門測試；
  - `pdx test tsc-force`；
  - eslint 只跑改到的檔；
  - 這張沒動語系檔。
- 預估 diff：程式約 120 行，測試約 300 行，十來個檔。
