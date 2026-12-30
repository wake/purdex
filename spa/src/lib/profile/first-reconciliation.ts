// spa/src/lib/profile/first-reconciliation.ts — the first reconciliation of one
// executor (the period in which the attach direction answers locks) and the
// life of the empty `tabs.*` placeholders. executor.ts drives it; the state is
// here and nowhere else.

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
        handBack()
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
