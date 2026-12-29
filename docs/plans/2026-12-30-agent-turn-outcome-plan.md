# agent 狀態補兩類：自己按停、缺證據（實作計畫）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 狀態燈能分出「自己按停」「失敗的原因」「缺證據」，而且按停不染紅未讀、不通知。

**Architecture:** 結論都在 daemon 產生：有 mod 的 Claude 來自 `lights.StreamState`，其餘來自依 frame 存在記憶體的 hook 結論；兩者都在 `applyModOverlay` 附到投影上，狀態對不上就不附。SPA 從 `lastEvents` 導出一個 `LightNote`，交給既有的燈元件畫。缺證據只由 sweep 判定，投影讀它的結果。

**Tech Stack:** Go、Claude Code mod（JS，`claude plugin test`）、React 19＋Zustand 5＋Vitest、Phosphor Icons。

**Spec:** `docs/specs/2026-12-30-agent-turn-outcome-spec.md`

## Global Constraints

- 三張 PR，各 ≤ 800 行、≤ 20 檔：P1＝Task 1～5，P2＝Task 6～8，P3＝Task 9～11。前一張合併後，下一張從最新 main 開始。
- `events.js`（1282）、`handler.go`（1618）、`frame_ops.go`（2776）、`module.go`（1234）淨增加必須是 0。只能把呼叫併進既有的行、縮短註解，或把函式搬到別的檔；不改 baseline。
- `status` 的值不變。新欄位全部 omitempty；沒有新欄位時，畫面與通知跟現在完全相同。
- 「缺證據」只加標記：不改 `sweepOnce` 決定清掉誰的條件，不碰 kill。
- 測試不新增 `time.Sleep`，用注入的時鐘。不對主機的 tmux 送寫入指令。不做真機實測（要先問 layla）。
- 開發中只跑 `pdx test go-pkg <套件>`、`pdx test spa-file <檔>`、`pdx test mod-hooks`。不跑 `go test ./...` 或整套 vitest。
- 使用者看得到的字：「已中斷」、「{{minutes}} 分鐘沒有更新」；英文「Interrupted」、「No update for {{minutes}} min」。

## Review Focus

- 拒絕工具並附意見，Claude 接著做完：要顯示正常結束，不是已中斷（Task 1）。
- 使用者按停後 60 秒來了 `idle_prompt`：方塊要留著，不變回圓點（Task 4）。
- 漏掉下一輪的 `turn.start`，那一輪正常結束：不能沿用上一輪的已中斷（Task 2）。
- App 重新連線、daemon 重送快照：已中斷的分頁不能因為重送而變成未讀（Task 6）。
- daemon 重啟：不能閃出一批虛線圓（Task 9、10）。

---

# P1：daemon 帶出這一輪怎麼結束

### Task 1: mod 認出「詢問中按停」

**Files:**
- Create: `cmd/pdx/plugin/purdex/hooks/turn-refusal.js`
- Modify: `cmd/pdx/plugin/purdex/hooks/events.js`（`turnStarted`、`turnCompleted`、`onToolCall`、`stopped`；淨增加 0）
- Modify: `cmd/pdx/plugin/embed_test.go:21`（檔案清單加 `hooks/turn-refusal.js`）
- Test: `cmd/pdx/plugin/purdex/hooks/turn-refusal.test.ts`

**Interfaces:**
- Produces（`turn-refusal.js`，不碰 `$`，因為 mod 載入時 `$` 不能跨 import）:
  - `export const REFUSED = "Error: The user doesn't want to proceed with this tool use"`，這句文字唯一的定義處
  - `export function isRefusal(r): boolean`：`typeof r.result === 'string' && r.result.startsWith(REFUSED)`。只看 `result`，不看 `text`，否則工具印出同一句話會誤判
  - `export function createTurnRefusal()`，回傳：
    - `turnStarted()`：清掉全部狀態
    - `toolReturned(e, r)`：沒有 `e.agentId` 且 `isRefusal(r)` 時記下「有拒絕」
    - `stopped(): string`：清掉「有拒絕」；若有推斷過的回合，回傳它的 id 並忘掉，否則回 `''`
    - `reset()`：同 `turnStarted()`；Purdex 主動中斷（`turnAborted`）與換對話（`sessionSwitch`）時呼叫
    - `turnCompleted(e): boolean`：`e.reason === 'answer' && !e.isAborted` 且「有拒絕」時記下 `e.turnId` 並回 true；一律清掉「有拒絕」
- 線上格式：推斷成立時 `turn.complete` 的 `aborted` 是 true，`reason` 維持引擎給的 `answer`。撤回時送 `{turn_id, reason: 'answer', duration_ms: 0, aborted: false, retracted: true}`。

- [ ] **Step 1: 寫失敗的測試**（用 `events.test.ts` 的世界搭法；需要的輔助函式在新檔裡自己寫最小的一份，不匯出測試檔）

| 測試 | 輸入 | 斷言送出的 `turn.complete` |
|---|---|---|
| `a refused tool with no Stop is an interrupted turn` | turn.start t1 → Bash 回 `{ref:1, result: REFUSED + '. The tool use was rejected'}` → turn.complete `answer` | 一則，`aborted: true` |
| `a refusal the turn went on from is not` | 同上，但 turn.complete 前有 `classic.Stop` | 一則，`aborted: false` |
| `a Stop that lands after takes it back` | 第一列之後、下一個 turn.start 之前來 `classic.Stop` | 第二則 `{turn_id:'t1', aborted:false, retracted:true}` |
| `a second late Stop sends nothing` | 上一列再來一個 Stop | 仍是兩則 |
| `a Stop after the next turn began takes nothing back` | 第一列 → turn.start t2 → Stop | 沒有 `retracted` |
| `an engine abort is never taken back` | turn.complete `isAborted: true` → Stop | 一則，`aborted: true` |
| `Purdex's own interrupt is never taken back` | 拒絕 → prompt job `interrupt` → 引擎補一則同回合 `answer` → Stop | 沒有 `retracted`；第一則 `aborted: true` |
| `a session switch forgets the refusal` | 拒絕 → 換對話 → 新對話的 turn.complete（沒有 turn.start） | `aborted: false` |
| `a subagent's refusal does not count` | 工具呼叫帶 `agentId` | `aborted: false` |
| `output that prints the sentence does not count` | `{result:{stdout: REFUSED}, text: REFUSED}` | `aborted: false` |
| `an unknown wording is left unknown` | `{result:'Error: something else'}` | `aborted: false` |

- [ ] **Step 2: 跑，確認失敗。** `pdx test mod-hooks`，新測試紅、舊測試綠。
- [ ] **Step 3: 實作 `turn-refusal.js`，接到 `events.js`。** 接點：`turnStarted` 呼叫 `turnStarted()`；`onToolCall` 正常返回時呼叫 `toolReturned(e, r)`；`turnCompleted` 只在主回合、不是 `late`、而且這個回合還不在 `ev.closed` 時呼叫 `turnCompleted(e)`（要在 `rememberClosed` 之前判斷）；`turnAborted` 與 `sessionSwitch` 呼叫 `reset()`；結果與 `!!e.isAborted` 取 or；`stopped` 拿到非空 id 且 `ev.on` 時送撤回。
- [ ] **Step 4: 跑，確認通過。** `pdx test mod-hooks` 全綠；`wc -l events.js` ≤ 1282；`pdx test go-pkg ./cmd/pdx/plugin/` 綠。
- [ ] **Step 5: Commit** `feat(mod): 詢問中按停也算中斷，Stop 晚到就撤回`

### Task 2: `lights.StreamState` 記下被中斷的回合

**Files:**
- Modify: `internal/lights/state.go`
- Test: `internal/lights/interrupted_test.go`（新檔）；`internal/convmodel/ccnorm` 或 `internal/module/conversation` 既有的中斷測試檔加一條

**Interfaces:**
- Produces: `func (s *StreamState) Interrupted() bool`，意思是「最後一個主回合是被中斷的，而且之後沒有新的主回合」。內部存 `interrupted bool` 與 `interruptedTurn string`，結論綁定回合 id。

規則（主回合的事件，非 stale）：
- `turn_id` 在這則之前已在 `Closed` 裡、而且不是最後一個：舊回合的補報，結論與 `AbortedAt` 都不變。
- `turn.complete` 帶 `aborted: true` → true，記下 `turn_id`。
- 帶 `retracted: true`：`turn_id` 等於 `interruptedTurn` 才改成 false 並把 `AbortedAt` 清成零值；不等就不變。
- 其他的 `turn.complete`：`turn_id` 在這則之前已經在 `Closed` 裡 → 不變；否則 → false。
- `turn.start`、`reset()`、心跳帶非空 `turn_id` → false。

- [ ] **Step 1: 寫失敗的測試** `TestInterrupted_*`：
  - `SetByAnAbortedTurn`；`RetractedClearsItAndAbortedAt`
  - `AnOrdinarySecondCompleteOfTheSameTurnKeepsIt`：t1 aborted → t1 `aborted:false` 沒有 `retracted` → 仍 true
  - `ALateRetractionOfAnOlderTurnChangesNothing`：t1 aborted → t2 開始並 aborted → t1 `retracted` → 仍 true，`AbortedAt` 不變
  - `ALateAbortOfAnOlderTurnChangesNothing`：t1 結束 → t2 正常結束 → t1 `aborted:true` → 仍 false
  - `AHeartbeatThatNamedTheNextTurnThenALateRetraction`：t1 aborted → 心跳帶 t2 → t2 aborted → t1 `retracted` → 仍 true
  - `ALostTurnStartDoesNotCarryItOver`：t1 aborted → 直接收到 t2 `aborted:false` → false
  - `ClearedByTurnStart`、`ClearedByAHeartbeatNamingATurn`、`KeptByAnIdleHeartbeat`、`ClearedBySessionSwitch`、`ASubagentNeverSetsIt`
  - 對話模組：`TestApplyAbort_AnEndedTurnIsLeftAlone`，最後一輪已結束時 `AbortedAt` 不改它的結果（規格 §3.2 的假設）
- [ ] **Step 2: 跑，確認失敗。** `pdx test go-pkg ./internal/lights/ ./internal/module/conversation/`
- [ ] **Step 3: 實作。** 判斷「之前已在 `Closed`」要在 `apply` 呼叫 `closeTurn` 之前取值。
- [ ] **Step 4: 跑，確認通過。**
- [ ] **Step 5: Commit** `feat(lights): 記下最後一個主回合是不是被中斷`

### Task 3: OpenCode 的中斷不再是失敗

**Files:**
- Modify: `internal/agent/opencode/status.go`、`internal/agent/opencode/events.go:86`（`EmitsStatus` 加 `StatusIdle`）
- Test: `internal/agent/opencode/status_test.go`、`internal/push/agent_content_test.go` 或 `internal/module/push/gate_test.go`

- [ ] **Step 1: 寫失敗的測試**
  - `PdxStopFailure` 帶 `error: "MessageAbortedError"` → `Status == idle`，`Detail["notification_silent"] == true`，保留 `error`。
  - `error: "ProviderAuthError"` → 仍是 error，沒有 `notification_silent`。
  - 對話以外的通知都靠 `notification_silent`，桌面那一半在 Task 6 測。
  - 手機閘門：`EventName: "PdxStopFailure"`、`Status: "idle"`、`Silent: true` → 沒有收件人。
- [ ] **Step 2: 跑，確認失敗。** `pdx test go-pkg ./internal/agent/opencode/ ./internal/module/push/`
- [ ] **Step 3: 實作。** 名稱放常數 `errorNameAborted = "MessageAbortedError"`，註解寫出處：OpenCode v1.18.29 `packages/core/src/v1/session.ts`。
- [ ] **Step 4: 跑，確認通過**（含既有的 drift 測試）。
- [ ] **Step 5: Commit** `fix(opencode): 使用者中斷不再亮紅燈`

### Task 4: hook 來源的結論

**Files:**
- Create: `internal/module/agent/turnoutcome.go`
- Modify: `internal/module/agent/handler.go:622-624`（把 `noteHookBackground` 的呼叫換成 `noteHookTurn`，行數不變）
- Modify: `internal/module/agent/interrupt.go`、`hookbackground.go`（`forgetHookBackground` 一起刪）、`modlights.go`（`modLights` 加 map）
- Test: `internal/module/agent/turnoutcome_test.go`

**Interfaces:**
- Consumes: Task 3 的 OpenCode 狀態。
- Produces:
  - `agentpkg.TurnFailure{Kind string "json:\"kind\""; Message string "json:\"message\""}` 與常數 `OutcomeInterrupted = "interrupted"`、`OutcomeFailed = "failed"`，放 `internal/agent/turnoutcome.go`
  - `type hookTurnEnd struct { ts int64; outcome string; failure *agentpkg.TurnFailure }`
  - `modLights.hookTurnEnds map[string]hookTurnEnd`，鍵是 frame id，在 `modMu` 下
  - `func (m *Module) noteHookTurn(req EventRequest, lifecycle agentpkg.LifecycleEventKind, result agentpkg.DeriveResult, ts int64)`：先呼叫 `noteHookBackground`，再更新結論
  - `func (m *Module) setHookTurnEnd(frameID string, e hookTurnEnd)`：`e.ts` 不晚於已存的就不寫

規則：只看送出者自己的 root frame（`GetByIdentity`，`ParentFrameID == ""`）。

| 事件 | 寫入 |
|---|---|
| `PdxInterrupt`；OpenCode 的 `PdxStopFailure` 而狀態是 idle | interrupted |
| `PostToolUseFailure` 帶 `is_interrupt`，且 `idleInterruptedFrame` 回 `interruptWritten` | interrupted（在 `interrupt.go` 裡寫） |
| `PdxStopFailure`、狀態 error、沒有 `agent_id` | failed；`Kind = error`，`Message = error_details` 截到 200 個 rune |
| `PdxNotification`（舊 agent 送 `Notification`），以及沒有狀態的事件 | 不動 |
| OpenCode 的 `PdxStop` | 一律不動，也不記時間戳：每則 hook 是獨立行程，它可能比中斷那則先處理完；清除靠下一輪的 running |
| 其他有狀態的事件 | 寫入空結論（保留時間戳，擋掉遲到的） |

- [ ] **Step 1: 寫失敗的測試**（沿用 `hookbackground_test.go` 送 hook 的做法）
  - 表格每一列一條。
  - `ALateInterruptDoesNotCoverANewPrompt`：先 UserPromptSubmit(ts 20)，再 PdxInterrupt(ts 10) → 空。
  - `OpenCodeInterruptThenStopStaysInterrupted`：StopFailure(`MessageAbortedError`) → Stop → 仍 interrupted；下一個 UserPromptSubmit → 空。
  - `OpenCodeStopHandledBeforeTheInterrupt`：Stop(ts 20) 先處理，MessageAbortedError(ts 10) 後處理 → interrupted。
  - `AnIdlePromptKeepsIt`：PdxInterrupt → `PdxNotification`＋`idle_prompt` → 仍 interrupted。
  - `ASubagentsFailureIsNotTheTurns`；`TheFrameGoneForgetsIt`；`MessageIsCutAt200Runes`（用中文字）。
- [ ] **Step 2: 跑，確認失敗。** `pdx test go-pkg ./internal/module/agent/`
- [ ] **Step 3: 實作。** 刪除 frame 與寫結論交錯時可能留下一筆孤立資料；frame id 不重用，不會顯示，不處理。
- [ ] **Step 4: 跑，確認通過；`wc -l handler.go` ≤ 1618。** 動到 `modMu`，再跑 `pdx test go-race ./internal/module/agent/`。
- [ ] **Step 5: Commit** `feat(agent): 依 frame 記下 hook 說的回合結論`

### Task 5: 投影附上結論並送出

**Files:**
- Modify: `internal/agent/status.go`（`NormalizedEvent`）、`internal/module/agent/projection.go`、`modlights.go`、`modworker.go`（digest）、`hookemitter.go`、`frame_ops.go`（淨增加 0）
- Test: `internal/module/agent/turnoutcome_emit_test.go`

**Interfaces:**
- Produces:
  - `NormalizedEvent.Outcome string "json:\"outcome,omitempty\""`、`NormalizedEvent.Failure *TurnFailure "json:\"failure,omitempty\""`
  - `SessionProjection.Outcome string`、`SessionProjection.Failure *agentpkg.TurnFailure`
  - `func turnOutcome(status agentpkg.Status, mod *modLight, edged bool, hook hookTurnEnd) (string, *agentpkg.TurnFailure)`，純函式，放 `turnoutcome.go`
  - `func clampTurnFields(n *agentpkg.NormalizedEvent)`：outcome 與狀態不相配就清掉 `Outcome`、`Failure`。在 emit slot 送出前呼叫（`hookemitter.go`），因為 handler 的 degraded 路徑會在建好事件之後才把狀態改成 clear
  - `projectionRank` 從 `frame_ops.go` 搬到 `projection.go`，內容一字不動；騰出的行數給 `buildProjectionNormalized` 用，P3 也會用到

`turnOutcome` 的規則：
1. status 是 error 且 hook 結論是 failed → failed＋failure，不論 mod 活不活。
2. status 是 idle：mod 活著且不是 edged → 只看 `mod.interrupted`；mod 沒活 → 只看 hook 結論；edged → 空（edge 比 mod 新，mod 的結論可能是上一輪的，寧可留空）。
3. 其他 → 空。

- [ ] **Step 1: 寫失敗的測試**
  - `turnOutcome` 的表格測試，涵蓋上面每一條與「狀態對不上」。
  - `TestModInterrupt_OneFrame`：mod 活著，先來 hook `is_interrupt`，再來 mod `aborted:true`；帶 `outcome: interrupted` 的 frame 只有一則，第一則狀態仍是 running 且沒有 outcome。
  - `TestModRetract_ResendsWithoutOutcome`：aborted → 一輪 → retracted → 一輪；第二則 idle、沒有 outcome。
  - `TestFailure_ReasonWithALiveMod`：mod `reason:error`＋hook StopFailure → error、failed、failure 有值。
  - `TestOutcome_StopEdge`：Stop 的 edge 在 mod 的 aborted 之前到、之後到各一次；edge 期間沒有 outcome，edge 過期後的結論與 mod 一致。
  - `TestOutcome_ClearedFrameCarriesNone`：狀態在建好事件後被改成 clear → JSON 不含新欄位。
  - `TestOutcome_Snapshot`：訂閱時重送的快照帶同樣的 outcome。
  - `TestOutcome_OmittedFromTheWire`：沒有結論時 JSON 不含 `outcome`、`failure` 兩個鍵。
- [ ] **Step 2: 跑，確認失敗。** `pdx test go-pkg ./internal/module/agent/`
- [ ] **Step 3: 實作。** `lightsDigest` 必須維持可用 `==` 比較：加 `outcome string` 與 `failure string`（`kind + "\x00" + message`），不放指標。
- [ ] **Step 4: 跑，確認通過；`wc -l frame_ops.go` ≤ 2776。**
- [ ] **Step 5: Commit** `feat(agent): 狀態事件帶出中斷與失敗原因`

**P1 的 PR 檢查：** `pdx test go-changed ./internal/lights/ ./internal/agent/... ./internal/module/agent/ ./internal/module/conversation/ ./internal/module/push/ ./cmd/pdx/...`、`pdx test lint`、`pdx test mod-changed`、`pdx test mod-hooks`、`pdx test arch-guard`。`[ready]` 明寫「動到 mod」。

---

# P2：SPA 顯示

先用 `~/.local/share/purdex-lead/shot-hidden-window/` 截一張現有的分頁燈當基準。

### Task 6: 型別、`LightNote` 與未讀

**Files:**
- Create: `spa/src/lib/agent-lights/light-note.ts`
- Modify: `spa/src/stores/useAgentStore.ts`（介面與 `eventPatch`）、`spa/src/locales/en.json`、`spa/src/locales/zh-TW.json`
- Test: `spa/src/lib/agent-lights/light-note.test.ts`、`spa/src/stores/useAgentStore.hook-v2.test.ts`、`useAgentNotifications` 既有的測試檔

**Interfaces:**
- Produces:
  - `NormalizedEvent.outcome?: string`、`NormalizedEvent.failure?: { kind: string; message: string }`
  - `export type LightNote = { kind: 'interrupted' } | { kind: 'failed'; reason: string; message: string }`；`reason` 是原始的失敗代碼
  - `export function lightNoteOf(status: AgentStatus | undefined, event: NormalizedEvent | undefined): LightNote | undefined`：只在 idle 配 interrupted、error 配 failed 時有值；不認得的 `outcome` 回 undefined
  - `export function lightNoteTitle(note: LightNote | undefined, t: Translate): string | undefined`；`Translate` 用 `useI18nStore` 既有的 `t` 型別
- 每次呼叫 `lightNoteOf` 都回新物件，所以**不可放進 zustand selector**：selector 取 `lastEvents[key]`，render 時再導出。

語系 key（`agent.light.` 開頭）：

| key | zh-TW | en |
|---|---|---|
| `interrupted` | 已中斷 | Interrupted |
| `failed.rate_limit` | 額度用完 | Rate limit reached |
| `failed.authentication_failed` | 登入失效 | Authentication failed |
| `failed.billing_error` | 帳務問題 | Billing error |
| `failed.server_error` | 服務端錯誤 | Server error |
| `failed.max_output_tokens` | 輸出超過上限 | Output limit reached |
| `failed.invalid_request` | 請求無效 | Invalid request |

- [ ] **Step 1: 寫失敗的測試**
  - `lightNoteOf`：running＋interrupted → undefined；idle＋interrupted → `{kind:'interrupted'}`；error＋failed → 有 reason 與 message；沒有欄位 → undefined。
  - `lightNoteTitle`：已知代碼＋訊息 →「額度用完：<message>」；已知、沒有訊息 →「額度用完」；不認得 → 只有 message；都沒有 → undefined。
  - store：running → idle＋interrupted，不在畫面上 → `unread` 沒有這個 key。
  - store：原本未讀的 waiting → idle＋interrupted → 未讀不變。
  - store：快照重送 idle＋interrupted → 不標未讀。
  - store：running → idle、沒有 outcome → 照舊標未讀（對照）。
  - store：idle＋interrupted → idle、沒有 outcome（撤回，或 daemon 重啟後重送）→ 不標未讀（規格 §4）。
  - `useAgentNotifications`：Claude（事件名 `mod`）、Codex（`PdxInterrupt`）、OpenCode（`PdxStopFailure`＋`notification_silent`）三種中斷都不跳通知；一般的 `PdxStop` 照跳（對照）。
- [ ] **Step 2: 跑，確認失敗。** `pdx test spa-file src/lib/agent-lights/light-note.test.ts src/stores/useAgentStore.hook-v2.test.ts`
- [ ] **Step 3: 實作。** `eventPatch` 只改 `isActionable` 中 idle 那一段，加上 `event.outcome !== 'interrupted'`。
- [ ] **Step 4: 跑，確認通過**，加跑 `src/locales/locale-completeness.test.ts`。
- [ ] **Step 5: Commit** `feat(spa): 按停不標未讀，導出燈的註記`

### Task 7: 停止方塊與 tooltip

**Files:**
- Modify: `spa/src/components/TabStatusIndicator.tsx`、`spa/src/components/team/TeamSeatLight.tsx`、`spa/src/hooks/useSessionAgentIndicator.ts`
- Test: `spa/src/components/TabStatusIndicator.test.tsx`、`spa/src/components/team/TeamSeatLight.test.tsx`

**Interfaces:**
- Consumes: Task 6 的 `LightNote`、`lightNoteOf`、`lightNoteTitle`。
- Produces: `TabStatusIndicator` 新增 `note?: LightNote`；`SessionAgentIndicator` 新增 `lightNote: LightNote | undefined`。

- [ ] **Step 1: 寫失敗的測試**
  - overlay 與 replace 兩種模式：interrupted → `data-testid="tab-status-interrupted"`，沒有 `rounded-full`，`borderRadius` 1px，寬高、位置、顏色與 idle 的圓點相同，`title` 與 `aria-label` 是「已中斷」。
  - interrupted 且 `isUnread`（之前留下的）→ overlay 照 idle 的規則染紅，形狀仍是方的。
  - `awaitingApproval` 優先於 note。
  - failed → 菱形帶 `title`；沒有可說的 → 沒有 `title` 屬性。
  - 沒有 note → DOM 與現在相同（既有測試不改就要過）。
  - `TeamSeatLight` 同樣測 interrupted 與 failed。
- [ ] **Step 2: 跑，確認失敗。**
- [ ] **Step 3: 實作。** 方塊與圓點共用同一段樣式，只換圓角，不另寫一份。`WarningDiamond` 的 `title` 放在外層 `span`，用 `display: contents`（既有的手掌寫法），位置不動。
- [ ] **Step 4: 跑，確認通過。**
- [ ] **Step 5: Commit** `feat(spa): 自己按停畫成停止方塊，失敗說原因`

### Task 8: 傳到每一個畫燈的地方

**Files:**
- Modify: `spa/src/hooks/useTabDisplay.ts`、`spa/src/components/TabIcon.tsx`、`spa/src/features/workspace/lib/renderInlineTabIcon.tsx`、`spa/src/features/workspace/components/InlineTab.tsx`、`spa/src/components/SortableTab.tsx`、`spa/src/components/SessionSection.tsx`、`spa/src/components/team/TeamSeatIcon.tsx`
- Test: `spa/src/hooks/useTabDisplay.light-note.test.tsx`（新檔）

**Interfaces:**
- Consumes: Task 7 的 `note`、`lightNote`。
- Produces: `TabDisplayData.lightNote: LightNote | undefined`；`TabIcon` 與 `renderInlineTabIcon` 新增 `lightNote?: LightNote`，原樣交給 `TabStatusIndicator`。

- [ ] **Step 1: 寫失敗的測試**
  - 兩個 pane，一個 running、一個 interrupted → `agentStatus` 是 running，`lightNote` 是 undefined。
  - 兩個 pane 都 idle，代表 pane（主 pane）是 interrupted → `lightNote.kind === 'interrupted'`。
  - 真的渲染 `SortableTab`、`InlineTab`、`SessionSection`、`TeamSeatIcon`，store 放 interrupted → 找得到 `tab-status-interrupted`。
  - `TabIcon` 與 `renderInlineTabIcon` 各跑三種樣式（`dot`、`iconDot`、`badge`），後者另加 `avatar`，每個畫燈的分支都要有方塊。
  - 純 exec 分頁、lastOutcome 是 interrupted → 沒有方塊；exec 是代表 pane、tmux pane 是 interrupted → 沒有方塊。
- [ ] **Step 2: 跑，確認失敗。**
- [ ] **Step 3: 實作。** `useTabDisplay` 取 `lastEvents[agg.repKey]`，再用 `lightNoteOf(agg.status, event)`。
- [ ] **Step 4: 跑，確認通過。**
- [ ] **Step 5: Commit** `feat(spa): 分頁、清單與席位都帶出燈的註記`

**P2 的 PR 檢查：** 改到語系檔，跑 `pdx test spa-full`；另跑 `pdx test tsc-force`、eslint 改到的檔、`pdx test arch-guard`。附前後截圖，圖裡沒有真的路徑、帳號或 email。

---

# P3：缺證據

### Task 9: sweep 判定缺證據

**Files:**
- Create: `internal/module/agent/stale.go`
- Modify: `internal/module/agent/hookemitter.go`（`emitHookSessionFrom` 開頭記下證據）、`modlights.go`（map 與 `dropModStreamLocked`）、`sweep.go`（取 `listedAt`，以及 `return nil` 之前加一個呼叫，其他不動）
- Test: `internal/module/agent/stale_test.go`

只有 sweep 能判定：它的存活者已經驗過 `Verified`、行程與啟動時間。投影只讀判定結果，不自己算，訂閱快照與 hook 路徑就不會繞過存活檢查或重啟寬限。

**Interfaces:**
- Produces:
  - `const staleAfter = 30 * time.Minute`、`const staleStartGrace = 2 * time.Minute`
  - `func isStale(status agentpkg.Status, modLive bool, last, firstSweep, now time.Time) bool`，純函式：running、`!modLive`、`now-firstSweep >= staleStartGrace`、`now-last > staleAfter`
  - `modLights.staleSince map[string]time.Time`：frame id → 判定時的最後更新時間；有鍵就是缺證據
  - `modLights.hookSeen map[hookSender]time.Time`，`hookSender{pane string; pid int; start string}`；以送出者身分當鍵，不必為每則 hook 多查 DB
  - `modLights.modSeen map[string]time.Time`：sid → 串流被淘汰時的 `LastEvent`，由 `dropModStreamLocked` 寫
  - `modLights.firstSweepAt time.Time`：第一次判定時設定，不依賴 `startModLights`（沒有 `modReg` 時它會直接返回）
  - `func (m *Module) lastUpdateLocked(f *store.Frame) time.Time`：`f.LastSeenAt`、`hookSeen`、活著的串流 `LastEvent`、`modSeen` 四者最晚的；呼叫者持有 `modMu`
  - `func (m *Module) judgeStale(survivors []store.Frame, listedAt, now time.Time) (changed []store.Frame)`：只看 root frame，更新 `staleSince`，回傳變成或不再是缺證據的 frame

清理：不在 survivors 裡的 `staleSince` 直接刪；`hookSeen` 與 `modSeen` 只刪時間早於 `listedAt` 的，免得刪掉列舉之後才出現的新 frame 的證據。

- [ ] **Step 1: 寫失敗的測試**（注入時鐘，`isPidAliveFn` 接縫，不碰真行程）
  - `isStale` 表格：剛好 30 分 → 否；30 分 1 秒 → 是；waiting、idle、error → 否；mod 活著 → 否；第一次 sweep 後 1 分 59 秒 → 否；`last` 在 `now` 之後 → 否。
  - `PreToolUseIsEvidence`：`LastSeenAt` 40 分鐘前，剛來 PreToolUse → 否。
  - `AModThatJustDropped`：串流 1 分鐘前還有事件、已不 Live → 否；再讓真的淘汰流程刪掉串流 → 仍然否。
  - `AnUnverifiedFrameIsNeverJudged`。
  - `ANewFrameDuringTheSweepKeepsItsEvidence`：列舉後才記的 `hookSeen` 沒有被刪。
  - `TheSetSweepClearsIsUnchanged`：活的、死的、pid 重用、缺證據各一個；缺證據的沒有被清掉，被清掉的與加這個功能前相同。
- [ ] **Step 2: 跑，確認失敗。** `pdx test go-pkg ./internal/module/agent/`
- [ ] **Step 3: 實作。**
- [ ] **Step 4: 跑，確認通過，再跑 `pdx test go-race ./internal/module/agent/`。**
- [ ] **Step 5: Commit** `feat(agent): sweep 判定太久沒有更新的 agent`

### Task 10: 帶上欄位並主動送出

**Files:**
- Modify: `internal/module/agent/stale.go`、`modlights.go`（`applyModOverlay`）、`projection.go`、`frame_ops.go`（淨增加 0）、`modworker.go`（digest）、`internal/agent/status.go`、`sweep.go`（Task 9 的呼叫改成 `announceStale`）
- Test: `internal/module/agent/stale_emit_test.go`

**Interfaces:**
- Consumes: Task 9 的 `judgeStale`、`staleSince`、`lastUpdateLocked`；既有的 `resolveSessionCode`、`emitSessionState`、`takePaneSnapshot`、`paneNameFunc`。
- Produces:
  - `SessionProjection.StaleMs int64`、`NormalizedEvent.StaleMs int64 "json:\"stale_ms,omitempty\""`；digest 加 `stale bool`；`clampTurnFields` 在狀態不是 running 時清掉 `StaleMs`
  - 投影帶 `StaleMs` 的條件：沒有活 mod、狀態 running、frame 在 `staleSince` 裡，而且 `lastUpdateLocked` 沒有比判定時更新。值是 `now - 最後更新`
  - `projectionRank`：error 5、waiting 4、running 3、running 且 `StaleMs > 0` 2、idle 1、其他 0
  - `modLights.stalePending map[string]string`：frame id → pane id，還沒確定送出的變化
  - `func (m *Module) announceStale(survivors []store.Frame, listedAt time.Time)`：呼叫 `judgeStale`，變化放進 `stalePending`，再嘗試送出

送出：`stalePending` 是空的就不列 tmux pane。不空就取一次快照，由 pane 找到 session 名稱，以 `"stale"` 為事件名呼叫 `emitSessionState`。快照失敗或逾時、找不到名稱、`resolveSessionCode` 回空、或 `retry == true` 時留在 `stalePending`，下一次 sweep 再試；frame 不在 survivors 裡就刪掉。session 的代表是別的 pane、digest 相同而沒送，算完成：代表改變時的那則事件會重算。

鎖：讀寫 map 時持有 `modMu`，放掉之後才取 tmux 快照或進 emit slot（投影會再取 `modMu`）。

- [ ] **Step 1: 寫失敗的測試**
  - 跨過門檻 → 剛好一則，running、`stale_ms` > 0；再 sweep 三次 → 沒有新的。
  - 沒有變化 → pane 快照的呼叫次數是 0。
  - 投影讀取失敗一次、session code 暫時解不出來一次 → 恢復後的下一次 sweep 各補送一則。
  - 新 hook 進來 → 送出的那則沒有 `stale_ms`；之後再跨門檻會再送一次。
  - 同一 session 兩個 pane：缺證據＋idle → 代表是缺證據的；缺證據＋running → 代表是 running 的，沒有 `stale_ms`；running 的那個結束後 → 代表換成缺證據的。
  - 訂閱快照帶 `stale_ms`；重啟後第一次 sweep 之前的快照不帶。
- [ ] **Step 2: 跑，確認失敗。**
- [ ] **Step 3: 實作。**
- [ ] **Step 4: 跑，確認通過，再跑 `go-race`；四個檔的行數都沒有增加。** 改壞法只動「是否送出」與門檻，不動清除條件。
- [ ] **Step 5: Commit** `feat(agent): 到門檻時主動送出缺證據`

### Task 11: SPA 的虛線圓

**Files:**
- Modify: `spa/src/stores/useAgentStore.ts`、`spa/src/lib/agent-lights/light-note.ts`、`status-rank.ts`、`tab-aggregate.ts`、`spa/src/features/workspace/workspace-indicators.ts`、`useWorkspaceIndicators.ts`、`components/ActivityBarNarrow.tsx`、`spa/src/components/TabStatusIndicator.tsx`、`spa/src/components/team/TeamSeatLight.tsx`、兩個語系檔
- Test: `light-note.test.ts`、`tab-aggregate.test.ts`、`TabStatusIndicator.test.tsx`、`TeamSeatLight.test.tsx`、`ActivityBarNarrow` 既有的測試檔

**Interfaces:**
- Produces:
  - `NormalizedEvent.stale_ms?: number`；store 收到帶 `stale_ms` 的事件時，在 `lastEvents` 那一份加上 `received_at?: number`（本機 `Date.now()`，不上線）
  - `LightNote` 新增 `{ kind: 'stale'; staleMs: number; receivedAt: number }`，只配 running
  - `statusRank(s: AgentStatus | undefined, stale?: boolean): number`：error 5、waiting 4、running 3、running＋stale 2、idle 1、無 0
  - `ActiveStatus` 新增 `'stale'`；`aggregateStatus` 收 `{ status, stale }[]`

- [ ] **Step 1: 寫失敗的測試**
  - 符號：`data-testid="tab-status-stale"`，`border: 1px dashed`（琥珀色 `#facc15`）、背景透明、沒有 `animate-breathe`，外框尺寸與圓點相同。
  - tooltip：`stale_ms` 是 42 分、收到後過了 3 分 → 滑鼠移上去時「45 分鐘沒有更新」（移入時才重算）。
  - 聚合：分頁與工作區都照 error > waiting > running > stale > idle。
  - 下一則 running 沒有 `stale_ms` → 回到綠色圓點。
  - 缺證據不標未讀，`useAgentNotifications` 也不跳通知。
  - 第一個 pane 是 stale running、第二個是正常 running → `repKey` 與符號都換成第二個。
  - `useWorkspaceIndicators`：狀態同為 running、只有 `lastEvents` 的 `stale_ms` 改變 → 會更新。
- [ ] **Step 2: 跑，確認失敗。**
- [ ] **Step 3: 實作。** 顏色沿用 `STATUS_COLORS.waiting`，不加新色。
- [ ] **Step 4: 跑，確認通過。**
- [ ] **Step 5: Commit** `feat(spa): 太久沒有更新畫成虛線圓`

**P3 的 PR 檢查：** `pdx test go-changed ./internal/agent/... ./internal/module/agent/`、`pdx test lint`、`pdx test spa-full`、`pdx test tsc-force`、eslint 改到的檔、`pdx test arch-guard`。附截圖。
