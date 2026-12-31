// spa/src/lib/profile/first-reconciliation.ts — the first reconciliation of one
// executor (the period in which the attach direction answers locks) and the
// life of the empty `tabs.*` placeholders. executor.ts drives it; the state is
// here and nowhere else.
//
// RULES THIS FILE KEEPS
//   - AN EMPTY `tabs.<id>` THAT WAS NEVER AGREED ON, WHILE THE SOT HAS CONTENT,
//     IS NOT AN EDIT — IT HAS NOT ARRIVED YET. Applying `workspaces` from another
//     client makes an empty workspace appear here; 500 ms later the collector
//     reports `tabs.<id>` = the empty tabs. Fed to the reducer while the pull is
//     still out, that is "dirty + SOT moved" → `lock-conflict`: the user, having
//     done nothing, would be asked to choose between a blank and the real tabs.
//     So `onSection` does NOT dispatch a report that is (a) a `tabs.*` section,
//     (b) with `base.hash === null` (this client never agreed on it), (c) whose
//     SOT has content, (d) and whose payload is the empty placeholder; it only
//     pumps the section so the pull happens. While the index has not landed,
//     (c) is unknown — `sot.hash` is a placeholder then — so such a report is
//     HELD (the latest per key) and judged when the index lands: SOT has
//     content → dropped; SOT has nothing → delivered (a workspace created HERE,
//     which is pushed). A non-empty payload is a real edit and conflicts, as it
//     should; once there is a base, an empty report is an ordinary one.
//     EXCEPT DURING A `push` PERIOD (#1450). Every attach starts without a base,
//     so a workspace this device holds EMPTY — `unsorted` is a fixed id on every
//     device, and a Hosts tab is never in the payload — while the SOT's has tabs
//     looked like a placeholder: the report was dropped, the section stayed
//     clean + moved, and the SOT's tabs were PULLED over a device the user had
//     just told to replace the SOT. Under `push` the empty report is the edit it
//     is: dirty + moved → the conflict `push` answers keep-local → pushed empty.
//     The limit: a workspace a `workspaces` pull ADDED here during the period
//     (another client moved `workspaces` while it was open) is the very case
//     the rule is for — its tabs are 500 ms away — and stays a placeholder
//     (`pulledInThisPeriod`) — from the moment the apply BEGINS: it writes the
//     stores before it awaits, so while it is awaited only a workspace that was
//     here before it counts (`workspacesPullInFlight`). The held path is judged
//     by the same function.
//
// THE FIRST RECONCILIATION (spec §4.9, decision 10) — while `initialDirection()`
// is not null
//   A client that has just attached never agreed with the SOT on anything, so a
//   section both sides hold is dirty + moved → `lock-conflict`. The state
//   machine is right: it cannot know which side to keep. The user said so when
//   they attached — `push` (this machine overwrites the SOT) or `pull` (the SOT
//   overwrites this machine) — and during this period the executor answers the
//   lock on their behalf, THROUGH THE SAME DOOR the user would use: `locked` is
//   dispatched as always and `resolved{keep}` right after it (`pull` → 'sot' →
//   forcePull; `push` → 'local' → rebase, push). `locked:reset` likewise, and a
//   lock restored from the section store or made by a 409.
//   - NOT `locked:invalid` (the payload cannot be applied; no direction fixes
//     that), not the schema lock, not `profileGone`.
//   - Under `push`, a 409 whose sent snapshot is no longer what the stores hold
//     is answered like any other: keep-local pushes what the stores hold NOW
//     (spec 2026-09-28 D2), so the edit made since goes out — nothing is undone.
//   - ONE PERIOD PER EXECUTOR, and it never re-opens. An attach — to the same
//     master too — gets a NEW executor from the start layer (and cleared bases,
//     without which a direction means little: a section that is dirty against a
//     base it still holds is simply pushed, `pull` or not). An executor born
//     without a direction has no period at all. So a direction that is stored
//     once the period is over — the callee did not clear it, or some path set
//     it without rebuilding the driver — is STALE: it answers no lock (that
//     would be a silent overwrite hours later, in a direction nobody confirmed
//     for THAT conflict), it is reported (`stale-direction`) and handed back
//     through `onInitialSettled()` once per appearance so that it gets cleared.
//     The check runs at the end of every round, action or not.
//   - It ends when, with an index SEEN by this executor, every section is up to
//     date (clean, index fresh, SOT not moved, nothing in flight / forced /
//     to restore / running), the write queue is empty, no placeholder is held
//     and nothing is locked: `onInitialSettled()`; the start
//     layer clears the stored direction. A `tabs.*` section that cannot be
//     rendered here (no such workspace, no local content) does not count: it is
//     carried, and would otherwise hold the period open for ever.
//   - IT NEVER ENDS BY TIMEOUT. Offline, a `locked:invalid`, a schema lock: the
//     direction stays and the period resumes at the next connect, reload
//     included. Ending it early would be SAFE — later conflicts go to the user —
//     but "pull onto a new machine" would then turn into a dialog per section
//     whenever the first attempt was cut short. The cost of the choice made
//     here: a conflict that arises while the period is still open (another
//     client writing meanwhile) is settled by the direction, not by the user.

import type { SectionReport } from './collector'
import { localWorkspaceIds } from './master-world'
import { sectionKind, workspaceIdOf } from './projections'
import type { SectionSyncState } from './sync-state'

export interface FirstReconciliationDeps {
  /** The executor's live map, read only. */
  sections: ReadonlyMap<string, SectionSyncState>
  /** Read live on every call. */
  storedDirection: () => 'push' | 'pull' | null
  /** What it throws is swallowed here. */
  onInitialSettled: () => void
  problem: (kind: string, detail: string) => void
  isDisposed: () => boolean
  /** profileGone, the schema lock or blocked: an open period cannot end. Asked only while the period is open. */
  isHalted: () => boolean
  /** Work queued or running: a reindex, a write, an orphan delete. */
  hasWork: () => boolean
  upToDate: (key: string) => boolean
  sweepOrphans: () => void
}

export interface FirstReconciliation {
  direction(): 'push' | 'pull' | null
  answerFor(s: SectionSyncState): 'local' | 'sot' | null
  isIndexSeen(): boolean
  markIndexSeen(): void
  /** Judge a report and update what is held; the executor delivers, pumps or asks for the index by the result. */
  judge(r: SectionReport): 'edit' | 'not-arrived' | 'unknown'
  isHolding(): boolean
  settleHeld(deliver: (r: SectionReport) => void): void
  /** Call before a `workspaces` apply starts; call what it returns when the apply ends, whatever the result. */
  beginWorkspacesApply(): () => void
  checkSettled(): void
}

/** `{order: [], tabs: {}}` — what a workspace with no tab builds. */
function isEmptyTabs(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return false
  const { order, tabs } = payload as Record<string, unknown>
  return Array.isArray(order) && order.length === 0 && typeof tabs === 'object' && tabs !== null && !Array.isArray(tabs) && Object.keys(tabs).length === 0
}

/** A `tabs.*` the SOT holds, this client never had, and whose workspace is not here. */
export function isUnrendered(key: string, s: SectionSyncState): boolean {
  if (sectionKind(key) !== 'tabs' || s.currentHash !== null || s.base.hash !== null || s.sot.hash === null) return false
  const id = workspaceIdOf(key)
  if (id === null) return true
  const ids = localWorkspaceIds()
  return ids !== null && !ids.includes(id) // unsettled: not known to be missing — no sweep, and the period stays open
}

export function createFirstReconciliation(deps: FirstReconciliationDeps): FirstReconciliation {
  const { sections } = deps

  /** Empty `tabs.*` placeholders reported before the index landed: the latest per key (see the header). */
  const heldPlaceholders = new Map<string, SectionReport>()
  /** Workspaces a `workspaces` pull ADDED here during this executor's life (#1450): their empty `tabs.<id>` stays a
   *  placeholder under `push` too (see the header). Per executor, never persisted — every attach is a new period. */
  const pulledInThisPeriod = new Set<string>()
  /** A `workspaces` pull's apply is being awaited: the ids here BEFORE it began ('all' = the world was unsettled). */
  let workspacesPullInFlight: Set<string> | 'all' | null = null

  /** The first reconciliation (see the header). */
  let indexSeen = false
  /** This executor's ONE period is over (or never was: born without a direction). Never goes back. */
  // Born without a direction = an ordinary run (a reload after the period): there is no period to open later.
  let periodOver = deps.storedDirection() === null
  /** A direction seen after the period: reported and handed back once per appearance. */
  let staleNotified = false

  /** The direction while THIS executor's period is open; null afterwards, whatever the store says (see the header). */
  function direction(): 'push' | 'pull' | null {
    return periodOver ? null : deps.storedDirection()
  }

  /** What the direction answers to this lock, or null: not locked, not its to answer, or no direction. */
  function answerFor(s: SectionSyncState): 'local' | 'sot' | null {
    if (s.status !== 'locked:conflict' && s.status !== 'locked:reset') return null
    const d = direction()
    if (d === null) return null
    if (d === 'pull') return 'sot'
    // keep-local pushes the live stores (spec 2026-09-28 D2) — edits made since the 409 included — which is what `push` means
    return 'local'
  }

  function handBack(): void {
    try {
      deps.onInitialSettled()
    } catch {
      // a listener's bug is not the driver's
    }
  }

  /** The end of the first reconciliation (see the header). Runs at the end of EVERY round — one with no action too. */
  function checkSettled(): void {
    if (deps.isDisposed()) return
    if (periodOver) {
      // A direction that is (still, or again) stored belongs to no period of this
      // executor. It answers nothing here; say so and hand it back to be cleared.
      if (deps.storedDirection() === null) staleNotified = false
      else if (!staleNotified) {
        staleNotified = true
        deps.problem('stale-direction', 'a direction is stored but the first reconciliation of this driver is over; conflicts go to the user')
        if (!deps.isDisposed()) handBack() // the listener may have stopped the driver
      }
      return
    }
    if (!indexSeen || deps.isHalted()) return
    deps.sweepOrphans() // `push`: what it queues keeps the period open (`orphanPending`)
    if (deps.hasWork() || heldPlaceholders.size > 0) return
    for (const [key, s] of sections) {
      if (isUnrendered(key, s) && !s.indexStale) continue
      if (!deps.upToDate(key)) return
    }
    periodOver = true
    handBack()
    checkSettled() // not cleared by the callee → stale, from this moment
  }

  /** `'edit'` — an ordinary report · `'not-arrived'` — drop it, the SOT's content
   *  is on its way · `'unknown'` — the index has not landed, hold it. */
  function judgePlaceholder(r: SectionReport): 'edit' | 'not-arrived' | 'unknown' {
    if (sectionKind(r.key) !== 'tabs' || !isEmptyTabs(r.payload)) return 'edit'
    const s = sections.get(r.key) // none = `initialSectionState`: no base, index never seen
    if (s === undefined) return 'unknown'
    if (s.base.hash !== null) return 'edit'
    if (s.sot.hash !== null) return pushReplaces(r.key) ? 'edit' : 'not-arrived'
    return s.indexStale ? 'unknown' : 'edit'
  }

  /** `push`: this device's (empty) workspace replaces the SOT's tabs — unless a pull brought the workspace in (#1450). */
  function pushReplaces(key: string): boolean {
    const id = workspaceIdOf(key)
    if (direction() !== 'push' || id === null || pulledInThisPeriod.has(id)) return false
    // a `workspaces` apply still awaited: only a workspace that was here before it began is this device's
    return workspacesPullInFlight === null || (workspacesPullInFlight !== 'all' && workspacesPullInFlight.has(id))
  }

  function judge(r: SectionReport): 'edit' | 'not-arrived' | 'unknown' {
    const verdict = judgePlaceholder(r)
    heldPlaceholders.delete(r.key) // whatever was held, this report is newer
    if (verdict === 'unknown') heldPlaceholders.set(r.key, r)
    return verdict
  }

  /** The index has landed: judge what was held. Still unknown (its answer was discarded) → keep holding. */
  function settleHeld(deliver: (r: SectionReport) => void): void {
    for (const [key, r] of [...heldPlaceholders]) {
      if (sections.get(key)?.indexStale === true) continue
      heldPlaceholders.delete(key)
      const s = sections.get(key)
      // no state = the index does not list it = the SOT has nothing
      if (s === undefined || judgePlaceholder(r) !== 'not-arrived') deliver(r)
    }
  }

  function beginWorkspacesApply(): () => void {
    const ids = localWorkspaceIds()
    workspacesPullInFlight = ids === null ? 'all' : new Set(ids)
    return () => {
      if (workspacesPullInFlight === null) return
      const before = workspacesPullInFlight
      for (const id of localWorkspaceIds() ?? []) if (before === 'all' || !before.has(id)) pulledInThisPeriod.add(id)
      workspacesPullInFlight = null
    }
  }

  return {
    direction,
    answerFor,
    isIndexSeen: () => indexSeen,
    markIndexSeen: () => {
      indexSeen = true
    },
    judge,
    isHolding: () => heldPlaceholders.size > 0,
    settleHeld,
    beginWorkspacesApply,
    checkSettled,
  }
}
