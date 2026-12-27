# 連結停留預覽（小版）spec

依據：`docs/research/2026-12-21-orca-study/26-link-preview-predictive-echo-dictation.md` 第一部分（§8 是使用者 12-21 核准的方向），以及 lead 的 brief `brief-link-preview.md` 的「已定案」一節。

## 行為（已定案，不再討論）

- **單擊行為不改**（`lib/link-open.ts:13-17`）：單擊開相鄰分頁，Shift 單擊與 ⌘ 單擊開系統瀏覽器。終端機與 deck 都一樣。
- **預設開**，連結偵測設定（`LinkDetectionSection.tsx`）裡加一個開關，不加說明文字。
- **卡片時序**：游標停留 500 ms 出現；移進卡片時保持開啟，離開 120 ms 後關閉。
- **卡片位置**：連結正上方；靠近視窗上緣放不下時，改到正下方。寬約 24 rem。
- **卡片內容**（由上到下）：縮圖（有才顯示）、標題、站名（與 favicon 同一行）、描述（兩行截斷）。不寫標籤。
- **抓不到資料時**：只顯示網址，不顯示錯誤。遠端主機上的 `localhost`、內網位址一律不抓，只顯示網址；這由 PR2 的位址防護自然達成。
- **範圍**：只對網址連結，`url` matcher 的 token。檔案路徑連結不顯示卡片。
- **不做**：OSC 8、複製連結選單、GitHub 專用卡、iOS。

## 切分

| PR | 範圍 | 內容 |
|---|---|---|
| PR1 | `spa/` | xterm `ILink` 補 `hover`／`leave`，經 registry 轉給停留處理（`lib/terminal-link/link-hover.ts`）。新增卡片元件，這一張只顯示完整網址。開關不在這一張（見 PR1b），預覽一律開著。處理 xterm 殘留 hover 的邊角情況：捲動、resize、分頁切走、那一行被重畫、視窗失焦。 |
| PR1b | `spa/` | 設定開關：`useUISettingsStore.linkHoverPreview`（預設 true）。照 `lib/profile/projections.ts:27` 的規則列進 profile 同步並把 settings 的 ordinal 往上加，連帶改 snapshot 與守門測試。在 `LinkDetectionSection` 加開關，語系檔加 en 與 zh-TW。registry 在開關關閉時不轉。一定要在 PR3 之前合併，而且跟 PR1 同一版出版。 |
| PR2 | `electron/` 主行程、preload、`spa/src/types/electron.d.ts` | `link-preview` 抓取，以及它的 IPC。安全條件見 brief，逐條對到 file:line。沒有 UI。 |
| PR3 | `spa/`，加上 PR2 的 IPC 擴充 | 卡片顯示標題、描述、站名、縮圖、favicon。`RoomProse` 的 `<a>`（`RoomProse.tsx:23-29`，已經走 `openLinkByClick`）共用同一張卡片。縮圖與 favicon 由主行程經同一套防護抓取，轉成 data URL 給 renderer。若超過尺寸，就拆出第四張。 |

## IPC 契約

- **頻道**：`link-preview:fetch`（PR2）。
- **preload**：`fetchLinkPreview(url: string): Promise<LinkPreview | null>`。
- **型別**：
  - PR2：`LinkPreview = { title?: string; description?: string; siteName?: string }`，每個欄位各自截斷。
  - PR3 在同一個型別裡加 `image?: string` 與 `favicon?: string`，兩者都只會是 `data:image/(png|jpeg|gif|webp);base64,…`。renderer 永遠拿不到遠端圖片的網址。
- **失敗**：一律回 `null`，包括參數不合法、被位址防護擋下、逾時、不是 HTML、sender 不對。不回錯誤細節。
- **sender**（codex 7）：兩個條件都要成立。
  - 送出的是主框架：`event.senderFrame === event.sender.mainFrame`。
  - 視窗是 `WindowManager` 管理的 SPA 視窗：`BrowserWindow.fromWebContents(event.sender)` 要在 WindowManager 的清單裡。App 允許開多個 SPA 視窗，所以不綁單一個全域主視窗。mini window 這類其他視窗一律拒絕。
- **欄位上限**（codex 8）：
  - 文字欄位：title 200 字元、description 300 字元、siteName 100 字元，超過就截斷，不整筆丟棄。
  - 圖片（PR4，原寫 PR3）：image 最多 512 KB（原 256 KB，lead 12-28 改：常見的 og:image JPEG 在 100～500 KB），favicon 最多 32 KB；寬高任一邊不超過 2048 px。類型只收 png、jpeg、gif、webp，超過或類型不對就只丟那一欄。
- **快取**：成功的結果與 `null` 都快取。成功保留 10 分鐘，`null` 保留 1 分鐘，免得暫時性的失敗一直被當成沒有資料。總筆數上限 200，超過時先丟最舊的。
- **PR2／PR3 的驗收測試**（codex 11）：
  - sender：子框架被拒、非 WindowManager 的視窗被拒、每個合法 SPA 視窗的主框架都接受、sender 已銷毀時被拒；
  - 重新導向：每一跳都重做位址檢查；
  - 欄位與 data URL 超過上限時的處理；
  - 同一個網址同時發出的請求合併成一個；
  - 10 分鐘與 1 分鐘的快取到期。
- **renderer 端**：PR3 加一層快取，同一個網址只問一次；主行程自己也有 10 分鐘的快取，而且同一個網址同時只會有一個請求在飛。

## 要決定的事

沒有。brief 的「已定案」已經涵蓋介面與行為，安全條件也都列在 brief 裡。
