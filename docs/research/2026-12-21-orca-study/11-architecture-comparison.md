# Purdex 與 orca 的整體架構對照

orca@193a79ad（v1.4.316，2026-12-20）｜Purdex main@fded08d32（alpha.789）

主題 11：從程式碼架構釐清兩邊的整體架構，判斷 Purdex 要不要往 orca 的架構方向參考或移動，好讓它更靈活、更完整。

寫法約定：每個維度先寫「orca（事實）」與「Purdex（事實）」，最後一句「判斷」才是我的意見。路徑一律是各自 repo 的相對路徑；標「推論」的是讀碼後的判斷，沒有實跑。行數統計只算非測試的原始碼（orca：`src/` 的 ts／tsx；Purdex：go／ts／tsx／js／mjs），用 `git ls-files` 加 `wc -l` 量，含少量產生檔，只當量級看。

---

## 1 結論

1. 兩邊的最外層已經是同一種形狀：一個畫面同時連很多台主機，每台主機上有一個常駐程式持有那台的狀態，所有前端都走同一套 API 跟它講話；orca 是長大之後才補成這樣（orcad、`orca serve`、把 relay 搬進終端機 daemon），Purdex 從一開始就是（每台一個 Go daemon，終端機由 tmux 持有）。
2. 所以不建議「整個改成 orca 的形狀」：那等於把 Go daemon 改寫成 TypeScript、把 tmux 換成自寫的終端機 daemon，量級 XL 以上，換回來的多半是 Purdex 已經有的東西。
3. orca 真正領先的是「守住架構的機制」：每個 RPC 方法在定義的地方就宣告參數 schema 與權限，協定有版本區間加能力清單並有跨版本相容測試，有 38 支只准變好的守門腳本，相容層掛著帶到期日的 `COMPAT(...)` 標籤。
4. 這些正好對準 Purdex 10-19 架構健檢的根因 R3（跨端契約沒有單一來源）、R5（擴充點沒有單一註冊處）、R7（殘留沒有下線機制）與重構計畫的 P0 守門，所以大部分是「用 orca 驗證過的做法實作既有計畫」，不是另開新工作。
5. 建議路線是「借做法加局部重組」，分五期：守門（S–M）→ 協定版本區間與 golden 契約快照（M）→ 路由宣告單一化，並由它產生裝置權限與路由目錄（M–L）→ Go 到 TS 的型別產生（L）→ 描述子與把 App 中轉的邏輯搬回 daemon（跟著既有計畫走）；每期都能單獨帶來好處，整體量級 L。
6. orca 也有不該學的反例：300 行的檔案上限讓它的 runtime 變成一條 246 層的抽象類別繼承鏈，檔案切小了、物件卻還是同一個；它的可靠性台帳有 11,699 行 JSON。
7. 唯一牽動方向、需要使用者決定的是同步：orca 不做跨主機的資料複寫，每台 runtime 只管自己的資料、由前端組合，這個證據偏向 Purdex 同步收斂裡的「主控主機」甲案，或乾脆縮小「全體一份」的範圍。
8. 量級總結：只借做法 M；建議路線 L；改成 orca 的形狀 XL 以上，不建議。

---

## 2 orca 架構地圖

### 2.1 行程與它們持有的狀態

```
┌─────────────────────────── 使用者桌面上的 Orca App（Electron） ───────────────────────────┐
│ renderer（React）                                                                         │
│   單一 zustand store（約 29 個 slice）  ← 只放畫面狀態                                    │
│   window.api.*          ── Electron IPC（main 端約 329 個 handler）                       │
│   window.api.runtime.call / runtimeEnvironments.call ── 經 IPC 交給 main 的 runtime RPC   │
│ ─────────────────────────────────────────────────────────────────────────────────────── │
│ main 行程                                                                                 │
│   OrcaRuntimeService（246 層 abstract class 串成的單一物件）                              │
│     ├ runtime RPC 伺服器：約 1,300 個 defineMethod                                        │
│     │    unix socket NDJSON（CLI）／WebSocket（手機、web、配對的桌機）／雲端 relay         │
│     ├ hook 伺服器：loopback HTTP，各 agent 的 hook 腳本 POST 進來                         │
│     ├ plugin host ──fork──► plugin worker 子行程（panel 在隔離 frame）                    │
│     ├ 持久化：profile-state、SQLite                                                       │
│     └ 到各個配對 runtime（environment）的連線                                             │
└───────────────┬───────────────────────────────────────────────────────────────────────────┘
                │ daemon 協定 v75（列出 v1–v74 舊版，可跨版本接手）
┌───────────────▼─────────────────────┐   pty-bridge-v1（框架化二進位）  ┌──────────────────────┐
│ 終端機 daemon（TypeScript）           │◄──────────────────────────────►│ orca-terminal-host    │
│ session id、VT 模擬、scrollback 快照  │                                 │（Rust，只持 PTY FD）  │
│ attach／replay、handover              │                                 │ daemon 升級時交棒不斷 │
│ provider relay、tool relay（活過 App）│                                 └──────────────────────┘
└─────────────────────────────────────┘

CLI `orca` ──unix socket──► 本機 runtime；──WebSocket──► 配對的遠端 runtime（同一份方法表）
web client（同一份 React App，window.api 換成 RPC 實作）──WebSocket──► 某個 runtime
手機（Expo／React Native，直接 import src/shared）──WebSocket :6768 或雲端 relay──► 桌機 runtime
                                                     （桌機再把手機轉給它配對的 server）
orcad／orca serve：同一份 runtime 跑在 Node／Bun 或無視窗 Electron；SSH 主機首次連線時自動部署
雲端（cloud/）：relay（director＋cell）、push gateway（APNs／FCM）、connector 服務的契約
```

| 行程 | 位置 | 持有的狀態 | 生命週期 |
|---|---|---|---|
| renderer | `src/renderer/src` | 畫面狀態：單一 store 由約 29 個 slice 組成（`store/index.ts`）；呼叫遠端時只帶 `environmentId`（`runtime/rpc/calls/runtime-rpc-environment-call.ts:40`），推論遠端憑證不在 renderer | 視窗關閉即結束 |
| Electron main | `src/main/*`（約 170 個頂層目錄） | `OrcaRuntimeService`（`src/main/runtime/orca-runtime.ts:66`）：工作區、分頁版面、agent 狀態、bots、automations、orchestration DB；hook 伺服器（`src/main/agent-hooks/server`）；plugin host；持久化（`src/main/persistence`、`src/main/sqlite`）；到遠端 runtime 的連線（`src/main/ipc/runtime-environments/`） | 桌面 App 開著的時候；文件明寫桌面 App 當 server 時「While the desktop app is running」（`docs/site/content/docs/remote-servers.mdx:316-322`） |
| 終端機 daemon | `src/main/daemon`（入口 `daemon-entry.ts`） | session 身分、VT 模擬、scrollback、attach／replay；v63 起的 provider relay「so a chat agent can outlive the app」、v65 的 tool relay「so a bot chat's tools outlive the app」（`daemon/protocol/daemon-protocol-version.ts` 註解） | Cmd-Q、更新重啟、App 崩潰都活著；主機重開才死（`docs/site/content/docs/model/session-restore.mdx`） |
| Rust PTY host | `native/orca-terminal-host` | 只持 PTY 檔案描述子、子行程與行程樹；明訂「No VT emulation… No domain concepts」（README「Ownership Contract」） | 跨 TS daemon 升級存活（protocol v69 起的 live handover） |
| plugin worker | `src/main/plugins/workers/parent-process/plugin-host-process.ts:59`（`fork`） | plugin 的 `main` 程式 | 隨 plugin 啟停 |
| orcad／serve | `src/main/orcad`、`src/main/server`、`src/main/managed-server` | 與 main 相同的 runtime，跑在 Node／Bun，或退回無視窗 Electron（`src/main/orcad/serve-startup/orcad-local-serve-selection.ts`） | 前景行程或系統服務 |
| CLI | `src/cli`（`runtime/client.ts:52` 的 `RuntimeClient`） | 無狀態；本機走 unix socket NDJSON（`src/main/runtime/rpc/transports/unix-socket-transport.ts:1`），遠端走 WebSocket | 一次性 |
| web client | `src/renderer/src/web` | 與 renderer 同一份 App；`window.api` 由 RPC 實作（`web-preload-api.ts`），沒實作的成員變成什麼都不做的 proxy（`preload-api/web-fallback-api.ts`） | 瀏覽器分頁 |
| 手機 | `mobile/` | Expo／React Native；1,861 處 import `src/shared`（`mobile/metro.config.js:6` 把它納入）；118 份 RPC 錄製 golden（`mobile/rpc-foundation/goldens`） | App |
| 雲端 | `cloud/` | relay、push gateway、connector 契約；部署設定在私有 repo（`cloud/README.md`） | 雲端服務 |
| 原生輔助 | `native/`（25 個目錄） | computer-use、通知、選單列、鍵盤配置、CoW worktree clone 等 | 依功能 |

### 2.2 協定一覽

| 邊界 | 協定 | 定義在哪 | 版本與相容 |
|---|---|---|---|
| renderer ↔ main | Electron IPC，以及經 IPC 轉送的 runtime RPC | `src/preload/api-types.ts` 的 `PreloadApi` 型別，preload 與 web 墊片共用；`runtime-rpc-call.ts:248` | 同一個 App，無需版本 |
| 任何前端 ↔ runtime | runtime RPC：`defineMethod({ name, permission, share, params: zod, handler })` | `src/main/runtime/rpc/core.ts:273-293`；參數 schema 在 `src/shared/rpc-contract/*`；由註冊表產生 `rpc-params-catalog.generated.ts`（`config/scripts/plugin-authoring/rpc-catalog/generate-rpc-params-catalog.mjs`） | `RUNTIME_PROTOCOL_VERSION = 3`、最低相容 client／server 都是 2，加上能力字串（`src/shared/remote-runtime/protocol/protocol-version.ts:52-58`）；CI 有跨版本相容旅程（`.github/workflows/pr.yml:865-903`） |
| runtime ↔ 終端機 daemon | daemon 協定 | `src/main/daemon/protocol/` | `PROTOCOL_VERSION = 75`，`PREVIOUS_DAEMON_PROTOCOL_VERSIONS` 列出 1–74，功能用 `supportsX(version)` 判斷；CI 檢查新版能接手最新正式版的 daemon（`config/scripts/daemon-protocol/admission/check-daemon-protocol-crossing.mjs`）；更新器遇到會讓 daemon 協定倒退的版本就不更新（`src/main/updater/releases/updater-daemon-protocol-hold.ts`） |
| daemon ↔ Rust host | `pty-bridge-v1`：`[u32 長度][u8 種類][payload]` | `native/orca-terminal-host/README.md` | 隨 daemon 協定 |
| agent ↔ runtime | hook 腳本 POST 到 loopback；OSC 7501（agent 把狀態寫進終端機輸出） | `src/main/agent-hooks/README.md` | 各 agent 的安裝器自帶版本 |
| plugin ↔ runtime | `orca.host.call(name, params)`，host API 1.10 | `docs/reference/plugin-host-api.md`（由 `src/shared/plugins` 產生） | manifest 的 `engines.orca`、每個欄位標「Since」 |
| 手機 ↔ relay ↔ 桌機 | relay 框架協定 | `cloud/packages/relay-contract` | 契約套件 |

### 2.3 規模

- `src/` 非測試 ts／tsx 約 439 萬行、34,159 檔；測試約 130 萬行（約 0.29 倍）。
- 大塊：renderer 177 萬行／13,626 檔、`src/shared` 49 萬行／4,777 檔、`src/main/runtime` 46 萬行／3,233 檔、`src/main/ipc` 11 萬行／960 檔、`src/cli` 8 萬行、`src/main/daemon` 7 萬行、`src/main/plugins` 2.9 萬行、`src/main/orcad` 2.1 萬行。
- 61 個 GitHub workflow。

---

## 3 Purdex 架構地圖

### 3.1 行程與它們持有的狀態

```
 每台主機（mlab、air26、air19、mserv…），主機之間只走 Tailnet
┌────────────────────────────────────────────────────────────────────┐
│ pdx daemon（Go，常駐；mlab 由 booter 拉起，其他機器由 App 管理）    │
│   core：Module 介面（6 個方法）＋依賴拓樸排序＋ServiceRegistry      │
│   約 28 個模組：session、agent、peers、team、conversation、nex      │
│     （內嵌 Nexen 函式庫）、push、devices、hostconfig、profiles…      │
│   HTTP＋WS，綁 Tailnet IP:7860，約 309 處路由註冊                    │
│   SQLite：meta.db、agent events、team…                              │
│   ├─ tmux server：持有 PTY 與終端機內容（daemon 重啟不受影響）       │
│   └─ wwd：資源池與測試排隊（unix socket，另一個行程）                │
└──────────▲──────────────▲──────────────────────▲───────────────────┘
           │ HTTP／WS     │ `pdx hook` 子行程     │ peers：daemon ↔ daemon（PeerAuth）
           │              │（agent hook）         │
  Mac App（Electron）                         iOS App（Swift）
   renderer＝SPA（React，69 個 store）          device token，路由預設拒絕的允許清單
     直接對每台 daemon fetch／WS                 APNs 推播由 daemon 的 push 模組直接送
   main（約 4.1k 行）：視窗、browser view、tray、badge、presence、本機 daemon 安裝與啟停、dev 更新
  CLI `pdx`：daemonclient（HTTP，含 daemon 重啟的寬限）
  Claude Code mod：跑在 Claude Code 行程裡，經 `pdx relay …` 等 CLI 指令跟 daemon 講話
```

| 行程 | 位置 | 持有的狀態 | 生命週期 |
|---|---|---|---|
| pdx daemon | `cmd/pdx`、`internal/core`、`internal/module/*`、`internal/*` | `registerServeModules`（`cmd/pdx/main.go:439`）掛約 28 個模組；`core.Module`（`internal/core/core.go:18`）有 Name／Dependencies／Init／RegisterRoutes／Start／Stop，`InitModules` 依依賴拓樸排序；`ServiceRegistry` 是 `map[string]any`（`internal/core/registry.go:9`）；Nexen 以 Go 函式庫內嵌（`internal/module/nex/engine_iface.go:10-15`：「Nexen is embedded, so delegating and taking back are Go calls」） | 常駐；App 關掉不受影響 |
| tmux | 系統 | PTY、終端機內容 | daemon 重啟、App 關閉都活著 |
| wwd | `cmd/wwd`、`internal/wwd` | 資源池、測試工作 | 常駐，獨立行程 |
| SPA（renderer） | `spa/src` | 69 個 zustand store（`spa/src/stores`）；裝置範圍資料（localStorage、Profile Sync）；各主機 token（`spa/src/stores/useHostStore.ts` 的 `persist`）；直接連每台 daemon（`lib/host-api.ts`、`lib/host-events.ts`、`hooks/useMultiHostEventWs.ts`） | 視窗關閉即結束 |
| Electron main | `electron/`（非測試約 4.1k 行） | 視窗與分頁撕出合併、browser view、tray、badge、通知路由、deeplink、presence 回報（`electron/presence/`）、本機 daemon 安裝與啟停（`electron/local-daemon/index.ts`）、dev 更新（`electron/updater.ts`）；約 54 個 IPC handler | App 開著的時候 |
| CLI | `cmd/pdx`（`cmd/pdx/daemonclient/client.go`） | 無狀態；daemon 重啟時重試 30 秒，可能已送達的寫入不自動重送 | 一次性 |
| Claude Code mod | `cmd/pdx/plugin/purdex/hooks/register.js` 等 | 接力狀態機；協定是整數 `VERSION = '9'`（`register.js:59`）；`prompts.js` 由 `internal/team/relay_prompts.go` 產生 | 隨 Claude Code session |
| agent hook | `pdx hook` → `internal/agent`（cc、codex、opencode 的 provider） | 無 | 一次性 |
| iOS App | 不在這台主機 | 從 daemon 看：device token、`cmd/pdx/device_scope.go:14` 的預設拒絕允許清單、push 模組 | App |

### 3.2 協定一覽

| 邊界 | 協定 | 定義在哪 | 版本與相容 |
|---|---|---|---|
| SPA／iOS／CLI ↔ daemon | HTTP JSON＋WebSocket | 各模組的 `RegisterRoutes`；Go struct 與 TS interface 各寫一份（`spa/src/lib/host-api.ts` 開頭的型別，註解「Optional so older daemons stay consumable」）；事件 WS 是一個大 union，`value` 是字串（`spa/src/lib/host-events.ts:3-35`） | 能力字串約 50 個，靜態清單在 `internal/core/info_handler.go:49`，條件式在 `:127` 的 `capabilityList`；註解規定「不可重用或移除」；沒有協定版本號與最低相容版本 |
| daemon ↔ daemon | HTTP，PeerAuth | `internal/module/peers`、`cmd/pdx/http_chain.go`、設定檔的 peer 主機清單（`internal/config/config.go:49` 的 `PeerHost`） | 能力字串 |
| mod ↔ daemon | 經 `pdx` CLI | `cmd/pdx/plugin/purdex/hooks/*.js` | `VERSION` 整數，演進寫在註解裡 |
| daemon ↔ wwd | unix socket | `internal/wwd/wire`（有 `strict_guard_test.go`） | wire 套件 |
| SPA ↔ Electron main | `window.electronAPI` | `electron/preload.ts`（77 處 `ipcRenderer`）；main、preload、SPA 型別各寫一份（健檢 E9） | 同一個 App |

### 3.3 規模

- 非測試約 38.9 萬行、2,503 檔；測試約 68.5 萬行（約 1.76 倍）。
- `internal/` 21.9 萬行（其中 `internal/module` 11.2 萬、`internal/core` 只有 2.3k）、`spa/src` 14 萬行、`cmd/pdx` 2.1 萬行（含 mod 4.7k）、`electron/` 4.7k。
- 超過 800 行的非測試檔 22 個（最大是 `internal/module/agent/frame_ops.go` 2,776 行），超過 300 行的 331 個。
- `.github/` 不存在；發版守門是 `scripts/release-gate.sh` 透過 wwd 跑全部 release task。

---

## 4 逐維度比較

### 4.1 狀態放在哪、App 關掉後什麼還活著

**orca（事實）**

- 桌面模式的事實來源（SOT，哪份資料才是正本）是 Electron main 裡的 runtime。runtime 的生命週期跟著桌面 App（`remote-servers.mdx:316-322`）；bot 的 Look around 也寫明「runs while Orca is running on the bot's computer」（`docs/site/content/docs/bots/index.mdx:135`）。
- App 退出後還活著的只有終端機 daemon 與 Rust PTY host（`model/session-restore.mdx` 的「Daemon survives → agents keep running」）。為了讓更多東西活過 App，它一版一版把功能往 daemon 搬：v63 provider relay、v65 tool relay（`src/main/daemon/protocol/daemon-protocol-version.ts` 第 1–30 行的版本註解）。
- 要讓整個 runtime 常駐，得另外跑 `orca serve`（可裝成系統服務），或讓另一台機器當 Remote Orca Server。
- 它也正在把畫面用的計算搬進 runtime：側欄列的資料由 runtime 產生（`src/main/runtime/sidebar-inputs/`），目前藏在建置開關 `ORCA_SIDEBAR_INPUTS_IS_MAIN` 後面，出貨版本是關的（`src/shared/sidebar-list/feed/sidebar-inputs-switch.ts`）。

**Purdex（事實）**

- 事實來源是每台的 Go daemon：session、agent 狀態、team、接力、對話、Nexen 執行；終端機由 tmux 持有。App 關掉，daemon 照樣收 hook、跑接力、推 iOS 通知。
- App 自己持有的是裝置範圍的資料與「App 中轉」的資料：69 個 store、Profile Sync 的 leader 視窗、角色鏡像（`spa/src/lib/names/persona-mirror.ts`）、各主機 token。`docs/pages/architecture-refactor.html` 第 5 節 D 群組列出的是「全靠 App 在線，沒有 daemon 端推播」的機制。

**判斷**：Purdex 的「每台常駐 daemon」比 orca 的桌面模式好，orca 花了很多版本把東西往 daemon 和 orcad 搬，才接近 Purdex 本來的樣子；Purdex 該學的是反方向的那一半：把還留在 SPA、而 iOS 和「App 沒開」也需要的邏輯搬回 daemon。

### 4.2 行程模型與崩潰隔離

**orca（事實）**

- 切得很細：renderer、main（runtime）、TS 終端機 daemon、Rust PTY host、plugin worker（`fork`），另有 worker thread 與 utility worker（`src/main/worker-threads`、`src/main/utility-worker-host`）。
- 終端機路徑分三層。Rust host 只持 PTY，CI 用禁用字與相依檢查守住這條邊界（`native/orca-terminal-host/README.md`「Ownership Contract」）；TS daemon 升級時用 handover 交棒，每個 PTY 最多緩衝 4 MiB，不丟 exit 事件。
- 端點所有權協定寫在 `src/main/daemon/AGENTS.md`，例如「Never collapse can't tell into dead」，並記下「七輪 review 找到 23 個缺陷，全是同一種交錯」。
- main 行程本身是單點：runtime、hook 伺服器、plugin host、IPC 都在裡面。為了不讓它卡住，有一整組禁止在 main 做同步檔案、SQLite、加密運算的 ratchet（`config/main-blocking-*-baseline.txt`）。

**Purdex（事實）**

- daemon 是一個 Go 行程，約 28 個模組與內嵌的 Nexen 都在裡面。HTTP handler 的 panic 會被 `net/http` 接住，但背景 goroutine 的 panic 會帶走整個 daemon（非測試碼只有 27 個檔案用 `recover()`）。
- 終端機的持久性由 tmux 提供：daemon 崩潰或重啟，終端機不受影響。daemon 重啟走 re-exec 並交接 pid lock（`cmd/pdx/reexec.go`、`cmd/pdx/main.go` 的 `handingOff`）。
- wwd 已經是獨立行程。Electron main 很薄，不在關鍵路徑上。

**判斷**：orca 的隔離比較細，但它付出的代價（自寫終端機 daemon、75 版的 handover 協定）是在補 Purdex 用 tmux 免費拿到的性質；Purdex 只需要補「模組層級的 goroutine 監督」（重構計畫 A10 的 `core.Go`），不需要再拆行程。

### 4.3 協定與契約的形式

**orca（事實）**

- 方法定義：`defineMethod({ name, permission, share, params, handler })`（`src/main/runtime/rpc/core.ts:273-293`）。`permission` 是必填，註解寫「Every new method must explicitly choose caller permissions」（`core.ts:276`）；權限分 8 級（`src/main/runtime/rpc/callers/rpc-method-permission.ts:4`），手機另有方法允許清單。
- 參數 schema（zod）放在 `src/shared/rpc-contract/`，dispatcher 先 parse 再呼叫 handler；同一份 schema 可以被 CLI、renderer、手機 import。`buildRegistry` 擋重名，也擋沒有存取檢查的 orchestration 方法（`core.ts:369`）。約 1,300 個方法，目錄由註冊表產生，避免「手寫 600 個方法的目錄會漂移」（`generate-rpc-params-catalog.mjs` 第 1 行）。
- 版本：協定版本加最低相容版本，註解寫「Raise minimum client/server versions to refuse unsupported peers; never require equal app versions」；能力字串由各領域自己的檔案宣告再匯總，「a new capability edits only that module」（`protocol-version.ts:52-90`）。
- 驗證：CI 的 `cross-version-wire` job 拿正式版的 checkout 跑新舊 client／server 的相容旅程，目錄裡沒有測試就算失敗（`.github/workflows/pr.yml:865-903`）；手機的 RPC 錄製 golden（把一次真實互動錄成固定檔案，之後拿來比對）有 `rpc:diff` 報告行為變化（`mobile/scripts/rpc-diff.mts`）。

**Purdex（事實）**

- 路由由各模組在 `RegisterRoutes` 裡對 `http.ServeMux` 註冊；wire 型別 Go 與 TS 各寫一份；Electron IPC 有三份。
- 能力字串是好的起點，規則也對：「Clients gate features on these names rather than on purdex_version, since one user runs hosts on different versions」（`internal/core/info_handler.go` 第 44–48 行註解）。但清單集中在一個檔，沒有最低相容版本，也沒有跨版本測試。
- 裝置權限是中央允許清單，由測試釘住真實註冊的路由（`cmd/pdx/device_scope.go:10-13`）。預設拒絕的方向是對的，只是新增路由時要記得去另一個檔加。
- 已有零星的機器檢查：mod 的 `prompts.js` 由 Go 產生；Nexen 有匯入邊界測試（`internal/module/nex/imports_test.go`）；wwd wire 有 strict guard（`internal/wwd/wire/strict_guard_test.go`）。

**判斷**：orca 明顯較好。但它靠的是「全部 TypeScript、共用一個 `src/shared`」，Purdex 有 Go 和 Swift，所以要學的是形式（在定義處宣告、版本區間、golden、跨版本測試），型別共享要改走「Go 為正本，產生 schema 再產生 TS／Swift」的路。

### 4.4 多主機模型

**orca（事實）**

- 前端每次呼叫都帶目標：`RuntimeClientTarget = { kind: 'local' } | { kind: 'environment', environmentId }`（`src/shared/remote-runtime/host-catalog/runtime-client-target.ts:2`）。renderer 把遠端呼叫交給 main，main 持有到各配對 runtime 的連線（`src/main/ipc/runtime-environments/`）；每次遠端呼叫前先做一次相容探測並快取（`runtime-rpc-call.ts` 的 `ensureRuntimeEnvironmentCompatible`）。
- 四種跑法：本機、SSH 主機（首次連線自動部署 orcad）、Remote Orca Server（文件建議兩台都裝 Tailscale）、每個 worktree 一台雲端 VM（`docs/site/content/docs/ways-to-run.mdx`）。
- runtime 之間有 federation（彼此代為轉送工作與訊息）：orchestration 的 peer mail 與 paired-server asks（`src/main/runtime/orchestration/federation/`）。
- 沒有找到跨 runtime 的通用設定同步：用 replicat、settings-sync 等字樣搜尋 `src/main` 與 `src/shared`，只命中帳號與瀏覽器相關檔；使用者文件也沒有提到跨機同步設定。每台 server 自己持有它的專案、worktree 與終端機，在 server 上刪掉的專案「disappear from every paired client's sidebar」（`remote-servers.mdx`）。
- 手機透過桌機轉到桌機配對的 server（`core.ts` 的 `RpcContext.mobileRelayHosts`）。

**Purdex（事實）**

- SPA 直接連每台 daemon，每台一組 token 與 WS（`spa/src/hooks/useMultiHostEventWs.ts`），呼叫帶 hostId。
- daemon 之間有 peers（訊息、team 的跨主機命令、名字服務）。
- 跨主機資料有多套同步：健檢頁第 5 節列出 7 種模式、48 條機制；10-19 定的方向是「先定範圍與規則、逐步對齊」，「全體一份」要用甲案（主控主機）或乙案（daemon 互相同步）還沒定（`project_sync_consolidation_2026_10_19.md`）。

**判斷**：兩邊形狀相同，Purdex 讓 SPA 直連在 Tailnet 裡更簡單，不必學 main 代理；真正值得學的是 orca「不複寫、單一擁有者、由前端組合」的態度，以及遠端呼叫前的相容探測快取。

### 4.5 agent 整合的分層

**orca（事實）**

- 目錄：`TuiAgent` 列出 47 種 agent（`src/shared/agent-launch/catalog/tui-agent.ts`），每種一列宣告式設定：偵測指令、啟動指令、prompt 注入方式、輸入框就緒訊號、預先寫入信任設定（`tui-agent-config-types.ts`）。
- 狀態兩條路：各 agent 的 hook、plugin 或 extension POST 到 loopback hook 伺服器，安裝器登記在 `src/main/agent-hooks/installation/managed-agent-hook-registry.ts`，各 agent 的程式在 `src/main/<agent>/`；OSC 7501 補 hook 沒講到的地方，優先序規則集中在一處（`src/main/agent-hooks/README.md`、`server/program-status/hook-precedence.ts`）。
- 對話：transcript 讀取在 `src/shared/agent-hook-listener/transcripts`；Chat 介面走 ACP 等結構化通道（`src/main/acp`）。
- 加一家 agent 的觸點：只走終端機的 reasonix 是 7 個非測試檔；帶 hook 的 jcode 是 41 個（以字串 id 搜尋 `src`、`mobile`）。

**Purdex（事實）**

- `AgentProvider` 介面（`internal/agent/provider.go:6`）加選配能力 `HookInstaller`，其 `Events()` 是 hook 事件目錄的單一來源（`provider.go:42`）；目前有 cc、codex、opencode 三個 provider。
- hook 經 `pdx hook` 進 daemon，App 不在也收得到。Claude Code 另有 mod 處理接力與事件回報。對話正規化在 `internal/convmodel`；無頭執行走內嵌的 Nexen。
- 加一家的觸點：opencode 是 9 個 Go 與 7 個 SPA 非測試檔，另加 `internal/agent/opencode/` 目錄。

**判斷**：兩邊在同一個量級，Purdex 的 provider 介面更乾淨，hook 落在常駐 daemon 也更可靠；可借的是 orca 的「宣告式 agent 目錄列」與 OSC 7501 備援通道，這屬於功能題，不需要動架構。

### 4.6 可擴充性

**orca（事實）**

- 第三方 plugin：`orca-plugin.json`（manifest 第 2 版）宣告執行層級 `data`、`declarative`、`sandboxed-ui`、`trusted-worker`，用到超出層級的貢獻點就驗證失敗；貢獻點有 panels、commands、events、hooks、themes、settings、statusBarItems、mcpServers 等，各有數量上限（`docs/reference/plugin-manifest.md`）。
- 權限：使用者核准的 capability；host API 有版本（1.10）與可呼叫的 surface 限制；寫入會記稽核（`docs/reference/plugin-host-api.md`）。worker 以子行程執行。
- 文件與 JSON Schema 由 `src/shared/plugins` 產生（`package.json` 的 `generate:plugin-schemas`）。

**Purdex（事實）**

- 只有編譯期的內部模組。daemon 的 `core.Module` 依依賴拓樸排序，部分模組依設定在開機時才掛（nex、push：`cmd/pdx/main.go` 的 `registerServeModules` 後段）。SPA 的 `ModuleDefinition`（panes、settings、fileOpeners、`disableable`，`spa/src/lib/module-registry.ts`）之外，還有至少 9 個 registry（module、new-tab、settings-section、settings-contribution、interface-subsection、file-opener、locale、theme、tab-shortcut）。
- 健檢指出新增 pane 要改 10 處、新增設定頁要碰 5 個以上的登錄點（E1、E-s）；`useMultiHostEventWs.ts` 直接 import 十幾個功能的事件處理器。
- Purdex 對外的擴充方向相反：它自己是 Claude Code 的 mod。

**判斷**：orca 的 plugin 系統對單一使用者的 Purdex 是過度投資；但「一個描述子宣告所有貢獻點，各種查表都由它產生」這個形狀，正是 Purdex E1 與 R5 要的，值得照抄形狀、只用在內部。

### 4.7 同一份邏輯怎麼服務桌面、web、手機、CLI、無頭 server

**orca（事實）**

- 單一 API 是 runtime RPC：CLI、web、手機、配對的桌機、plugin 都打它（`RpcContext.plugin` 註明「Set only by the in-process plugin host」）。
- 為了讓 runtime 能脫離 Electron 跑在 orcad，有一支 ratchet 用 esbuild 追可達性，確保 runtime、orcad、CLI 都不 import electron，基準是零（`config/scripts/static-analysis/process-boundaries/check-runtime-electron-ratchet.mjs:1-3`）。
- 前端共享：web 版是同一份 React，`window.api` 用 RPC 墊上，沒實作的成員會靜默地什麼都不做（這是風險）；手機用 React Native，但大量 import `src/shared`。
- 桌面 renderer 仍然有大量 Electron IPC（main 約 329 個 handler），實際上是兩套 API 並存，web 墊片負責把其中一套翻成另一套。
- 根目錄 `AGENTS.md` 的「First Class Citizens」要求每個改動都考慮：跨平台、遠端主機、手機、非 git 的資料夾工作區。

**Purdex（事實）**

- 單一 API 是各台 daemon 的 HTTP 與 WS：SPA、iOS、CLI、mod（經 CLI）、其他 daemon 都打它；daemon 是 Go，天生不依賴 UI。
- 但有一批邏輯只活在 SPA：Profile Sync 執行器（`spa/src/lib/profile/executor.ts`，1,565 行）、App 中轉的角色鏡像、fleet 與 unattended 的逐台寫入（健檢第 5 節 D 群組）。iOS 用不到這些，App 沒開時它們也不跑。
- iOS 是 Swift，不能共享 TS，能共享的只有 wire。
- CLAUDE.md 沒有「每個改動都要考慮哪些前端」的清單。

**判斷**：Purdex 的底子比 orca 乾淨（不需要 Electron-free 的守門，也沒有雙 API），只需補兩件事：把多個前端都需要的邏輯放回 daemon，以及在 CLAUDE.md 加一份「一等公民」清單（多主機、iOS、App 沒開、舊版 daemon）。

### 4.8 程式碼組織與紀律

**orca（事實）**

- 目錄：`src/main` 底下約 170 個頂層目錄，多半以領域或 agent 命名；`src/shared` 放跨行程型別、契約與純邏輯。
- 檔案上限：oxlint 的 `max-lines` 去掉空行與註解後，`.ts` 300 行、`.tsx` 400、`.mjs` 600、測試 800（`.oxlintrc.json:529-556`）；超標白名單只剩 2 筆，只准變短（`config/max-lines-baseline.txt`）。
- 守門：38 支 `check-*-ratchet` 腳本（ratchet：只准變好、不准變差的守門），執行器依檔名自動發現（`config/scripts/static-analysis/ratchet-runner/run-ratchets.mjs:9`），約 40 份 baseline，涵蓋 store 讀寫寫法、main 行程的阻塞呼叫、匯入邊界、模糊命名（`helpers`、`utils`、`misc`）、容易不穩的測試寫法等；PR 的 CI 會跑（`.github/workflows/pr.yml:640`）。
- 相容層：`COMPAT(<名字>)` 標籤 124 處，`pnpm compat:list` 列出；例如 legacy relay bridge 寫明「revisit 2027-01-15, decided by telemetry」與刪除條件（`src/main/ssh/legacy-relay/README.md`）。
- 可靠性閘門台帳：`config/reliability-gates.jsonc` 有 11,699 行，每個不變式記成熟度、證據與缺口；不少條目已被稽核標成「No current automated execution oracle」，維護成本很高。
- 知識放在程式旁：全 repo 只有 6 份 AGENTS.md，不是每個目錄都有；最有價值的是 `src/main/daemon/AGENTS.md` 這種「已經付過代價的坑」。
- 測試觀：根目錄 AGENTS.md 寫「Tests are the exception」，只為回歸代價高的邏輯寫測試，不測 UI 行為與 IPC 黏合，關鍵流程交給 golden E2E 旅程；測試與產品行數比約 0.29。
- 共用主機的規矩和 Purdex 很像：「this machine is shared with other agents」、只跑自己改到的、禁止直接跑 `tsc`。
- 反例：300 行上限之下，`OrcaRuntimeService` 是由 246 層 `abstract class … extends …` 串起來的（從 `orca-runtime.ts:66` 往上追，中途經 `construction/orca-runtime-agent-questions.ts:21` 的別名），檔案變小了，物件仍是一個。

**Purdex（事實）**

- `internal/X`（領域）與 `internal/module/X`（接線）分兩層，但分工沒有規則（健檢 A2）；`cmd/pdx` 是單一 package main；SPA `lib/` 根目錄有大量未歸類檔。
- 22 個非測試檔超過 800 行，331 個超過 300 行，沒有行數守門。
- 有零星的守門測試：裝置允許清單、Nexen 匯入邊界、execstat、retired-wire 等，檔名含 guard 的測試檔有 24 個，沒有統一的 baseline 機制。重構計畫的 P0 守門還沒開工（`scripts/metrics/` 不存在，`git log` 也沒有 ratchet 相關提交）。
- 測試觀：TDD，測試與產品約 1.76 倍；測試分三層，由 wwd 排隊。
- 知識：main 上只追蹤根目錄的 `CLAUDE.md` 與 `AGENTS.md`（工作目錄另有未追蹤的 `spa/CLAUDE.md`、`electron/CLAUDE.md`）；`AGENTS.md` 第 10 行仍寫 serve 掛「session、stream、agent、fs、logs」，已過時（`internal/module` 沒有 stream）；踩過的坑大量記在個人 memory 檔，不在 repo 裡。

**判斷**：這一維 orca 大幅領先，也是最該學的；但要學的是「只准變好的機制」與「坑寫在程式旁邊」，不是 300 行的硬上限和上萬行的台帳。

### 4.9 發佈工程

**orca（事實）**

- 從 tag 發版：`release-cut.yml` 支援 rc、patch、minor、major，從 tag 建置，main 的版本只在條件允許時快轉；取樣時 main 的 `package.json` 是 1.4.214，正式版已到 1.4.316，與這個做法一致。
- 通道與漸進：stable、prerelease feed、dev channel；`nudge.json` 帶 kill switch 與百分比分組（`src/main/updater/rollout/rollout-flags.ts`）；緊急政策、延遲、系統需求檢查（`src/main/updater/releases/`）；daemon 協定會倒退時擋更新。
- 簽章與原生元件：macOS 簽章與 entitlement 驗證、Windows 走 SignPath／Azure、Rust crate 跑 clippy `-D warnings`（`.github/workflows/rust-native.yml`）、orcad 啟動器比對伺服器檔的 SHA-256（`src/main/orcad/launcher.ts`）；手機用 fastlane。
- 相依安全：`minimumReleaseAge: 4320`，新版套件發布滿 3 天才會被裝（`pnpm-workspace.yaml`）。

**Purdex（事實）**

- `VERSION` 是單一來源，bump 走獨立 PR；dev 更新由 daemon 提供（`/api/dev/update/*`，`internal/module/dev`、`electron/updater.ts`）；ad-hoc 簽章（`scripts/mac-sign.mjs`）；發版前 `scripts/release-gate.sh` 經 wwd 跑全部 release task；iOS 走 OTA 換檔。
- 沒有通道與分組；App 與 daemon 的相容只靠能力字串。

**判斷**：orca 的發佈工程是為公開散布設計的，Purdex 大多用不到；可借的只有「更新或連線前先確認兩端協定相容」這一個念頭，落到 Purdex 就是 App 與各台 daemon 的協定區間檢查。

---

## 5 與既有重構計畫的對照

對照對象：`docs/pages/architecture-refactor.html`（10-19 健檢與 P0–P3 路線，未開工）、`project_architecture_refactor_plan_2026_10_19.md`、`project_sync_consolidation_2026_10_19.md`。

### 5.1 一致的地方

| 計畫項目 | orca 的對應做法 | 說明 |
|---|---|---|
| P0 守門：大檔不准變大、禁止新增 writeJSON、裸 fetch、裸 localStorage、測試的 `time.Sleep` | 38 支 ratchet，baseline 只准變短，執行器自動發現 | 方向完全一致。orca 證明這套在「多個 agent 共用主機並行開發」的條件下能長期運作 |
| A3：模組的 import 必須出現在宣告的依賴裡 | `check-import-boundaries.mjs` 與 `process-boundaries/` 系列 | 一致 |
| R2／P1 共用基礎層（sqlitex、httpx、Hub、loop、testkit） | `src/main/sqlite`、`src/packages/process-host`（repo 裡唯一的內部 workspace 套件，負責子行程執行） | 一致；有沒有守門禁止繞過 process-host，沒有找到 |
| F1／F7／P3：契約快照、codegen、能力宣告為唯一依據 | zod 參數目錄、手機 RPC golden、cross-version-wire | 一致 |
| A11：路由單一清單（RouteSpec） | `defineMethod` 註冊表加產生的目錄 | 一致，orca 還把權限放在同一處 |
| E1：PaneKindDescriptor；R5 | plugin manifest 的貢獻點宣告 | 一致 |
| E9：Electron IPC 契約單一化 | `PreloadApi` 型別由 preload 與 web 墊片共用 | 一致 |
| R7、F4：遷移下線政策 | `COMPAT(name)` 加到期日，以遙測決定刪除 | 一致，orca 的做法更具體 |
| D6：大 store 切 slice | 單一 store 由 slice 組成，加 keyed 訂閱（`src/renderer/src/store/index.ts`、`store/AGENTS.md`） | 方向一致，不衝突 |

### 5.2 衝突的地方

1. **行數門檻**：計畫用 800 行；orca 用 300／400。orca 的 246 層繼承鏈說明只壓行數會得到「切散但沒解耦」。建議：既有檔照計畫用 800 不准變大，新檔放嚴一點，並搭配「依職責拆」的規則，不學 300。
2. **測試觀**：計畫以 TDD 為前提，目標是把新 PR 的測試與產品比降到 1.2 以下（I19）；orca 是「測試是例外」，比例約 0.29。方向一致（少寫沒價值的測試），程度衝突，而且牽動使用者全域規則，列入第 9 節的問題。
3. **同步的長期項 L-1**：乙案「daemon 互相同步」與 orca 的作法相反，orca 完全不做跨 runtime 的複寫；甲案「主控主機」則與 orca 的單一擁有者相容。

### 5.3 orca 補上了計畫沒想到的

1. **協定版本區間**：在能力字串之外再加「協定版本」與「最低相容版本」，讓兩端能明確拒絕太舊的對方。計畫只說「以 `/api/info` 的能力宣告作為唯一依據」。
2. **跨版本相容測試**：拿上一版 daemon 對新版 SPA（以及反向）跑一遍。計畫只有 golden 快照，沒有「新舊混搭」的驗證，而 Purdex 正是「每台主機版本可能不同，iOS 還要 OTA」的情境。
3. **權限與能力在定義處宣告**：裝置允許清單與能力清單應該跟著路由宣告，而不是分別集中在 `cmd/pdx/device_scope.go` 與 `internal/core/info_handler.go`。
4. **坑寫在程式旁邊**：熱點目錄放一份「已經付過代價的坑」，取代散在個人 memory 的紀錄，讓所有 session（包括 codex）都讀得到。
5. **「一等公民」清單**：寫進 CLAUDE.md，讓每個改動都檢查多主機、iOS、App 沒開、舊版 daemon。
6. **模糊命名守門**：禁止新增 `helpers`、`utils`、`misc` 類的檔名與目錄，對應 SPA `lib/` 根目錄未歸類的問題（健檢 D10）。
7. **把多個前端需要的計算放在伺服器端**：orca 正把側欄資料搬進 runtime。計畫的 L-3「退役 App 中轉」已觸及，但沒有把它當成通則。
8. **相依套件的最低發布天數**：降低供應鏈風險，成本幾乎為零。

---

## 6 值得 Purdex 採用的做法（依價值排序）

| # | 做法 | orca 證據 | 落在 Purdex 哪裡 | 好處 | 代價 |
|---|---|---|---|---|---|
| 1 | 只准變好的守門機制：執行器加 baseline | `run-ratchets.mjs`、`config/*-baseline.txt`、`check-max-lines-ratchet.mjs` | 新增 `pdx test` task 跑全部 ratchet；Go 與 SPA 各一個入口 | 止住惡化，健檢的 10 個指標有機器守著 | S（框架 1–2 張 PR），之後每支 ratchet 1 張；多 session 並行時短期會被擋 |
| 2 | 路由在定義處宣告權限、能力與型別 | `core.ts:273-293` 的 `defineMethod`、`rpc-method-permission.ts` | `internal/core` 加 Route 宣告，`device_scope.go` 改由它產生 | 加一個端點只改一處，權限不會漏、目錄自動產生 | M–L；要逐模組遷移 `RegisterRoutes`，分批進行 |
| 3 | 協定版本區間，能力由各模組自己宣告 | `protocol-version.ts:52-90` | `/api/info` 加 `protocol`；模組實作能力介面，`info_handler.go` 只匯總 | 不再逐功能猜舊 daemon 支不支援；新能力只改一個模組 | S–M；iOS 要跟著讀新欄位 |
| 4 | golden 契約快照加跨版本 smoke | `mobile/rpc-foundation`、`tests/e2e/cross-version-wire`、`pr.yml:865-903` | Go 測試寫出代表性回應，SPA parser 測試讀同一份；release-gate 加一個新舊混搭的 task | 欄位漂移在 PR 層就紅；多版本主機與 iOS OTA 更安全 | M；fixture 要維護 |
| 5 | `COMPAT(...)` 標籤，附到期日與列表 | `list-compat-tags.mjs`、`ssh/legacy-relay/README.md` | 全 repo 的相容分支、遷移碼、舊別名 | 殘留有清單、有期限 | S |
| 6 | 坑寫在程式旁，加「一等公民」清單 | `src/main/daemon/AGENTS.md`、根目錄 `AGENTS.md` | `internal/module/agent`、`team`、`peers` 放 CLAUDE.md；根 CLAUDE.md 加清單；修正過時的 `AGENTS.md` | 新 session 少踩舊坑，也少被過時文件誤導 | XS–S，之後持續維護 |
| 7 | 內部貢獻描述子 | `docs/reference/plugin-manifest.md` 的 contributes | `PaneKindDescriptor`、設定 schema | 新增 pane 從改 10 處變成改 1 處 | M（計畫 E1 已估 4–5 張 PR） |
| 8 | 多個前端需要的邏輯放回 daemon | `runtime/sidebar-inputs/`、v63／v65 relay 搬進 daemon | 同步收斂的 L-3；角色鏡像、fleet、unattended 的逐台寫入 | iOS 與「App 沒開」時也一致 | M–L；要和同步收斂一起排 |
| 9 | Electron IPC 單一型別 | `src/preload/api-types.ts` | `electron/preload.ts` 與 SPA 型別 | 少一處三份手寫 | S（計畫 E9） |
| 10 | 宣告式 agent 目錄列與 OSC 7501 備援 | `tui-agent-config-types.ts`、`agent-hooks/README.md` | `internal/agent` | 加 agent 較便宜；沒有 hook 的 agent 也有狀態 | M；屬於功能題，建議另案評估 |

補充幾點採用時的細節：

- 第 1 項的第一批 ratchet 直接用健檢頁 P0 列的那幾支即可，不必學 orca 的 38 支。orca 的 ratchet 都是「讀原始碼、比對 baseline、只准變短」的同一個模板，Purdex 照這個模板寫，Go 端可以寫成一般的 `_test.go`，SPA 端寫成 vitest 或 eslint 規則。
- 第 2 項不需要 orca 的 8 級權限，Purdex 現有的身分只有 admin token、device token、peer token 三種，Route 的 `Scope` 欄位用這三種就夠。
- 第 3 項的協定版本只在「移除欄位、改變欄位意義、改框架或認證」時才升；新增欄位、新增路由、新增事件照舊只加能力字串。這是 orca 註解裡寫明的規則（`protocol-version.ts:52-54`），可以原文照搬。
- 第 4 項的 golden 不必學 orca 手機那種完整互動錄製；Purdex 先做「Go 產生的 JSON 由 TS parser 讀」這種單向快照就夠，跨版本 smoke 再用上一個 tag 的 daemon binary 產生一次快照來比。

---

## 7 不適合 Purdex 採用的做法

1. **把邏輯放進 Electron main 或改成 TS runtime。** orca 的 runtime 住在 main，App 關掉就停，才需要 orcad 與「把 relay 搬進 daemon」來補；Purdex 的 Go daemon 已經是常駐的伺服器端，反過來做是倒退。
2. **自寫終端機 daemon、Rust PTY host 與 handover 協定。** 這是 orca 最複雜的部分之一（daemon 協定 75 版、端點所有權的長篇規則），目的是讓 PTY 活過 App 與 daemon 升級；tmux 已經提供同樣的性質。
3. **全 TypeScript 的 `src/shared` 共享模式。** 手機能直接 import 是因為它也是 TS；Purdex 的 daemon 是 Go、iOS 是 Swift，共享只能透過 wire 與產生的型別。
4. **第三方 plugin 系統、plugin 目錄與上架政策。** Purdex 只有一位使用者，沒有第三方作者；內部擴充點用描述子就夠了。
5. **雲端 relay、push gateway、connector 服務。** Purdex 只走 Tailnet、不做雲端，APNs 金鑰由 daemon 的 push 模組自己持有。
6. **E2EE 與配對票券這一整套。** Tailnet 已經提供加密與裝置身分；orca 要支援任意網路與雲端 relay 才需要。主機 token 存在 renderer 的 persist 裡是另一個問題，見第 9 節問題 7。
7. **由 main 代理所有遠端連線。** orca 這樣做有它的理由（憑證不進 renderer、E2EE、relay、多視窗共用連線），但 Purdex 在 Tailnet 內 SPA 直連更簡單，iOS 也是直連。
8. **web 版的 `window.api` 墊片。** Purdex 已撤掉 Web 版。
9. **300 行的硬上限，以及用一長串抽象類別拼出單一 runtime 物件的寫法。** 這是檔案小、耦合沒降的反例。
10. **上萬行的可靠性閘門台帳。** 它記錄得很細，但已有大量條目被標成沒有現行的驗證方式；對 Purdex 的規模而言，維護成本大於收益。
11. **發佈通道、百分比分組、Windows／Linux 簽章、SSH 自動部署 server。** 這些是公開散布與跨平台的需要。
12. **「測試是例外」整套照搬。** 它和使用者全域的 TDD 規則直接衝突；可以借它的「哪些不要測」清單，見第 9 節問題 4。

---

## 8 三種移動程度的比較與建議路線

### 8.1 三種程度

| 程度 | 內容 | 要動 Purdex 哪些地方 | 量級 | 主要風險 | 得到什麼 |
|---|---|---|---|---|---|
| 一、只借做法 | 守門執行器與第一批 ratchet、`COMPAT` 標籤、一等公民清單、坑共置、協定版本區間 | daemon：`internal/core` 的 info；SPA：連線時的區間檢查；repo：腳本與 CLAUDE.md；Electron、iOS：無（iOS 之後可選擇讀 `protocol`） | M（約 12–18 張 PR） | 低；守門初期會擋到並行中的功能 PR | 止住惡化、殘留有期限、多版本主機的相容有明確規則 |
| 二、局部重組 | 一加上：路由宣告單一化並產生裝置權限與目錄、golden 快照與跨版本 smoke、Go 到 TS 的型別產生、SPA 型別化呼叫、PaneKindDescriptor 與設定描述子、App 中轉邏輯搬回 daemon | daemon：每個模組的 `RegisterRoutes`、`device_scope.go`、`info_handler.go`；SPA：`host-api.ts` 一族、pane 與設定的各個查表；Electron：IPC 型別；iOS：新欄位與能力 | L（約 50–80 張 PR，與重構計畫 P1–P3 大量重疊） | 中；觸及熱點檔案；欄位與能力的改動要配合 iOS OTA | 契約漂移有紅燈、加端點與加 pane 只改一處、iOS 與「App 沒開」時一致 |
| 三、改成 orca 的形狀 | 把 Go daemon 改寫成 TS runtime、REST 改成單一 RPC、自寫終端機 daemon 取代 tmux、第三方 plugin 系統、雲端 relay | 幾乎全部；約 39 萬行非測試碼重寫 | XL 以上（半年以上） | 很高；失去 Go daemon 常駐、tmux 持久、hook 落在 daemon 這些現有優勢；iOS 要全面跟改 | 與 orca 程式碼直接相容，可以大量搬碼；但換回的多半是 Purdex 已有的能力 |

### 8.2 建議路線

走「一」加上「二」，順序如下。每張 PR 不超過 800 行 diff 或 20 個檔。重構計畫 P1 的共用基礎層（httpx、sqlitex、outbox、testkit、createReconnectingSocket 等）照原計畫進行，不在這裡重列；下面只列 orca 帶來的具體形狀。

**第一期：守門（約 2 週，6–8 張 PR）**

- 1a：ratchet 執行器與 baseline 格式。Go 端是一個測試套件，SPA 端是一支 vitest 或 eslint 規則入口；在 `.wwd/tasks.toml` 加一個輕量 task，PR 層必跑。
- 1b：第一批 ratchet：非測試檔行數（既有檔 800 不准變大；新檔 Go 800、TS 500、TSX 400）、禁止新增 `writeJSON`、SPA 裸 `fetch` 與裸 `localStorage`、Go 測試新增 `time.Sleep`。
- 1c：`COMPAT(<名字>)` 標籤格式（含 revisit 日期）與列表腳本；過期只在報告列出，不擋 PR。
- 1d：模糊命名 ratchet（`helpers`、`utils`、`misc`）。
- 1e：CLAUDE.md 加「一等公民」清單；修正 `AGENTS.md` 的過時段落；在 `internal/module/agent`、`internal/module/team`、`internal/module/peers` 各放一份「已付過代價的坑」。
- 單獨的好處：劣化停止，健檢頁的指標有機器守著，新 session 少踩坑。

**第二期：版本與相容（約 2 週，5–7 張 PR）**

- 2a：`/api/info` 加 `protocol: { version, min_client }`；SPA 連線時檢查，不在區間內的主機直接顯示需要更新，不再逐功能猜。
- 2b：能力改由各模組宣告（一個選配介面，`info_handler.go` 只負責匯總），加守門：新能力字串不得寫在 `info_handler.go`。
- 2c：golden wire 快照框架：Go 測試把代表性回應寫進 `testdata/wire/*.json`，SPA 的 parser 測試讀同一份；先套 sessions、team roster、conversations 三組。
- 2d：跨版本 smoke：release-gate 加一個 task，用上一個 tag 的 daemon 產生快照，再用目前的 SPA parser 驗；反向（新 daemon 的快照對上一版 SPA parser）視成本決定。
- 單獨的好處：混搭版本的主機與 iOS OTA 有明確的相容規則，欄位漂移在 PR 層就會紅。

**第三期：路由宣告單一化（約 3 週，8–12 張 PR）**

- 3a：`internal/core` 加 Route 宣告（Method、Pattern、Scope：admin、device、peer、Capability、Handler）與註冊函式；先遷 3 個小模組。
- 3b：裝置允許清單改由 Scope 產生，`device_scope.go` 退成匯總與測試；加守門：每條路由都必須有 Scope。
- 3c：產生路由目錄 JSON，供 CLI 與 SPA 測試使用；其餘模組分批遷移。
- 單獨的好處：加一個端點只改一處，裝置權限不會漏，CLI 寫死的 `/api/...` 有目錄可查。

**第四期：型別產生（約 3–4 週，10–15 張 PR）**

- 4a：決定產生方式（建議 Go struct → JSON Schema → TS），寫產生器與守門（產物必須與原始碼一致）。
- 4b：SPA 型別化呼叫（等於計畫裡的 `hostJson`），新端點強制使用。
- 4c：依模組遷移；Swift 端等 iOS 那邊評估後再決定是否也從 JSON Schema 產生。
- 單獨的好處：Go 改了欄位而 TS 沒跟上時，建置就會紅。

**第五期：描述子與搬回 daemon（與計畫 P2 及同步收斂並行）**

- 5a：`PaneKindDescriptor` 與設定描述子（計畫 E1、E-s）。
- 5b：App 中轉的邏輯搬回 daemon（同步計畫 L-3），先從角色鏡像開始。
- 單獨的好處：新增 pane 只改一處；iOS 與「App 沒開」時看到的結果一致。

---

## 9 風險與未決問題

### 9.1 風險

- **守門與並行開發互相拉扯**：多個 session 同時改熱點時，新的 ratchet 會讓一些 PR 被擋。緩解方式是 baseline 先鎖住現狀，只擋新增，不要求立刻修完。
- **契約改動牽動 iOS**：協定欄位與能力字串的改動，iOS 要靠 OTA 跟上；第二、四期每張 PR 都要寫清楚 iOS 需不需要跟改。
- **學太多流程**：orca 有 38 支 ratchet、61 個 workflow、上萬行台帳，那是它的規模與公開散布的需要。Purdex 第一期只上 5、6 支，每期結束用健檢頁的指標決定要不要再加。
- **取樣只有一個 commit**：orca 變動很快，這份文件描述的是 `193a79ad` 當下的樣子。

### 9.2 需要使用者決定的問題

1. **方向**：確認只走「借做法加局部重組」，不改成 orca 的形狀？
   建議：是。改成 orca 的形狀要重寫約 39 萬行，換回的多半是 Purdex 已有的能力。
2. **守門要不要現在開工**（也就是重構計畫第 9 節的題 1）？
   建議：開。由一位 Sonnet member 專做，第一張 PR 是 ratchet 執行器。
3. **檔案行數門檻**：沿用計畫的 800，還是學 orca 的 300／400？
   建議：既有檔 800 不准變大；新檔 Go 800、TS 500、TSX 400；不學 300，orca 的 246 層繼承鏈就是反例。
4. **測試觀**：要不要部分採用 orca 的「測試是例外」？
   建議：保留 TDD，但把 orca 的「不要測什麼」寫進 CLAUDE.md（UI 行為、IPC 黏合、mock 呼叫、文案、常數、時序），新 PR 的測試與產品比以 1.2 為目標。這會動到你的全域規則，所以要你點頭。
5. **契約的正本放哪**：以 Go struct 為正本自動產生，還是手寫 JSON Schema 當正本？
   建議：Go struct 為正本，產生 JSON Schema 再產生 TS；Swift 之後再評估。
6. **「全體一份」的同步**：orca 不做跨主機複寫，這個證據要不要納入甲案（主控主機）與乙案（daemon 互相同步）的選擇？
   建議：納入，傾向甲案，或先縮小「全體一份」的範圍；但仍等 88 的「範圍與規則」對齊表出來再定。
7. **主機 token 的存放**：要不要學 orca 讓 renderer 不持有遠端憑證，把 token 從 SPA 的 persist 搬到 Electron main（macOS 鑰匙圈）？
   建議：先不做，列在同步計畫 L-2「主機清單收斂（含 token 安全）」一起處理；Tailnet 內的風險有限。
8. **要不要建 CI**？
   建議：不建 GitHub CI；ratchet 做成 `pdx test` 的輕量 task，在 PR 層必跑，全套仍只在發版跑。

### 9.3 沒查到或不確定的地方

- iOS 原始碼不在這台主機，iOS 端的行為全部是從 daemon 的允許清單、push 與 devices 模組推斷的。
- orca 全程沒有執行，生命週期與崩潰行為都來自原始碼與文件。
- orca 桌面 App 關閉時，本機 agent 的 hook 事件會不會暫存、重開後補送，沒有讀到。
- orca main 端存放遠端憑證的實作沒有讀；「renderer 不持有遠端憑證」是從呼叫介面只帶 `environmentId` 推論的。
- orca 的 E2EE、配對票券、bots、automations 只看了邊界，沒有深讀。
- orca 的「沒有跨 runtime 設定同步」是用關鍵字搜尋加上文件的結論，不排除有我沒搜到的機制。
- Purdex daemon 崩潰後是否一定會被自動拉起，取決於 booter 與 App 的 local-daemon，沒有逐台查證。
- Purdex 的行數與檔數是這次重新量的，和健檢頁（10-19）的口徑不同，只能比量級。
- 各階段的週數與 PR 張數是推估，沒有實測。

---

## 10 證據索引

### 10.1 orca（repo 相對路徑）

| 路徑 | 說明 |
|---|---|
| `AGENTS.md` | 共用主機規矩、「Tests are the exception」、First Class Citizens |
| `src/main/index.ts` | Electron main 的啟動流程 |
| `src/main/runtime/orca-runtime.ts:66` | `OrcaRuntimeService`，246 層繼承鏈的頂端 |
| `src/main/runtime/construction/orca-runtime-agent-questions.ts:21` | 繼承鏈中途經過的別名 |
| `src/main/runtime/rpc/core.ts:148,273-293,369` | `RpcContext`、`defineMethod`、`buildRegistry` |
| `src/main/runtime/rpc/callers/rpc-method-permission.ts:4` | 8 級方法權限 |
| `src/main/runtime/rpc/methods/rpc-method-registry.ts` | 方法註冊表與延遲載入的方法群組 |
| `src/main/runtime/rpc/methods/clipboard/clipboard.ts` | `defineMethod` 的實際用法範例 |
| `src/main/runtime/rpc/transports/unix-socket-transport.ts:1` | CLI 用的本機傳輸（NDJSON） |
| `src/shared/rpc-contract/` | zod 參數 schema |
| `config/scripts/plugin-authoring/rpc-catalog/generate-rpc-params-catalog.mjs` | 由註冊表產生參數目錄 |
| `src/shared/remote-runtime/protocol/protocol-version.ts:52-90` | runtime 協定版本區間與能力字串的規則 |
| `src/shared/remote-runtime/host-catalog/runtime-client-target.ts:2` | 每次呼叫都帶的目標型別 |
| `src/renderer/src/runtime/rpc/calls/runtime-rpc-call.ts:248` | renderer 呼叫本機 runtime |
| `src/renderer/src/runtime/rpc/calls/runtime-rpc-environment-call.ts:40` | renderer 經 main 呼叫遠端 runtime |
| `src/main/ipc/runtime-environments/` | main 持有的遠端 runtime 連線 |
| `src/renderer/src/web/web-preload-api.ts`、`preload-api/web-fallback-api.ts` | web 版用 RPC 墊 `window.api`、未實作成員變 no-op |
| `src/preload/api-types.ts` | `PreloadApi` 單一型別 |
| `src/renderer/src/store/index.ts`、`store/AGENTS.md` | 單一 store 與 slice、訂閱規則 |
| `src/main/daemon/AGENTS.md` | 端點所有權協定與「已付過代價的坑」 |
| `src/main/daemon/daemon-entry.ts` | 終端機 daemon 的獨立行程入口 |
| `src/main/daemon/protocol/daemon-protocol-version.ts` | daemon 協定 v75 與舊版清單、各版本演進註解 |
| `native/orca-terminal-host/README.md` | Rust PTY host 的職責邊界、wire 協定、handover |
| `src/main/orcad/main.ts`、`launcher.ts`、`serve-startup/orcad-local-serve-selection.ts` | 無頭 server 的入口、SHA-256 檢查、Node／Electron 選擇 |
| `src/main/managed-server/` | SSH 主機上自動部署的 server |
| `src/main/ssh/legacy-relay/README.md` | `COMPAT` 標籤附到期日與刪除條件的範例 |
| `src/cli/runtime/client.ts:52` | CLI 的 `RuntimeClient` |
| `src/main/agent-hooks/README.md` | hook 與 OSC 7501 兩條狀態通道、優先序 |
| `src/shared/agent-launch/catalog/tui-agent.ts`、`tui-agent-config-types.ts` | 47 種 agent 與宣告式設定 |
| `src/main/plugins/workers/parent-process/plugin-host-process.ts:59` | plugin worker 以子行程執行 |
| `docs/reference/plugin-manifest.md`、`plugin-host-api.md` | 執行層級、貢獻點、host API |
| `src/main/runtime/sidebar-inputs/`、`src/shared/sidebar-list/feed/sidebar-inputs-switch.ts` | 側欄資料搬進 runtime（建置開關，出貨版關閉） |
| `config/scripts/static-analysis/process-boundaries/check-runtime-electron-ratchet.mjs` | runtime、orcad、CLI 不得 import electron |
| `config/scripts/static-analysis/ratchet-runner/run-ratchets.mjs` | 依檔名自動發現 ratchet |
| `config/scripts/static-analysis/ratchets/source-budget/check-max-lines-ratchet.mjs`、`config/max-lines-baseline.txt`、`.oxlintrc.json:529-556` | 行數上限與只准變短的白名單 |
| `config/scripts/static-analysis/ratchets/source-budget/check-vague-module-name-ratchet.mjs` | 模糊命名守門 |
| `config/scripts/static-analysis/compat-tags/list-compat-tags.mjs` | 列出所有 `COMPAT` 標籤 |
| `config/reliability-gates.jsonc` | 11,699 行的可靠性閘門台帳 |
| `config/scripts/daemon-protocol/admission/check-daemon-protocol-crossing.mjs` | 新版必須能接手最新正式版的 daemon |
| `.github/workflows/pr.yml:640,865-903` | PR 層跑 ratchet 與跨版本相容旅程 |
| `.github/workflows/release-cut.yml` | 從 tag 發版 |
| `src/main/updater/releases/updater-daemon-protocol-hold.ts`、`src/main/updater/rollout/rollout-flags.ts` | daemon 協定倒退時擋更新、kill switch 與分組 |
| `pnpm-workspace.yaml` | `minimumReleaseAge` |
| `mobile/README.md`、`mobile/metro.config.js:6`、`mobile/rpc-foundation/`、`mobile/scripts/rpc-diff.mts` | 手機的連線方式、共用 `src/shared`、RPC golden |
| `cloud/README.md` | relay、push gateway、connector 契約 |
| `docs/site/content/docs/ways-to-run.mdx`、`remote-servers.mdx`、`model/session-restore.mdx`、`bots/index.mdx:135` | 四種跑法、桌面與 serve 的生命週期、App 關閉後什麼還活著 |

### 10.2 Purdex（repo 相對路徑）

| 路徑 | 說明 |
|---|---|
| `cmd/pdx/main.go:439` | `registerServeModules`，約 28 個模組的掛載點 |
| `internal/core/core.go:18` | `Module` 介面與生命週期 |
| `internal/core/registry.go:9` | `ServiceRegistry`（`map[string]any`） |
| `internal/core/info_handler.go:44-75,127` | 能力字串的規則與清單 |
| `cmd/pdx/device_scope.go:10-14` | 裝置的預設拒絕允許清單 |
| `cmd/pdx/daemonclient/client.go` | CLI 的 daemon client 與重啟寬限 |
| `cmd/pdx/reexec.go` | daemon 重啟的 re-exec |
| `internal/module/nex/engine_iface.go:10-15`、`imports_test.go` | Nexen 內嵌與匯入邊界測試 |
| `internal/agent/provider.go:6,42` | agent provider 介面與 hook 事件目錄 |
| `cmd/pdx/plugin/purdex/hooks/register.js:1-58,59` | mod 的接力狀態機與 `VERSION` |
| `spa/src/lib/host-api.ts` | SPA 的 daemon API 與手寫型別 |
| `spa/src/lib/host-events.ts:3-35` | 事件 WS 的 union |
| `spa/src/hooks/useMultiHostEventWs.ts` | 多主機事件連線，直接 import 各功能的處理器 |
| `spa/src/stores/useHostStore.ts` | 主機清單與 token 的 persist |
| `spa/src/lib/module-registry.ts`、`spa/src/lib/register-modules/index.tsx` | SPA 模組與各種 registry |
| `spa/src/lib/profile/executor.ts` | 只活在 SPA 的 Profile Sync 執行器 |
| `spa/src/lib/names/persona-mirror.ts` | App 中轉的角色鏡像 |
| `electron/preload.ts`、`electron/local-daemon/index.ts`、`electron/presence/start.ts`、`electron/updater.ts` | Electron 的 IPC、本機 daemon 管理、presence、dev 更新 |
| `scripts/release-gate.sh`、`scripts/mac-sign.mjs` | 發版守門與簽章 |
| `AGENTS.md:10` | 過時的模組描述 |
| `docs/pages/architecture-refactor.html` | 10-19 架構健檢與 P0–P3 路線 |
| `~/.claude/projects/-Users-wake-Workspace-wake-purdex/memory/project_architecture_refactor_plan_2026_10_19.md` | 重構計畫的狀態（未開工） |
| `~/.claude/projects/-Users-wake-Workspace-wake-purdex/memory/project_sync_consolidation_2026_10_19.md` | 同步收斂的方向與未決題 |
