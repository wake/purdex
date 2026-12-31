// spa/src/lib/profile/executor-types.ts — the interfaces of the sync driver.
// "The header" in the comments below is executor.ts's; for the attach direction, first-reconciliation.ts's.
import type { InvalidReason } from './apply-to-stores'
import type { SectionReport } from './collector'
import type { ProfileStatus, SchemaLock } from './profile-state'
import type { ProfileRemoteEvent } from './profile-ws-dispatch'
import type { SectionConflict, SectionStatus } from './sync-state'

export interface ExecutorDeps {
  hostId: string
  profileId: string
  /** Asked again right before every network write goes out. */
  isLeader: () => boolean
  isReachable: () => boolean
  autoSync: () => boolean
  /** Backoff clock; default `Date.now`. */
  now?: () => number
  onProblem?: (p: { kind: string; section?: string; detail: string }) => void
  /** For P3's UI. Called only when the status actually changed. */
  onStatus?: (s: ExecutorStatus) => void
  /** The direction chosen at attach, until the first reconciliation has settled (see the header). Absent = null. Read live. */
  initialDirection?: () => 'push' | 'pull' | null
  /** The first reconciliation has settled. Once per period; the callee clears the direction. */
  onInitialSettled?: () => void
  /**
   * One section as the collector would build it NOW (collector.ts `buildSectionPayload`): `{ payload }`, or `null`
   * while nobody can say what the stores hold. Synchronous. Asked right before a pull stashes the payload its apply
   * hashed (#1369 critic): only a payload the stores still build is stashed. Absent = never stashed — the push then
   * waits for the collector's report, as it did before #1369.
   */
  buildNow?: (key: string) => { payload: unknown | null } | null
}

/**
 * What a LOCKED section looks like to whoever answers the lock — copies of the reducer's fields, nothing derived.
 * A `resolve` from the UI is bound to ALL of it (sync-status.ts): every one of these can move while the status
 * string stands still, and "keep local" then pushes content — or overwrites a SOT — that nobody confirmed.
 */
export interface SectionLock {
  status: Extract<SectionStatus, `locked:${string}`>
  /** The live local payload: what "keep local" would push. */
  currentHash: string | null
  /** The newest SOT known: what "keep local" rebases on. `locked:reset` and `locked:invalid` have no pair — this is their SOT side. */
  sot: { rev: number; hash: string | null }
  /** `locked:conflict` only. */
  conflict: SectionConflict | null
}

/** What the page shows of one section beyond its status string (P3d-4a). Every field is there for every section. */
export interface SectionDetail {
  /** `base.rev`: the rev this device and the host last AGREED on. null = nothing was ever agreed. */
  rev: number | null
  /** Consecutive failed requests for this section; 0 = none. */
  failures: number
  /** When the next attempt is armed (the executor's clock, ms); null = none is armed. */
  retryAt: number | null
  /** WHY this device refuses the host's copy — the apply's code (apply-to-stores.ts), never its text. Non-null only
   *  while the section is `locked:invalid` (P3d-4b). */
  invalidReason: InvalidReason | null
}

export interface ExecutorStatus {
  profile: ProfileStatus
  schemaLock: SchemaLock | null
  sections: Record<string, SectionStatus>
  /**
   * Every locked section, and only those. Part of the status, and therefore of `onStatus`'s "changed": a follower
   * window's UI sends back the lock it rendered (P3 plan Task 2), so it has to hear when one moves.
   */
  locks: Record<string, SectionLock>
  /** The index answered without this profile (then `profile` is `locked:reset`). start.ts's 404 status says so too. */
  profileGone: boolean
  /** One per key of `sections`. Every change of a counter in it emits (P3 plan, P3d-4 R3). */
  detail: Record<string, SectionDetail>
  /** Consecutive failed index reads; 0 = none. */
  indexFailures: number
  /** The last time an answer FROM THE HOST (an index read, a pull, a push outcome) left the profile `synced`. A
   *  local edit does not move it, nor does a failure. null = not since this executor started. */
  lastSuccessAt: number | null
}

export interface Executor {
  /** Wire to the collector. */
  onSection(r: SectionReport): void
  /** Wire to `subscribeProfileEvents`. */
  onRemoteEvent(e: ProfileRemoteEvent): void
  /** The master host's event stream (re)connected — the first connect included. */
  onReconnected(): void
  /** Manual sync: this round decides as if `autoSync` were on. */
  syncNow(): void
  resolve(section: string, keep: 'local' | 'sot'): void
  status(): ExecutorStatus
  dispose(): void
}
