# 編輯器止血 第 5 期（補強）實作 plan

Spec：`docs/specs/2026-12-21-editor-stop-bleeding-spec.md` §7.3（「Markdown 600 KB 上限、`.mdx`／`.markdown` 與更多語言、PDF 預覽在真 App 驗證後修、Monaco 主題（#362）」）。任務另外指定三項：Monaco 繁中語言包、#4025（混合行尾）、diff 收合時的 "TextModel got disposed"。600 KB 的出處是 `docs/research/2026-12-21-orca-study/25-file-tree-and-editor.md:51`（C3）：超過就先開原始碼，使用者可以自己切回 Live Mode。

四張 PR，彼此獨立，依序開：**5a** Live Mode 大小上限＋語言對照 → **5b** Monaco 主題＋繁中語言包 → **5c** 混合行尾提示＋diff 清理 → **5d** PDF（先驗證，做法待 lead 決定，本檔只寫驗證）。都是 SPA；只有 5d 可能動 `electron/`。

## 現況（2026-12-27 盤點，行號以現場為準）

- Live Mode 閘門：`components/editor/hooks/useLiveModeGate.ts`，對 `savedContent` 跑 `assessMarkdownRoundTrip`（`lib/markdown/round-trip-safety.ts`，`marked` 全文詞法分析），不安全就 `forcesRaw` 並給 `reason`；blocker 的文案在 `editor.live_mode.blocker.*`（`NAMED_BLOCKERS`）。**沒有大小上限**。`EditorPane.tsx:119` 依它決定預設模式，`rawReason` 顯示在 `EditorToolbar`；使用者明確選的模式優先於閘門（spec 2.3），所以「仍然開啟」就是工具列現有的模式切換，不另做按鈕。
- 語言：`lib/editor-language.ts` `detectLanguage` 只取最後一個 `.` 後的字。沒有 `.markdown`、`.mdx`，也沒有用檔名判斷（`Dockerfile`、`Makefile`、`.env`、`go.mod`）。`tsx`／`jsx` 對到 `typescriptreact`／`javascriptreact`，**Monaco 沒有這兩個語言 id**（`node_modules/monaco-editor/esm/vs/basic-languages/` 只有 `typescript`、`javascript`），所以 `.tsx`／`.jsx` 在 Monaco 裡沒有上色。`EditorStatusBar.tsx:35,37` 的語言選單也列了這兩個 id，buffer 的 `language` 會被存下來。Monaco 有 `mdx`、`dockerfile`、`ini`、`xml`、`graphql`、`lua`、`scss`、`less`、`toml` 沒有。
- 主題：`MonacoWrapper.tsx:12-21` 寫死 `purdex-dark`（`base: 'vs-dark'`，只改兩個顏色），在 `handleBeforeMount` 註冊；`DiffView.tsx:21` 寫死 `vs-dark`。Purdex 主題：`stores/useThemeStore.ts`（`activeThemeId`、`customThemes`），內建 `dark`／`light`／`nord`／`dracula`（`lib/register-themes.ts`），token 在 `lib/theme-tokens.ts`（hex 或 `rgba(...)`），**沒有亮／暗旗標**。
- 語系：Monaco 在 `components/editor/monaco-setup.ts`（`import * as monaco from 'monaco-editor'`），由 `monaco-lazy.tsx` 首次使用時動態載入。Monaco 0.55.1 ESM 的 `localize(index, fallback)` 在呼叫當下讀 `globalThis._VSCODE_NLS_MESSAGES`（`esm/vs/nls.js`、`esm/vs/nls.messages.js`），沒有就用英文；`esm/nls.messages.zh-tw.js` 設定兩個全域：`_VSCODE_NLS_MESSAGES` 與 `_VSCODE_NLS_LANGUAGE = "zh-tw"`（`nls.js` 的 pseudo-locale 判斷在模組求值時讀後者）。很多標籤在模組求值時就算好，所以要在 `import('monaco-editor')` **之前**載入。App 語系：`stores/useI18nStore.ts` `activeLocaleId`（內建 `en`、`zh-TW`，可匯入自訂）。
- 行尾：`stores/useEditorStore.ts:121` `detectEol` 有一個 CRLF 就算 `crlf`；`sourceEol` 開檔時記一次。Monaco 建 model 時把混合行尾統一成多數那一種（#4025 已實測：`createModel('a\r\nb\nc\n').getValue()` 是 `a\nb\nc\n`），`onChange` 回來的內容已經統一，存檔原樣寫出。Live Mode 已經擋混合行尾（`round-trip-safety.ts` `hasMixedLineEndings` → `mixed-eol`）。
- diff：`DiffView.tsx` 是唯一的 `DiffEditor` 包裝，用在 `git-review/FileDiff.tsx:103`（`stop()` 在卸載前 `ed.setModel(null)` 再 dispose 兩個 model，`:88-97`）與 `EditorPane.tsx:308,310`（衝突比對、showDiff，**沒有任何清理**）。`@monaco-editor/react` 的 DiffEditor 卸載時先 dispose model 再 dispose editor，editor 還握著 model，Monaco 就丟 "TextModel got disposed"。React 卸載時祖先的 effect cleanup 先於子孫，所以 DiffView 自己的 cleanup 會在 DiffEditor 之前跑（FileDiff 的繞法就靠這個）。
- PDF：`PdfPreviewPane.tsx` 把檔案讀成 blob URL，放進 `<iframe sandbox="">`；主視窗 `electron/window-manager.ts:24-29` 的 webPreferences 沒有 `plugins`。

## PR 5a：Live Mode 大小上限＋語言對照（預估 250 行）

### 5a-1 大小上限

- `useLiveModeGate.ts`：UTF-8 位元組數 `> LIVE_MODE_MAX_BYTES`（`600 * 1024`，與 orca 相同的位元組語意）時直接回 `{ safe: false, blockers: ['too-large'] }`，**不跑詞法分析**（大檔的成本就在這裡）。量法 `utf8Bytes(s)`：`s.length * 3 <= 上限` 一定不超過、`s.length > 上限` 一定超過（UTF-8 每個 UTF-16 單位 1～3 位元組），只有中間才用 `TextEncoder` 實算。`NAMED_BLOCKERS` 加 `too-large`，語系檔加 `editor.live_mode.blocker.too-large`（「檔案超過 600 KB」）。
- 不另做「仍然開啟」按鈕：工具列的模式切換就是（使用者選的模式優先於閘門）。

### 5a-2 語言對照

- `detectLanguage`：先看檔名（小寫）再看副檔名。檔名表：`dockerfile` → `dockerfile`、`makefile`／`gnumakefile` → `plaintext`（Monaco 沒有 makefile，保留現狀但明列）、`.env` 與 `.env.*` → `ini`、`go.mod`／`go.sum` → `plaintext`。副檔名加：`markdown`／`mdown`／`mkd` → `markdown`、`mdx` → `mdx`（MDX 不是 Tiptap 能保住的 markdown，給 Monaco 的 `mdx` 上色、只走原始碼）、`xml`、`svg` → `xml`、`ini`／`cfg`／`conf` → `ini`、`toml` → `ini`（最接近的上色）、`graphql`／`gql`、`lua`、`scss`、`less`、`bash`／`zsh` → `shell`、`mjs`／`cjs` → `javascript`、`mts`／`cts` → `typescript`、`cs` → `csharp`、`dart`、`scala`、`r`、`ps1` → `powershell`、`proto` → `protobuf`、`tf`／`hcl` → `hcl`、`vue` → `html`。
- `tsx`／`jsx` 的上色：`detectLanguage` 的回傳值與狀態列選單**不改**（buffer 已經存著這兩個 id）；在交給 Monaco 的地方（`MonacoWrapper`、`DiffView`）用一個小函式 `monacoLanguageId(lang)` 把 `typescriptreact` → `typescript`、`javascriptreact` → `javascript`，其餘原樣。放在 `editor-language.ts`。
- `text-metrics.ts` 的副檔名清單不動（只管字數）。

### 5a 測試

- `useLiveModeGate` 測試：剛好 600 KB（位元組）不擋、多一個位元組擋；20 萬個繁中字（600,000 位元組，未超過 614,400）不擋、205,000 個要擋（字元數遠低於上限，證明量的是位元組）；blocker 是 `too-large`，且**沒有呼叫** `assessMarkdownRoundTrip`（mock 它）。語系完整性測試自然涵蓋新 key。
- `editor-language.test.ts`：檔名優先（`Dockerfile`、`path/to/Dockerfile`、`.env.local`）、每個新副檔名、大小寫、`monacoLanguageId` 兩個轉換與原樣。
- `MonacoWrapper.test.tsx`：`language="typescriptreact"` 時交給 Monaco 的是 `typescript`。
- `EditorPane`：600 KB 以上的 `.md` 開成 raw、`rawReason` 是大小那句；切到 Live Mode 仍可切。

## PR 5b：Monaco 主題＋繁中語言包（預估 300 行）

### 5b-1 主題（#362）

- 新檔 `lib/monaco-theme.ts`：`monacoThemeFor(themeId, tokens)` 回 `{ id: 'purdex-' + themeId, data }`。`base` 由 `surface-primary` 的相對亮度決定（> 0.5 用 `vs`，否則 `vs-dark`），自訂主題也適用，不加亮暗旗標。顏色：`editor.background` ← `surface-primary`、`editor.foreground` ← `text-primary`、`editor.lineHighlightBackground` ← `surface-hover`、`editor.lineHighlightBorder` ← `#00000000`（保留現在「只有底色、沒有框線」的樣子；Monaco 只要主題定義了這個色就畫 2px 框，`currentLineHighlight.js:192-196`，同色也會畫）、`editor.selectionBackground` ← `accent-muted`、`editorCursor.foreground` ← `accent`、`editorLineNumber.foreground` ← `text-muted`、`editorLineNumber.activeForeground` ← `text-secondary`、`editorWidget.background` ← `surface-elevated`、`editorWidget.border` ← `border-default`、`diffEditor.insertedTextBackground` ← `status-success`、`diffEditor.removedTextBackground` ← `status-error`；Monaco 規定這兩色不可不透明（`editorColors.js:76-77`），token 沒有 alpha 時補 `33`（light 主題就是不透明的）。`rules: []`（語法色沿用 base）。token 的 `rgba(...)`／`#rgb` 轉成 Monaco 吃的 `#rrggbb[aa]`（`toMonacoColor`，轉不了就略過該色，不丟例外）。
- **主題的同步放在 `monaco-setup.ts`**（已經在 lazy 路徑裡、手上有 `monaco`）：`syncMonacoTheme(monaco)` 在 setup 時對目前主題 `defineTheme`＋`setTheme`，並 `useThemeStore.subscribe` 在 `activeThemeId` 或該主題的 tokens 變動時再 `defineTheme`＋`setTheme`。zustand 的 subscribe 是同步的，在 React 重畫之前就定義好，所以元件之後拿新 id 呼叫 `setTheme` 時主題已存在。**不用 `@monaco-editor/react` 的 `useMonaco()`**：它會自己 `loader.init()`，可能搶在「先載語言包、再載 `monaco-setup`」之前啟動 Monaco，也會違反 `monaco-lazy.guard.test.ts`（value-import `@monaco-editor/react`）。`lib/monaco-theme.ts` 只放純函式，不 import monaco。
- `MonacoWrapper` 與 `DiffView`：`theme={monacoThemeId(activeThemeId)}`（從 `useThemeStore` 讀，純字串）。舊的 `PURDEX_THEME_ID`／`PURDEX_THEME_DATA` 與 `handleBeforeMount` 裡的 `defineTheme` 拿掉。
- Monaco 的 `setTheme` 是全域的，所有編輯器同一個主題，正好跟 App 一致。

### 5b-2 繁中語言包

- `monaco-lazy.tsx`：載入 `./monaco-setup` 之前，`useI18nStore.getState().activeLocaleId` 對到 Monaco 的語言包（`zh-TW` → `zh-tw`；其他內建或自訂 locale 不對應 → 不載入，維持英文）時先 `await import('monaco-editor/esm/nls.messages.zh-tw.js')`。對照表只放 `zh-TW`（App 目前只有 en／zh-TW 兩個內建語系）。
- 語言包是載入時決定的：Monaco 已經載入後才換 App 語系，Monaco 的選單要重新整理後才會換。不做熱切換（Monaco 不支援），在設定頁不加說明（照「不加次要說明」的原則）。
- `monaco-lazy.guard.test.ts` 守的是「Monaco 只在 lazy 路徑載入」，動態 import 加在同一個 lazy 函式裡，不違反；動手前先讀它確認。

### 5b 測試

- `monaco-theme.test.ts`：四個內建主題的 base（light → `vs`，其餘 `vs-dark`）、`rgba(189, 147, 249, 0.2)` → `#bd93f933`、`#abc` → `#aabbcc`、轉不了的值被略過、id 隨主題、四個內建主題的 diff 兩色都帶 alpha。
- `monaco-setup` 的主題同步（假 monaco）：setup 時 define＋setTheme 目前主題；切 `activeThemeId`、改自訂主題 tokens 都會再 define＋setTheme，且 define 在 setTheme 之前。
- `MonacoWrapper`／`DiffView` 測試：切換 `activeThemeId` 後交給 Monaco 的 `theme` 跟著變。`monaco-lazy.guard.test.ts` 照跑。
- `monaco-lazy` 測試：`activeLocaleId = 'zh-TW'` 時語言包在 `monaco-setup` 之前被 import（記錄 import 順序），`en` 時不 import。

## PR 5c：混合行尾提示＋diff 清理（預估 250 行）

### 5c-1 混合行尾（#4025）

- 不逐行還原：要在每次編輯後把 Monaco 的行對回原檔的行，成本與風險都不小，換來的只是 git diff 少幾行；內容本身不掉。做法是**讓它看得到**：
  - `EditorEol` 型別不改。
  - 統一的目標**照 Monaco 的規則另算**，不用 `buffer.eol`（開檔時 `detectEol` 只要有一個 CRLF 就是 `crlf`，直到第一次 `onChange` 才重算）：`pieceTreeTextBufferBuilder.js:21-30`，CR 開頭的行尾（CRLF＋單獨 CR）超過全部行尾的一半就是 CRLF，否則 LF。新函式 `mixedEolTarget(content)` 放 `useEditorStore.ts` 旁，開檔時記成 `sourceMixedEol: 'crlf' | 'lf' | null`（null＝不混合）。
  - `EditorStatusBar`：`sourceMixedEol` 不是 null 時行尾那格顯示「混合」，`title` 寫出「存檔時會統一成 {CRLF|LF}」。
  - 只開不改不會寫檔（現況），所以不擋存檔、不跳對話框。
- `round-trip-safety.ts` 的註解「Monaco 吐回 model 裡的 bytes」與實際不符，順手改正（行為不動，Live Mode 照樣擋混合行尾）。

### 5c-2 diff 清理（layla 已同意跨線改 `FileDiff.tsx` 這幾行）

- **已重現（2026-12-27，Electron 41.0.4）**：直接卸載 `DiffView` 3/3 噴 `Uncaught Error: TextModel got disposed before DiffEditorWidget model got reset`；卸載前先 `setModel(null)` 再 dispose（FileDiff 的做法）3/3 沒有錯誤。PR 說明附上。
- `DiffView.tsx`：自己包一層 `onMount`（記下 editor，再呼叫外面給的 `onMount`），`useEffect` cleanup 裡 `const m = ed.getModel(); ed.setModel(null); m?.original.dispose(); m?.modified.dispose()`。祖先的 cleanup 先跑，所以在 DiffEditor 自己 dispose 之前。
- `FileDiff.tsx` `stop()` 拿掉最後四行（`getModel`／`setModel(null)`／兩個 `dispose`）與那行註解；其餘（存位置、拆 zone、listener、ResizeObserver）不動，順序仍是「先拆 zone 再放掉文字」（FileDiff 是 DiffView 的祖先，它的 cleanup 先跑）。**git-review 其他檔與既有測試的斷言都不改**；PR 說明點名這個跨線改動。

### 5c 測試

- `useEditorStore` 測試：`a\r\nb\nc\n`（CRLF 少數）→ `'lf'`、`a\r\nb\r\nc\n`（CRLF 多數）→ `'crlf'`、一比一 → `'lf'`；純 CRLF、純 LF → null；reload 後重算。
- `EditorStatusBar` 測試：混合時顯示「混合」與 `title`。
- `DiffView.test.tsx`：掛上再卸載，cleanup 在假的 DiffEditor 的 dispose 之前呼叫了 `setModel(null)`，且兩個 model 各 dispose 一次（不重複）；外面給的 `onMount` 仍被呼叫。
- `FileDiff.test.tsx` 照跑（不改斷言）；PR 層 related 清單列入 `components/git-review/FileDiff.tsx` 與它的測試。
- **修正後用真的 Monaco 再驗一次**：同一支隱藏視窗腳本對修好的 `DiffView` 跑三條路徑（直接卸載 `DiffView`、帶 FileDiff 那種 `onMount` 的卸載、EditorPane 的 showDiff 開關），各 3 次，斷言沒有 uncaught error；結果與腳本位置寫進 PR 說明（假 DiffEditor 的單元測試只證明呼叫順序）。

## PR 5d：PDF 預覽（lead 2026-12-27 定案：做法 A `<embed>`）

- **驗證結果（2026-12-27，Electron 41.0.4／Chromium 146，主視窗同樣的 webPreferences，blob URL 載入假 PDF）**：現況 `<iframe sandbox="">` 整片空白（主程序 `ERR_BLOCKED_BY_CLIENT`）；`<iframe>` 不帶 sandbox 與 `<embed type="application/pdf">` 都畫得出來；`plugins: true` 對三者都沒有影響（不必加）。畫得出來時檢視器是獨立的 `chrome-extension://` frame、獨立程序；不帶 sandbox 的 iframe 外層 blob frame 與父頁面同源（父頁面可存取它的 document），`<embed>` 沒有 `contentWindow`。repo 裡沒有 `pdfjs-dist`。
- 驗證步驟（留作紀錄）：用隱藏視窗 Electron 在主視窗同樣的 webPreferences（`contextIsolation`、`sandbox: true`、無 `plugins`）下開一份假 PDF，分別試：現況（`<iframe sandbox="">` + blob URL）、`<iframe>` 不帶 sandbox、`<embed type="application/pdf">`、`plugins: true` 時的前三者、pdf.js（若要評估，只看 bundle 大小與能否在無外網下載入）。每種記：畫得出來嗎、截圖、要放寬什麼（iframe 沙箱、主視窗 plugins、多載入的程式碼）、PDF 裡的 JavaScript／連結能做到什麼。
- 回報過的四種做法：A `<embed type="application/pdf">`、B `<iframe>` 拿掉 sandbox、C pdf.js、D 交給系統程式。**lead 選 A**：不改 `electron/`、不開 `plugins`，檢視器在獨立程序，頁面與它互相碰不到；B 的外層 frame 與我們同源，內容若不是 PDF 就等於在我們的來源跑別人的 HTML，不做；C、D 不做。

### 5d 實作

- `PdfPreviewPane.tsx`：`<iframe sandbox="" src=…>` 換成 `<embed type="application/pdf" src={objectUrl}>`，尺寸與外框照現在的 iframe。blob 仍是 `new Blob([bytes], { type: 'application/pdf' })`，兩處的型別都寫死，不從檔案內容或副檔名以外推。
- blob URL 在分頁關掉或換檔時 `revokeObjectURL`（現況的 cleanup 沿用，補測試）。

### 5d 的四個條件（lead 定，各有測試或隱藏視窗驗證紀錄）

1. **型別寫死**：單元測試斷言 Blob 的 `type` 與 `<embed>` 的 `type` 都是 `application/pdf`。隱藏視窗：副檔名 `.pdf`、內容其實是 HTML 的假檔，結果必須是「檢視器顯示打不開」，不能被當網頁畫出來（截圖＋頁面 DOM 檢查）。
2. **PDF 裡的連結**：不得讓主視窗或 App 的頁面導走，也不得在 embed 裡載入遠端網頁。先用隱藏視窗驗現況會走到哪（主視窗的 `setWindowOpenHandler`、`will-navigate`，`electron/` 以實際程式為準）。能照 deck 連結的規則開（相鄰分頁／系統瀏覽器）最好，做不到就擋掉不開。**要改 `electron/` 才做得到時，先回報 lead，不直接改。**
3. **PDF 內的 JavaScript**：用含 JavaScript（`/OpenAction` 的 `app.alert` 之類）的假 PDF 驗：碰不到我們的頁面、不會跳出擋住 App 的原生對話框；跳得出來就回報 lead。
4. **revoke**：關分頁、換檔各一條單元測試，`revokeObjectURL` 被呼叫且用的是當初那個 URL。

驗證用的 PDF 一律程式產生，不拿主機上真的檔；隱藏視窗照下節規矩。

### 5d 測試

- `PdfPreviewPane.test.tsx`：畫的是 `<embed type="application/pdf">`、沒有 iframe；Blob `type`；unmount 與換 `filePath` 時 revoke 舊 URL。
- 隱藏視窗驗證紀錄（條件 1–3）寫進 PR 說明，附腳本位置與截圖說明（截圖不 commit）。

## 隱藏視窗（5c 重現、5d 驗證）

照 `~/.local/share/purdex-lead/shot-hidden-window/` 的範例另寫一支，放在自己的目錄，套件本身不改。`show:false`、`dock.hide()`、accessory、獨立 userData、擋所有對外連線、90 秒內結束、只 kill 自己的 pid、不送按鍵、假資料、截圖不 commit；一次只開一個；lead 打包 App 的那幾分鐘不跑（lead 會通知開始與結束）。

## 測試分層

開發中只跑改到的測試檔（`pdx test spa-file`）；PR 層 `spa-related`（列改到的來源與直接測試檔、`locale-completeness.test.ts`、十個 guard 測試；5c 另列 `FileDiff.tsx`／`FileDiff.test.tsx`）、`tsc-force`、改到的檔 eslint；發版全套由 lead 跑。

## 突變測試

每張只對新增的測試，一次一處、前後 `git status` 為空：5a 上限改成 `>=`／拿掉提前回傳（mock 要被叫到）、檔名表拿掉、`monacoLanguageId` 不轉；5b base 判斷反過來、`toMonacoColor` 不轉 alpha、`theme` 固定、語言包改在 setup 之後 import；5c `mixedEolTarget` 的「超過一半」改成「至少一半」、DiffView 不 `setModel(null)`、dispose 兩次。

## 不做

逐行還原混合行尾、Monaco 語言包熱切換、makefile／toml 的專屬上色（Monaco 沒有）、Markdown 的「實際往返比對」（orca 的第二道閘門；現有 token 白名單已是預設拒絕）、改 `detectLanguage` 回傳的 `typescriptreact`／`javascriptreact`（已存在 buffer 裡）。
