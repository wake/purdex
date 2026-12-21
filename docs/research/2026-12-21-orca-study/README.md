# orca 研究（2026-12-21）

對象：[stablyai/orca](https://github.com/stablyai/orca) `193a79ad`（v1.4.316）對 Purdex main `fded08d32`（alpha.789）。

統合頁：<https://pages.mlab.day/wake/purdex/orca-study/>（原始檔 `docs/pages/orca-study/index.html`；`docs/pages/orca-study/docs/*.html` 是下列文件用 pandoc 轉出來的，改了 md 要重轉）。

## 文件

| 檔案 | 內容 | 一句結論 |
|---|---|---|
| `00-study-brief.md` | 研究共用說明：來源、規矩、十節格式 | — |
| `01-orca-feature-inventory.md` | orca 功能盤點 | — |
| `02-purdex-feature-inventory.md` | Purdex 功能盤點 | — |
| `03-feature-comparison-and-replaceability.md` | 功能對比表、能否取代、orca daemon 的輸入狀態 | orca 不能直接取代 Purdex |
| `10-terminal-daemon-vs-tmux.md` | orca 終端機 daemon 對 tmux：職責、痛點、效能、五個方案 | 現在不換；留著 tmux，改用 control mode |
| `11-architecture-comparison.md` | 整體架構對照、與 10-19 重構計畫的關係 | 不改成 orca 的形狀；借它守住架構的做法 |
| `20-git-integration.md` | git 整合 | 只做「人審 agent 改動」：變更檢視、行內評論送回、PR 狀態 |
| `21-multi-agent-structured-chat.md` | 多家 agent 的結構化對話 | 先替 Codex 寫第二個正規化器，第一期只讀 |
| `22-usage-and-quota-display.md` | 額度顯示 | 只做讀本機資料、不碰權杖的來源 |
| `23-bots-automation-headless-personas.md` | bot、排程、headless、persona（含 Aigora V2 對照） | 借三樣做法給 Aigora；排程放 Aigora |
| `24-background-compaction.md` | 背景壓縮、接力、recap | 自動接力可退場；recap 注入保留 |
| `25-file-tree-and-editor.md` | 檔案樹與編輯器 | 就地修，先止血（現有編輯器會掉資料） |
| `26-link-preview-predictive-echo-dictation.md` | 連結停留預覽、輸入預測、語音聽寫 | 預覽做小版；預測先量延遲；聽寫先用系統內建 |
| `27-agent-status-and-multi-account.md` | agent 狀態種類、多帳號 | 狀態補「自己按停」「缺證據」；帳號做縮小版 |
| `28-built-in-browser.md` | 內建瀏覽器 | 補洞 → 開發站連線 → 點選元素 |
| `29-dictation-alternatives.md` | 不用系統內建的語音聽寫有沒有可行方案（12-21 補做） | 沒有公開證據明顯好過系統內建；要先實測，暫不做 |

20 到 28 每份都是同一個十節格式：結論、orca 的功能／介面／程式、Purdex 現況、落差表、移植路徑（搬／重寫／不做）、介面建議、風險與未決、證據索引。

## 使用者的定案（2026-12-21）

讀完統合頁後，使用者定了四項與文件建議不同的事，以這裡為準：

- **c 額度顯示**：比照 orca 整套做（Claude、Codex、Gemini、Grok 等），包含要用登入權杖去問供應商的來源。`22` 裡「只做不碰權杖的那一半」的建議作廢。
- **d bot、排程、headless、persona**：不在 Purdex 做，寫成需求文件放進 Aigora V2（`aigora-v2/docket/ideas/agent-bots-schedules-headless-personas.md`）。
- **g 聽寫**：不用系統內建；找不到夠好的替代方案就不做（見 `29`）。
- **h 多帳號**：要能手動切換帳號；不做自動換帳號與自動續跑。

其餘照各文件與統合頁的建議：開工順序是編輯器止血 → git 變更檢視與行內評論 → 小項穿插；自動接力正式拆掉；「檔案」指遠端主機上 session 工作目錄的檔案。

## 使用這些文件時要知道的限制

- orca 的程式只讀、沒有執行；它的行為都來自原始碼與文件。orca 一天發好幾版，行號只對 `193a79ad` 有效。
- orca 的 clone 當時放在 session 的暫存目錄，重開機後不在；要複查請重新 `git clone --depth 1` 並 checkout 同一個 commit。
- iOS 原始碼不在 mlab，手機端都只從 daemon 的 API 推論。
- 使用量、壓縮次數等數字只查 mlab，air26 沒查。
- 各文件裡標「推測」「推論」「沒驗證」的項目，動工前要先驗證；每份的第 9 節有清單。
- 各期的規模（S／M／L）與 PR 張數是推估。

## 轉成 HTML

```bash
cd docs/research/2026-12-21-orca-study
for f in 0[123]-*.md 1*.md 2*.md; do
  pandoc -f gfm -t html5 --template <template> -V pagetitle="$(head -1 "$f" | sed 's/^# *//')" \
    -o "../../pages/orca-study/docs/${f%.md}.html" "$f"
done
```

template 是一份只有基本樣式與「回統合頁」連結的 pandoc HTML 範本（`$pagetitle$`、`$body$`）；可從任一份已轉出的 HTML 取回。
