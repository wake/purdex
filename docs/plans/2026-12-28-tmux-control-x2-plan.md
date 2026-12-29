# X2 plan v3：session 清單列上的 `control` 旗標＋App 隱藏＋設定子分頁入口（2026-12-28 晚）

- task 4c713a-26，一張 PR。**基底：D2b #4268 合併後的 main**（不疊）。
- spec：`docs/specs/2026-12-28-tmux-control-mode-spec.md`。裁定檔：`~/.local/share/purdex-lead/editor/decision-tmux-control-dedicated-session.md`，以 **D-10**（取代 S-1 與 D-9「對 X2 的影響」）、S-3、檔尾「X2 的入口設計」為準；入口設計裡「`/api/info` 有回報名稱才畫」依 D-10 改成「這台主機的清單裡有 control 列才畫」。
- v1（`/api/info` 欄位）作廢的原因：plan 審查 `task-my7915m5-jwn6d4` 兩條 critical，見 D-10。
- v3 依 v2 審查 `task-my79lc0y-xbn57g`（rollout `~/.codex/sessions/2026/12/28/rollout-2026-12-28T20-39-49-01a2bcaa-*.jsonl`）六條修正；舊版留在 `plan-x2-tmux-control-hide.v2.md`。
- D-10 原寫「第 5 欄」，layla 已同意並改成「放在 `session_path` 之前」： `session_path` 是原始路徑、可含 tab，必須留在最後一欄吸收剩餘內容，所以旗標放在**路徑的前一欄**。語意（只印 1／0、名稱也要相等）不變。
- 範圍外：iOS、kill 按鈕、daemon 側過濾（D-8）、`/api/info` 欄位、X1 的 attach 判定（照舊 `show-options`）。

## Reuse

| Need | Existing path:symbol | Decision | Reason | Evidence |
|---|---|---|---|---|
| 專用 session 名稱 | `internal/tmux/control/dedicated.go:DedicatedSession` | reuse | 唯一來源；`internal/tmux` 已 import control | executor_control_test.go 已用 `control.DedicatedSession()` |
| 標記名與值 | `internal/tmux/control/dedicated.go:ownerOption`／`ownerValue`（未匯出） | extend | 新增匯出常數 `control.OwnerFlagFormat = "#{==:#{" + ownerOption + "}," + ownerValue + "}"`；`internal/tmux` 的兩個格式與 session 模組的 `topoFormat` 都引用它，不另寫字串 | dedicated.go:37-40 |
| 舊路清單格式與解析 | `internal/tmux/executor.go:ListSessions`（`-F`）、`parseListSessionsOutput`（`SplitN(…, 4)`，路徑必須最後） | extend | 備援路（詳細答案不可信時）也要帶旗標，否則那時控制列會冒出來；旗標插在路徑前，`SplitN(…, 5)` | executor.go:363-414 |
| 詳細清單（**正常路徑**） | `internal/tmux/session_detail.go:detailFormat`／`detailFieldCount`／`parseSessionDetails`／`DetailFormat` | extend | `SessionModule.readSessions` 對 `RealExecutor` 優先走 `ListSessionsDetailed`（service.go:242-263），GET 與廣播的正常路徑都走這裡 | session_detail.go:36-101 |
| session 列型別 | `internal/tmux/executor.go:TmuxSession`、`internal/module/session/provider.go:SessionInfo` | extend | `Control bool`；JSON `control,omitempty` | provider.go:31 |
| 廣播變更偵測 | `internal/module/session/watcher.go:hashSessions` | reuse（自動涵蓋） | 它 `json.Marshal` 整個 `SessionInfo`，新匯出欄位自動算進；`versionedList` 的 `seq` 每次讀都加，不能拿來證明 | watcher.go:490-497、versioned.go:44-76 |
| D2b 的 topo 訂閱格式 | `internal/module/session/watcher.go:topoFormat`＋`watcher_control_test.go:TestTopoFormatCoversDetailFormat` | extend | **必須**加 `control.OwnerFlagFormat`：control Ready 時 ticker 是 30 秒，只改 owner 選項不會有別的通知；既有 regex `#\{([a-z_]+)\}` 看不到 `@pdx-owner`，要另加斷言 | watcher.go:576-578、watcher_control_test.go:303-314 |
| JSON 接線測試 | `internal/module/session/handler_test.go:TestHandlerListSessions` 的 `newTestModule`＋`FakeExecutor` | reuse pattern | `FakeExecutor` 不是 `DetailLister`，走 `ListSessions`；加一個標記 control 的方法 | fake_executor.go:155-182 |
| 真 tmux 讀取測試 | `internal/tmux/session_detail_test.go:TestListSessionsDetailed_RealTmux`、`executor_control_test.go` 的 `sameBothWays` | reuse pattern | 隔離 `-L` 的真 tmux，fork／control 兩路 | — |
| SPA session 型別 | `spa/src/stores/useSessionStore.ts` 的 `Session`（或其型別檔） | extend | `control?: boolean` | useSessionStore.ts:11 |
| 裝置本機 persist | `spa/src/stores/useFileTreePrefsStore.ts`＋`lib/storage/keys.ts` | reuse pattern | 註冊 syncManager（只管同裝置視窗）、不列入 `lib/profile/projections.ts` | keys.ts:60 |
| 設定頁元件 | `components/hosts/form-fields.tsx:Section`、`components/settings/SettingItem.tsx`、`components/settings/ToggleSwitch.tsx` | reuse | 入口設計指定 | — |
| 開分頁 | `spa/src/lib/open-session-tab.ts:openSessionTab(hostId, session)` | reuse | 入口設計指定 | — |
| 過濾函式 | 無 | new：`isHiddenSession(hostId, session)` | 共用一份 | — |

## Task 1：daemon（Go）

1. 常數：`control.OwnerFlagFormat`（見 Reuse），值由 `ownerOption`／`ownerValue` 組成。
2. 詳細格式（正常路徑）：`detailFormat` 在 `pane_current_command` 與 `session_path` 之間插 `OwnerFlagFormat`，`detailFieldCount` 10→11，`session_path` 仍是最後一欄。`parseSessionDetails`：旗標欄必須是 `"0"` 或 `"1"`，否則整份不可信——這就是它對壞行**既有**的處理（任一槽位不對就 `ok=false`、退回舊路），不比既有更嚴；`"1"` 且 `Name == control.DedicatedSession()` 才 `Control = true`。
3. 舊路格式（備援）：`ListSessions` 的 `-F` 變成 `id\tname\tcreated\t<flag>\tpath`，`parseListSessionsOutput` 改 `SplitN(…, 5)`、`len < 5` 視為壞行（既有規則只看欄數）。**旗標欄不是 `"1"` 一律當 false、整行照收**，不新增壞行條件：舊版 tmux 若不認條件式、詳細答案判不可信而退回舊路時，清單不能因此消失（layla 12-28）。函式註解與壞行 log 的「4 fields」一起改。不保留 4 欄相容：格式與解析在同一個執行檔。
4. 註解寫明 D-10 的已知不精確：`#{@...}` 也會取 pane／window 層的同名選項；這個旗標只決定 App 藏不藏，daemon 不依它 attach、改選項或關 session，且名稱也要相等；X1 的 attach 判定照舊用 `show-options`。
5. `TmuxSession.Control bool`→`SessionInfo.Control bool \`json:"control,omitempty"\``，在模組組 `SessionInfo` 的地方帶過去。
6. `topoFormat`：在 `#{S:…}` 迴圈內加 `:` + `control.OwnerFlagFormat`。
7. 測試（TDD，先紅）：
   - `internal/tmux` 解析單元測試（兩個解析器各一組）：旗標 1＋名稱相符 → true；旗標 1＋名稱不符 → false；旗標 0 → false；**含 tab 的 `session_path` 仍完整解析**（舊路）；詳細答案旗標欄不是 0／1 → `ok=false`；舊路少一欄 → 壞行略過。
   - `internal/tmux` 真 tmux（`-L <label>`、`unset TMUX`、argv 形式 `sh -c 'exec sleep …'`、做完 kill-server）三案例：帶標記的 `pdx-control` → true；同名沒標記 → false；別的名字帶標記 → false。**`ListSessions` 與 `ListSessionsDetailed` 兩個方法 × fork／control 兩條路**都驗（照 `sameBothWays`）。
   - session 模組：`hashSessions` 對只差 `Control` 的兩份清單回不同值；`Control=false` 的列序列化後沒有 `control` 鍵。
   - session 模組：`topoFormat` 與 `tmux.DetailFormat` 都 `strings.Contains` `control.OwnerFlagFormat`（補 regex 看不到的 user option）。
   - session 模組真 tmux（照 `TestControl_RealTmuxChangesBroadcast`）：只對一個既有 session `set-option @pdx-owner purdex`，連線單獨就推一則 sessions 廣播。
   - JSON 接線（`handler_test.go` 模式）：`FakeExecutor` 標記一列 control，`GET /api/sessions` 只有那一列有 `"control":true`，別列沒有 `control` 鍵。
   - 最低版本：`#{==:…}` 支援的最低 tmux 版本查 tmux CHANGES 並寫在 PR 說明（比專案支援的最低版本新就回報 lead）。
   - 舊路解析：旗標欄是 `""`、`"#{==:…}"` 原樣字串等非 1 值 → 整行保留、`Control=false`。
   - 真 tmux 斷言條件式印的是 `0`／`1`；跑測試的 tmux 版本寫進 PR 說明。

## Task 2：SPA 型別、store 與過濾函式

1. `Session` 型別加 `control?: boolean`。
2. 新 store `spa/src/stores/useControlSessionPrefsStore.ts`：`shownByHost: Record<hostId, boolean>`，persist（`purdexStorage`＋新 key `STORAGE_KEYS.CONTROL_SESSION_PREFS`，key 上方註解「device-local, not synced」）；註冊 syncManager（只讓同裝置的視窗互讀，不是 Profile Sync）、不列入 projections；`setShown(hostId, v)`；預設（沒有項目）＝ false ＝ 隱藏。
3. `spa/src/lib/hidden-session.ts`：`isHiddenSession(hostId, session)`：`session.control === true && !shownByHost[hostId]`。hook 版 `useIsHiddenSession()`：訂閱 `shownByHost`，回穩定的判斷函式。
4. 測試：控制列＋開關關 → true；開關開 → false；非控制列（含同名但 `control` 沒帶）→ false；別台主機的開關不影響這台；persist 的 key 與內容只有 `shownByHost`。

## Task 3：三個「列給人挑」的地方套過濾

只有這三處，其餘（依名稱／code 查找、命名衝突 `session-launch.ts:56` liveNames、`handoff.ts:344`、分頁列、顯示標籤、rebuild）一律不動：
- 主機側欄 `spa/src/components/SessionSection.tsx:203`
- 新分頁／已終止窗格的選擇器 `spa/src/components/SessionPickerList.tsx:48`
- 主機頁 Sessions 區 `spa/src/components/hosts/SessionsSection.tsx:146`

每處各一條測試：控制列＋開關關 → 不出現；開關開 → 出現。依 session 數的計數、空清單提示用過濾後的陣列。
`SessionPickerList` 另外：先對每台已連線主機算出過濾後的清單，沒有可見 session 的主機不畫；**所有已連線主機都沒有可見 session 時顯示 `terminated.no_sessions`**（不留只有「選擇 session」說明文字的空畫面）。測一條：唯一一台主機只有控制列＋開關關 → 顯示 no_sessions。PR 說明列出完整盤點（過濾的三處＋不過濾的各類與理由）。

## Task 4：設定子分頁入口

`spa/src/components/watch/host/SettingsTab.tsx`：`LookSettings` 之後、守門員那一節之前加一節（`Section`），只在 `host.daemonHostId !== null` 且 `useSessionStore.sessions[daemonHostId]` 裡有 `control === true` 的列時畫：
- 列一：`SettingItem` label＝那一列的 `name`，右側「開啟」按鈕 → `openSessionTab(daemonHostId, 那一列)`；主機離線 → disabled。不看開關。
- 列二：`SettingItem`＋`ToggleSwitch`「顯示在 session 清單」，值＝`shownByHost[daemonHostId]`，預設關。
- 不加說明文字。i18n：節標題、開關標籤；「開啟」沿用既有的字。兩個語系檔都加（`locale-completeness.test.ts`）。
- 測試：清單沒有控制列 → 整節不畫；有 → 兩列都在；「開啟」呼叫 `openSessionTab` 且不受開關影響；離線 → disabled；切走再切回（照 `SettingsTab.tab-switch.test.tsx`）開關值不變。

## PR 切分（layla 12-28）

估計 daemon 約 12 檔、SPA 約 14 檔，合計超過 20 檔，**拆兩張**：
- **X2a（daemon）**：Task 1。合併後 App 還沒過濾，`pdx-control` 照樣出現在清單，與現在相同，沒有退步。
- **X2b（SPA）**：Task 2–4，從 X2a 合併後的 main 開。

## 測試分層

- 開發中：Go 改到的套件（`pdx test go-pkg`）；SPA 改到的測試檔（經 `pdx test`）。
- PR 層（X2a）：Go `go-changed ./internal/tmux/ ./internal/tmux/control/ ./internal/module/session/`、`go-race ./internal/tmux/`＋`go-race ./internal/module/session/`（真 tmux、control 路徑、watcher 廣播）、`lint`。
- PR 層（X2b）：改到語系檔與 `lib/storage/keys.ts` → `spa-full`＋`tsc-force`＋eslint（`pdx test --adhoc -- pnpm --dir spa run lint`）；tsc 不在 mlab 跑（送 mserv）。同一種 task 一次只排一個。
- 每個 task 一個 commit。
