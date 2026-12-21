# 27　orca 的 agent 狀態偵測與多帳號切換，以及 Purdex 的做法

orca@193a79ad（v1.4.316，2026-12-20）｜Purdex main@fded08d32（alpha.789）

## 總結（兩個主題合看）

- **狀態**：orca 的狀態不是一個欄位，而是三層：hook 回報的四個原始狀態（working／blocked／waiting／done）、主 agent 的「回合結論」（success／failure／cancellation／superseded／interruption／unconfirmed），再加上「證據過期」這個衍生狀態（unverifiable）。畫面上看到的 11 個詞是這三層合成的結果。Purdex 只有 running／waiting／idle／error 四個，**最缺的是「沒有證據」與「使用者自己按停」兩類**，目前這兩種情形都被塞進 idle。建議做 M 級的小改：daemon 多送一個回合結論欄位，SPA 多畫兩種低調的符號，不要多開新顏色。
- **OSC 7501 補洞**：值得當第二來源，但**不能取代**現行的畫面變化探測，也**不能在 tmux 裡直接用**。Purdex 的終端機資料是 daemon 對 `tmux attach` 的 PTY 轉送，tmux 會吞掉它不認得的 OSC，所以要嘛要求 tmux 開 `allow-passthrough`，要嘛改從 `pipe-pane` 之類的旁路讀。這一點我沒有實測，列為先做的小驗證。
- **帳號**：orca 的做法本質上很單純：每個帳號一個隔離的設定目錄（Claude 用 `CLAUDE_CONFIG_DIR`、Codex 用 `CODEX_HOME`），切換就是「之後新啟動的 session 用哪個目錄」，不動憑證本身。這個做法可以搬進 Purdex，而且天然符合「秘密只留在主機」。但它的完整體驗（額度偵測、自動換帳號、自動重啟續跑）很重，建議只做到「主機上有帳號清單、新 session 可選帳號、額度用完時提示」，自動續跑留待之後。
- **直接搬程式碼不划算**：兩個主題的程式碼都深度綁著 orca 自己的 store、IPC、execution host、WSL 等模型。可搬的是**純函數與型別**：OSC 7501 解析（`src/shared/program-status/protocol.ts`、`records.ts`）、回合結論判定（`agent-main-agent-verdict.ts`）、凍結／過期規則。其餘照做法重寫。
- 帳號切換是否符合各家服務條款，是使用者自己要判斷的事，本文不下結論。

---

# 主題一：agent 狀態

## 1. 結論

值得做，但分兩種分量。**(1) 補上「回合結論」與「缺證據」的區分，工作量 M**，收益最大，也最不會讓燈變難懂。**(2) 導入 OSC 7501 當補洞來源，工作量 L**，因為要先解決 tmux 吃掉 OSC 的問題，而且 Purdex 的主力 agent（Claude Code，已有 mod 事件流）本來洞就不多；真正的受益者是 Codex、OpenCode 與沒有 hook 的 agent。建議走路徑 B（照它的做法在 Purdex 架構內重寫），其中 OSC 7501 的解析器可以直接搬（路徑 A 的最小單位）。建議先做「回合結論」，再用一個小實驗決定要不要做 OSC 7501。狀態種類增加時，介面原則是**狀態燈本身維持四種顏色語意不變，新區分只用形狀與一行文字**。

## 2. orca 的功能面

### 2.1 狀態詞彙

orca 有三層詞彙，必須分開看。

**第一層：hook 原始狀態**（`src/shared/agent-status/contracts/agent-status-types.ts`）。只有四個：`working`、`blocked`、`waiting`、`done`。另有一個旗標 `workingMode: 'monitoring'`，只在 `working` 時有效，意思是「主 agent 這一回合已經結束，只剩背景 shell 在跑，不需要前景執行」。

**第二層：回合結論**（`lifecycle/agent-turn-outcome.ts`、`lifecycle/main-agent-status.ts`）。主 agent 進入 `done` 時可附帶 `outcome`：

| 結論 | 意思 |
|---|---|
| `success` | 提供者回報正常結束 |
| `failure` | 提供者回報錯誤（例如 Claude 的 `rate_limit`），附 `failure.error`、`message`、`resetsAt`、`usageLimit` |
| `cancellation` | 使用者要求停止（Esc 或 hook 回報 interrupted） |
| `superseded` | 被新的請求取代 |
| `interruption` | 衍生出來的：證明 agent 在非使用者意願下死掉。**不寫入日誌**，讀取時才推 |
| `unconfirmed` | 衍生出來的：回合結束了但沒有任何能證明結果的證據。**不寫入日誌**，絕不當成成功 |

沒有 `outcome` 就代表「不知道」，程式明文規定「**不得因為單純的 Stop 就推定成功**」（`agentMainAgentVerdict` 的註解）。

**第三層：列表狀態**（`presentation/agent-list-status.ts` 的 `AgentListStatus`，11 個詞）。這是畫面實際看到的：

| 詞 | 來源 | 意思 |
|---|---|---|
| `working` | hook working | 前景工作中 |
| `monitoring` | working + workingMode=monitoring | 回合已結束，只剩背景 shell 在盯 |
| `waiting` | hook waiting | 等使用者回答問題或核准 |
| `blocked` | hook blocked，或 OSC 7501 blocked 且 kind 不是 permission／question | 被擋住，例如登入失效；與回合綁定的 permission／question 會被映射成 `waiting` |
| `permission` | 側欄的合併詞 | blocked 與 waiting 在側欄合併成一個，用同一個問號圖示 |
| `failed` | outcome = failure 或 interruption | 回合以故障收場；排序上比 working 更需要注意 |
| `interrupted` | outcome = cancellation 或 superseded，且整體已是 done | 使用者自己停的，**不算新聞** |
| `unconfirmed` | outcome = unconfirmed，且整體已是 done | 回合結束但無法確認結果 |
| `done` | hook done | 完成；未讀時畫綠色勾，已讀後變灰色勾 |
| `idle` | 衍生 | 已讀的完成、或 PTY 已不存在的過期列 |
| `unverifiable` | 衍生 | PTY 還活著，但回報已超過 30 分鐘沒更新：只證明「缺證據」，**不證明閒置、不證明工作中、不證明完成** |

排序權重（`AGENT_LIST_STATUS_RANK`）：waiting 0 → blocked 1 → permission 2 → failed 3 → unconfirmed 4 → working 5 → monitoring 6 → interrupted 7 → unverifiable 8 → done 9 → idle 10。「需要你」定義為 waiting／blocked／permission 三個（`agentListStatusNeedsYou`），failed 與 unconfirmed 是「結果」不是「等你」。

### 2.2 兩種「缺證據」的差別

這是 orca 設計裡最值得學的一點：

- **`unverifiable`（沒有近期更新）**：發生在**進行中的狀態**。條件在 `presentation/agent-row-decay-state.ts`：列的 state 是 working／blocked／waiting，且**距離最後證據超過 30 分鐘**（`AGENT_STATUS_STALE_AFTER_MS`，`contracts/agent-status-freshness.ts`），且 PTY 還活著 → `unverifiable`；PTY 已不在 → `idle`。App 重啟後從磁碟還原的非終態列（`restoredUnconfirmed`）也算，而且不適用 30 分鐘窗口，保留 7 天（`AGENT_STATUS_HYDRATE_MAX_AGE_MS`），因為它描述的回合可能在沒人收聽時就結束了。畫面文字不說「閒置」，而是「No update in 34m」，把判斷留給使用者（因為使用者可能知道有個長時間的建置在跑）。
- **`unconfirmed`（無法確認）**：發生在**已結束的回合**：回合結束了，但找不到證據證明是成功或失敗。符號與 unverifiable 相同（琥珀色虛線圓），文字是「Couldn't confirm」。

### 2.3 三個來源怎麼合併

orca 其實有**四個**來源，README 只講兩個通道，但程式裡還有第三、第四個：

1. **hook**（託管整合）：各 agent 的 hook 向本機 loopback 伺服器 POST，帶狀態、prompt、工具名稱與輸入、助理回覆、provider session id、model、子 agent。
2. **OSC 7501**（Program Status Protocol）：agent 自己把狀態寫進終端機資料流。
3. **transcript**（對話紀錄檔）：不決定即時狀態，用來補細節：Stop 之後讀最後一則助理回覆（`server-stop-transcript-reads.ts`）、Droid 的回合結論（`readDroidTurnVerdictAsync`）、Claude 的回覆所用 model。「transcript 推導的失敗」被當成「結果」而非即時 blocked（`agent-list-status.ts` 的註解）。
4. **終端機標題**（`shared/agent-status/title/`）：沒有 hook 也沒有 OSC 7501 時，用標題上的旋轉符號等啟發式判斷 working／permission／idle。這是最後的補洞，且「明確的 OSC 7501 活動優先於標題符號」。

**優先順序**（`src/main/agent-hooks/README.md`、`server/program-status/hook-precedence.ts`）：

- **hook 贏，OSC 7501 補洞**。OSC 7501 補的情況：hook 關閉、hook 沒裝（新的 SSH 主機、手動執行的 agent）、完全沒整合的程式、以及「hook 沉默超過 2 分鐘（`HOOK_SILENCE_BEFORE_PROGRAM_STATUS_FALLBACK_MS`）而程式已離開那個狀態」。
- 下一個 hook 事件到來時，列馬上被 hook 拿回去。
- 有若干**特例規則**：已完成（done）的回合只讓位給「在它之後才開始」的程式工作；開啟中的問題或核准不會送 hook，所以 OSC 7501 重複報同一個狀態可以**續約**這個 hook 列的存活證據（`programStatusLeaseRenewsHookRow`）；OpenCode 的 OSC 7501 涵蓋同資料夾所有 session，所以只有它能推翻一個沉默的 hook；Antigravity（agy）沒有核准 hook，OSC 7501 的 blocked 是唯一的等待訊號，且它的 done 可能早於子 agent 的 Stop，所以被拒絕的 done 會在 2 秒寬限後重試一次。
- **混合模式（facet）**：即使 hook 擁有狀態，OSC 7501 的內容仍以「附屬面」（`programStatus`）掛在列上：進度百分比、agent 自己的一行訊息、登入類的 block。附屬面**永遠不決定狀態**，只由 `shared/program-status/presentation.ts` 這一個函數決定畫面顯示什麼。規則：進度與訊息只在「列與附屬面都還活著」時顯示；hook 有結構化的工具預覽（如 "Edit: src/app.ts"）時優先於程式自由文字；blocked 附屬面在列是 working 時、或列是 done 且 kind 非 permission／question（例如 auth 登入失效）時，浮出為「attention」。
- **資料過期判定**：用「證據被觀察的時間」，不用「送達時間」（重連重送不會延長新鮮度）；鏡像到別台機器的列用本機收到的時間，避免主機時鐘偏差（`agentStatusEvidenceObservedAt`）。hook 沉默可被 OSC 7501 推翻的窗口是 2 分鐘；整列變 unverifiable 的窗口是 30 分鐘；由「結構化主機擁有」的列（`structuredHostOwned`，例如原生聊天）永遠視為新鮮。
- 瞬態登入阻擋：OSC 7501 的 `blocked:auth` 常只是 agent 在重新整理 token 的一瞬間，所以通知前要靜默 3 秒（`AGENT_AUTH_BLOCK_QUIET_MS`）；完成通知要靜默 1.5 秒（`AGENT_DONE_QUIET_MS`），避開 goal 型 agent 的中途 done。

### 2.4 OSC 7501 協定本身

規格在外部網站（superlogical.com 的 program-status 文件），我只讀了 orca 的實作（`src/shared/program-status/protocol.ts`），沒有讀外部規格本文。

- **格式**：`ESC ] 7501 ; key=value : key=value ... ST`。整段上限 4096 位元組（本體 4087）。
- **欄位**：
  - `state`：`idle`｜`working`｜`done`｜`blocked`｜`error`｜`clear`（clear 清除記錄）。
  - `kind`：只在 `blocked` 有效，`permission`｜`question`｜`auth`。
  - `progress`：0–100，只在 working／blocked 有效。
  - `app`：程式名稱（≤32 bytes），用來對應 agent 類型（`APP_TO_AGENT_TYPE`：`claude-code`→claude、`grok-build`→grok、`kimi-code`→kimi、`kiro-cli`→kiro 等）。
  - `msg`：一行自由文字，base64，解碼後 ≤2048 bytes，不得含控制字元；顯示時還會剝除雙向／不可見格式字元並截到 400 字，因為程式訊息畫在終端機格線之外，可能被用來偽裝。
  - `title`：base64，解碼後 ≤192 bytes。
  - `id`：子記錄的階層路徑，以 `/` 分隔，最多 8 層、每段 ≤32 字元；沒有 `id` 就是根記錄。每個 terminal 最多 256 筆記錄，超過以最近最少更新淘汰。
- **子記錄**：根記錄是主程式，`id` 底下是子 agent；子 agent 的 `working`／`blocked`／`idle` 變成子列，`done`／`error` 的子記錄不算活著的子列。
- **探測**：程式送 `OSC 7501 ; ?`，終端機要回 `OSC 7501 ; ?:states=idle,working,done,blocked,error:kinds=permission,question,auth ST`（`PROGRAM_STATUS_QUERY_REPLY`）。**有些 agent 必須等到收到回覆才會開始送**，所以不回答就等於沒有支援。orca 在 xterm 解析器註冊 OSC 7501 處理器負責回答（`query-responder.ts`），並且遠端主機必須宣告 `terminal.program-status.v1` 能力時，客戶端才替它回答（因為回答會改變 Claude 的繪製：Claude 一旦被回答，就**不再把狀態符號放進視窗標題**，所以標題追蹤器要改讀程式活動）。
- **回合範圍**：permission／question 屬於執行中的回合；auth 或沒標 kind 的 block 會比回合活得久（`isTurnScopedProgramStatusKind`）。
- **done／error 會比程式活得久**：程式結束後這兩種記錄仍保留，使用者還找得到結果（`programStatusStateOutlivesProgram`）。程式結束的訊號是 OSC 133 A（shell 提示字元重新出現）或 PTY 結束。
- **投影成 orca 狀態**（`agent-status-projector.ts`）：working→working；blocked→（permission／question 則 waiting，其餘 blocked）；done→done+success；error→done+failure；idle→視情況成 done 並標為 `sessionBoundary`（表示「只是休息，不是完成一個回合」），OpenCode 例外，因為它每個回合都以 idle 結束。

**哪些 agent 原生支援**（README 的矩陣，標註 2026-11-17，每個「live」列都是實際在 PTY 跑過的）：Claude Code 2.1.295 起（需先探測；五態、三種 kind 都有，也回報子 agent，但**沒有 prompt 也沒有 session id**）、Grok、pi、oh-my-pi、Codex 0.163（不探測，只有狀態，沒有 kind）、Kimi（五態中的三個）、Kiro（只有回報，未實跑）、Qoder（只讀過原始碼）。**不送**的：OpenCode、Kilocode、Cursor、Amp、Droid、Hermes、Muse、Devin、CodeBuddy、Jcode、Qwen Code 等。

**orca 怎麼替不支援的補上**：它不「替 agent 補上 OSC 7501」，而是反過來用其他來源補：hook、OpenCode／Hermes／Amp 的外掛、終端機標題啟發式、程序存在探測（`shared/agent-status/process/`，判斷前景程序是不是某個 agent）。README 也明說：**agent 不能因為有 OSC 7501 就放棄 hook**，因為 OSC 7501 沒有欄位承載 prompt、工具輸入、助理回覆、model、provider session id，而原生聊天、續跑、側欄預覽與通知文字都需要這些。

### 2.5 每家 agent 的 hook 怎麼裝

- **註冊表**：`src/main/agent-hooks/installation/managed-agent-hook-registry.ts` 列出 23 個安裝器（claude、openclaude、codex、gemini、qoder、qoder-cn、qwen-code、codebuddy、antigravity、amp、cursor、droid、command-code、grok、copilot、hermes、devin、kimi、muse、zcode、dsh、jcode、kiro），另有 OpenCode 與 pi 走外掛。每個安裝器也有 refresh（只重寫腳本）、remove、status 讀取。
- **Claude Code**：寫進使用者的 `~/.claude/settings.json`（`hooks/hook-settings.ts` 的 `getConfigPath`；有帳號時是各帳號的設定目錄），註冊 SessionStart、UserPromptSubmit、Stop、StopFailure、SubagentStart／Stop、TeammateIdle、PreToolUse、PostToolUse、PostToolUseFailure、PermissionRequest 等（`claude-managed-hook-events.ts`，依 CLI 版本裁剪事件）。hook 命令指向 orca 管理的腳本（POSIX sh 或 Windows cmd），另有 Claude 專屬的「statusline」腳本，並且可以用 hook 外掛的方式發布。
- **Codex**：`~/.codex/hooks.json`，並在 `config.toml` 寫入 hook 信任項目（`codex-hook-install-effects.ts`，`upsertHookTrustEntries`）。
- **回報端點**：每個 orca PTY 啟動時，環境變數注入 `ORCA_AGENT_HOOK_PORT`、`ORCA_AGENT_HOOK_TOKEN`、`ORCA_AGENT_HOOK_ENV`、`ORCA_AGENT_HOOK_VERSION`、`ORCA_PANE_KEY`（`server-runtime-env.ts`），hook 腳本用 curl POST 到 `127.0.0.1:<port>`（loopback），原始 JSON 經 stdin 讀入、不放在 argv。腳本也會跳過來自 VS Code 擴充功能、Devin 匯入 Claude hook 造成的重複回報。
- **App 重啟後接回**：App 重啟後 port 與 token 會變，但仍活著的 PTY 環境變數是舊的。所以 orca 把「端點檔」（`userData/agent-hooks/…`，內含 port、token、版本）寫在固定位置，並在 PTY 環境放 `ORCA_AGENT_HOOK_ENDPOINT` 指向它；每次 hook 腳本執行時**重新 source 這個檔**，就接回新的伺服器。伺服器離線時事件寫入離線 spool，伺服器起來後重送（`buildPosixHookSpoolLines`）。另有 `last-status.json` 把非終態列存到磁碟，重啟後還原成 `restoredUnconfirmed`（見 2.2）。
- **SSH／WSL**：遠端主機上的 agent POST 到該主機上的 relay，relay 本機回答，只把狀態轉送回來，所以**遠端的工具事件還不能被攔截**（README）。

### 2.6 子工作（subagent、背景工作）

- **子 agent**：`AgentSubagentSnapshot`，狀態 `working`｜`blocked`｜`waiting`｜`idle`｜`unverifiable`，附 id、agentType、model、description、startedAt（`contracts/agent-status-subagent-snapshot.ts`）。畫面上是縮排的子列（沒有自己的 PTY）。新版主機另發佈 `children`（`AgentChildWorkView`，含 kind：agent／workflow／monitor／shell 等，`child-work/` 底下 30 個檔），子列優先讀它。
- **主 agent 與整體狀態分開存**：`mainAgent` 記主 agent 自己的狀態與結論；整列的 `state` 是「折疊後」的（`lifecycle/agent-lead-status-fold.ts` 的 `foldAgentLeadStatus`）：主 agent 是 waiting／blocked 就維持；子工作在等人就升成 waiting；主 agent 已 done 但子工作還在做 → 整列仍是 working；只剩 monitor 類 → working + monitoring。**例外**：主 agent 失敗時，失敗結論蓋過子工作（失敗排序高於 working）。
- **背景工作**：只有 Claude 的背景任務會計入（`agent-background-work.ts`）；`kind = monitor` 不阻擋；workflow 一律阻擋；orca 自己的 orchestration 指令不計。主回合結束但背景工作還在時，帶 `turnCompletedAt` 作為「這一回合」的身分識別，讓之後的全清 done 能對上。
- 子 agent 的 `unverifiable` 是「渲染端對它的狀態流失去確認」的意思（`subagentObservation: 'live' | 'unverifiable'`）。

### 2.7 未讀、通知與狀態連動

- **未讀**（`presentation/agent-turn-unread.ts`、`attention/`）：以「回合開始時間」為身分，使用者的已讀時間戳比它新就算已讀；`restoredUnconfirmed` 的列永遠算已讀；手動標未讀另存。完成的列未讀時畫綠色勾（emerald），已讀後變灰色勾。
- **通知**（`main/runtime/push/notifications/terminal-agent-turn-news.ts`）：把「相位」（needs-you／done／working／rest）的轉換變成四種新聞：`prompt-submitted`、`turn-finished`、`errored`、`needs-input`。**使用者自己按停（cancellation／superseded）歸為 rest，不是新聞**；failure 與 unconfirmed 仍是新聞，與完成同等。完成通知要靜默 1.5 秒，以免 goal 型 agent 的中途 done 吵到人；登入阻擋靜默 3 秒。有子工作時，完成通知可選擇「等所有子工作都完成才發」。桌面通知有焦點抑制與「使用者離開」判斷，並推到手機。

## 3. orca 的介面面

### 3.1 圖示與顏色（`renderer/src/components/agent/status/AgentStateDot.tsx`）

| 狀態 | 圖示 | 顏色 |
|---|---|---|
| working | 旋轉環（有進度時改畫填充環） | agent-working（黃綠系 token） |
| monitoring | Activity（心跳線）圖示 | 與 working 同色，但不轉 |
| waiting／blocked／permission | 問號（`AgentQuestionIcon`）。三者**共用同一個圖示**；有進度時畫「attention」色的環 | 注意色，紅色保留給 failed |
| failed | 實心圓 | destructive 紅 |
| interrupted | CircleStop | 灰（muted）：「不是故障也不是完成」 |
| unverifiable／unconfirmed | CircleDashed 虛線圓 | 琥珀色（amber）：「缺證據，不宣稱進展或完成」 |
| done | 未讀：CircleCheck；已讀：Check | 未讀翠綠、已讀灰 |
| idle | 空心圓 | 灰 |

另有進度環（`AgentProgressRing`）：OSC 7501 的進度 0–100 讓 working 與 waiting 改畫環，done 之後的最後進度不會被畫出（避免暗示還有工作）。無障礙標籤統一由 `agentStateLabel` 提供，例如 Working／Monitoring background tasks／Waiting for input／Needs attention／No recent update／Couldn't confirm。

### 3.2 各處怎麼顯示

- **終端機分頁**（`tab-bar/terminal-tabs/terminal-tab-activity-status.ts`、`TerminalTabLeadingIcon.tsx`）：每個分頁把底下所有窗格的列聚合成旗標（hasPermission／hasLiveWorking／hasLiveMonitoring／hasFailed／hasInterrupted／hasUnconfirmed／hasLiveDone），再依 `rankWorktreeStatus` 排序：**permission > failed > working > monitoring > interrupted > unconfirmed > done > active > inactive**。過期（超過 30 分鐘）的列不計入分頁燈，以免被放棄的窗格讓分頁一直轉。分頁燈上還可帶進度環。
- **側欄 worktree 卡片**（`sidebar/workspace-card/activity/`）：卡片內有每個 agent 的精簡列，一行文字是「agent 自己說的話」，優先順序（`compactAgentStatusLine`）：OSC 7501 attention（例如「Sign-in required: …」）→ 回合結論（「Interrupted by user」／「Failed: …」／「Couldn't confirm」）→ unverifiable 的「No update in 34m」→ 停止中（stopping）→ monitoring 文字 → 工具預覽 → OSC 7501 訊息 → 最後助理回覆。多個子 agent 會畫成一疊 mark（`WorktreeCardAgentMarkStack`），閒置的子 agent 收折。
- **Activity 清單**（`components/activity/`）：可依 status／project／worktree／agent 分組，**分組標題直接用該狀態的圖示與標籤**（`getActivityThreadGroup`），排序用 `AGENT_LIST_STATUS_RANK`；有 inbox 與「Clear」。
- **儀表板／彈出視窗**（`dashboard-snapshot.ts`）：四個欄位 attention／working／done／idle；`unverifiable` 對舊版視窗**降級成 idle 發佈**（`dashboardCardDotState`，避免未知狀態讓整張卡被丟掉）；回合結論另存成 `verdict`，不影響欄位歸屬。
- **手機**（`mobile/src/agents/presentation/AgentStateDot.tsx`）：同一套詞彙與色票：done、interrupted（textMuted 灰）、failed（紅 `#ef4444`）、unconfirmed（statusAmber）、idle 都有各自色票，working 用旋轉環（尊重「減少動態」並在列不可見時停轉），問號圖示是 `MessageCircleQuestion`。手機直接共用 `src/shared` 的判定函數；終端機狀態另有 `mobile-terminal-status-shaping.ts` 處理 Claude 管理畫面的標題抑制。

## 4. orca 的程式面

- **分層**：`src/shared/agent-status/`（約十個子目錄：contracts 型別、lifecycle 轉換與結論、presentation 純函數式呈現、child-work、identity、process 偵測、title 標題啟發式、store、transport）是**跨行程共用的純邏輯**，主行程（`src/main/agent-hooks/`，server 目錄約 90 個檔）、renderer、CLI、手機都 import。`src/shared/program-status/` 是 OSC 7501 的解析、記錄集、投影、呈現。
- **資料流**：hook 腳本 → loopback HTTP 伺服器（`server/agent-hook-server.ts`，一個巨大的 class 繼承鏈：Tmux → OpenCode binder → Ingest → RuntimeEnv → …）→ 狀態存放（`shared/agent-status/store/`，帶索引與變更提交）→ IPC 推到 renderer／遠端客戶端；OSC 7501 走另一條：PTY 輸出在**主行程**由 `createTerminalAgentStatusProcessor` 掃描（`terminal-agent-status-processor.ts`，先剝掉 orca 自己的 OSC 9999 再掃 7501，兩者依位元組偏移合併），renderer 的隱藏窗格模擬器也註冊同樣的 OSC 7501 處理器負責回答探測；PTY 資料是 orca 自己持有的（它自己的 daemon 與 node-pty），所以攔截點是現成的。
- **關鍵型別／狀態機**：`AgentStatusEntry`（約 60 個欄位：時間戳 updatedAt／evidenceObservedAt／stateStartedAt／turnStartedAt、stateHistory、mainAgent、subagents／children、interrupted、sessionBoundary、restoredUnconfirmed、programStatus、providerSession 等）；`AgentPhase`（needs-you／done／working／rest）與 `nextAgentPhase`（「done 只跟在回合之後」）；`foldAgentLeadStatus`；`agentVerdictDisplayMark`。**時間規則集中**：`agent-status-freshness.ts` 是新鮮度的唯一來源。
- **第三方相依**：核心判定幾乎無外部相依；xterm.js 提供 OSC 處理器；tmux 相關有 `TmuxAgentHookOwner`（`shared/agent-hook-listener/presence/`），負責在 tmux 管理的 PTY 裡，從 hook 的程序祖先證據判定哪個 pane 擁有 hook（`server-tmux-status.ts`）。**orca 如何處理 tmux 吃 OSC 7501 的問題：沒讀到**。我用 `rg allow-passthrough` 在 `src/` 找不到相關程式（找到的 passthrough 都是別的意思），不能據此推論它沒處理，只能說沒找到。
- **測試**：核心檔幾乎都有同目錄的 `.test.ts`（protocol、records、facet、hook-precedence、transitions、row-primary-text、title-classification 語料庫 `terminal-title-classification-corpus.ts` 等）；有 `performance.test.ts` 專門測熱路徑；README 的支援矩陣要求每列實際在 PTY 跑過，並附版本。

## 5. Purdex 現況

- **詞彙**：`internal/agent/status.go` 的 `Status`：`running`｜`waiting`｜`idle`｜`error`｜`clear`（clear 是事件用，不是燈）。`DeriveStatus` 由各 agent 的 provider 實作：`internal/agent/cc/status.go`（`PdxSessionStart`→idle、`UserPromptSubmit`→running、`PostToolUse`→running、`Notification` 依 `notification_type`：permission_prompt／elicitation_dialog→waiting、idle_prompt／auth_success→idle、`PermissionRequest`→waiting、`Stop`→idle、`StopFailure`→error 並帶 `error_details`／`error`、`SessionEnd`→clear；`PostToolUseFailure` 且 `is_interrupt`→**idle**）。事件目錄在 `cc/events.go`，並有 drift 測試（`drift_test.go`）釘住目錄與實際行為。
- **補洞**：`internal/agent/probe/` 對 tmux pane 做畫面擷取比較（`activity.go`：每 500ms 擷取、雜湊比對，連續穩定視為 ScreenStable）、存活（`liveness.go`）、就緒（`readiness.go`）、shell 提示字元（`shell_prompt.go`）；主要用於 Codex／OpenCode 這類 hook 不夠的 agent（`probe_intent_dispatcher.go`、`probe_orchestrator.go` 在 `internal/module/agent/`）。process 偵測在 `internal/agent/process_*`。
- **mod 事件流（Claude Code 專屬，比 hook 精準）**：`internal/module/agent/modlights.go` 與 `internal/lights/state.go`：每個 stream 一個 `StreamState`，帶 `TurnID`（主回合）、`Compacting`（壓縮中）、`Err`、`Ended`、子 agent 圓點 `Dot`、背景工作 `Background`（"workflow"／"monitor"／"schedule"）；mod 事件作為**覆蓋層**（overlay）蓋在 hook 狀態上，30 秒 `LiveWindow` 內有心跳才算活。`AbortedAt`：mod 回報自己中斷了主回合（`$.turn.abort` 不會在對話紀錄留下痕跡，所以這是唯一記錄）。每個事件廣播 `NormalizedEvent`，含 `Status`、`Subagents`、`Background`、`Source`（"mod" 或 "hook"）、`Epoch`／`Seq`（判斷漏幀）、`FromProxy`（代理子 agent 的 Stop 不通知）、`NotifyLabel`。
- **SPA**：`spa/src/lib/agent-lights/status-rank.ts`：error 4 > waiting 3 > running 2 > idle 1。`tab-aggregate.ts` 把一個分頁所有窗格聚合（最高優先狀態、未讀 OR、等待核准 OR、子 agent 圓點取代表窗格、背景符號取最高）。`TabStatusIndicator.tsx`：overlay／replace 兩種模式；error 畫 `WarningDiamond`，waiting 且在等核准時畫 `HandPalm`（警告色），running 呼吸動畫，未讀把 running／idle 染紅但**不蓋過 waiting**。顏色（`status-colors.ts`）：running `#4ade80`、waiting `#facc15`、idle `#6b7280`、error `#ef4444`。
- **終端機資料流**：`internal/terminal/relay.go`：daemon 以 `pty.StartWithSize` 啟動一個 PTY 子行程（對 tmux 就是 `tmux attach`），把 PTY 位元組以 WebSocket 轉給 SPA 的 xterm.js；SPA 端 xterm 是**使用者看到的終端機**，其資料是 tmux 重新繪製後的輸出，不是 agent 原始輸出。
- **已知缺口**：(1) 使用者按 Esc 與正常結束都是 idle，沒有「被使用者中斷」；Claude 的中斷靠 mod 的 `AbortedAt` 與 `interrupt.go` 補，其他 agent 沒有。(2) 沒有「缺證據」概念：`sweep.go`（我只看到檔名，沒有細讀）處理存活清除，但沒有一個對使用者可見的「沒有近期更新」狀態。(3) `error` 不分原因：額度用完、API 錯誤、使用者取消都是 error 或 idle；`StopFailure` 的 `error_details` 只在 Detail，不影響燈。(4) waiting 沒有區分核准／問題／登入。(5) 子工作有（Subagents、Background、Dot），但沒有「主 agent 結論」與「整體折疊」分開存的模型；`light_status.go` 的 `LightStatus` 是回傳單一字串。

## 6. 落差對照表

| 項目 | orca | Purdex | 落差 |
|---|---|---|---|
| 原始狀態 | working／blocked／waiting／done（+monitoring 旗標） | running／waiting／idle／error | Purdex 的 idle 同時代表「完成」「等你下一句」「中斷」，orca 拆開 |
| 回合結論 | success／failure／cancellation／superseded／interruption／unconfirmed | 無（只有 error 與 mod 的 AbortedAt） | **缺**，最有價值的差距 |
| 使用者按停 | interrupted：灰色停止圖示，不算新聞 | idle（Claude 另有 AbortedAt 補） | 缺通用的「被使用者中斷」；Purdex 通知是否為此打擾使用者需另查 |
| 進行中卻沒有證據 | unverifiable（30 分鐘，只顯示「No update in Nm」） | 無（靠 sweep／liveness 清掉，細節沒讀） | 缺 |
| 結束了卻無法確認 | unconfirmed | 無（Stop 一律當 idle） | 缺 |
| blocked 種類 | permission／question／auth（OSC 7501）；hook 側映射成 waiting／blocked | waiting 一種；等核准另有「手」圖示 | auth（登入失效）缺；核准已有 |
| failed 原因 | failure 帶 error／message／resetsAt／usageLimit | error 只在 Detail | 缺結構化原因（額度用完與帳號相關，見主題二） |
| 來源合併 | hook > OSC 7501（hook 沉默 2 分鐘才讓位）> 標題；transcript 補細節 | hook > mod overlay（有心跳）> 畫面探測 | Purdex 的 mod overlay 比 orca 的更精準（Claude 專屬）；探測是弱項 |
| 進度 | OSC 7501 progress 0–100，環形顯示 | 無 | 缺（價值低，Claude 不送進度） |
| 一行自由文字 | msg，優先序明確 | 無 | 缺 |
| 子工作 | children 清單＋主 agent／整體分存＋折疊規則 | Subagents、Dot、Background（含 workflow／monitor／schedule） | 兩邊相當；Purdex 缺「主 agent 結論與整體分存」 |
| 過期判定 | 觀察時間為準，30 分鐘；重啟還原 7 天視為 unconfirmed | 心跳 30 秒 LiveWindow（mod）；`Epoch`／`Seq` 防漏幀 | Purdex 的漏幀偵測 orca 沒有；orca 的「重啟還原」是 Purdex 缺的語意 |
| 未讀 | 以回合身分比較已讀時間 | 有 `isUnread`，背景 | 相當，細節沒逐項比 |
| 通知靜默 | done 1.5 秒、auth 3 秒 | 沒讀到 | 需另查 |
| 分頁聚合排序 | permission > failed > working > monitoring > interrupted > unconfirmed > done | error > waiting > running > idle | Purdex 的排序是 error 最高，orca 是需要你最高；兩種都有理由 |
| 手機 | 與桌面同詞彙 | iOS 原始碼不在本機，只能從 daemon API 推斷 | 新欄位必須 additive，舊 App 要能忽略 |

## 7. 移植路徑

### (A) 直接搬 orca 的程式碼

- **可搬的最小單位**：
  1. `src/shared/program-status/protocol.ts`（196 行）＋`records.ts`（131 行）＋`osc-scanner.ts`（150 行）＋`facet.ts`（109 行）：純 TypeScript，只依賴 `text/utf8-byte-limits` 與 `surrogate-safe-text-slice` 兩個小工具，**幾乎可原樣搬**。
  2. `lifecycle/agent-turn-outcome.ts`、`agent-main-agent-verdict.ts`、`main-agent-status.ts`：純函數，依賴少量型別。
  3. `contracts/agent-status-freshness.ts` 與 `presentation/agent-row-decay-state.ts`：純函數。
- **搬不動的**：`agent-status-projector.ts`（344 行）依賴 `agent-hook-listener/state/agent-hook-row-child-work-fold` 與 orca 的 child-work 模型；`server/` 一整串繼承鏈、`store/`、`child-work/` 30 個檔，都綁死 orca 的 IPC、execution host、WSL、SSH。判斷：整條搬運等於移植 orca 的狀態儲存，**不可行**。
- **需動 Purdex**：SPA 放解析器（若 SPA 掃 xterm 資料流）或 daemon 放解析器需要 Go 重寫（orca 的是 TypeScript，Go 無法直接用）。
- **新增相依**：無。授權 MIT，需帶出處註記。
- **工作量**：搬解析器 S。**主要風險**：Purdex 的 xterm 看到的是 tmux 重繪後的資料，搬了也收不到（見下）。

### (B) 照 orca 的做法在 Purdex 架構內重寫

**B1：回合結論＋缺證據（工作量 M）**

- daemon：`NormalizedEvent` 新增 additive 欄位 `outcome`（`success`／`failure`／`cancellation`／`unconfirmed`，缺省代表未知）與 `failure`（錯誤類型、訊息、`resets_at`、是否額度）；來源：cc 的 `StopFailure`（已有 `error_details`）、`PostToolUseFailure is_interrupt`（現在映射成 idle，改成同時送 `cancellation`）、mod 的 `AbortedAt`。Stop 沒有任何佐證時 outcome 缺省，**不要預設 success**（orca 的明文原則）。「缺證據」在 daemon 側產生：非終態 + 超過閾值沒有心跳或 hook + pane 仍存在 → 事件帶 `stale: true`。SPA 端也可由 `broadcast_ts` 自行判斷，但跨主機時鐘不一致，**建議在 daemon 判**，與 orca 的「用本機收到的時間」同理。
- SPA：`useAgentStore` 保存 outcome／stale；`TabStatusIndicator` 與 `status-rank` 新增兩種符號；`tab-aggregate` 排序加入新旗標。
- Electron：通知規則接 outcome（cancellation 不通知）。
- iOS：只能由 daemon API 推斷，欄位 additive，舊 App 忽略即可；新符號要等 iOS 側實作。
- 相依：無。風險：與既有 drift 測試（`drift_test.go`、`event_spec_test.go`）與 `Epoch`／`Seq` 契約相容性；cc 的 Stop 不帶結論，若 transcript 判定要讀對話檔，成本要先量。

**B2：OSC 7501 當補洞來源（工作量 L）**

- 先決條件是**拿到 agent 原始輸出**。三種可能（我都沒有實測）：
  1. 要求 tmux 開 `allow-passthrough on`（tmux 3.3+），agent 以 DCS 包裝送出 → 才會穿過 tmux 到達 attach client 的 PTY，daemon 的 `relay.go` 可在轉送時掃描；但 agent 本身得會用 DCS 包裝（Claude 的 OSC 7501 輸出是否做 tmux 包裝，**我沒有查證，orca 的 README 也沒說**），否則不穿過。
  2. daemon 對每個 agent pane 用 `tmux pipe-pane` 把原始輸出導到旁路（我預期 pipe-pane 收到的是程式寫出的原始位元組、尚未經 tmux 解析，但沒有驗證），daemon 掃 OSC 7501，**不經過 SPA**。這個選項與 Purdex「daemon 每台主機一個、秘密與判斷留在主機」的架構最一致，且 SPA 沒開時也能運作。
  3. tmux control mode（`-C`）的 `%output`：需要對 `internal/tmux` 大改，不建議。
- **探測回應**是另一個問題：多數 agent 要等終端機回覆 `?` 才送。回覆必須寫進 pane 的 stdin（`tmux send-keys` 不適合送控制序列，要用 `send-keys -H` 或 pipe 進 pane 的 pty），並且**要在 agent 起動後、第一個探測之前**。這是最脆弱的部分，也是 orca 能做是因為它擁有 PTY。
- 解析器用 Go 重寫（約 300 行，規格清楚）。daemon 把 OSC 7501 結果映射成既有 `NormalizedEvent`，`Source: "osc"`，優先序放在 hook 與 mod overlay **之後**、畫面探測**之前**（orca 的順序：hook > OSC 7501 > 標題啟發式）。
- 新增相依：無。**風險**：(a) 不經 tmux 的路徑要多一條 pipe-pane，每 pane 多一個行程，與 mlab 多 session 共用的資源限制要先量；(b) Claude 被回答探測後不再寫標題符號，若 Purdex 有任何地方依賴標題符號，會受影響（orca README 註腳明確警告這點）；(c) Claude 已有 mod 事件流，OSC 7501 對它的邊際價值低。**真正受益的是 Codex 與 OpenCode**，但 README 矩陣顯示 Codex 只送狀態、沒有 kind，OpenCode 完全不送，所以對 Purdex 目前的「洞」覆蓋有限。

### (C) 不做，或只做一小部分

- 只做「`PostToolUseFailure is_interrupt` 與 `AbortedAt` 以 `cancellation` 結論顯示成灰色停止符號」，以及「StopFailure 的 error 類型顯示成 tooltip」。工作量 S。不碰 OSC 7501。

### 建議與分期

建議 **B1 全做，B2 先做驗證再決定**。每期一個 PR（≤800 行／20 檔）：

1. **P1（S）**：daemon 的 `NormalizedEvent` 加 `outcome`／`failure`（cc：StopFailure、is_interrupt、mod AbortedAt）；單元測試與 drift 測試。
2. **P2（S–M）**：SPA 的 store、`status-rank`、tab 聚合加 `cancellation` 與 failure 原因；`TabStatusIndicator` 加灰色停止符號；通知規則改為 cancellation 不通知。
3. **P3（M）**：daemon 產生 `stale`（非終態＋超時＋pane 仍存在）；SPA 畫琥珀色虛線圓與「No update in Nm」。注意與 `sweep.go` 的關係（我沒細讀，P3 動工前要先讀）。
4. **P4（S，純驗證）**：在 mlab 用一個臨時 tmux 與 Claude 2.1.295+，確認 `pipe-pane` 能否收到 OSC 7501，以及 `allow-passthrough` 路徑是否可行；寫成一頁結果，不改產品程式。
5. **P5（M）**：若 P4 可行，Go 解析器＋pipe-pane 掃描＋映射成事件，只對 Codex 與沒有 hook 的 agent 啟用。
6. **P6（S）**：把 OSC 7501 的 `blocked:auth` 映射成「需要重新登入」的 waiting 子類（與主題二接合）。

## 8. 介面建議

- **原則**：Purdex 狀態燈目前是「四色圓點＋error 的警示菱形＋核准的手」。新增區分一律**用形狀與一句話，不新增顏色**，也不新增文字標籤。
- **分頁燈（`TabStatusIndicator`）**：
  - `cancellation`：沿用 idle 灰色，但把小圓點換成灰色停止方塊（對應 orca 的 CircleStop）。不影響通知也不影響未讀染紅（被使用者自己中斷的不應算新聞）。
  - `stale`（缺證據）：琥珀色虛線圓。這是唯一新增的「顏色語意」，因為琥珀色在 Purdex 的 waiting（黃）旁邊很接近，**建議把它畫成空心虛線，而非實心點**，靠形狀與 waiting 區分。
  - `unconfirmed`（Stop 後無法確認）與 `stale` 共用同一個符號，與 orca 一致；差別只在 tooltip。
  - `failure` 與額度：仍用 error 的警示菱形，tooltip 一句話說原因（「額度已用完，約 14:30 重置」）。
- **tooltip／一行狀態文字**：沿用「agent 自己說的話」的優先序概念：結論（中斷／失敗／無法確認）→ 沒有近期更新 → 工具預覽。Purdex 現有的對話標頭與側欄卡片可直接接。
- **排序**：Purdex 的 `STATUS_RANK` 目前 error 最高。建議保留，但在 error 之下插入 waiting；`stale` 排在 running 之下、idle 之上（與 orca 的 unverifiable 位置相近）；`cancellation` 與 idle 同級。這樣不會有「新符號把需要你的排到後面」的風險。
- **Activity 類清單**：若 Purdex 有依狀態分組的清單，分組標題直接用該狀態符號（orca 的做法），不另加文字標籤。
- **手機**：欄位 additive，舊 App 把新結論當 idle 顯示，這是安全的降級；`stale` 與 `cancellation` 要等 iOS 實作。
- **OSC 7501 進度環**：不建議做，Claude 不送進度、Purdex 沒有承載位置。

## 9. 風險與未決問題

需要使用者決定：

1. **Esc 中斷要不要通知？**　orca 的立場是不通知。**建議**：不通知，且不染紅未讀。
2. **「缺證據」的閾值**。orca 是 30 分鐘；Purdex 的 mod 心跳窗口是 30 秒，兩者語意不同。**建議**：只對沒有 mod 心跳的 agent（Codex、OpenCode）使用，閾值先取 30 分鐘，上線後依實際誤報調整。
3. **OSC 7501 要不要做**。**建議**：先做 P4 的驗證再決定；若 Claude 之外的 agent 洞不大，就不做。
4. **auth 登入失效要不要成為獨立狀態**。**建議**：先併入 waiting 並在 tooltip 說明，不另開燈。

風險與沒查到的事：

- 我沒有實測 `pipe-pane` 或 `allow-passthrough` 對 OSC 7501 的行為，上面是推論。
- orca 如何在 tmux 下處理 OSC 7501 沒讀到（只找到 `TmuxAgentHookOwner` 負責 hook 擁有權）。
- orca 的 README 支援矩陣是 2026-11-17 的，Claude Code 的 OSC 7501 行為之後可能已變。
- 我沒有讀 Purdex 的 `sweep.go`、通知靜默規則、`isUnread` 細節。
- orca 外部規格文件（superlogical.com）未讀，只讀了 orca 的解析實作。
- iOS 端狀態畫法無法從這台主機確認。

## 10. 證據索引

**orca**（`src/` 下）

- `main/agent-hooks/README.md`：兩通道、優先序、OSC 7501 支援矩陣、工具 hook。
- `shared/agent-status/contracts/agent-status-types.ts`：四個原始狀態、`AgentStatusEntry` 全欄位、`workingMode`。
- `shared/agent-status/contracts/agent-status-freshness.ts`：30 分鐘、7 天、證據時鐘。
- `shared/agent-status/presentation/agent-list-status.ts`：11 個列表狀態與排序。
- `shared/agent-status/presentation/agent-row-decay-state.ts`：unverifiable 條件。
- `shared/agent-status/presentation/agent-compact-status.ts`、`agent-verdict-status-line.ts`：一行文字優先序。
- `shared/agent-status/lifecycle/agent-turn-outcome.ts`、`main-agent-status.ts`、`agent-main-agent-verdict.ts`：回合結論。
- `shared/agent-status/lifecycle/agent-lead-status-fold.ts`、`agent-transitions.ts`：折疊與通知相位、靜默時間。
- `shared/agent-status/contracts/agent-status-subagent-snapshot.ts`、`child-work/agent-background-work.ts`：子工作。
- `shared/agent-status/title/agent-title-status.ts`：標題啟發式。
- `shared/program-status/protocol.ts`、`records.ts`、`facet.ts`、`presentation.ts`、`query-responder.ts`、`agent-status-projector.ts`、`terminal-agent-status-processor.ts`：OSC 7501。
- `main/agent-hooks/server/program-status/hook-precedence.ts`：hook 與 OSC 7501 的優先與讓位。
- `main/agent-hooks/installation/managed-agent-hook-registry.ts`、`main/claude/hook-service.ts`、`main/claude/hooks/hook-settings.ts`、`claude-managed-hook-events.ts`、`main/codex/hooks/installation/`：各 agent 安裝。
- `main/agent-hooks/server/server-runtime-env.ts`：回報端點與重啟接回。
- `main/agent-hooks/server/server-stop-transcript-reads.ts`：transcript 補細節。
- `main/agent-hooks/server/server-tmux-status.ts`：tmux hook 擁有權。
- `main/runtime/push/notifications/terminal-agent-turn-news.ts`：通知新聞規則。
- `renderer/src/components/agent/status/AgentStateDot.tsx`：圖示與顏色。
- `renderer/src/components/tab-bar/terminal-tabs/terminal-tab-activity-status.ts`、`shared/worktree/row-display/worktree-status-rollup.ts`：分頁與 worktree 聚合。
- `renderer/src/components/activity/thread-list/activity-thread-grouping.ts`、`shared/agent-status/presentation/dashboard-snapshot.ts`：Activity 與儀表板。
- `mobile/src/agents/presentation/AgentStateDot.tsx`：手機圖示。

**Purdex**

- `internal/agent/status.go`：`Status`、`DeriveResult`、`NormalizedEvent`。
- `internal/agent/cc/events.go`、`cc/status.go`：Claude hook 事件目錄與映射。
- `internal/agent/probe/activity.go`、`liveness.go`、`readiness.go`、`shell_prompt.go`：畫面變化、存活、就緒。
- `internal/module/agent/modlights.go`、`light_status.go`、`interrupt.go`；`internal/lights/state.go`：mod 事件覆蓋層、AbortedAt、Esc 中斷。
- `internal/terminal/relay.go`：PTY 轉送（對 `tmux attach`）。
- `spa/src/lib/agent-lights/status-rank.ts`、`tab-aggregate.ts`；`spa/src/components/TabStatusIndicator.tsx`、`status-colors.ts`：SPA 燈。

---

# 主題二：多帳號切換

## 1. 結論

**值得做一個縮小版，不值得整套搬**，工作量 L（縮小版 M）。orca 的核心機制簡單而且可移植：**每個帳號一個隔離的設定目錄，用環境變數把新 session 指向它**。這與 Purdex「秘密只留在主機、由 daemon 操作」天然吻合，且 Purdex 的 `claudeenv` 已經刻意保留 `CLAUDE_CONFIG_DIR`。但 orca 的完整體驗（額度偵測、自動換帳號、自動重啟續跑、跨 WSL）是一整個子系統（`src/main/providers/accounts/` 約 40 個檔），而且切帳號會碰到 Purdex 既有的額度顯示、team member、接力額度暫停三套機制，需要先在規格階段釐清。建議走路徑 B 縮小版：**帳號屬於主機；daemon 列出與選取；新 session 啟動時由 daemon 注入環境變數；額度用完只提示不自動換**。這類做法是否符合各家服務條款，由使用者自己判斷。

## 2. orca 的功能面

### 2.1 帳號怎麼存、怎麼切

**只描述機制與位置，不含任何憑證內容。**

- **Claude Code**（`src/main/claude-accounts/`）：
  - 每個帳號是一個隔離的「設定目錄」：`<orca 資料根>/claude-profiles/<accountId>/home`（`profiles/claude-profile-paths.ts` 的 `describeClaudeProfile`，accountId 限 `[a-zA-Z0-9_-]`）。
  - 切換時**不改憑證**，而是在新 session 的環境變數注入 `CLAUDE_CONFIG_DIR=<該目錄>`（`runtime-auth/environment.ts` 的 `applyClaudeEnvPatch`）。同時設 `ORCA_CLAUDE_INJECTED_CONFIG_DIR`（標記這個值是 orca 注入的）與 `ORCA_CLAUDE_USER_CONFIG_DIR`（保存使用者原本自己設的值，選回「System default」時還原）。
  - 認證環境變數會被清除：`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`CLAUDE_CODE_OAUTH_TOKEN`、`AWS_BEARER_TOKEN_BEDROCK`，免得環境裡的金鑰蓋過帳號（`CLAUDE_AUTH_ENV_VARS`，`stripAuthEnv`）。
  - **憑證實際存在哪**：在 macOS 是系統鑰匙圈。Claude Code 對非預設設定目錄用「服務名稱＋該目錄路徑的 SHA-256 前 8 碼」當鑰匙圈項目名（`runtime-auth/keychain.ts`：基底服務名是 `Claude Code-credentials`，加上雜湊後綴；同時查路徑別名以處理符號連結）。orca 只負責讀取判斷這個帳號是否已登入，**帳號間不會互相覆蓋**。預設帳號的項目沒有後綴。Linux／Windows 的存放沒讀，可能是設定目錄內的檔案。
  - `pointer`：有一個「哪個帳號」的指標檔（`ORCA_CLAUDE_PROFILE_POINTER`），終端機裡的 `claude` shell 函數每次啟動都重讀它，所以**已經開著的終端機，下次輸入 `claude` 也會用新帳號**；而正在跑的 claude 行程不受影響。
  - 共用 MCP 登入：切換時保留共用的 MCP 伺服器登入（docs），細節沒讀。
- **Codex**（`src/main/codex-accounts/`）：
  - 每個帳號一個「託管 home」：`<userData>/codex-accounts/<id>`（`managed-homes/codex-managed-home-path.ts`），登入程序以 `CODEX_HOME=<該目錄>` 執行 `codex login`（`login/codex-login-session.ts`），認證在該目錄內。「System default」是使用者真正的 `~/.codex`，orca **只讀不寫**（`CodexSystemDefaultIdentity` 的註解）。
  - 新 session 啟動時注入 `CODEX_HOME`（`runtime-home/routing/runtime-home-service-launch.ts`）；選 System default 則不注入。
  - **設定鏡像**：託管 home 沒有使用者的 `config.toml`，所以 orca 把真正的 `~/.codex/config.toml` 鏡像進去（`managed-homes/codex-config-mirror.ts`）；來源檔缺失／空白／不可讀時，Codex 沿用「上次成功同步」的設定並在介面警告。
  - **WSL**：Windows 上的 WSL 發行版另有一套託管 home 與路徑驗證（本文不評估）。
- **Cursor、Grok**（`cursor-accounts/status.ts`、`grok-accounts/status.ts`）：**只讀狀態**，顯示是否登入、email、方案、token 是否新鮮；**不能切換**。
- **OpenCode、Devin**（`managed-data-accounts/`）：「資料帳號」，同樣是隔離的 profile 目錄加環境變數（`launch-environment.ts`），沒細讀。
- **Antigravity**：不同——切換單一共用的 `agy` 登入，不隔離（docs 說明）。
- **正在跑的 session**：**手動切換不動它們**，它們維持原帳號直到重啟；新 session 用新帳號；原生聊天（orca 自己的聊天介面）「在下一則訊息前」移到新帳號（正在跑的回覆先做完）。Claude 的設定 `claudeAccountSwitchRunningSessions`：`ask`｜`restart`｜`keep`（`shared/agent-accounts/claude/claude-account-switch-settings.ts`），預設 ask。
- **並排執行**：兩個帳號可同時各跑一個終端機 session；額度各算各的，orca 不合併額度。
- **orca 自己的秘密怎麼存**：`src/main/credentials/`（`protected-secret-persistence.ts` 等）用平台的安全儲存（macOS 鑰匙圈、Linux secret service 經自寫的 dbus 客戶端、Windows DPAPI）保存 orca 自己的設定秘密（代理 URL、cookie 等）；帳號憑證本身交給各 agent CLI 自己的存法。

### 2.2 碰到用量上限

- **偵測**：主要來自 agent 回報的失敗：`AgentTurnFailure` 帶 `usageLimit`（`shared/agent-session/failures/agent-session-usage-limit.ts`）：視窗種類 `session`（滾動數小時）、`weekly`、`weeklyModel`（單一模型的週限額）、`credits`；Claude 的 blocker scope 為 `5h`／`7d`／`fableWeekly`／`ordinaryWeekly`／`credits`；Codex 為 `window`（含分鐘數）與 `credits`；附 `resetsAt`（一個月內才採用）。另有 `main/rate-limits/` 服務定期查各帳號的用量。這些資料同時餵給狀態列的用量顯示。
- **自動換帳號**（設定「Switch accounts automatically」，`managed-data-accounts/automatic-managed-data-account-switch.ts`、`providers/accounts/automatic-account-switch.ts`）：
  - 偵測到「已確認的用量上限切點」（cut），把該帳號記一個冷卻時間（`accountCooldowns`），找下一個可用帳號（`next-account-resolution.ts`，排序見 `provider-account-order.ts`、`next-account-in-order.ts`；可被「暫停」的帳號不會成為目的地，`paused-accounts`）。
  - 原則：「新的聊天移到下一個可用 profile；被限額的聊天保留自己 profile 的資料」。
  - Codex 與 Claude：可在回合結束後**重啟符合條件的終端機與 worker**到下一個帳號（docs），原生聊天上會顯示帳號切換的過程。
  - 防呆：同一個切點只處理一次（`automaticAccountSwitchHandledCuts`）；瞬時登入阻擋有 3 秒靜默；切換有逾時；切換失敗可回滾（`createManagedRollbackRecorder`）；登入失效的帳號被標 `signedOutAt`，不會當目的地。
- **續跑時對話怎麼接**：原生聊天有「用量上限接續」鏈（`native-chat/agent-session-wire/recovery/structured-agent-session-usage-limit-*.ts`，約 10 個檔）：以回合啟動時的「帳號 home 快照」判斷是哪個帳號被限額，在新帳號重新啟動 session 並續接；`AgentSessionContinuationDialog` 讓使用者選 agent 與「上下文」模式（含完整逐字稿）重新開一個 session。**終端機裡的 Claude／Codex 續跑是否用 `--resume` 沿用同一個對話，沒有讀到**，只讀到 `agent-auth-restart-preservation.ts`（重啟 orca 之前先保存 Codex 認證）與 `restart chip` 保留當時帳號的說法（docs）。

### 2.3 無頭主機與手機

- **帳號屬於跑 agent 的那台機器**（docs：「Accounts belong to the machine that runs the agent. On a Remote Orca Server, add them on that server.」）。
- **無頭／遠端伺服器**：`orca account` CLI（`src/cli/accounts/account.ts`）有 list／add／select／remove 與 login，且**把登入附著在終端機**，讓裝置碼（device-code）登入在沒有瀏覽器的主機上可行（`runAgentLoginInTerminal`）；遠端時要求伺服器宣告 `ACCOUNT_IMPORT_RUNTIME_CAPABILITY` 與 `CLAUDE_SIGN_IN_RUNTIME_CAPABILITY`（`shared/remote-runtime/protocol/account-runtime-capabilities`）。
- **手機**：`mobile/app/h/[hostId]/accounts.tsx` 是主機的帳號頁；手機可替它配對的電腦做登入：電腦上的登入程序印出一個網頁網址，手機開網頁完成（Codex 是裝置碼；**Claude 登入後網頁會顯示一個代碼，要貼回給主機**，`HostAccountSignInPrompt.needsCode`）。型別在 `shared/agent-accounts/host-account-sign-in-types.ts`（階段 starting／waiting／verifying／signedIn／failed／cancelled，並有錯誤碼表）。主機保留沒人問的登入流程的時間與 Claude 登入本身等待一樣長，因為手機在網頁上時會被暫停、無法輪詢。
- **登入結果與憑證**：只有帳號清單（email、顯示名稱、狀態）經過線路到手機，憑證留在主機。

### 2.4 介面

- **狀態列的帳號晶片**（docs 提到 status bar 的 Codex／Claude chip）：點開是帳號切換下拉，顯示用量。
- **設定頁**：Settings → AI Provider Accounts → Codex／Claude：帳號清單、Add Account、重新登入、移除、System default 列、「Switch accounts automatically」開關（`renderer/src/components/settings/accounts/`）、自動切換行為設定。
- **限額 UI**：`components/status-bar/accounts/CodexResetCredits.tsx`、`StatusBarUsageEmptyCta.tsx`；原生聊天內有帳號切換通知列。
- **手機**：每台主機一頁帳號清單，附用量（`accounts-snapshot-usage-schema.ts`）。
- 顯示「目前帳號」的位置：狀態列、設定頁、`orca account list`。

## 3. orca 的介面面

- **入口**：狀態列晶片（快）＋設定頁（完整）＋CLI＋手機主機頁。
- **帳號列**：顯示名稱（可自訂，email 是登入身分）、狀態（需要重新登入）、用量窗口與重置時間；「System default」永遠是第一列；可暫停（不作為自動切換目的地）。
- **自動切換設定**：一個開關，加上「之後」的時間戳（`automaticAccountSwitchAfter`：打開之前發生的限額不處理）。
- **手機登入面板**：`MobileHostAccountSignInSheet.tsx`，依階段顯示連結、代碼輸入框。
- **元件路徑**見第 10 節。

## 4. orca 的程式面

- **分層**：
  - `src/shared/agent-accounts/`：型別與純函數（帳號摘要、排序、下一個帳號、冷卻編碼、切換目的地規則、登入流程與逾時）。
  - `src/main/<provider>-accounts/`：各 provider 的目錄管理、登入程序、鑰匙圈讀取、設定鏡像、WSL 處理。
  - `src/main/providers/accounts/`：跨 provider 的自動切換引擎（adapter 模式：`AutomaticSwitchAdapter`；有「切點」、「冷卻」、「onward」續行、「跳過原因」記錄）、帳號變更的互斥佇列（`host-account-mutation-queue.ts`）。
  - `src/main/rate-limits/`：用量輪詢。
  - `src/main/credentials/` 與 `macos-keychain`、`linux-secret-service`、`windows-dpapi`：orca 自己的秘密儲存（不是帳號憑證）。
  - `src/cli/accounts/`：CLI。`mobile/src/accounts/`：手機。
- **行程邊界**：帳號操作都在主行程（或遠端主機的 runtime）執行；renderer 與手機只看帳號摘要與狀態，透過 RPC 要求「選取」「登入」。
- **資料流**：選取帳號 → 寫入主機擁有的設定（`host-owned-settings`）→ `service.onChanged` 通知 → 新 PTY 啟動時由 `launch-environment`／`runtime-home-service-launch` 組環境 → 注入環境變數。
- **每個回合記錄啟動帳號**：`AgentSessionLaunchedAccount`／`AgentSessionAccountHome`（`shared/agent-session/lifecycle/accounts/`），讓「哪個帳號被限額」可以事後判定，不受之後切換影響。
- **第三方相依**：macOS `security` 指令（讀鑰匙圈）、各 agent CLI 的 login 子指令、自寫 dbus（Linux）。沒有 SDK 相依。
- **測試**：自動切換有專屬的 `.test.ts` 與 `performance.test.ts`、測試夾具（`automatic-antigravity-account-switch.test-fixture.ts`），切換決策、冷卻、跳過原因記錄都有測。

## 5. Purdex 現況

- **沒有帳號概念**。agent 用主機上既有的登入（Claude 讀 `~/.claude`，或呼叫端 shell 環境的 `CLAUDE_CONFIG_DIR`）。
- `internal/claudeenv/claudeenv.go`：替 daemon 啟動的子行程**清除洩漏的 Claude session 身分變數**，並**明文保留** `CLAUDE_CONFIG_DIR`、`CLAUDE_CODE_USE_*` 與 token 類（使用者刻意設定的）。這說明一個重要前提：**daemon 啟動 tmux session 時，若注入 `CLAUDE_CONFIG_DIR`，不會被這個清除機制誤殺**（我只讀了檔頭，沒有逐項核對變數表）。
- 額度：Purdex 的「額度」目前是**接力額度**（`internal/team/wire_quota.go` 的 `RelayQuota`，每個 session 接力鏈 0–99）與「無人值守額度用完暫停」（`wire_pause.go`），這是 Purdex 自己對自動接力次數的限制，**不是 provider 的用量上限**。我沒有找到 Purdex 讀取 Claude／Codex 用量上限或重置時間的程式（`rg rate_limit|usage_limit` 只找到 `StopFailure` 的 `error` 欄位等零散處），**沒讀到不等於沒有**，但可以說至少沒有帳號層級的用量顯示。
- `StopFailure` 事件帶 `error_details`／`error`，目前只進 `Detail`，不影響燈（見主題一）。
- team member 與接力：member 的 session 在各主機的 tmux 裡啟動，用主機環境；接力（relay）會開新 session 繼續。`internal/codexbroker/` 是 Codex 的代理（broker）；我沒讀它是否涉及 `CODEX_HOME`。

## 6. 落差對照表

| 項目 | orca | Purdex | 落差 |
|---|---|---|---|
| 帳號概念 | 有：每 provider 多帳號＋System default | 無 | 全缺 |
| 儲存 | 隔離目錄（Claude `CLAUDE_CONFIG_DIR`、Codex `CODEX_HOME`）＋鑰匙圈（agent CLI 自己管） | 主機既有登入 | 缺目錄管理與登入流程 |
| 切換機制 | 只改「新 session 的環境變數」＋指標檔；不動憑證 | 無 | 缺；機制簡單 |
| 正在跑的 session | 不動；可選重啟 | — | 要決定語意 |
| 用量上限偵測 | `failure.usageLimit`（視窗種類、重置時間）＋定期輪詢 | 只有 StopFailure 的原始錯誤 | 缺 |
| 自動換帳號 | 有（開關、冷卻、暫停、回滾） | 無 | 缺；L～XL，建議不做 |
| 續跑 | 原生聊天以啟動帳號快照判斷並續接；終端機部分沒讀到 | 接力（relay）換新 session，但與帳號無關 | 概念相近，需接合 |
| 無頭登入 | CLI 附著終端機做裝置碼登入 | 無 | 缺 |
| 手機登入 | 手機開網頁，Claude 需貼回代碼；憑證不離開主機 | 無 | 缺；iOS 要另做 |
| 憑證邊界 | 摘要出線，憑證留主機 | 同原則（秘密不進 SPA） | 設計一致 |
| 多主機 | 帳號屬於跑 agent 的機器；遠端要在遠端加 | 多主機，每台一個 daemon | 天然對應：帳號屬於主機 |

## 7. 移植路徑

### (A) 直接搬 orca 的程式碼

- **可搬的最小單位**：`src/shared/agent-accounts/` 的純函數（排序、下一個帳號、冷卻編碼、切換目的地規則，約數百行）、`agent-session-usage-limit.ts`（限額型別與解析）、`host-account-sign-in-run.ts`／`-types.ts`（登入流程的狀態機，與傳輸無關）。
- **搬不動**：`src/main/*-accounts/` 與 `providers/accounts/` 綁 orca 的 `Store`、`getAppEnvironment().getPath('userData')`、execution host、WSL 目錄驗證、`host-owned-settings`、`RateLimitService`、原生聊天的 session record。這些在 Purdex 都沒有對應。
- **需動 Purdex**：Go daemon 完全不能用 TypeScript；SPA 搬了也沒有地方跑（秘密不進 SPA）。所以實質上**只能當規格參考**。
- 工作量：搬純型別 S，沒有實用價值。**主要風險**：搬進來一堆沒有宿主的程式。

### (B) 照它的做法在 Purdex 架構內重寫（建議，縮小版）

- **daemon**（每台主機一個）：新增帳號模組：
  - 帳號目錄：`<daemon 資料目錄>/accounts/<provider>/<id>/`（Claude 用於 `CLAUDE_CONFIG_DIR`、Codex 用於 `CODEX_HOME`），權限 0700；帳號清單（id、顯示名稱、provider、最近登入、`signedOutAt`）存主機本機。**憑證本身永遠由 agent CLI 自己存**（Claude 在鑰匙圈／目錄、Codex 在目錄內），daemon 不讀、不複製、不傳輸，只判斷「是否已登入」。
  - API：`GET /api/accounts`（摘要，不含任何秘密）、`PUT /api/accounts/selection`（每 provider 的預設帳號）、`POST /api/accounts/login`（啟動登入流程並回傳要給使用者的網址或裝置碼）、`POST /api/accounts/login/{flow}/code`（回貼 Claude 的代碼）；沿用 Purdex 既有的主機事件機制廣播變更。
  - 啟動 session：daemon 啟動 tmux session／`claude`／`codex` 時，依「選取的帳號」注入環境變數（用 tmux 的 `new-session -e`、`set-environment`），並**同時清除會蓋過帳號的認證環境變數**（orca 的 `CLAUDE_AUTH_ENV_VARS` 清單）。與 `claudeenv` 對照：`CLAUDE_CONFIG_DIR` 本來就被保留，不衝突，但「注入」需放在清除洩漏變數之後。
  - **每個 session 記錄啟動時的帳號**（帳號 id 與路徑），讓限額可歸屬、接力可決定沿用還是換帳號（orca 的 `AgentSessionLaunchedAccount` 概念）。
  - 限額：解析 `StopFailure` 的 `error`／`error_details`（Claude 的 `rate_limit`），產生 `usage_limit` 事實（視窗種類、`resets_at`），掛在 `NormalizedEvent` 與主題一的 `failure` 欄位上；暫不輪詢 provider 用量（那是另一個大功能）。
- **SPA**：設定頁新增「帳號」區（每台主機一組，主機切換器沿用既有）；列出帳號、新增、重新登入、選取、移除；agent 狀態燈的 error tooltip 顯示「額度已用完，約 HH:MM 重置」與一個「換帳號」動作。**SPA 只收摘要，不碰憑證**。
- **Electron**：登入流程需要開瀏覽器時，沿用既有的外部連結開啟；不新增原生功能。
- **iOS**：只能經 daemon API：帳號清單頁與登入（開網頁、貼代碼）。iOS 原始碼不在本機，這部分只列出 API 契約。
- **新增相依**：無（呼叫 `claude auth`／`codex login` 等子指令；macOS 鑰匙圈只讀不寫，若要判斷登入狀態可直接呼叫 agent CLI 的狀態指令，**我沒有查證這些子指令的確切名稱與輸出格式**，這是動工前要驗證的）。
- **工作量**：M（縮小版：帳號清單＋選取＋新 session 注入＋限額顯示）。加登入流程 L。加自動換帳號與續跑 XL。
- **主要風險**：(1) 與主機既有的 `claude` shell 函式、使用者自己的 `CLAUDE_CONFIG_DIR` 打架（orca 用 `ORCA_CLAUDE_USER_CONFIG_DIR` 保存原值，Purdex 要有等價處理）；(2) Claude 在不同 OS 的憑證存放不同，只在 macOS 驗證過；(3) 「切帳號」影響接力額度暫停與 member（見第 9 節）；(4) 條款。

### (C) 不做，或只做一小部分

- 只做「把 `StopFailure` 的額度錯誤顯示出來（含重置時間）」，不引入帳號概念。使用者要換帳號仍用手動方式（自己改環境變數）。工作量 S，已在主題一的 P1／P2 覆蓋。

### 建議與分期

建議 **B 縮小版，先 C 再 B**。每期一個 PR（≤800 行／20 檔）：

1. **P1（S）**：額度失敗的結構化事實（與主題一 P1 合併或接續）：daemon 解析 StopFailure，SPA error tooltip 顯示原因與重置時間。
2. **P2（M）**：daemon 帳號模組（清單、目錄、選取、API、事件），不含登入；測試覆蓋「回傳摘要不含任何路徑以外的秘密」。
3. **P3（M）**：新 session 注入環境變數＋記錄啟動帳號；與 `claudeenv` 的順序測試；team member 與接力啟動路徑核對。
4. **P4（M）**：SPA 設定頁的帳號區（每主機）與選取。
5. **P5（M）**：登入流程（Claude 貼回代碼、Codex 裝置碼），遠端／手機可用。
6. **P6（待決）**：額度用完時的「換帳號再開一個 session」動作，沿用接力機制；**自動切換不建議做**。

## 8. 介面建議

- **位置**：設定頁新增「帳號」，**每台主機一組**（沿用 Purdex 既有的主機分區語彙，不另加說明文字；帳號屬於哪台主機靠分組位置交代）。每組內依 provider（Claude、Codex）分兩列區塊，每區塊一個帳號清單，最上面是「系統預設」。
- **目前帳號**：清單中以既有的選取樣式標示，不另加「目前使用」標籤。在 session 的對話標頭或分頁 tooltip 只在**該 session 的啟動帳號與主機目前選取帳號不同時**才顯示帳號名稱（這是例外狀態才值得說的話）。
- **切換入口**：只放設定頁；不做狀態列晶片（Purdex 沒有那個位置，且會讓人誤以為切換會影響正在跑的 session）。
- **額度用完**：error 燈的 tooltip 一句話說原因與重置時間，旁邊一個動作「用其他帳號重新開始」。不彈窗、不自動換。
- **登入**：設定頁內的步驟面板：顯示網址（開瀏覽器）、裝置碼或代碼輸入框，狀態用階段（等待中／驗證中／完成／失敗），沿用 Purdex 既有的面板與按鈕元件。
- **手機**：每台主機一頁帳號清單；登入開網頁，Claude 需貼回代碼。
- **多主機**：切換是**每台主機各自選取**，不提供「全部一起切」（不同主機可能根本沒有同名帳號）；若日後要一起切，用帳號的顯示名稱對應，但先不做。

## 9. 風險與未決問題

需要使用者決定：

1. **切換只影響新 session，還是也要重啟執行中的？**　orca 預設 ask。**建議**：只影響新 session，執行中的不動；介面不提供重啟選項。
2. **接力（relay）時，續跑的 session 用原帳號還是新選的帳號？**　**建議**：預設沿用原帳號；原帳號額度用完時，才提示換帳號並由使用者確認。
3. **接力額度與 provider 額度是兩回事，要不要在介面上並列？**　**建議**：只在 error 的 tooltip 顯示 provider 額度，團隊面板保持顯示接力額度，不合併。
4. **team member 用哪個帳號？**　**建議**：member 跟主機選取帳號走；需要不同帳號的 member，先不支援逐 member 指定。
5. **自動換帳號與自動續跑要不要做？**　**建議**：不做。orca 自己為此寫了約 40 個檔與大量防呆（冷卻、切點去重、回滾、暫停），而且會讓「同一個對話橫跨多個帳號」這件事變得不透明。
6. **條款**：多帳號輪替使用各家服務是否符合其條款，是使用者要自己判斷的事，本文不下結論；介面上不建議加任何鼓勵「輪替以規避限額」的文案。

風險與沒查到的事：

- **憑證存放**：Claude 在 macOS 的鑰匙圈命名我只讀了讀取端的程式；Linux／Windows 的存法沒讀。
- Codex 託管 home 的 `auth.json` 的實際內容與同步細節沒讀（刻意不讀內容）。
- orca 終端機裡的限額續跑是否用 `--resume` 沒讀到；原生聊天的續接鏈只讀了檔頭。
- orca 對 Claude 的「共用 MCP 登入」如何保留沒讀。
- Purdex 的 `codexbroker` 與 `CODEX_HOME` 的關係沒讀；Purdex 是否有 provider 用量讀取沒有找到，但只是用 `rg` 粗查。
- 各家 CLI 的登入／狀態子指令名稱與輸出格式沒有查證。
- iOS 端無法確認。
- 切帳號對 Purdex 既有額度顯示的影響：目前沒有 provider 層級的額度顯示，所以影響是「新增」而非「改變」。

## 10. 證據索引

**orca**（`src/` 下，除註明外）

- `../docs/site/content/docs/agents/codex-hot-swap.mdx`：使用者看得到的行為與規則。
- `main/claude-accounts/profiles/claude-profile-paths.ts`：Claude 帳號目錄位置與命名。
- `main/claude-accounts/runtime-auth/environment.ts`：環境變數注入與認證變數清除。
- `main/claude-accounts/runtime-auth/keychain.ts`：鑰匙圈服務名稱與雜湊後綴（讀取端）。
- `shared/agent-accounts/claude/claude-profile-routing.ts`：環境變數名稱常數。
- `shared/agent-accounts/claude/claude-account-switch-settings.ts`：ask／restart／keep。
- `main/codex-accounts/managed-homes/codex-managed-home-path.ts`、`codex-config-mirror.ts`、`login/codex-login-session.ts`、`runtime-home/routing/runtime-home-service-launch.ts`：Codex 託管 home 與 `CODEX_HOME`。
- `main/cursor-accounts/status.ts`、`main/grok-accounts/status.ts`：只讀狀態。
- `main/managed-data-accounts/`：OpenCode／Devin 資料帳號與自動切換。
- `main/providers/accounts/automatic-account-switch.ts`、`next-account-resolution.ts`、`agent-auth-restart-preservation.ts`：自動切換引擎。
- `shared/agent-accounts/managed-account-types.ts`、`switch-destination.ts`、`provider-account-order.ts`：型別與目的地規則。
- `shared/agent-session/failures/agent-session-usage-limit.ts`：限額型別。
- `shared/agent-accounts/host-account-sign-in-types.ts`、`host-account-sign-in-run.ts`：遠端登入流程。
- `cli/accounts/account.ts`：`orca account` CLI 與終端機附著登入。
- `mobile/app/h/[hostId]/accounts.tsx`、`mobile/src/accounts/sign-in/use-host-account-sign-in.ts`、`MobileHostAccountSignInSheet.tsx`：手機。
- `main/credentials/protected-secret-persistence.ts`、`main/macos-keychain/generic-password.ts`、`main/linux-secret-service/`、`main/windows-dpapi/`：orca 自己的秘密儲存。
- `renderer/src/components/settings/accounts/`、`status-bar/accounts/`、`agent-session-continuation/AgentSessionContinuationDialog.tsx`：介面。

**Purdex**

- `internal/claudeenv/claudeenv.go`：清除洩漏的 session 變數、保留 `CLAUDE_CONFIG_DIR`。
- `internal/agent/cc/status.go`：`StopFailure` 帶 `error_details`／`error`。
- `internal/team/wire_quota.go`、`wire_pause.go`：接力額度與暫停（非 provider 額度）。
- `internal/codexbroker/`：Codex 代理（未讀內容）。
- `internal/tmux/executor.go`：tmux session 啟動（環境變數注入的位置；未逐行讀）。
