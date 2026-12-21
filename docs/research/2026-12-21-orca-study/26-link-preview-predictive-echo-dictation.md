# orca 研究 26：連結停留預覽、輸入預測與輸入偵測、語音聽寫

orca@193a79ad（v1.4.316，2026-12-20）｜Purdex main@fded08d32（alpha.789）

## 總結

這份文件分三個小主題，每個小主題各自用十節格式寫一遍（第一部分、第二部分、第三部分）。三個主題的建議如下。

| 主題 | 值不值得做 | 建議路線 | 層 | 工作量 |
|---|---|---|---|---|
| 一、連結停留預覽 | 值得，但只做小的一版 | (B) 在 Purdex 既有的連結 registry 上重寫：停留時顯示網頁標題、描述、站名、縮圖；不搬 orca 的 GitHub 卡片 | SPA＋Electron main | S～M（約 2 個 PR） |
| 二、輸入預測（predictive local echo） | 現在不值得 | (C) 先不做；先加一個 RTT 量測，量到 Tailnet 實際延遲再決定。若要做，用 (A) 搬 orca 的純 TS 引擎 | SPA | 引擎 L，整合 M |
| 二、輸入偵測 | orca 的做法不必搬 | (C) Purdex 已有等價機制；只補一個小項（用 tmux 的前景指令做寫入圍欄） | daemon | S |
| 三、語音聽寫 | 先不做自己的引擎 | (C) 先用 macOS／iOS 系統聽寫；真的不夠用再走 (B)：Electron main 用 transcribe-cpp＋SenseVoice | Electron（iOS 另議） | 桌面 L、iOS M～L |

最重要的三個發現：

1. orca 的停留預覽重用了它「對話檢視」的連結預覽元件，真正的網頁抓取在 Electron 主行程，有很完整的內網位址防護（防 DNS rebinding）。Purdex 只有 `lib/terminal-link` 的 click 開啟，沒有 hover，也沒有 OSC 8。
2. orca 的輸入預測引擎是純 TypeScript、跟 xterm 解耦（`src/shared/terminal/predictive-echo/`），可以搬。但它預設把 `tmux` 列為「不預測的前景程式」。Purdex 的 PTY 前景永遠是 `tmux attach`，直接搬會永遠停用，必須改成用 tmux 的 `pane_current_command` 當前景程式。
3. orca 的聽寫跑在本機（Electron utilityProcess＋transcribe-cpp，GGUF 模型，Apple Silicon 走 Metal），模型從 HuggingFace 下載並驗 sha256。中文可用的模型是 SenseVoice Small（約 253 MB）與 Whisper Large v3 Turbo（約 886 MB）；orca 沒有任何繁體中文的處理（只有 `zh`），這是 Purdex 若要做必須自己面對的缺口。

---

# 第一部分：終端機連結偵測與停留預覽

## 1. 結論

值得做，但只做小的一版：在 Purdex 現有 `spa/src/lib/terminal-link/` 的 xterm link provider 上補 `hover`／`leave`，停留約 0.5 秒後顯示一張卡片（標題、描述、站名、縮圖），資料由 Electron 主行程抓。走 (B) 重寫，不搬 orca 的程式碼：orca 的卡片綁在它的 native-chat、GitHub 路由與 hover-card 元件上，耦合太深。工作量 S～M，兩個 PR。OSC 8 超連結是另一件獨立的小事（xterm 的 `linkHandler` 選項），但 Purdex 走 tmux，OSC 8 要 tmux 端也支援才會到達，先不排。另外 orca 把「單擊」改成彈出動作選單，Purdex 現在單擊直接開 app 內瀏覽器分頁，要不要改是使用者的決定（見第 9 節）。

## 2. orca 的功能面

來源：`docs/site/content/docs/terminal.mdx` 的 Link actions 一節。

- 偵測的連結種類：HTTP／HTTPS 網址（含 OSC 8 超連結的隱藏目的地）、檔案路徑、workspace 控制代號、terminal 控制代號、task 控制代號（`task_...`）。後三種對應 `terminal-handle-links.ts`、`terminal-orchestration-task-links.ts`。
- 停留預覽（hover preview）：滑鼠停在 HTTP／HTTPS 連結上會出現一張卡片。GitHub PR 與 issue 顯示詳情（含檢查狀態）；其他網頁顯示頁面預覽（標題、描述、站名、縮圖、favicon，見第 4 節的型別）。卡片出現後可按 `Tab` 進入卡片裡的控制項或捲動長內容，`Escape` 回到終端機。
- 單擊（沒有修飾鍵）：不直接開，而是在游標處彈出一個小動作選單（popover）。本機網頁連結與「經能力驗證的配對 runtime」提供的連結可選 **Orca Browser**（內建瀏覽器）或 **System Browser**（系統瀏覽器）；舊版 runtime 的連結只能用系統瀏覽器。網頁連結多一個 **Copy link**，複製解析後的網址（含 OSC 8 的隱藏目的地），複製後選單不關。
- `Cmd`（macOS）／`Ctrl` 加單擊：直接開。`Shift+Cmd`／`Shift+Ctrl` 加單擊：走「連結路由」的另一條路。
- 可修 HTML 檔案連結：可在 Orca 內開，遠端檔案多一個「下載並用預設 App 開啟」；已經在同級分頁開著的檔案會直接切過去，不重複開。
- 設定：Settings → Browser → Show terminal link actions 可關掉選單；關掉後要開連結必須用修飾鍵加單擊。程式裡 `terminalLinkClickBehavior` 有 `actions`／`open`／`none` 三種，另有中鍵行為（`gestures/terminal-link-click-behavior.ts`）。
- 沒讀到：預覽顯示的語言與在地化細節；預覽是否能在手機端出現（手機端只確認有 predictive echo 與聽寫，沒有查連結）。

## 3. orca 的介面面

- 停留卡片：用 Radix 的 HoverCard，寬 `w-96`，位置依連結在視窗上半或下半決定往下或往上展開（`TerminalUrlCard.tsx`）；游標移進卡片會保持開啟（`keepOpen`），移開 120 ms 後關（`closeDelay`）。卡片本身是 `role="region"`，`aria-label` 是網址，可用 Tab 進入。
- 卡片內容元件在 native-chat 的連結預覽家族：`components/native-chat/links/previews/`（`NativeChatWebLinkPeek.tsx`、`NativeChatGitHubLinkPeek.tsx`、`use-url-peek-body.tsx`、`link-peek-side.ts`）。也就是說「停留預覽」不是終端機專屬，而是對話檢視與終端機共用的一個元件，終端機只提供一個看不見的定位點。
- 動作選單：`components/link-actions/`（`LinkActionRequest`），由終端機的 `terminal-link-action-request.ts` 發出請求，帶游標座標，關閉時把焦點還給終端機（`restoreFocus`）。
- 沒有預覽時（內網網址、非 HTML、逾時、無標題）卡片不出現，不顯示錯誤。

## 4. orca 的程式面

偵測與手勢（皆在 `src/renderer/src/components/terminal-pane/links/`）：

- 網址：`http/wrapped-terminal-http-link-provider.ts` 把 xterm 的 link provider 包起來；`terminal-url-link-hit-testing.ts` 處理折行網址的命中判斷；`terminal-http-link-source-owner.ts` 判斷連結來源是哪台主機（決定能不能走內建瀏覽器）。
- 檔案路徑：`files/` 有 18 個檔，涵蓋命中、路徑是否存在的批次檢查與快取（`terminal-path-existence-batch.ts`、`terminal-path-exists-cache.ts`）、遠端主機的存在檢查、編輯器開啟、下載後開啟。
- OSC 8：`terminal-osc-link-routing.ts`。
- 控制代號連結：`handles/`（workspace、terminal、task）。
- 手勢：`gestures/`（點擊啟動判定、PTY 滑鼠抑制、click priming）。
- 停留：`http/terminal-url-hover.ts` 以 `WeakMap<Terminal, UrlHover>` 讓 link provider（活得比 React 覆蓋層久）與 React 元件 `TerminalUrlHover.tsx` 溝通；停留延遲用 `openTimer`，離開用 `closeTimer`，並以 `AbortController` 取消進行中的請求。`TerminalUrlHover` 也處理 Tab／Escape 的鍵盤路徑。
- xterm 的 linkifier 有殘留 hover 狀態的問題，orca 專門寫了 `pane-manager/terminal-input/terminal-linkifier-hover-reset*.ts`（三個檔：重設、on-mouseleave、on-write）。

抓網頁（`src/main/link-preview/`，約 1500 行含測試）：

- 型別（`src/shared/browser/link-preview.ts`）：`LinkPreview` 有 `url`（跟隨轉址後）、`title`、`description`、`siteName`、`imageDataUrl`、`faviconDataUrl`；結果是 `page` 或 `unavailable`。圖片一律由主行程抓成 data URL，renderer 絕不直接載入遠端圖片。
- 位址防護（`link-preview-address-guard.ts`）：只收沒有帳密的 http(s)；擋 `localhost`、`.local`、`.internal` 與所有非公開 IP；`guardedLookup` 在連線時解析並檢查所有位址，防止 DNS rebinding。
- 資源限制（`link-preview.ts`）：逾時 5 秒、頁面 1 MB、圖片 1 MB、favicon 64 KB；頁面快取 10 分鐘、失敗快取 1 分鐘、最多 300 筆、圖片總量 20 MB；圖片抓取有並行名額（`link-preview-image-fetch-slots.ts`）；讀 og/twitter meta 與 `<title>`（`link-preview-page-metadata.ts`）；支援網路代理設定。
- 預載橋：`src/preload/api/link-preview/`；web 版另有 `renderer/src/web/preload-api/browser/web-link-preview-api.ts`。
- 測試：位址防護、metadata、proxy 都有單元測試（`link-preview-proxy.test.ts` 400 行）。

## 5. Purdex 現況

- 偵測架構已經很乾淨：`spa/src/lib/terminal-link/`，`LinkMatcher`（逐行文字回傳範圍）加 `LinkOpener`（依 token 類型與 priority 開啟）加 `terminalLinkRegistry`，`xterm-provider.ts` 把 matcher 的 JS 字串位移轉成終端機欄位（處理 CJK 與 emoji 寬字元，`col-map.ts`），在 `spa/src/hooks/useTerminal.ts` 第 95 行以 `term.registerLinkProvider` 掛上。
- matcher：`matchers/url.ts`（有詳細的 Unicode／CJK 標點截斷規則，spec 在 `docs/specs/2026-09-14-terminal-link-unicode-spec.md`）、`matchers/file-path.ts`（絕對、`~`、相對含斜線、裸檔名四種，各有設定開關，`LinkDetectionSection.tsx`）。
- opener：`openers/url.ts` 單擊開 app 內瀏覽器分頁（`openBrowserTab`），Shift 單擊用 `openExternal`；只收 http／https。`openers/file-path.ts` 開編輯器。
- 沒有：停留預覽（`ILink` 的 `hover`／`leave` 沒用到）；OSC 8（`rg` 沒找到 `linkHandler` 或 OSC 8 處理）；單擊動作選單；複製連結；自訂控制代號連結。
- 對話檢視（`spa/src/components/room/RoomProse.tsx`）用 react-markdown，`COMPONENTS` 只覆寫了 `table`，連結用預設的 `<a>`。Electron 如何處理 `<a>` 點擊（開外部或被擋）這次沒有查，標為沒讀到。
- 分頁導向：`lib/open-browser-tab.ts`、`electron/browser-view-manager.ts` 表示 Purdex 有自己的內建瀏覽器。

## 6. 落差對照表

| 項目 | orca | Purdex | 落差 |
|---|---|---|---|
| 網址偵測 | 有，含折行 | 有，含 CJK 標點規則 | 無（Purdex 的 Unicode 規則較細） |
| 檔案路徑偵測 | 有，含存在性檢查、遠端主機 | 有，四種開關；不查存在性（未確認） | 小：orca 會先檢查路徑存在才畫底線 |
| OSC 8 | 有 | 無 | 有，S；走 tmux 時還受 tmux 設定限制 |
| 控制代號連結 | workspace／terminal／task | 無 | 不適用（Purdex 沒有同概念） |
| 停留預覽 | 有，含 GitHub PR／issue 卡 | 無 | 有，S～M |
| 單擊行為 | 彈選單（兩種瀏覽器＋複製），修飾鍵直接開 | 單擊直接開內建分頁，Shift 開系統瀏覽器 | 行為不同，是否改要使用者決定 |
| 複製連結 | 有 | 無 | S |
| 網頁抓取的位址防護 | 完整（含 DNS rebinding） | 無此功能 | 要新寫 |
| 預覽在對話檢視 | 同一元件 | RoomProse 無預覽 | 可後續共用 |

## 7. 移植路徑

**(A) 搬 orca 的程式碼。** 要搬 `src/main/link-preview/`（約 1100 行非測試）加 `TerminalUrlHover`／`TerminalUrlCard`。主行程那一包相依少（`public-ip-address`、proxy 設定來源、`remote-rpc-content-budget` 三個小相依），可以搬，這是搬得動的最小單位（其中位址防護 61 行加 metadata 116 行最有價值）。renderer 那邊綁 native-chat 的 `NativeChatLinkPeekProvider`、GitHub 路由 store、HoverCard UI 元件、ExecutionHostId，不建議搬。要動：Electron main 新增 IPC、SPA 新增 hover 元件。新增相依：無（用 Node 內建 `dns`、`net`、`fetch`；orca 的 HTML 解碼是否有第三方相依這次沒查）。量級 M。風險：連帶拖進 orca 的概念；MIT 授權需帶出處註記。

**(B) 在 Purdex 架構內重寫（建議）。** 動：`xterm-provider.ts` 在 `ILink` 補 `hover`／`leave` 並經 registry 轉給新的 `LinkHoverHandler`；SPA 新增一個 hover 卡片元件，沿用 Purdex 既有的彈出層與視覺語彙；Electron main 新增 `link-preview` IPC，參考 orca 的位址防護與限制數字（5 秒、1 MB、快取 10 分鐘）自行重寫。daemon 不動；iOS 不動。新增相依：無。量級 S～M。主要風險：hover 與 xterm 殘留 hover 狀態的邊角（orca 為此寫了三個 reset 檔，見第 4 節），要測；遠端主機上的 `localhost:3000` 這類連結抓不到（Electron 在使用者這台，位址防護本來也擋內網），所以這類連結不顯示卡片，只顯示網址本身。

**(C) 不做／只做一小部分。** 只加「複製連結」與 hover 時在底部狀態列顯示完整網址（對被折行或被 CJK 標點截斷的網址有用），不抓網頁。量級 XS。風險：無。

**建議與分期**：先 (C) 的小部分當第一個 PR（單擊或右鍵複製連結），再 (B)。
- PR1：xterm hover／leave 接線＋停留顯示網址本身的輕量卡（約 200 行）。
- PR2：Electron main 的 link-preview（位址防護、抓取、快取、IPC，約 500 行含測試）。
- PR3：卡片顯示標題、描述、縮圖，並讓 `RoomProse` 的 `<a>` 共用同一個卡片（約 300 行）。

## 8. 介面建議

- 卡片放在滑鼠停留的連結正上方或正下方（靠近視窗上緣時往下），寬度固定約 24 rem，內容由上到下：縮圖（有才顯示）、標題、站名與 favicon 同一行、描述（兩行截斷）。不寫「預覽」「連結」這類標籤，也不寫來源說明文字。
- 沒有抓到資料時只顯示網址，不顯示錯誤字樣。
- 沿用 Purdex 既有的浮層元件與 token（具體元件這次沒有逐一查，實作時以 `spa/src/components/` 既有 popover 為準）。
- 預設停留延遲 500 ms；游標移進卡片保持開啟，離開 120 ms 後關閉，與 orca 一致。
- 不做單擊動作選單，除非使用者要（見第 9 節）。

## 9. 風險與未決問題

1. 單擊要不要改成像 orca 那樣彈動作選單？目前 Purdex 單擊直接開分頁，在終端機選字或點進視窗時容易誤觸。建議：先不改，改成「Cmd＋單擊才開、單擊只選字」較貼近 Mac 終端機慣例（Ghostty、iTerm2 都是 Cmd 單擊）；這是行為變動，要你決定。
2. 預覽要不要預設開？會對任意網址發出請求（Electron 在使用者的 Mac 上），有隱私面。建議：預設開，但設定頁可關；位址防護照 orca 全做。
3. OSC 8 要不要做？Purdex 的終端機內是 tmux，OSC 8 是否會被 tmux 傳到 xterm 取決於 tmux 的 `hyperlinks` 設定，這次沒有實測。建議：先不做，等遇到實際需求。
4. 風險：`RoomProse` 的 `<a>` 在 Electron 的實際行為沒查，PR3 前要先查。

## 10. 證據索引

orca（repo 相對路徑）：
- `docs/site/content/docs/terminal.mdx`：Link actions、Predictive typing 兩節的使用者面描述。
- `src/renderer/src/components/terminal-pane/links/http/TerminalUrlCard.tsx`、`TerminalUrlHover.tsx`、`terminal-url-hover.ts`：停留卡片與停留計時。
- `src/renderer/src/components/terminal-pane/links/terminal-link-action-request.ts`、`gestures/terminal-link-click-behavior.ts`：單擊動作選單與三種行為。
- `src/renderer/src/components/native-chat/links/previews/`：卡片內容元件。
- `src/renderer/src/lib/pane-manager/terminal-input/terminal-linkifier-hover-reset*.ts`：xterm hover 殘留的修補。
- `src/main/link-preview/`（`link-preview.ts`、`link-preview-address-guard.ts`、`link-preview-page-metadata.ts`、`link-preview-page-fetch.ts`）：主行程抓取與防護。
- `src/shared/browser/link-preview.ts`：預覽資料型別。

Purdex：
- `spa/src/lib/terminal-link/`（`types.ts`、`registry.ts`、`xterm-provider.ts`、`register.ts`、`matchers/`、`openers/`）：連結偵測與開啟架構。
- `spa/src/hooks/useTerminal.ts`：掛 link provider 處（第 95 行）。
- `spa/src/components/settings/LinkDetectionSection.tsx`：設定頁。
- `spa/src/components/room/RoomProse.tsx`：對話檢視的 markdown 渲染。
- `spa/src/lib/open-browser-tab.ts`、`electron/browser-view-manager.ts`：內建瀏覽器。

---

# 第二部分：輸入預測與輸入偵測

使用者說的「輸入偵測」可能指兩件事，這一部分兩件都寫：(甲) 輸入預測（predictive local echo，遠端延遲時先在本機把打的字畫出來，等遠端回應再對齊），(乙) 輸入偵測（agent 或終端機是否處於可輸入狀態、送字前的檢查）。

## 1. 結論

(甲) 輸入預測：現在不做。理由有三：Purdex 的 PTY 前景永遠是 `tmux attach`，orca 的引擎會把 `tmux` 判為不預測的程式；使用者主要在對話檢視（走 typed 送字路徑，不經終端機）與 agent 的 TUI 輸入框打字，orca 的引擎遇到方框字元（TUI 框線）會棄權；Tailnet 直連的延遲通常不到 orca 的啟用門檻（30 ms 起算，見下），但沒有量過。建議先做一個只讀的 RTT 量測，量到數字再決定。若之後要做，走 (A) 搬 orca 的純 TS 引擎，量級引擎 L、整合 M。(乙) 輸入偵測：orca 的做法不必搬，Purdex 已有等價機制（probe 的 readiness／activity／shell_prompt，加 tmux 的 `if-shell` 條件寫入），只建議補一個 S 級小項。

## 2. orca 的功能面

輸入預測（`docs/site/content/docs/terminal.mdx`、`settings.mdx`、`mobile.mdx`）：

- 設定：Settings → Terminal → Remote predictive local echo，三種模式 Off（預設）、Auto、Always；預測文字樣式 Underline（預設）、Dim、None。可套用到全部遠端主機，也可逐主機覆寫（`hostSettingOverrides`）。手機端終端機也有同一組設定。
- 只用在「遠端」：SSH 連線與配對的 Orca Server runtime 才算（`remote-echo-host.ts` 的 `isRemotePredictiveEchoHost`；本機與本機 WSL 不算）。
- Auto：只有量到的往返時間夠高才顯示預測。Always：不看延遲，但要「提示符確認過會回顯」才預測。
- 密碼與隱藏游標畫面不預測（文件寫明）；程式裡以 `showCursor` 為真才預測（`grid-anchor.ts` 的 `hasValidGridCoords`）。
- 預測時機：只預測可印出的 ASCII 字元（0x20–0x7e）、退格、左右方向鍵；其餘輸入（Enter、Ctrl 組合、貼上、多位元組序列）都視為「邊界」，清掉預測（`policy.ts` 的 `classifyPredictiveInput`）。因此中文輸入法的輸出不會被預測。

輸入偵測（CLI 與送字前檢查）：

- `orca terminal wait --terminal <handle> --for tui-idle|exit --timeout-ms N`（`docs/site/content/docs/cli/reference.mdx` 第 242 行）：等一個 TUI agent 回到可輸入的閒置狀態。細節規則文件說見 CLI 概覽，實際在 `src/main/runtime/terminal/wait/`（約 60 個檔）。
- 啟動 agent 並送第一個 prompt 時會先確認前景真的是 agent、不是 shell（`launched-agent-write-guard.ts`）。

## 3. orca 的介面面

- 預測：沒有專屬面板；預測字元以疊在 xterm 上的覆蓋層（overlay）畫出，樣式隨設定（底線、變暗、無）。設定在 `components/settings/terminal/TerminalPredictiveEchoSetting.tsx`，放在 TerminalInteractionSection 裡。
- 輸入偵測：沒有使用者可見的介面，結果在 CLI 輸出（JSON）與 agent 狀態燈上體現。
- 狀態呈現：預測被證偽時，覆蓋層直接消失，沒有提示。

## 4. orca 的程式面

預測引擎（`src/shared/terminal/predictive-echo/`，非測試約 1500 行，另有 `engine.test.ts`、`row-reconcile.test.ts`）：

- 與框架無關：`PredictiveEchoEngine` 只吃 `TerminalGridSnapshot`（`contracts.ts`，列、欄、游標、`bufferType`、`getLine`、`showCursor`），桌面（`xterm-grid-snapshot.ts`）與手機（`mobile/.../predictive-echo-snapshot.ts`）各寫一個轉接。註解寫明零內部計時器：呼叫端只在 `getNextDeadlineAt() !== null` 時武裝一個一次性計時器。
- 預測：每個輸入轉成 `PredictionOp`（insert／backspace／左右移），在當前列的「基線」（`captureRowBaseline`）上模擬（`row-ops.ts`），得到要疊的格子（`PredictedCell`）。最多 64 個待確認操作（`MAX_PENDING_OPS`）。
- 對帳（`row-reconcile.ts`）：輸出被 xterm 解析後呼叫 `reconcile`，把「真實那一列」與「基線加前 N 個操作」比對；找到最長相符前綴就確認（commit），並用 `now - last.createdAt` 當一筆 RTT 樣本；一個都對不上就 `invalidateConfidence`：清空待確認操作、`predictionEpoch += 1`，覆蓋層隱藏。
- 「世代」（epoch）：新的預測世代必須等到有一個「可驗證的存活編輯」被確認才算受信（`epoch-promotion.ts`：確認的字元不能是 `*`、`#`、空白，避免把密碼遮罩的星號當成回顯）；未受信的世代只記錄、不顯示。這是 Always 模式「提示符確認過會回顯」的實作。
- 期限：預測的逾時 `max(500, min(3000, srtt*2.5+150))` ms，ack 寬限 `max(120, min(350, srtt*0.5+120))` ms（`policy.ts`）。
- Auto 的 RTT 閘（`rtt-gate.ts`）：平滑 RTT（EWMA，alpha 0.25）≥ 30 ms，或單次樣本 ≥ 50 ms，就啟用；要退出必須連續 4 個樣本 < 20 ms 且平滑值 < 20 ms（遲滯，避免抖動）。樣本只來自「真的有預測並被確認」的輸入。
- 排除程式清單（`DEFAULT_EXCLUDED_PROGRAMS`）：vim、nvim、vi、nano、emacs、less、more、man、**tmux**、screen、htop、top、btop、sudo、su、passwd、ssh、sftp、gpg、pinentry、fzf、lazygit、tig、mc、ranger。前景程式名由 agent 辨識流程餵入（`pane-agent-identity.ts` 呼叫 `setForegroundProgram`）。
- 其他關閉條件：視窗捲離底部（`viewportPinned`）、同步輸出模式（手機端 `synchronizedOutputMode`）、IME 組字中、replay 中、選取模式、方框字元（`isBoxDrawingOrBorderChar`，TUI 框線不覆寫）。
- 整合：`components/terminal-pane/pty-connection/predictive-echo/pane-predictive-echo-controller.ts`（320 行）掛在 `pane-transport-bootstrap.ts`，並包裝 transport 的寫入（`wrapRemoteDrivingWrites`）攔截快捷鍵、貼上等不經 `forwardPtyInput` 的直接寫入，視為邊界。覆蓋層 `terminal-predictive-echo-overlay.ts`（309 行）。
- 設定模型：`settings.ts` 的 `parsePredictiveEchoMode`，逐主機覆寫在 `shared/execution-host/host-setting-overrides.ts`。
- 測試：引擎與對帳有單元測試；xterm snapshot 轉接有測試。

輸入偵測：

- `tui-idle`：`tui-idle-evidence.ts` 的註解寫出證據分級：權威的 hook（agent 自己的 hook 說 done）→ 阻擋中的尾端畫面 → 強或安靜的就緒訊號 → 第一方 working 狀態 → 持續的弱就緒訊號。每種 agent 的「休息訊號」不同（`tui-agent-rest-signal.ts`：hook-done、合成標題、標題、ready-body、none；沒有訊號就退回「前景安靜」）。畫面否決（`screen-input-veto.ts`）可以推翻所有就緒層級。
- shell 就緒：`src/main/daemon/shell-readiness/`。啟動 shell 時用包裝過的 rcfile（zsh `.zshenv` 包裝、bash rcfile）在 shell 準備好時印出 `ESC ] 777 ; orca-shell-ready BEL` 標記（`daemon-shell-ready-marker.ts`）；`terminal-shell-prompt-phase.ts` 用 OSC 133（A／C／D 標記）追蹤 shell 是否停在提示符，只有乾淨的 C → D;0 → A 循環才算 `prompt`，其他可疑情況一律 `unknown`（註解說 app 也會印這些標記）。
- 寫入圍欄：`CMD_FENCED_WRITE`（`rust-pty-wire.ts`，frame 種類 0x03）在 payload 帶 `expectedFgPgid`（預期的前景行程群組 ID）；原生 PTY host 寫入時若 PTY 目前的前景群組不是預期值就丟棄，用在送終端機查詢回覆（`pty-startup-reply-delivery.ts` 在送出前讀前景群組）。目的：不要把回覆打到已經換成別的程式的前景。
- 輸入通道閉合：`daemon/sessions/session-input-path.ts`：PTY master 不再接受輸入時通知目前的檢視器，並讓呼叫端不要誤報已送達（`isSessionInputClosed`）。
- `launched-agent-write-guard.ts`：第一次寫 prompt 前要求新鮮的前景證明，之後 Enter 沿用，直到輸出出現 shell 回來的標記（`ESC[?2004`、`ESC]133;`）。

## 5. Purdex 現況

預測：無。終端機路徑是 SPA（xterm）經 WebSocket 連 daemon 的 `internal/terminal/relay.go`，relay 起一個 PTY 執行 `tmux attach`（`creack/pty`）。`spa/src/hooks/useTerminalWs.ts` 第 168 行的 `term.onData` 把輸入送往 relay。沒有 RTT 量測可用於預測（relay 有 WebSocket ping，每 30 秒，沒用於這個）。

偵測：

- `internal/agent/probe/`：`liveness.go`、`activity.go`、`readiness.go`（`CheckReadiness(agentType, target)`）、`shell_prompt.go`（`LooksLikeShellPrompt`，以畫面文字的提示符標記判斷，並有 `StripANSI`）。探針層刻意「笨」：只吐出畫面變化事件，由 agent module 決定狀態。
- 送字：`internal/module/conversation/typed_*.go`（submit、sendnow、recall、stages、keys ledger、locks）。`internal/tmux/send_keys_conditional.go` 用 `tmux if-shell -F` 讓「檢查」與「送鍵」發生在同一個 tmux server 連線（避免 server 重啟後 session 編號 `$N` 被重用，鍵打進別人的 pane），條件含 generation、session、非 copy-mode。`typed_sendnow.go` 註解寫明讀輸入框與送鍵之間有「使用者同時打字」的已知極小窗口。
- 另有 Claude Code mod（`cmd/pdx/plugin/purdex`）以 hook 回報 agent 狀態，這是比畫面文字更權威的證據，等同 orca 的 hook-done 分級；本次沒有逐檔讀 hook 到狀態的映射，標為沒讀到。

## 6. 落差對照表

| 項目 | orca | Purdex | 落差 |
|---|---|---|---|
| 輸入預測 | 有，Off／Auto／Always，引擎共用於桌面與手機 | 無 | 有；是否值得見第 7 節 |
| 延遲量測 | 用預測被確認的時間差當 RTT 樣本 | 無 | 若做預測要新增 |
| 前景程式排除 | 看 PTY 前景程式名；排除 tmux 等 | PTY 前景永遠是 tmux client，需 `pane_current_command` | 必須改寫 |
| agent 是否閒置 | 分級證據（hook→畫面→標題→安靜） | hook（mod）＋畫面探針，由 agent module 決策 | 概念等價，無須搬 |
| shell 是否在提示符 | OSC 133 狀態機加專用 rcfile 標記 | 畫面文字啟發式（`shell_prompt.go`） | Purdex 較脆弱，但 tmux 會吃掉部分 OSC 序列，搬過來不一定有效（未實測） |
| 寫入前檢查前景 | 內核層 fenced write（前景群組不符就丟棄） | tmux `if-shell` 檢查 generation／session／mode，不檢查前景程式 | 小：可加 `#{pane_current_command}` |
| 輸入通道閉合通知 | 有 | 未查 | 沒讀到 |

## 7. 移植路徑

### 輸入預測

**(A) 搬 orca 的引擎。** 搬 `src/shared/terminal/predictive-echo/` 全部（contracts、engine、policy、row-ops、row-reconcile、grid-anchor、epoch-promotion、rtt-gate；約 1500 行）。耦合：`settings.ts` 引用 orca 的 `ExecutionHostId`、`GlobalSettings`，要拆掉，改成 Purdex 自己的設定；引擎本身只依賴 `contracts.ts`，這是搬得動的最小單位。renderer 轉接（`xterm-grid-snapshot.ts`、覆蓋層 309 行加游標與樣式約 370 行、controller 320 行）綁 orca 的 `ConnectPanePtySession`、IME 路由、replay guard，要在 Purdex 的 `useTerminal`／`useTerminalWs` 上重寫。動：SPA；daemon 需新增一個把 `pane_current_command` 傳給前端的通道（目前是否已有，沒查）。Electron、iOS 不動（iOS 若有自己的終端機，沒有原始碼，不評估）。新增相依：無。量級 L。風險：Purdex 的 PTY 輸出是 tmux 重畫出來的，不是 shell 的直接回顯，xterm 最終畫面是否與 orca 預期的「該列直接變化」一致沒有驗證；tmux 在外層使用 alternate screen，引擎對 `bufferType` 只做相等比較，沒有明確排除（未實測）。agent TUI 輸入框常有框線，引擎會棄權，實際收益不明。

**(B) 重寫。** 不建議：引擎的價值在大量邊界情況（折行、寬字元、世代、對帳），重寫會重新踩一遍。

**(C) 不做，只做量測。** 新增一個「輸入到回顯」的 RTT 量測（SPA 端記錄 `onData` 到下一次 `term.write` 的時間，只存最近 N 筆，顯示在 Settings → Development），量到數字決定。量級 S。風險：無。

### 輸入偵測

**(A)** 不搬。orca 的 shell-ready 包裝要改使用者的 shell 啟動檔流程，Purdex 的 shell 是 tmux 起的，完全不同；tui-idle 的證據表綁 orca 的 agent 目錄（`TUI_AGENT_CONFIG`）。**(B)** Purdex 已有等價設計，不需要重寫。**(C)（建議）** 只補一項：在 `send_keys_conditional.go` 的條件格式加 `#{pane_current_command}` 比對，讓「使用者在送字窗口內離開 agent 回到 shell」時鍵不要打進去。量級 S，一個 PR（小於 150 行）。風險：不同 agent 的 `pane_current_command` 值不一（node、claude、codex），需要允許清單，這點沒有調查。

**建議與分期**：

- PR1：RTT 量測（SPA，約 150 行）。
- PR2（量到 Auto 會啟用才做）：搬引擎核心與測試（約 800 行，拆成兩個 PR）。
- PR3：SPA 轉接與覆蓋層、設定（Auto／Always／Off，預設 Off）。
- 另開：send-keys 前景指令圍欄（小）。

## 8. 介面建議

- 預測設定放在 Settings 的終端機區，一個三段式選擇（Off／Auto／Always）加一個樣式選擇，不加說明文字；預設 Off，與 orca 一致。若 Purdex 的連線是逐主機的，覆寫放在主機設定頁，不放在全域。
- 預測字元用底線畫（orca 預設），不做額外圖示。
- RTT 量測的數字顯示在 Settings → Development，不放在終端機畫面上。

## 9. 風險與未決問題

1. 你在終端機分頁裡實際會直接打字的情境有多少？如果幾乎都經對話檢視（typed 路徑）送字，預測沒有價值。建議：不做預測，先量 RTT。
2. 若使用者在 air26／air19 透過 Tailnet 連 mlab，RTT 通常多少？沒有量過。建議：做 PR1 量測後再決定，不憑感覺。
3. 輸入偵測要不要補 `pane_current_command` 圍欄？建議做，成本低。
4. 風險：引擎在 tmux 外層 alternate screen 下的行為完全未驗證，是 (A) 最大的未知。

## 10. 證據索引

orca：
- `src/shared/terminal/predictive-echo/`（`engine.ts`、`policy.ts`、`rtt-gate.ts`、`epoch-promotion.ts`、`grid-anchor.ts`、`row-reconcile.ts`、`contracts.ts`、`settings.ts`）：預測引擎。
- `src/renderer/src/components/terminal-pane/pty-connection/predictive-echo/`：桌面轉接、覆蓋層、遠端主機判斷。
- `mobile/src/terminal/document/engine/predictive-echo*.ts`：手機端轉接，證明引擎跨平台共用。
- `src/shared/execution-host/host-setting-overrides.ts`：逐主機覆寫。
- `src/main/runtime/terminal/wait/tui-idle-evidence.ts`、`src/shared/agent-status/title/tui-agent-rest-signal.ts`：tui-idle 證據分級。
- `src/main/daemon/shell-readiness/`（`daemon-shell-ready-marker.ts`、`terminal-shell-prompt-phase.ts`）：shell 就緒。
- `src/main/pty/rust-pty-host/rust-pty-wire.ts`（`KIND_CMD_FENCED_WRITE`）、`src/shared/terminal/pty/ingress/pty-startup-reply-delivery.ts`：前景群組圍欄寫入。
- `src/main/daemon/sessions/session-input-path.ts`：輸入通道閉合。
- `src/main/runtime/terminal/wait/launched-agent-write-guard.ts`：首次寫 prompt 前的前景證明。
- `docs/site/content/docs/terminal.mdx`、`settings.mdx`、`cli/reference.mdx`：使用者面說明。

Purdex：
- `internal/terminal/relay.go`：WebSocket 到 PTY（`tmux attach`）的 relay。
- `spa/src/hooks/useTerminalWs.ts`：`onData` 送輸入處。
- `internal/agent/probe/`：liveness、activity、readiness、shell_prompt。
- `internal/tmux/send_keys_conditional.go`：`if-shell` 條件寫入。
- `internal/module/conversation/typed_sendnow.go`、`typed_submit.go`：typed 送字路徑與已知窗口。

---

# 第三部分：語音聽寫

## 1. 結論

先不做自己的聽寫引擎（建議 (C)）。macOS 與 iOS 的系統聽寫都支援中文，Purdex 的輸入框若是標準文字輸入元件，系統聽寫就能直接用；orca 做自己的聽寫是為了跨平台（Windows、Linux、手機與桌面同時聽寫）、離線、可自選模型與詞彙表，這些對只有 Mac App 與 iOS App 的 Purdex 價值較低。需要的是使用者實測：用系統聽寫在 Purdex 的對話輸入框與終端機裡講繁體中文，看是否夠用。若不夠（技術名詞、檔名、按住說話快捷鍵、串流進終端機），再走 (B)：Electron 主行程跑 transcribe-cpp＋SenseVoice Small，量級 L；iOS 端另用系統 `SpeechTranscriber`，量級 M～L（iOS 原始碼不在這台主機，無法評估）。

## 2. orca 的功能面

來源：`docs/site/content/docs/settings.mdx` 的 Voice 一節、`mobile.mdx`、`remote-servers.mdx`。

- 開啟：Enable Voice Dictation／Set up。沒有可用模型時，Voice 依你的語言建議一個本機模型，Set up 會選定並下載、要求麥克風權限、啟用。
- 麥克風選擇：預設系統麥克風；選的麥克風不見時退回系統預設並顯示不阻擋的通知。
- 測試：錄一段、回放，模型就緒時顯示逐字稿。
- 靜音自動停止：30 秒、1 分鐘、2 分鐘、關；停止時保留已擷取的文字。
- 模式：Toggle（按快捷鍵開始／停止）、Hold（按住說話）、Auto（按住說話或輕按切換）。在瀏覽器頁面內只支援 Toggle 與 Auto，因為頁面內偵測不到按鍵放開。
- 語言：Whisper、SenseVoice、OpenAI 模型可選語言。
- 模型（`src/main/speech/model-catalog.ts`）：Parakeet TDT v3（推薦，歐洲多語，離線，約 740 MB）、Parakeet TDT v2（英文）、Parakeet Unified EN（英文串流）、Nemotron 3.5（串流，約 751 MB）、Zipformer 系列（雙語 ZH+EN 串流、中文串流、韓文；目錄裡已標 `replacedBy` 指向 SenseVoice，即被取代）、Paraformer Bilingual（中文方言＋英文）、Parakeet TDT-CTC JA、SenseVoice（中英日韓粵，自動語言偵測，約 253 MB）、Whisper Tiny（90 多種語言，約 46 MB，準確度低）、Whisper Large v3 Turbo（約 886 MB）、雲端 GPT Transcribe（要 OpenAI 金鑰）、以及 OpenAI 相容的自訂服務。
- 其他：是否用 GPU、個人或儲存庫詞彙表、去除口頭禪詞；可在語音就緒前預先載入模型（開了聽寫後先載入，有「Unload Speech Model」可釋放記憶體）。
- AI 清理（預設關）：用你選的 agent 修標點與口語修正，送出前會詢問；失敗或逾時就插入原文。
- 聽寫浮標（pill）：顯示已確認與待確認的字，可完成或取消；本機模型在你停頓時分段插入；轉寫失敗可重試錄音；聽寫中按 Enter 或送出，會等字出來才送。
- 插入位置：聚焦的輸入欄位。程式裡的目標型別（`dictation-insertion-target.ts`）有：對話組合框（composer）、終端機 pane（以貼上方式插入，可再補 Enter）、瀏覽器頁內欄位、`input`／`textarea`、`contentEditable`。聽寫開始後切換分頁，文字仍回到開始時的 pane。
- 手機：iOS 26 以上與 Android 可在手機上轉寫，電腦當後備；手機、桌面與配對的 web client 可同時聽寫；浮標可跨畫面。手機 Live 模式下，聽寫文字插入目前終端機但不替你按 Enter。
- 限制：純伺服器安裝沒有聽寫（`remote-servers.mdx`：server-only 安裝沒有瀏覽器 pane、聽寫與 web client，因為這些隨桌面 App 提供；但 package 安裝的伺服器會使用已安裝的套件跑聽寫，兩句話略有出入，沒有進一步釐清）。

## 3. orca 的介面面

- 設定頁：`components/settings/voice/`（約 20 個檔：`VoicePane.tsx`、`VoiceSpeechModelSection.tsx`、`VoiceDictationLanguageSetting.tsx`、`VoiceMicrophoneSetting.tsx`、`VoiceMicrophoneTestPanel.tsx`、`VoiceSilenceStopSetting.tsx`、`VoiceVocabularySetting.tsx`、`VoiceCleanupSettings.tsx`、`VoiceSpeechGpuSetting.tsx`）。
- 聽寫浮標：`components/dictation/DictationIndicator.tsx`、`DictationPillShell.tsx`、`DictationSetupPill.tsx`、`DictationPillFailure.tsx`、`DictationCleanupNoticePill.tsx`、`DictationGrapes.tsx`（音量視覺化）；位置由 `dictation-pill-anchor.ts` 決定。
- 狀態：設定中、聆聽中（顯示已確認＋待確認字）、失敗（可重試）、清理提示。由 `dictation-session-machine.ts` 的狀態機驅動。
- 首次使用有功能提示對話框（`feature-tips/VoiceDictationTipDialog.tsx`）。
- 手機端：`mobile/src/session/MobileSessionCommandDock.tsx`（麥克風按鈕）、`mobile/src/terminal/session/input-controls/`、`mobile/src/storage/dictation-engine-preference.ts`（引擎偏好 `automatic` 等，存在手機端）。

## 4. orca 的程式面

- 引擎：`transcribe-cpp@0.6.0`（`package.json`），平台原生套件 `@transcribe-cpp/darwin-arm64-metal`、`darwin-x64-cpu`、`linux-*-cpu-vulkan`、`win32-x64-cpu-vulkan`。orca 的 `native/` 目錄沒有轉寫相關的原生碼（那裡是 computer-use、menu-bar、PTY host 等），轉寫引擎是第三方 npm 套件。
- 行程：轉寫在 Electron `utilityProcess` 裡（`src/main/speech/stt-worker-utility-process.ts`，行程名稱 "Orca Speech"），主行程以訊息通訊（`stt-worker-process.ts` 的 `init`／`open`／`feed`／`stop`／`discard`／`attach-audio`），音訊可經 MessagePort 直送；卡在原生解碼時可整個殺掉重啟；有 CPU 備援（`stt-worker-cpu-fallback.ts`）與 GPU 失敗標記（`stt-gpu-failure-marker.ts`）。
- 管線：`stt-service.ts`、`stt-session-*.ts`（開始、預熱、停止、狀態）、`stt-vad-pause-segmenter.ts`（以 VAD 偵測停頓分段）、`stt-offline-audio-chunker.ts`、`stt-audio-resample.ts`（重採樣到 16 kHz）、`stt-live-decode.ts`。
- 模型下載：`speech-model-gguf-downloads.ts` 內是 `[repo, revision, 檔名, 位元組數, sha256]` 表，來源 HuggingFace（`handy-computer/*-gguf`，固定 revision 與雜湊），Q8_0 量化；`model-manager.ts`、`speech-model-http-download.ts`、`speech-model-dir-swap.ts` 負責下載與原子換目錄；`model-cache-path.ts` 處理快取路徑（含 Windows 非 ASCII 路徑的改道）。
- 雲端選項：`openai-transcription-client.ts`、`openai-compatible-speech-provider-store.ts`、金鑰存放 `openai-api-key-store.ts`。
- 清理：`dictation-cleanup-service.ts`（交給選定 agent）。
- 跨裝置機制：RPC 方法 `speech.models.list/download/delete`、`speech.dictation.setup/start/chunk/finish/cancel`、`speech.openAiKey.*`（`src/main/runtime/rpc/methods/speech/speech.ts`）；手機與 web client 把音訊分塊送到桌面轉寫，也就是「電腦當後備」的實作。手機端本機轉寫在 `mobile/packages/expo-two-way-audio/ios/OnDeviceSpeechSession.swift`：`SpeechTranscriber.isAvailable` 時用 iOS 26 的 `SpeechTranscriber`（`.progressiveTranscription`），否則用鍵盤聽寫模型。
- 插入：`dictation-insertion-target.ts`（目標註冊表）、`dictation-composer-registry.ts`、終端機走 `use-terminal-dictation-insert-event.ts` → `handleTerminalProgrammaticTextPaste`，也就是模擬貼上（bracketed paste），之後的 Enter 有延遲邏輯。
- 快捷鍵：`src/shared/keybindings/window-shortcut-dispatch.ts` 依 `dictationShortcutMode` 分 `auto`／`hold`／`toggle`；預設按鍵這次沒有查。
- 沒查到：實際記憶體與延遲數字（文件與程式註解沒有量測值，模型檔案大小已列於上，執行時記憶體沒查）、繁體中文處理（`src/shared/speech` 只有 `zh`、`yue`，唯一提到 `zh-Hant` 的是把介面語言對應到評分語言 `zh` 的測試）。

## 5. Purdex 現況

- 沒有聽寫功能。搜尋 `dictat|speech|whisper|SpeechRecognition`，命中只有 deck 的 `deck-speech`（語音泡泡類的顯示，與語音輸入無關）。
- Electron 殼：`electron/entitlements.mac.plist` 沒有音訊輸入的權限；`electron/` 底下搜尋 `NSMicrophone` 沒有結果。若要錄音，需要新增麥克風權限宣告與使用說明字串。
- 輸入元件：xterm 用隱藏的 textarea 接輸入，系統聽寫是否能插入需實測（未驗證）；對話輸入框的元件這次沒有逐一查。
- iOS：原始碼不在這台主機，不評估。
- 使用者情境：繁體中文為主、Mac 與 iPhone。

## 6. 落差對照表

| 項目 | orca | Purdex | 落差 |
|---|---|---|---|
| 本機轉寫引擎 | transcribe-cpp，utilityProcess，Metal | 無 | 有，L |
| 中文模型 | SenseVoice、Whisper turbo、Paraformer | 無 | 有；繁體輸出未處理（orca 也沒有） |
| 模型下載與驗證 | HF 固定 revision＋sha256＋原子換目錄 | 無 | 有；可照搬流程 |
| 快捷鍵與按住說話 | Toggle／Hold／Auto | 無 | 有 |
| 插入目標 | 組合框、終端機、瀏覽器、input、contentEditable | 無 | 有 |
| 手機聽寫 | iOS 26 SpeechTranscriber＋電腦備援 | 無（原始碼不在） | 不評估 |
| 麥克風權限 | 有 | entitlements 無 | 要新增 |
| 系統聽寫 | 不依賴 | 可直接用（未驗證在 Purdex 的元件裡可用） | 這是不做的理由 |

## 7. 移植路徑

**(A) 搬 orca 的程式碼。** 可搬的單位：`src/main/speech/` 的下載與驗證邏輯（`speech-model-http-download.ts`、`speech-model-dir-swap.ts`、gguf 表），以及 STT worker（`stt-worker*.ts`、`stt-transcribe-cpp-recognizer.ts`、`stt-vad-pause-segmenter.ts`）。耦合：`model-catalog.ts` 與 `src/shared/speech/` 型別、`runtime` RPC 方法、設定 store、`openai-*`、cleanup 服務；renderer 的 `components/dictation/` 綁 orca 的 zustand 切片與 composer registry。主行程半邊（約 40 個檔）相對獨立，但仍要自己接 IPC 與設定。動：Electron main（utilityProcess 與 IPC）、SPA（浮標、設定頁、插入）、entitlements；daemon 不動；iOS 另議。新增相依：`transcribe-cpp` 與 darwin-arm64-metal 套件，加 AudioWorklet 擷取。量級 XL（完整）或 L（只做 SenseVoice＋Toggle＋插入到對話輸入框）。風險：打包原生模組進 Electron App（簽章、notarize、`asarUnpack`）、模型授權（SenseVoice 與 Whisper 的授權條款這次沒有逐一查，orca 目錄裡的 `licence` 欄位可作起點）。

**(B) 重寫（若真的要做，建議這條）。** 範圍縮小：只做 macOS、只一個預設模型（SenseVoice Small，約 253 MB，中文可用且小）、只做 Toggle 與按住說話、只插入到聚焦的輸入元件與終端機（走 xterm 的貼上路徑）。放在 Electron：使用者坐的那台 Mac 才有麥克風與模型，daemon 在遠端主機（含 16 GB 共用的 mlab）不該載模型；多台主機各載一份也不合理。daemon 不動。模型放 `app.getPath('userData')`，不放 repo 或 `~/Workspace`。量級 L。風險：Mac 的記憶體占用（SenseVoice Small 載入後約多少沒量；Whisper turbo 886 MB 檔案在 16 GB 機器上共用時要小心）；繁體輸出：SenseVoice 與 Whisper 對中文傾向輸出簡體，Purdex 要加簡轉繁（例如 OpenCC 一類，相依與授權未評估）才合用。

**(C) 不做（建議先走這條）。** 使用 macOS 與 iOS 的系統聽寫。工作：確認 Purdex 的對話輸入框與 xterm 的輸入元件可接受系統聽寫插入；若有問題修元件。量級 S 以下。iOS 無需動作（鍵盤的聽寫鈕）。風險：系統聽寫在終端機裡插入的時機與 bracketed paste 的互動沒有實測；無法自訂詞彙；網路依賴（macOS 聽寫在 Apple Silicon 上多為本機，iOS 視語言而定，這點沒有驗證）。

**建議與分期**：先 (C)，由使用者實測一週；覺得不夠才開 (B)。(B) 若開工：
- PR1：Electron main 的麥克風權限、utilityProcess 轉寫 worker、模型下載（含 sha256）與 IPC（約 700 行，需拆成兩個 PR）。
- PR2：SPA 設定頁（啟用、模型下載進度、麥克風）與全域快捷鍵（Toggle）。
- PR3：浮標與插入到對話輸入框。
- PR4：插入到終端機（走貼上路徑）。
- PR5：簡轉繁。
- iOS 另案，改用 `SpeechTranscriber`，原始碼不在這台主機，由 iOS 專案自己評估。

## 8. 介面建議

- 不新增常駐按鈕。設定頁加一個「語音」區，內容：啟用開關、模型（一個選擇）、麥克風（一個選擇），不加說明文字。
- 聽寫中的狀態用浮在輸入框旁的小浮標（音量條加已出現的字），不另外開面板；完成或取消用浮標上的兩個圖示按鈕。
- 快捷鍵放在 Purdex 既有的快捷鍵設定頁，與其他快捷鍵同列。
- 對話輸入框是主要插入目標；終端機次要。

## 9. 風險與未決問題

1. 系統聽寫對你夠用嗎？建議：先實測一週再決定要不要做自己的。
2. 若做：要簡體轉繁體嗎？建議要，且在 SenseVoice 輸出後做字詞層級轉換，而不是靠模型。
3. 若做：模型 253 MB 放在使用者的 Mac 上可以嗎？建議可以，只放 `userData`，不放共用目錄。
4. 若做：要不要雲端 fallback？建議不要，Purdex 不做雲端服務。
5. 風險：原生模組的簽章與 notarize（Purdex 目前有 `electron/entitlements.mac.plist`，ad-hoc 簽章的相關已知議題在記憶中有記錄），要在 PR1 之前先小規模驗證。
6. 沒查到：記憶體與延遲實測、繁體輸出行為、授權條款、iOS 端的實作。

## 10. 證據索引

orca：
- `docs/site/content/docs/settings.mdx`（Voice 一節）、`mobile.mdx`、`remote-servers.mdx`：使用者面說明。
- `src/main/speech/model-catalog.ts`、`speech-model-gguf-downloads.ts`：模型目錄、來源與雜湊。
- `src/main/speech/stt-worker-utility-process.ts`、`stt-worker-process.ts`、`stt-transcribe-cpp-recognizer.ts`、`stt-vad-pause-segmenter.ts`：轉寫行程與管線。
- `src/main/speech/model-manager.ts`、`speech-model-http-download.ts`、`speech-model-dir-swap.ts`、`model-cache-path.ts`：模型下載與放置。
- `src/main/runtime/rpc/methods/speech/speech.ts`：手機與 web 使用的 RPC 方法。
- `src/renderer/src/components/dictation/`、`components/settings/voice/`：浮標與設定頁。
- `src/renderer/src/components/dictation/dictation-insertion-target.ts`、`components/terminal-pane/input/paste/use-terminal-dictation-insert-event.ts`：插入目標與終端機插入。
- `src/shared/keybindings/window-shortcut-dispatch.ts`、`src/shared/speech/dictation/dictation-shortcut-mode.ts`：快捷鍵模式。
- `mobile/packages/expo-two-way-audio/ios/OnDeviceSpeechSession.swift`、`mobile/src/storage/dictation-engine-preference.ts`：手機端本機轉寫與引擎偏好。
- `package.json`：transcribe-cpp 與平台套件版本。

Purdex：
- `electron/entitlements.mac.plist`：目前沒有音訊輸入權限。
- `spa/src/hooks/useTerminal.ts`：xterm 輸入端。
- `spa/src/lib/conversations/deck-speech.ts`：與聽寫無關的 deck 語音泡泡（排除項）。
