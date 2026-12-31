// spa/src/lib/profile/executor.direction.integration.test.ts — the first
// reconciliation of a SECOND client, end to end: the real collector, section
// store, apply-to-stores and zustand stores on this side, and on the other an
// in-memory daemon that keeps P1's compare-and-set semantics (revs only go up,
// a wrong baseRev is a 409 carrying the live section, a delete leaves a
// tombstone that takes baseRev 0 only). Client A is not faked either: it is the
// same executor, run first against the empty daemon.
//
// This is the case the real-machine acceptance found: A pushed its world, B —
// brand new, nothing local — attached, and B's `workspaces` went straight to
// `locked:conflict`, because an empty list is a payload too and B had never
// agreed with anyone. The attach has a direction now.
//
// host ownership H3a-2: `hosts` is retired from the sync loop — never built, pushed, pulled or listed as a section
// here. The host list is each device's own: B keeps its hosts whatever A's are.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useHostStore } from '../../stores/useHostStore'
import type { HostConfig } from '../../stores/useHostStore'
import { useTabStore } from '../../stores/useTabStore'
import { useWorkspaceStore } from '../../features/workspace/store'
import { useRebuildStore } from '../../stores/useRebuildStore'
import { useWorkspaceSettingsStore } from '../../stores/useWorkspaceSettingsStore'
import type { PaneLayout, Tab, Workspace } from '../../types/tab'
import { buildSectionPayload, startCollector, type Collector, type SectionReport } from './collector'
import type { ProfileSectionKey } from './types'
import { createExecutor, type Executor, type ExecutorStatus } from './executor'
import { hashSection } from './hash'
import { buildTabsSection, buildWorkspacesSection } from './sections'
import { syncIdOfSync } from './host-identity'
import { clearSectionStore, saveConflict } from './section-store'
import { PROJECTIONS, SECTION_SCHEMA_ORDINAL, fingerprintOf, sectionFingerprint } from './projections'
import { useNewTabLayoutStore } from '../../stores/useNewTabLayoutStore'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { FakeDaemon, type FakeRow as Row } from './test-fake-daemon'

const h = vi.hoisted(() => ({
  clientId: 'c_aaaaaaaaaaaa',
  /** This build's shape table as the executor reads it; `null` = the placeholder table below. */
  shape: null as null | Record<'hosts' | 'settings' | 'workspaces' | 'tabs', [string, number]>,
}))

vi.mock('./hash', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hash')>()
  // FNV-1a under eight seeds: deterministic, synchronous, 64 lower-case hex.
  const hex64 = (text: string): string => {
    let out = ''
    for (let seed = 0; seed < 8; seed += 1) {
      let x = (0x811c9dc5 ^ Math.imul(seed + 1, 0x9e3779b1)) >>> 0
      for (let i = 0; i < text.length; i += 1) x = Math.imul(x ^ text.charCodeAt(i), 0x01000193) >>> 0
      out += x.toString(16).padStart(8, '0')
    }
    return out
  }
  return { ...actual, hashSection: vi.fn(async (payload: unknown) => hex64(actual.structuralKey(payload))) }
})

vi.mock('./api', () => ({ listProfiles: vi.fn(), getSection: vi.fn(), putSection: vi.fn(), deleteSection: vi.fn() }))

vi.mock('./projections', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./projections')>()
  return { ...actual, shapeTable: vi.fn(async () => h.shape ?? { hosts: ['fp-hosts', 1], settings: ['fp-settings', 3], workspaces: ['fp-workspaces', 1], tabs: ['fp-tabs', 1] }) }
})

vi.mock('../client-identity', () => ({ getClientId: () => h.clientId, isClientIdPersisted: () => true }))

const api = vi.mocked(await import('./api'))

const M = 'host-master'
const H2 = 'host-two'
const PROFILE = 'p_0123456789ab'
const A = 'c_aaaaaaaaaaaa'
const B = 'c_bbbbbbbbbbbb'

/* ─── the clients ─── */

function host(id: string, over: Partial<HostConfig> = {}): HostConfig {
  return { id, name: id, ip: '10.0.0.1', port: 7860, token: 'tok', order: 0, ...over }
}

function leaf(paneId: string): PaneLayout {
  return { type: 'leaf', pane: { id: paneId, content: { kind: 'tmux-session', hostId: M, sessionCode: `c-${paneId}`, mode: 'terminal', cachedName: paneId, tmuxInstance: 'inst' } } }
}

function tab(id: string): Tab {
  return { id, pinned: false, locked: false, createdAt: 1, layout: leaf(`p-${id}`) }
}

function ws(id: string, tabs: string[]): Workspace {
  return { id, name: id.toUpperCase(), tabs, activeTabId: tabs[0] ?? null }
}

function world(h2Name: string, workspaces: Workspace[], tabs: Tab[]): void {
  useHostStore.setState({ hosts: { [M]: host(M), [H2]: host(H2, { ip: '10.0.0.2', order: 1, name: h2Name }) }, hostOrder: [M, H2], activeHostId: M, runtime: {} })
  useTabStore.setState({ tabs: Object.fromEntries(tabs.map((t) => [t.id, t])), tabOrder: tabs.map((t) => t.id), activeTabId: null, visitHistory: [] })
  useWorkspaceStore.setState({ workspaces, activeWorkspaceId: workspaces[0]?.id ?? null })
  useRebuildStore.setState({ operations: {}, lockedBy: null, lockGrant: null })
}

let daemon: FakeDaemon
let executor: Executor | null = null
let collector: Collector | null = null
const problems: Array<{ kind: string; section?: string; detail: string }> = []

interface Run {
  settled: ReturnType<typeof vi.fn<() => void>>
  direction: { value: 'push' | 'pull' | null }
}

interface AttachOptions {
  /** Every status the executor emits, in order (`onStatus`). */
  statuses?: ExecutorStatus[]
  /** Every collector report, in the order the executor received it. */
  reports?: string[]
  /** Holds the collector's report of this section back until the first PUT goes out — which waits for the index —
   *  so the report is judged against a known SOT instead of being held for the index. Delivered in a microtask of
   *  its own (a collector report comes from a timer, never from inside a request). */
  deferReport?: string
  /** Runs once, in a microtask of its own, when the first PUT goes out: the index has landed, the period is open. */
  midway?: (run: Run) => void
}

/** One client's session: attach with `direction`, connect, and let everything play out. */
async function attach(clientId: string, direction: 'push' | 'pull', master = M, opts: AttachOptions = {}): Promise<Run> {
  h.clientId = clientId
  const run: Run = { settled: vi.fn<() => void>(), direction: { value: direction } }
  // what start.ts does in the callback
  run.settled.mockImplementation(() => (run.direction.value = null))
  executor = createExecutor({
    hostId: master,
    profileId: PROFILE,
    isLeader: () => true,
    isReachable: () => true,
    autoSync: () => true,
    onProblem: (p) => problems.push(p),
    buildNow: (key) => buildSectionPayload(key as ProfileSectionKey), // what start.ts wires
    initialDirection: () => run.direction.value,
    onInitialSettled: run.settled,
    ...(opts.statuses === undefined ? {} : { onStatus: (st: ExecutorStatus) => void opts.statuses!.push(st) }),
  })
  const ex = executor
  const report = (r: SectionReport): void => {
    opts.reports?.push(r.key)
    ex.onSection(r)
  }
  const deferred: SectionReport[] = []
  let released = opts.deferReport === undefined
  let firstPut = true
  if (opts.deferReport !== undefined || opts.midway !== undefined) {
    api.putSection.mockImplementation(async (_h, _p, key, body) => {
      if (firstPut) {
        firstPut = false
        queueMicrotask(() => {
          released = true
          for (const r of deferred.splice(0)) report(r)
          opts.midway?.(run)
        })
      }
      return daemon.put(key, body)
    })
  }
  collector = startCollector({ onSection: (r) => (!released && r.key === opts.deferReport ? void deferred.push(r) : report(r)) })
  await collector.primeAll()
  executor.onReconnected()
  for (let i = 0; i < 6; i += 1) await vi.advanceTimersByTimeAsync(1_000)
  // a report that never went out, or a midway that never ran, would make the test prove nothing
  expect(released).toBe(true)
  if (opts.midway !== undefined) expect(firstPut).toBe(false)
  return run
}

/** The client goes away: a different machine comes next, with its own storage. */
function leave(): void {
  collector?.stop()
  executor?.dispose()
  collector = null
  executor = null
  clearSectionStore()
  localStorage.clear()
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  h.shape = null
  problems.length = 0
  daemon = new FakeDaemon(PROFILE)
  vi.clearAllMocks()
  api.listProfiles.mockImplementation(async () => daemon.list())
  api.getSection.mockImplementation(async (_h, _p, key) => daemon.get(key))
  api.putSection.mockImplementation(async (_h, _p, key, body) => daemon.put(key, body))
  api.deleteSection.mockImplementation(async (_h, _p, key, params) => daemon.delete(key, params))
})

afterEach(() => {
  leave()
  vi.useRealTimers()
})

/** A's world on the daemon: host-two renamed, two workspaces with a tab each. */
async function clientAHasPushed(): Promise<void> {
  world('named-by-A', [ws('wa1', ['ta1']), ws('wa2', ['ta2'])], [tab('ta1'), tab('ta2')])
  const run = await attach(A, 'push')
  expect(run.settled).toHaveBeenCalledTimes(1)
  expect(daemon.live()).toEqual(['settings', 'tabs.wa1', 'tabs.wa2', 'workspaces'])
  leave()
  problems.length = 0
}

describe('a second client attaches', () => {
  it('PUSH — a newer build rewrites an orphan before the sweep sends: the DELETE is refused, the row stays, the profile locks', async () => {
    await clientAHasPushed()
    let newer: Row | undefined

    world('named-by-B', [ws('wb1', ['tb1'])], [tab('tb1')])
    const run = await attach(B, 'push', M, {
      midway: () => {
        const row = daemon.rows.get('tabs.wa1')!
        newer = { ...row, rev: row.rev + 1, hash: 'f'.repeat(64), fingerprint: 'fp-tabs-newer', ordinal: 2, writer: 'c_cccccccccccc' }
        daemon.rows.set('tabs.wa1', newer)
        // carries no shape: the sweep learns the new rev, not what wrote it
        executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'tabs.wa1', rev: newer.rev, hash: newer.hash, writerClientId: newer.writer })
      },
    })

    expect(daemon.rows.get('tabs.wa1')).toEqual(newer)
    expect(daemon.live()).toContain('tabs.wa2') // nothing is written after the refusal
    expect(daemon.writes.at(-1)).toMatchObject({ op: 'delete', key: 'tabs.wa1', outcome: 'schema' })
    expect(executor!.status().profile).toBe('locked:schema')
    expect(executor!.status().schemaLock).toMatchObject({ section: 'tabs.wa1', verdict: 'sot-is-newer' })
    expect(run.settled).not.toHaveBeenCalled()
  })

  it('PULL — B is brand new: it ends up with A\'s world, nothing is left locked, and B has written NOTHING', async () => {
    await clientAHasPushed()
    const revsBefore = daemon.revs()
    const writesBefore = daemon.writes.length

    world(H2, [], [])
    const run = await attach(B, 'pull')

    expect(useWorkspaceStore.getState().workspaces.map((w) => w.id)).toEqual(['wa1', 'wa2'])
    expect(useWorkspaceStore.getState().workspaces.map((w) => w.tabs)).toEqual([['ta1'], ['ta2']])
    expect(Object.keys(useTabStore.getState().tabs).sort()).toEqual(['ta1', 'ta2'])
    expect(useHostStore.getState().hosts[H2].name).toBe(H2) // B's host list is B's (H3a-2): A's names do not travel

    const status = executor!.status()
    expect(status.profile).toBe('synced')
    expect(Object.values(status.sections).filter((s) => s !== 'synced')).toEqual([])
    expect(Object.keys(status.sections).sort()).toEqual(['settings', 'tabs.wa1', 'tabs.wa2', 'workspaces'])

    expect(daemon.writes.slice(writesBefore)).toEqual([])
    expect(daemon.revs()).toEqual(revsBefore)
    expect(run.settled).toHaveBeenCalledTimes(1)
    expect(run.direction.value).toBeNull()
    expect(problems.filter((p) => p.kind !== 'sections-unrendered')).toEqual([])
  })

  it('PULL — B had a workspace of its own: it is replaced, and its tabs never reach the SOT', async () => {
    await clientAHasPushed()
    const revsBefore = daemon.revs()

    world(H2, [ws('wb1', ['tb1'])], [tab('tb1')])
    const run = await attach(B, 'pull')

    expect(useWorkspaceStore.getState().workspaces.map((w) => w.id)).toEqual(['wa1', 'wa2'])
    expect(daemon.writes.filter((w) => w.clientId === B)).toEqual([])
    expect(daemon.revs()).toEqual(revsBefore)
    expect(run.settled).toHaveBeenCalledTimes(1)
    expect(executor!.status().profile).toBe('synced')
  })

  it('PUSH — B has one workspace of its own: the SOT ends up holding B\'s world only, A\'s tabs are tombstones, B is untouched', async () => {
    await clientAHasPushed()

    world('named-by-B', [ws('wb1', ['tb1'])], [tab('tb1')])
    const run = await attach(B, 'push')

    expect(daemon.live()).toEqual(['settings', 'tabs.wb1', 'workspaces'])
    expect(daemon.rows.get('tabs.wa1')).toMatchObject({ hash: null, writer: B })
    expect(daemon.rows.get('tabs.wa2')).toMatchObject({ hash: null, writer: B })
    expect((daemon.rows.get('workspaces')!.payload as { order: string[] }).order).toEqual(['wb1'])
    expect(daemon.rows.get('workspaces')!.writer).toBe(B)
    expect(daemon.writes.filter((w) => w.clientId === B && w.outcome === 'conflict')).toEqual([])

    expect(useWorkspaceStore.getState().workspaces.map((w) => w.id)).toEqual(['wb1'])
    expect(Object.keys(useTabStore.getState().tabs)).toEqual(['tb1'])
    expect(useHostStore.getState().hosts[H2].name).toBe('named-by-B')

    const status = executor!.status()
    expect(status.profile).toBe('synced')
    expect(Object.keys(status.sections).sort()).toEqual(['settings', 'tabs.wb1', 'workspaces'])
    expect(run.settled).toHaveBeenCalledTimes(1)
  })

  it('after the first reconciliation a conflict is the user\'s again', async () => {
    await clientAHasPushed()
    world(H2, [], [])
    const run = await attach(B, 'pull')
    expect(run.direction.value).toBeNull()

    // B edits offline-ish: the SOT moves under it (A writes) before B's push goes out
    const row = daemon.rows.get('workspaces')!
    daemon.rows.set('workspaces', { ...row, rev: row.rev + 1, hash: 'f'.repeat(64), writer: A })
    const { workspaces } = useWorkspaceStore.getState()
    useWorkspaceStore.setState({ workspaces: workspaces.map((w, i) => (i === 0 ? { ...w, name: 'edited-by-B' } : w)) })
    await vi.advanceTimersByTimeAsync(2_000)

    expect(executor!.status().sections.workspaces).toBe('locked:conflict')
    expect(run.settled).toHaveBeenCalledTimes(1)
  })
})

/* ─── #1450: a push attach over a workspace id both sides hold, empty here ─── */

describe('#1450 — PUSH attach: a workspace EMPTY here that has tabs on the SOT is pushed empty, never pulled', () => {
  const EMPTY = { order: [], tabs: {} }

  /** A's `unsorted` holds a tmux tab; A pushes it. `unsorted` is a fixed id (features/workspace/store.ts): B has one too. */
  async function aPushedUnsorted(): Promise<void> {
    world('named-by-A', [ws('unsorted', ['ta1'])], [tab('ta1')])
    const run = await attach(A, 'push')
    expect(run.settled).toHaveBeenCalledTimes(1)
    expect(daemon.rows.get('tabs.unsorted')).toMatchObject({ rev: 1, writer: A })
    leave()
    problems.length = 0
  }

  /** A Hosts tab: a device-local pane kind, never synced (#1380) — `isSyncableTab` leaves it out of the payload. */
  function hostsTab(id: string): Tab {
    return { id, pinned: false, locked: false, createdAt: 1, layout: { type: 'leaf', pane: { id: `p-${id}`, content: { kind: 'hosts' } } } }
  }

  function expectPushedEmpty(run: Run): void {
    expect(daemon.rows.get('tabs.unsorted')).toMatchObject({ rev: 2, writer: B })
    expect(daemon.rows.get('tabs.unsorted')!.payload).toEqual(EMPTY)
    expect(daemon.live()).toEqual(['settings', 'tabs.unsorted', 'tabs.wb1', 'workspaces'])
    expect(daemon.rows.get('workspaces')!.writer).toBe(B)
    expect(useTabStore.getState().tabs.ta1).toBeUndefined()
    expect(useWorkspaceStore.getState().workspaces.find((w) => w.id === 'unsorted')!.tabs).not.toContain('ta1')
    const status = executor!.status()
    expect(status.profile).toBe('synced')
    expect(Object.values(status.sections).filter((s) => s !== 'synced')).toEqual([])
    expect(run.settled).toHaveBeenCalledTimes(1)
    expect(run.direction.value).toBeNull()
  }

  it('(a) the empty report is judged after the index landed: SOT `tabs.unsorted` becomes empty (rev +1, by B), B gets nothing', async () => {
    await aPushedUnsorted()
    world('named-by-B', [ws('unsorted', []), ws('wb1', ['tb1'])], [tab('tb1')])
    const run = await attach(B, 'push', M, { deferReport: 'tabs.unsorted' })
    expectPushedEmpty(run)
  })

  it('(b) B\'s only tab there is a Hosts tab: B keeps it, the SOT `tabs.unsorted` is empty', async () => {
    await aPushedUnsorted()
    world('named-by-B', [ws('unsorted', ['hb1']), ws('wb1', ['tb1'])], [hostsTab('hb1'), tab('tb1')])
    const run = await attach(B, 'push', M, { deferReport: 'tabs.unsorted' })
    expectPushedEmpty(run)
    expect(useTabStore.getState().tabs.hb1).toBeDefined()
    expect(useWorkspaceStore.getState().workspaces.find((w) => w.id === 'unsorted')!.tabs).toEqual(['hb1'])
  })

  it('(c) the empty report arrives BEFORE the index (held, judged when the index lands): the same end', async () => {
    await aPushedUnsorted()
    world('named-by-B', [ws('unsorted', []), ws('wb1', ['tb1'])], [tab('tb1')])
    const reports: string[] = []
    let reportedBeforeIndex: string[] | null = null
    api.listProfiles.mockImplementation(async () => {
      reportedBeforeIndex ??= [...reports]
      return daemon.list()
    })
    const run = await attach(B, 'push', M, { reports })
    expect(reportedBeforeIndex).toContain('tabs.unsorted') // the order this case is about
    expectPushedEmpty(run)
  })

  it('(f) a reconnect in the middle of the push attach: the same end', async () => {
    await aPushedUnsorted()
    world('named-by-B', [ws('unsorted', []), ws('wb1', ['tb1'])], [tab('tb1')])
    let openAtReconnect: 'push' | 'pull' | null = null
    const run = await attach(B, 'push', M, {
      deferReport: 'tabs.unsorted',
      midway: (r) => {
        openAtReconnect = r.direction.value
        executor!.onReconnected()
      },
    })
    expect(openAtReconnect).toBe('push')
    expectPushedEmpty(run)
  })

  /* ─── guards: what the exemption must NOT reach ─── */

  const lockedConflicts = (statuses: ExecutorStatus[], key: string) => statuses.filter((st) => st.sections[key] === 'locked:conflict')

  /** A writes a row on the SOT directly (another machine). */
  const sotWrite = async (key: string, payload: unknown, fp: [string, number]): Promise<{ rev: number; hash: string }> => {
    const plain = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
    const row: Row = { rev: (daemon.rows.get(key)?.rev ?? 0) + 1, hash: await hashSection(plain), payload: plain, fingerprint: fp[0], ordinal: fp[1], writer: A }
    daemon.rows.set(key, row)
    return { rev: row.rev, hash: row.hash! }
  }

  it('(d) push period still open: a workspace A adds arrives by a `workspaces` pull — its empty report is still a placeholder; B takes A\'s tabs, writes nothing there', async () => {
    await aPushedUnsorted()
    world('named-by-B', [ws('wb1', ['tb1'])], [tab('tb1')])
    // the period is held open by `tabs.wb1`, whose create keeps failing (network) until released
    let holdOpen = true
    api.putSection.mockImplementation(async (_h, _p, key, body) =>
      holdOpen && key === 'tabs.wb1' ? { kind: 'failed', reason: 'network', status: 0, message: 'dropped' } : daemon.put(key, body),
    )
    const statuses: ExecutorStatus[] = []
    const run = await attach(B, 'push', M, { statuses })
    expect(run.direction.value).toBe('push') // still open
    expect(executor!.status().sections.workspaces).toBe('synced') // … and `workspaces` already synced
    const seen = statuses.length
    const writesBefore = daemon.writes.length

    // A adds w2 with a tab: `workspaces`, then `tabs.w2` — two writes, B hears them in that order
    const w2 = ws('w2', ['tw2'])
    const wsWritten = await sotWrite('workspaces', buildWorkspacesSection([...useWorkspaceStore.getState().workspaces, w2]), ['fp-workspaces', 1])
    executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'workspaces', rev: wsWritten.rev, hash: wsWritten.hash, writerClientId: A })
    const tabsWritten = await sotWrite('tabs.w2', buildTabsSection(w2, { tw2: tab('tw2') }), ['fp-tabs', 1])
    await vi.advanceTimersByTimeAsync(100)
    expect(useWorkspaceStore.getState().workspaces.map((w) => w.id)).toContain('w2') // pulled in: the placeholder is coming
    for (let i = 0; i < 2; i += 1) await vi.advanceTimersByTimeAsync(1_000) // the collector reports the empty `tabs.w2`
    executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'tabs.w2', rev: tabsWritten.rev, hash: tabsWritten.hash, writerClientId: A })
    for (let i = 0; i < 4; i += 1) await vi.advanceTimersByTimeAsync(1_000)

    expect(useWorkspaceStore.getState().workspaces.find((w) => w.id === 'w2')!.tabs).toEqual(['tw2'])
    expect(useTabStore.getState().tabs.tw2).toBeDefined()
    expect(daemon.writes.slice(writesBefore).filter((w) => w.key === 'tabs.w2')).toEqual([])
    expect(daemon.rows.get('tabs.w2')).toMatchObject({ rev: tabsWritten.rev, writer: A })
    expect(lockedConflicts(statuses.slice(seen), 'tabs.w2')).toEqual([])

    holdOpen = false
    executor!.syncNow()
    for (let i = 0; i < 4; i += 1) await vi.advanceTimersByTimeAsync(1_000)
    expect(run.direction.value).toBeNull()
    expect(executor!.status().profile).toBe('synced')
  })

  it('(g) as (d), but the empty `tabs.w2` report lands WHILE the `workspaces` apply is still awaited (stores written, hash not back): still a placeholder', async () => {
    await aPushedUnsorted()
    world('named-by-B', [ws('wb1', ['tb1'])], [tab('tb1')])
    let holdOpen = true
    api.putSection.mockImplementation(async (_h, _p, key, body) =>
      holdOpen && key === 'tabs.wb1' ? { kind: 'failed', reason: 'network', status: 0, message: 'dropped' } : daemon.put(key, body),
    )
    const statuses: ExecutorStatus[] = []
    const reports: string[] = []
    const run = await attach(B, 'push', M, { statuses, reports })
    expect(run.direction.value).toBe('push')
    expect(executor!.status().sections.workspaces).toBe('synced')
    const seen = statuses.length
    const writesBefore = daemon.writes.length

    const w2 = ws('w2', ['tw2'])
    const wsWritten = await sotWrite('workspaces', buildWorkspacesSection([...useWorkspaceStore.getState().workspaces, w2]), ['fp-workspaces', 1])
    const tabsWritten = await sotWrite('tabs.w2', buildTabsSection(w2, { tw2: tab('tw2') }), ['fp-tabs', 1])

    // The apply writes the stores synchronously, then awaits the hash of what it wrote (apply-to-stores `rebuilt`):
    // the FIRST hash of a `workspaces` payload listing w2 is held here until released.
    const hash = vi.mocked(hashSection)
    const original = hash.getMockImplementation()!
    let release: (() => void) | null = null
    const isWorkspacesWithW2 = (p: unknown): boolean => {
      const order = (p as { order?: unknown }).order
      return Array.isArray(order) && order.includes('w2') && !order.includes('tw2')
    }
    hash.mockImplementation(async (payload: unknown) => {
      if (release === null && isWorkspacesWithW2(payload)) await new Promise<void>((r) => (release = r))
      return original(payload)
    })
    try {
      executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'workspaces', rev: wsWritten.rev, hash: wsWritten.hash, writerClientId: A })
      await vi.advanceTimersByTimeAsync(100)
      expect(release).not.toBeNull() // the apply is in its await …
      expect(useWorkspaceStore.getState().workspaces.map((w) => w.id)).toContain('w2') // … with the stores already written
      const reportsBefore = reports.length
      executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'tabs.w2', rev: tabsWritten.rev, hash: tabsWritten.hash, writerClientId: A })
      for (let i = 0; i < 2; i += 1) await vi.advanceTimersByTimeAsync(1_000)
      expect(reports.slice(reportsBefore)).toContain('tabs.w2') // the empty report went in during the await
      release!()
      for (let i = 0; i < 6; i += 1) await vi.advanceTimersByTimeAsync(1_000)
    } finally {
      hash.mockImplementation(original)
    }

    expect(lockedConflicts(statuses.slice(seen), 'tabs.w2')).toEqual([])
    expect(daemon.writes.slice(writesBefore).filter((w) => w.key === 'tabs.w2')).toEqual([])
    expect(daemon.rows.get('tabs.w2')).toMatchObject({ rev: tabsWritten.rev, writer: A })
    expect(useWorkspaceStore.getState().workspaces.find((w) => w.id === 'w2')!.tabs).toEqual(['tw2'])
    expect(useTabStore.getState().tabs.tw2).toBeDefined()

    holdOpen = false
    executor!.syncNow()
    for (let i = 0; i < 4; i += 1) await vi.advanceTimersByTimeAsync(1_000)
    expect(run.direction.value).toBeNull()
    expect(executor!.status().profile).toBe('synced')
  })

  it('(e) PULL attach with the same setup: B takes the SOT\'s tab, and `tabs.unsorted` is NEVER locked on the way', async () => {
    await aPushedUnsorted()
    world('named-by-B', [ws('unsorted', []), ws('wb1', ['tb1'])], [tab('tb1')])
    const statuses: ExecutorStatus[] = []
    const run = await attach(B, 'pull', M, { statuses })
    expect(useWorkspaceStore.getState().workspaces.map((w) => [w.id, w.tabs])).toEqual([['unsorted', ['ta1']]])
    expect(useTabStore.getState().tabs.ta1).toBeDefined()
    expect(statuses.length).toBeGreaterThan(0)
    expect(lockedConflicts(statuses, 'tabs.unsorted')).toEqual([]) // the history, not only the end
    expect(daemon.writes.filter((w) => w.clientId === B)).toEqual([])
    expect(run.settled).toHaveBeenCalledTimes(1)
    expect(executor!.status().profile).toBe('synced')
  })
})

describe('lastSuccessAt after the first reconciliation (P3d-4c F1: R4 — stamped when a host answer leaves the profile synced)', () => {
  it('PULL — B is brand new: the reconciliation ends synced, and lastSuccessAt is set', async () => {
    await clientAHasPushed()
    world(H2, [], [])
    await attach(B, 'pull')
    expect(executor!.status().profile).toBe('synced')
    expect(executor!.status().lastSuccessAt).not.toBeNull()
  })

  it('PULL — B had a workspace of its own (it goes when `workspaces` is pulled): lastSuccessAt is set', async () => {
    await clientAHasPushed()
    world(H2, [ws('wb1', ['tb1'])], [tab('tb1')])
    await attach(B, 'pull')
    expect(executor!.status().profile).toBe('synced')
    expect(executor!.status().lastSuccessAt).not.toBeNull()
  })

  it('PUSH — into an empty profile: lastSuccessAt is set', async () => {
    world('named-by-A', [ws('wa1', ['ta1'])], [tab('ta1')])
    await attach(A, 'push')
    expect(executor!.status().profile).toBe('synced')
    expect(executor!.status().lastSuccessAt).not.toBeNull()
  })

  it('PUSH — over another world (orphans deleted): lastSuccessAt is set', async () => {
    await clientAHasPushed()
    world('named-by-B', [ws('wb1', ['tb1'])], [tab('tb1')])
    await attach(B, 'push')
    expect(executor!.status().profile).toBe('synced')
    expect(executor!.status().lastSuccessAt).not.toBeNull()
  })
})

describe('a NEWER Purdex writes a section (spec §4.4: an old client must not write anything once any shape has moved)', () => {
  /** What curl did on the real machines: a legal CAS write with another fingerprint, ordinal 99 and a store this build does not know. */
  function newerWriterWritesSettings(): { rev: number; hash: string } {
    const cur = daemon.rows.get('settings')!
    const row: Row = {
      rev: cur.rev + 1,
      hash: 'e'.repeat(64),
      payload: { ...(cur.payload as Record<string, unknown>), 'purdex-from-the-future': { x: 1 } },
      fingerprint: 'fp-settings-of-a-newer-purdex',
      ordinal: 99,
      writer: 'c_cccccccccccc',
    }
    daemon.rows.set('settings', row)
    return { rev: row.rev, hash: row.hash! }
  }

  function renameFirstWorkspace(name: string): void {
    const { workspaces } = useWorkspaceStore.getState()
    useWorkspaceStore.setState({ workspaces: workspaces.map((w, i) => (i === 0 ? { ...w, name } : w)) })
  }

  it('the attached client locks the WHOLE profile on the pull, and its next edit of ANOTHER section never reaches the daemon; a client attaching later locks on the index', async () => {
    world('named-by-A', [ws('wa1', ['ta1'])], [tab('ta1')])
    await attach(A, 'push')
    expect(executor!.status().profile).toBe('synced')
    const writesBefore = daemon.writes.length
    const revsBefore = daemon.revs()

    const written = newerWriterWritesSettings()
    executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'settings', rev: written.rev, hash: written.hash, writerClientId: 'c_cccccccccccc' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(executor!.status()).toMatchObject({ profile: 'locked:schema', schemaLock: { section: 'settings', verdict: 'sot-is-newer' } })
    expect(executor!.status().sections.settings).toBe('synced') // not locked:invalid — the PROFILE is what is locked

    renameFirstWorkspace('renamed-under-the-lock') // on the real machines this went out: workspaces rev 9 → 10
    await vi.advanceTimersByTimeAsync(60_000)
    expect(daemon.writes.slice(writesBefore)).toEqual([])
    expect(daemon.revs()).toEqual({ ...revsBefore, settings: written.rev })

    // a reconnect re-reads the index: the same shape is listed there, the lock stays, still nothing goes out
    executor!.onReconnected()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(executor!.status().profile).toBe('locked:schema')
    expect(daemon.writes.slice(writesBefore)).toEqual([])
    leave()

    // the second old client: it meets the newer shape on its first index
    world(H2, [ws('wb1', ['tb1'])], [tab('tb1')])
    await attach(B, 'push')
    renameFirstWorkspace('b-renamed')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(executor!.status().profile).toBe('locked:schema')
    expect(daemon.writes.filter((w) => w.clientId === B)).toEqual([])
    expect(daemon.revs()).toEqual({ ...revsBefore, settings: written.rev })
  })
})

describe('another client removes a workspace, and the tabs deletion gets here before the workspaces change', () => {
  it('the workspace keeps its tabs until `workspaces` says it is gone; this client writes NOTHING; no orphan, no leftover section, no problem', async () => {
    await clientAHasPushed()
    world(H2, [], [])
    await attach(B, 'pull')
    expect(useWorkspaceStore.getState().workspaces.map((w) => w.id)).toEqual(['wa1', 'wa2'])
    problems.length = 0
    const writesBefore = daemon.writes.length

    // A removes wa2: PUT workspaces (without it) + DELETE tabs.wa2
    const remaining = useWorkspaceStore.getState().workspaces.filter((w) => w.id !== 'wa2')
    const payload = JSON.parse(JSON.stringify(buildWorkspacesSection(remaining))) as Record<string, unknown>
    const wsRow = daemon.rows.get('workspaces')!
    daemon.rows.set('workspaces', { ...wsRow, rev: wsRow.rev + 1, hash: await hashSection(payload), payload, writer: A })
    const tabsRow = daemon.rows.get('tabs.wa2')!
    daemon.rows.set('tabs.wa2', { ...tabsRow, rev: tabsRow.rev + 1, hash: null, payload: null, writer: A })

    // only the DELETE's event arrives (the other one is late — or lost)
    executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'tabs.wa2', rev: tabsRow.rev + 1, hash: null, writerClientId: A })
    // wa2 must never be seen EMPTIED: it keeps its tab until it goes as a whole
    const emptied: string[][] = []
    const unsubscribe = useWorkspaceStore.subscribe((next) => {
      const wa2 = next.workspaces.find((w) => w.id === 'wa2')
      if (wa2 !== undefined && wa2.tabs.length === 0) emptied.push(wa2.tabs)
    })
    for (let i = 0; i < 10; i += 1) await vi.advanceTimersByTimeAsync(1_000)
    unsubscribe()
    expect(emptied).toEqual([])
    expect(useWorkspaceStore.getState().workspaces.map((w) => w.id)).toEqual(['wa1'])
    expect(Object.keys(useTabStore.getState().tabs)).toEqual(['ta1'])
    expect(executor!.status()).toMatchObject({ profile: 'synced' })
    expect(Object.keys(executor!.status().sections).sort()).toEqual(['settings', 'tabs.wa1', 'workspaces'])
    expect(daemon.writes.slice(writesBefore)).toEqual([]) // no orphan re-created, no second delete
    expect(daemon.live()).toEqual(['settings', 'tabs.wa1', 'workspaces'])
    expect(problems).toEqual([])
  })
})

describe('workspace-scoped settings wait for `workspaces` (the builder and the applier both go by the master workspace set)', () => {
  const WSS = 'purdex-workspace-settings'
  const ENTRY = { files: { root: '/set-on-A' } }

  beforeEach(() => useWorkspaceSettingsStore.setState({ workspaces: {} }))
  afterEach(() => useWorkspaceSettingsStore.setState({ workspaces: {} }))

  const scopedOnSot = (): unknown => (daemon.rows.get('settings')!.payload as Record<string, Record<string, unknown>>)[WSS].workspaces

  async function write(key: string, payload: unknown): Promise<{ rev: number; hash: string }> {
    const cur = daemon.rows.get(key)
    const plain = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>
    const shape: Record<string, [string, number]> = { settings: ['fp-settings', 3], workspaces: ['fp-workspaces', 1], tabs: ['fp-tabs', 1] }
    const [fingerprint, ordinal] = shape[key.startsWith('tabs.') ? 'tabs' : key]
    const row: Row = { rev: (cur?.rev ?? 0) + 1, hash: await hashSection(plain), payload: plain, fingerprint, ordinal, writer: A }
    daemon.rows.set(key, row)
    return { rev: row.rev, hash: row.hash! }
  }

  /** On another machine: A creates `wa2` and gives it a scoped setting — `workspaces`, `tabs.wa2`, then `settings`. */
  async function clientACreatesWa2WithASetting(): Promise<Record<'workspaces' | 'settings', { rev: number; hash: string }>> {
    const workspaces = await write('workspaces', buildWorkspacesSection([...useWorkspaceStore.getState().workspaces, ws('wa2', [])]))
    await write('tabs.wa2', { order: [], tabs: {} })
    const settings = daemon.rows.get('settings')!.payload as Record<string, Record<string, unknown>>
    return { workspaces, settings: await write('settings', { ...settings, [WSS]: { workspaces: { ...(settings[WSS].workspaces as object), wa2: ENTRY } } }) }
  }

  async function expectNothingLost(writesBefore: number): Promise<void> {
    for (let i = 0; i < 10; i += 1) await vi.advanceTimersByTimeAsync(1_000)
    expect(useWorkspaceStore.getState().workspaces.map((w) => w.id)).toEqual(['wb1', 'wa2'])
    expect(useWorkspaceSettingsStore.getState().workspaces).toEqual({ wa2: ENTRY })
    expect(scopedOnSot()).toEqual({ wa2: ENTRY }) // NOT pushed back without it: that would delete A's setting for everyone
    expect(daemon.writes.slice(writesBefore)).toEqual([])
    expect(executor!.status().profile).toBe('synced')
    // `tabs.wa2` is listed before its workspace is here: said once, as in the PULL test above
    expect(problems.filter((p) => p.kind !== 'sections-unrendered')).toEqual([])
  }

  it('DATA LOSS, reproduced: both moved while this client was away — `settings` is not pulled before `workspaces`', async () => {
    world(H2, [ws('wb1', [])], [])
    await attach(B, 'push')
    const writesBefore = daemon.writes.length
    await clientACreatesWa2WithASetting()
    executor!.onReconnected() // the index shows `settings` AND `workspaces` moved; `settings` comes first in it
    await expectNothingLost(writesBefore)
  })

  it('the two events arrive in SOT order but the `settings` read is the faster one: it is still applied second', async () => {
    world(H2, [ws('wb1', [])], [])
    await attach(B, 'push')
    const writesBefore = daemon.writes.length
    const written = await clientACreatesWa2WithASetting()
    api.getSection.mockImplementation(async (_h, _p, key) => {
      if (key === 'workspaces') await new Promise((r) => setTimeout(r, 300))
      return daemon.get(key)
    })
    executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'workspaces', rev: written.workspaces.rev, hash: written.workspaces.hash, writerClientId: A })
    executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'settings', rev: written.settings.rev, hash: written.settings.hash, writerClientId: A })
    await expectNothingLost(writesBefore)
  })

  it('a `settings` read already on the wire when `workspaces` moves is judged again when it lands: not applied, asked again afterwards', async () => {
    world(H2, [ws('wb1', [])], [])
    await attach(B, 'push')
    const writesBefore = daemon.writes.length
    api.getSection.mockImplementation(async (_h, _p, key) => {
      await new Promise((r) => setTimeout(r, key === 'settings' ? 300 : 600))
      return daemon.get(key) // the daemon serves what it holds WHEN it answers
    })
    // an unrelated `settings` write starts a read …
    const cur = daemon.rows.get('settings')!
    const first = await write('settings', { ...(cur.payload as object), 'purdex-layout': { tabPosition: 'left' } })
    executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'settings', rev: first.rev, hash: first.hash, writerClientId: A })
    await vi.advanceTimersByTimeAsync(100)
    // … and while it is out, A creates wa2 with its setting: the read will come back carrying an entry for a workspace not here yet
    const written = await clientACreatesWa2WithASetting()
    executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'workspaces', rev: written.workspaces.rev, hash: written.workspaces.hash, writerClientId: A })
    executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'settings', rev: written.settings.rev, hash: written.settings.hash, writerClientId: A })
    await expectNothingLost(writesBefore)
  })

  it('PUSH side: a scoped setting of a workspace created here does not reach the SOT before the `workspaces` that lists it', async () => {
    world(H2, [ws('wb1', [])], [])
    await attach(B, 'push')
    const writesBefore = daemon.writes.length
    let failed = false
    api.putSection.mockImplementation(async (_h, _p, key, body) => {
      if (key === 'workspaces' && !failed) {
        failed = true
        return { kind: 'failed', reason: 'network', status: 0, message: 'dropped' }
      }
      return daemon.put(key, body)
    })
    useWorkspaceStore.setState({ workspaces: [...useWorkspaceStore.getState().workspaces, ws('wb2', [])] })
    useWorkspaceSettingsStore.getState().set('wb2', 'files', { root: '/set-on-B' })
    for (let i = 0; i < 10; i += 1) await vi.advanceTimersByTimeAsync(1_000)
    const order = daemon.writes.slice(writesBefore).filter((w) => w.outcome === 'applied').map((w) => w.key)
    expect(order.indexOf('workspaces')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('workspaces')).toBeLessThan(order.indexOf('settings'))
    expect(scopedOnSot()).toEqual({ wb2: { files: { root: '/set-on-B' } } })
    expect(executor!.status().profile).toBe('synced')
  })
})

/* ─── P3e: settings ordinal 3 → 4 (newtab `profiles` → `presets`) — coexistence, no ping-pong ─── */

const NEWTAB = 'purdex-newtab-layout'
type Layout = Record<'3col' | '2col' | '1col', { enabled: boolean; columns: string[][] }>
const LAYOUT_A: Layout = { '3col': { enabled: true, columns: [['x'], ['y'], []] }, '2col': { enabled: true, columns: [['y'], ['x']] }, '1col': { enabled: true, columns: [['x', 'y']] } }
const LAYOUT_C: Layout = { '3col': { enabled: false, columns: [[], [], ['z']] }, '2col': { enabled: true, columns: [['z'], []] }, '1col': { enabled: true, columns: [['z']] } }
const LAYOUT_B: Layout = { '3col': { enabled: true, columns: [['b'], [], []] }, '2col': { enabled: false, columns: [['b'], []] }, '1col': { enabled: true, columns: [['b']] } }

/** The two REAL settings shapes: this build's, and the ordinal-3 one (the same list with `presets` swapped back to `profiles`). */
async function realSettingsShapes(): Promise<{ current: [string, number]; legacy: [string, number] }> {
  const legacyList = PROJECTIONS.settings.map((p) => (p === `${NEWTAB}.presets` ? `${NEWTAB}.profiles` : p))
  expect(legacyList).not.toEqual(PROJECTIONS.settings)
  expect(SECTION_SCHEMA_ORDINAL.settings).toBe(15) // 5: host-sync-identity (wire host ids) — the same paths as 4; 6: host looks (host ownership H2c); 7: shown hosts (H2d); 8: hosts retired (H3a-2); 9: worker pane theme; 10: quick-reply prefs (QR-2b); 11: fleet cell indicator (#3033); 12: task groups (TG-1a-1); 13: pool hosts (MON-2a); 14: fleet cell indicator removed (MON-12c); 15: link hover preview (PR1b)
  return { current: [await sectionFingerprint('settings'), SECTION_SCHEMA_ORDINAL.settings], legacy: [await fingerprintOf(legacyList), 3] }
}

/** The placeholder shape table with the given kinds replaced — e.g. a REAL settings or hosts pair. */
function shapeWith(over: Partial<NonNullable<typeof h.shape>>): NonNullable<typeof h.shape> {
  return { hosts: ['fp-hosts', 1], settings: ['fp-settings', 3], workspaces: ['fp-workspaces', 1], tabs: ['fp-tabs', 1], ...over }
}

function shapeWithSettings(settings: [string, number]): NonNullable<typeof h.shape> {
  return shapeWith({ settings })
}

const settingsPuts = (from: number, clientId?: string) =>
  daemon.writes.slice(from).filter((w) => w.op === 'put' && w.key === 'settings' && (clientId === undefined || w.clientId === clientId))

const settingsProblems = () => problems.filter((p) => p.section === 'settings')

function resetNewTab(): void {
  useNewTabLayoutStore.setState(useNewTabLayoutStore.getInitialState(), true)
}

describe('P3e NEW side: this build (settings ordinal 4) meets settings an ordinal-3 client wrote (newtab `profiles`)', () => {
  let shapes: Awaited<ReturnType<typeof realSettingsShapes>>

  let putCallsAtStart = 0

  beforeEach(async () => {
    shapes = await realSettingsShapes()
    resetNewTab()
    putCallsAtStart = api.putSection.mock.calls.length
  })
  afterEach(() => {
    // Whatever path got it there, a settings PUT at this build's ordinal is in this build's shape:
    // an ordinal-4 row whose payload still says `profiles` would be a fingerprint/payload mismatch on the SOT.
    const bodies = api.putSection.mock.calls.slice(putCallsAtStart).filter((c) => c[2] === 'settings').map((c) => c[3] as { payload: Record<string, unknown>; ordinal: number })
    for (const b of bodies.filter((x) => x.ordinal === shapes.current[1])) {
      expect(Object.hasOwn((b.payload[NEWTAB] ?? {}) as object, 'profiles')).toBe(false)
    }
    resetNewTab()
  })

  /** What an ordinal-3 client writes: the same stores, the newtab layout under `profiles`, its fingerprint and ordinal 3. */
  async function oldClientWritesSettings(layout: Layout, writer = 'c_cccccccccccc'): Promise<{ rev: number; hash: string }> {
    const cur = daemon.rows.get('settings')!
    const payload = JSON.parse(JSON.stringify({ ...(cur.payload as Record<string, unknown>), [NEWTAB]: { profiles: layout } })) as Record<string, unknown>
    const row: Row = { rev: cur.rev + 1, hash: await hashSection(payload), payload, fingerprint: shapes.legacy[0], ordinal: shapes.legacy[1], writer }
    daemon.rows.set('settings', row)
    return { rev: row.rev, hash: row.hash! }
  }

  /** The settings row the SOT ends with: ordinal 4, this build's fingerprint, the layout under `presets`. */
  function expectSotUpgraded(layout: Layout, writer: string): void {
    const row = daemon.rows.get('settings')!
    expect(row).toMatchObject({ fingerprint: shapes.current[0], ordinal: shapes.current[1], writer })
    expect((row.payload as Record<string, unknown>)[NEWTAB]).toEqual({ presets: layout })
  }

  /** Over the next 60 s of fake time nothing more is written for settings and the profile is synced. */
  async function expectQuiet(): Promise<void> {
    const before = daemon.writes.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(settingsPuts(before)).toEqual([])
    expect(daemon.writes.slice(before)).toEqual([])
    expect(executor!.status().profile).toBe('synced')
    expect(executor!.status().sections.settings).toBe('synced')
  }

  it('ATTACH (pull): the old row lands under presets, ONE settings PUT upgrades the SOT to ordinal 4, then silence', async () => {
    // A — an old client — has pushed its world; its settings row is ordinal 3 with `profiles`
    h.shape = shapeWithSettings(shapes.legacy)
    world('named-by-A', [ws('wa1', ['ta1'])], [tab('ta1')])
    await attach(A, 'push')
    leave()
    await oldClientWritesSettings(LAYOUT_A, A)
    problems.length = 0
    resetNewTab()
    const writesBefore = daemon.writes.length

    h.shape = shapeWithSettings(shapes.current)
    world(H2, [], [])
    await attach(B, 'pull')

    expect(useNewTabLayoutStore.getState().presets).toEqual(LAYOUT_A)
    expect(settingsProblems().map((p) => p.kind)).toEqual(['pull-hash-mismatch'])
    expect(settingsPuts(writesBefore, B).map((w) => w.outcome)).toEqual(['applied'])
    expect(daemon.writes.slice(writesBefore).filter((w) => w.key !== 'settings')).toEqual([])
    expectSotUpgraded(LAYOUT_A, B)
    await expectQuiet()
    expect(useNewTabLayoutStore.getState().presets).toEqual(LAYOUT_A)
  })

  it('REMOTE EVENT while clean: pulled like any other (i-am-newer), ONE PUT, then silence', async () => {
    h.shape = shapeWithSettings(shapes.current)
    world('named-by-B', [ws('wb1', ['tb1'])], [tab('tb1')])
    await attach(B, 'push')
    expect(executor!.status().profile).toBe('synced')
    problems.length = 0
    const writesBefore = daemon.writes.length

    const written = await oldClientWritesSettings(LAYOUT_C)
    executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'settings', rev: written.rev, hash: written.hash, writerClientId: 'c_cccccccccccc' })
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(1_000)

    expect(useNewTabLayoutStore.getState().presets).toEqual(LAYOUT_C)
    expect(executor!.status().profile).toBe('synced') // not locked:schema, not locked:invalid
    expect(settingsProblems().map((p) => p.kind)).toEqual(['pull-hash-mismatch'])
    expect(settingsPuts(writesBefore).map((w) => w.outcome)).toEqual(['applied'])
    expectSotUpgraded(LAYOUT_C, B)
    await expectQuiet()
  })

  it('CONFLICT answered keep-sot, the SOT side ordinal 3: the SOT layout lands under presets — never undefined, never the defaults', async () => {
    h.shape = shapeWithSettings(shapes.current)
    world('named-by-B', [ws('wb1', ['tb1'])], [tab('tb1')])
    await attach(B, 'push')
    problems.length = 0

    // the SOT moves (an old client) before B's own edit goes out
    await oldClientWritesSettings(LAYOUT_C)
    useNewTabLayoutStore.setState({ presets: LAYOUT_B })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(executor!.status().sections.settings).toBe('locked:conflict')

    const writesBefore = daemon.writes.length
    const seen: unknown[] = []
    const unsubscribe = useNewTabLayoutStore.subscribe((s) => seen.push(s.presets))
    executor!.resolve('settings', 'sot')
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(1_000)
    unsubscribe()

    expect(useNewTabLayoutStore.getState().presets).toEqual(LAYOUT_C)
    const defaults = useNewTabLayoutStore.getInitialState().presets
    expect(seen.filter((p) => p === undefined || JSON.stringify(p) === JSON.stringify(defaults))).toEqual([])
    expect(settingsProblems().filter((p) => p.kind === 'pull-invalid')).toEqual([])
    expect(settingsPuts(writesBefore).map((w) => w.outcome)).toEqual(['applied'])
    expectSotUpgraded(LAYOUT_C, B)
    await expectQuiet()
  })

  it('RESTART with a persisted conflict whose LOCAL side is an old build\'s payload (profiles), answered keep-local: the LIVE stores go out (ONE canonical PUT), the stashed `profiles` snapshot never does', async () => {
    h.shape = shapeWithSettings(shapes.current)
    world('named-by-B', [ws('wb1', ['tb1'])], [tab('tb1')])
    await attach(B, 'push')
    const base = daemon.rows.get('settings')!
    // what the old build (before the upgrade, same storage) had stashed: its sent snapshot, `profiles` inside
    const localPayload = JSON.parse(JSON.stringify({ ...(base.payload as Record<string, unknown>), [NEWTAB]: { profiles: LAYOUT_B } })) as Record<string, unknown>
    const localHash = await hashSection(localPayload)
    const sot = await oldClientWritesSettings(LAYOUT_C)
    // the old build goes away (a restart into this build): executor and collector stop, storage stays
    collector?.stop()
    executor?.dispose()
    collector = null
    executor = null
    expect(
      saveConflict(PROFILE, 'settings', { base: { rev: base.rev, hash: base.hash }, currentHash: localHash, conflict: { localHash, sot: { rev: sot.rev, hash: sot.hash } } }, { [localHash]: localPayload }),
    ).toBe('ok')
    // the stores come back in this build's shape (the store's own migration), the layout under presets
    useNewTabLayoutStore.setState({ presets: LAYOUT_B })
    problems.length = 0
    const writesBefore = daemon.writes.length
    const putCallsBefore = api.putSection.mock.calls.length

    // this build starts over the same storage — no attach direction, the conflict is restored
    h.clientId = B
    executor = createExecutor({
      hostId: M, profileId: PROFILE, isLeader: () => true, isReachable: () => true, autoSync: () => true,
      onProblem: (p) => problems.push(p), buildNow: (key) => buildSectionPayload(key as ProfileSectionKey), initialDirection: () => null, onInitialSettled: () => undefined,
    })
    const ex = executor
    collector = startCollector({ onSection: (r) => ex.onSection(r) })
    await collector.primeAll()
    executor.onReconnected()
    for (let i = 0; i < 3; i += 1) await vi.advanceTimersByTimeAsync(1_000)
    expect(executor.status().sections.settings).toBe('locked:conflict')

    executor.resolve('settings', 'local')
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(1_000)

    expect(useNewTabLayoutStore.getState().presets).toEqual(LAYOUT_B)
    expect(settingsProblems()).toEqual([]) // no restore-invalid, no apply-threw
    // Keep-local pushes what the stores hold NOW (spec 2026-09-28 D2), not the persisted sent snapshot: the old
    // build's `profiles` never goes out under this build's ordinal 4 / fingerprint. ONE PUT, canonical shape.
    const puts = api.putSection.mock.calls.slice(putCallsBefore).filter((c) => c[2] === 'settings').map((c) => c[3] as { payload: Record<string, unknown>; ordinal: number; hash: string })
    expect(puts.map((b) => [b.payload[NEWTAB], b.ordinal])).toEqual([[{ presets: LAYOUT_B }, shapes.current[1]]])
    expect(Object.hasOwn(puts[0].payload[NEWTAB] as object, 'profiles')).toBe(false)
    expect(puts[0].hash).not.toBe(localHash)
    expect(puts[0].hash).toBe(await hashSection(puts[0].payload))
    expect(settingsPuts(writesBefore).map((w) => w.outcome)).toEqual(['applied'])
    expectSotUpgraded(LAYOUT_B, B)
    await expectQuiet()
    expect(useNewTabLayoutStore.getState().presets).toEqual(LAYOUT_B)
  })
})

describe('P3e OLD side: an ordinal-3 client (the real old pair) meets the settings row this build writes (ordinal 4)', () => {
  let shapes: Awaited<ReturnType<typeof realSettingsShapes>>

  let putCallsAtStart = 0

  beforeEach(async () => {
    shapes = await realSettingsShapes()
    resetNewTab()
    putCallsAtStart = api.putSection.mock.calls.length
  })
  afterEach(() => {
    // Whatever path got it there, a settings PUT at this build's ordinal is in this build's shape:
    // an ordinal-4 row whose payload still says `profiles` would be a fingerprint/payload mismatch on the SOT.
    const bodies = api.putSection.mock.calls.slice(putCallsAtStart).filter((c) => c[2] === 'settings').map((c) => c[3] as { payload: Record<string, unknown>; ordinal: number })
    for (const b of bodies.filter((x) => x.ordinal === shapes.current[1])) {
      expect(Object.hasOwn((b.payload[NEWTAB] ?? {}) as object, 'profiles')).toBe(false)
    }
    resetNewTab()
  })

  function renameFirstWorkspace(name: string): void {
    const { workspaces } = useWorkspaceStore.getState()
    useWorkspaceStore.setState({ workspaces: workspaces.map((w, i) => (i === 0 ? { ...w, name } : w)) })
  }

  it('locks the whole profile (locked:schema, sot-is-newer) and writes NOTHING — after the event, after onReconnected, after an edit of another section', async () => {
    h.shape = shapeWithSettings(shapes.legacy) // the old client
    world('named-by-A', [ws('wa1', ['ta1'])], [tab('ta1')])
    await attach(A, 'push')
    expect(executor!.status().profile).toBe('synced')
    const writesBefore = daemon.writes.length

    // this build (another machine) writes settings: its real pair, the layout under presets
    const cur = daemon.rows.get('settings')!
    const payload = JSON.parse(JSON.stringify({ ...(cur.payload as Record<string, unknown>), [NEWTAB]: { presets: LAYOUT_B } })) as Record<string, unknown>
    const row: Row = { rev: cur.rev + 1, hash: await hashSection(payload), payload, fingerprint: shapes.current[0], ordinal: shapes.current[1], writer: B }
    daemon.rows.set('settings', row)
    const revsAfterNewWrite = daemon.revs()

    executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'settings', rev: row.rev, hash: row.hash!, writerClientId: B })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(executor!.status()).toMatchObject({
      profile: 'locked:schema',
      schemaLock: { section: 'settings', verdict: 'sot-is-newer', mine: { fingerprint: shapes.legacy[0], ordinal: 3 }, sot: { fingerprint: shapes.current[0], ordinal: shapes.current[1] } },
    })
    expect(daemon.writes.slice(writesBefore)).toEqual([])

    executor!.onReconnected()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(executor!.status().profile).toBe('locked:schema')
    expect(daemon.writes.slice(writesBefore)).toEqual([])

    renameFirstWorkspace('renamed-under-the-lock')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(executor!.status().profile).toBe('locked:schema')
    expect(daemon.writes.slice(writesBefore)).toEqual([])
    expect(daemon.revs()).toEqual(revsAfterNewWrite)
    expect(daemon.rows.get('settings')).toEqual(row) // the ordinal-4 row is left exactly as written
  })
})

/* ─── host-daemon-id D6 (hosts ordinal 1 → 2) and its NEW / OLD sides: gone with host ownership H3a-2. They drove the
   `hosts` section through the executor (pull, upcast, canonical PUT, the old client's lock on a new `hosts` row); the
   sync loop never reads or writes `hosts` any more (hosts-retired.integration.test.ts pins that). ─── */

/* ─── host-sync-identity PR 2: two clients, one daemon, INDEPENDENT local ids — through the real executor ─── */

describe('host-sync-identity: B added the SAME daemon under its own id (the case that shipped broken)', () => {
  const DAEMON = 'mini-lab:278cbm'
  const mlab = (id: string): HostConfig => ({ ...host(id), ip: '100.64.0.2', daemonId: DAEMON })
  const paneOn = (hostId: string): PaneLayout => ({ type: 'leaf', pane: { id: 'p1', content: { kind: 'tmux-session', hostId, sessionCode: 'c1', mode: 'terminal', cachedName: 'one', tmuxInstance: 'inst' } } })

  // host ownership H3a-2: `hosts` no longer travels, so B learns no alias and loses no host. What still must hold is
  // the reference half: A's tabs name the daemon by its wire id, and B resolves it to ITS OWN id through its daemonId.
  it('PULL: B keeps its id and its own hosts, the pane resolves to B\'s id, nothing is locked or branded host-removed; B writes NOTHING — and A, back, writes nothing', async () => {
    h.shape = null
    useHostStore.setState({ hosts: { aaaaaa: mlab('aaaaaa') }, hostOrder: ['aaaaaa'], activeHostId: 'aaaaaa', runtime: {} })
    useTabStore.setState({ tabs: { ta1: { ...tab('ta1'), layout: paneOn('aaaaaa') } }, tabOrder: ['ta1'], activeTabId: null, visitHistory: [] })
    useWorkspaceStore.setState({ workspaces: [ws('wa1', ['ta1'])], activeWorkspaceId: 'wa1' })
    useRebuildStore.setState({ operations: {}, lockedBy: null, lockGrant: null })
    await attach(A, 'push', 'aaaaaa')
    expect(daemon.live()).toEqual(['settings', 'tabs.wa1', 'workspaces'])
    expect(JSON.stringify(daemon.rows.get('tabs.wa1')!.payload)).toContain(syncIdOfSync(DAEMON))
    leave()
    problems.length = 0
    const writesBefore = daemon.writes.length

    useHostStore.setState({ hosts: { bbbbbb: mlab('bbbbbb'), onlyb1: { ...host('onlyb1'), ip: '10.9.9.9', order: 1 } }, hostOrder: ['bbbbbb', 'onlyb1'], activeHostId: 'bbbbbb', runtime: {} })
    useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null, visitHistory: [] })
    useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null })
    await attach(B, 'pull', 'bbbbbb')
    await vi.advanceTimersByTimeAsync(60_000)

    expect(executor!.status().profile).toBe('synced')
    expect(Object.values(executor!.status().sections).filter((st) => st !== 'synced')).toEqual([])
    expect(Object.keys(useHostStore.getState().hosts)).toEqual(['bbbbbb', 'onlyb1']) // B's host list is B's
    const content = (useTabStore.getState().tabs.ta1.layout as Extract<PaneLayout, { type: 'leaf' }>).pane.content
    expect(content).toMatchObject({ hostId: 'bbbbbb' })
    expect(content).not.toHaveProperty('terminated')
    // every section B builds hashes as A's did: nothing to write back
    expect(daemon.writes.slice(writesBefore)).toEqual([])
    expect(problems.filter((p) => p.kind !== 'sections-unrendered')).toEqual([])

    // A reattaches (pull) with its own world: nothing to write either
    leave()
    useHostStore.setState({ hosts: { aaaaaa: mlab('aaaaaa') }, hostOrder: ['aaaaaa'], activeHostId: 'aaaaaa', runtime: {} })
    useTabStore.setState({ tabs: { ta1: { ...tab('ta1'), layout: paneOn('aaaaaa') } }, tabOrder: ['ta1'], activeTabId: null, visitHistory: [] })
    useWorkspaceStore.setState({ workspaces: [ws('wa1', ['ta1'])], activeWorkspaceId: 'wa1' })
    const beforeA = daemon.writes.length
    await attach(A, 'pull', 'aaaaaa')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(daemon.writes.slice(beforeA)).toEqual([])
    expect(executor!.status().profile).toBe('synced')
  })
})

/* ─── host-sync-identity: the wire marker in the fingerprint — tabs and settings lock an old client ON THEIR OWN ─── */

/** Give the local host `id` a claimed daemon identity, as `observeDaemonId` would have. */
function claim(id: string, daemonId: string): void {
  const { hosts } = useHostStore.getState()
  useHostStore.setState({ hosts: { ...hosts, [id]: { ...hosts[id], daemonId } } })
}

describe('host-sync-identity: an alpha.434 client (ordinal-2-era shapes) meets ONE section this build writes', () => {
  /** The real shape tables: alpha.434's (no marker, no `aliases`) and this build's. */
  async function tables(): Promise<{ old: NonNullable<typeof h.shape>; mine: NonNullable<typeof h.shape> }> {
    const fp = (paths: readonly string[]) => fingerprintOf(paths)
    const old = {
      hosts: [await fp(PROJECTIONS.hosts.filter((p) => p !== 'hosts.*.aliases')), 2],
      settings: [await fp(PROJECTIONS.settings), 4],
      workspaces: [await fp(PROJECTIONS.workspaces), 1],
      tabs: [await fp(PROJECTIONS.tabs), 1],
    } as NonNullable<typeof h.shape>
    const mine = {
      hosts: [await sectionFingerprint('hosts'), SECTION_SCHEMA_ORDINAL.hosts],
      settings: [await sectionFingerprint('settings'), SECTION_SCHEMA_ORDINAL.settings],
      workspaces: [await sectionFingerprint('workspaces'), SECTION_SCHEMA_ORDINAL.workspaces],
      tabs: [await sectionFingerprint('tabs'), SECTION_SCHEMA_ORDINAL.tabs],
    } as NonNullable<typeof h.shape>
    return { old, mine }
  }

  it.each(['tabs.wa1', 'settings'] as const)('a new %s row alone (hosts untouched) → the old client locks the whole profile (sot-is-newer), applies and writes NOTHING', async (section) => {
    const { old, mine } = await tables()
    h.shape = old
    world('named-by-A', [ws('wa1', ['ta1'])], [tab('ta1')])
    await attach(A, 'push')
    expect(executor!.status().profile).toBe('synced')
    const writesBefore = daemon.writes.length
    const tabsBefore = useTabStore.getState().tabs

    const cur = daemon.rows.get(section)!
    const kind = section === 'settings' ? 'settings' : 'tabs'
    // this build rewrote it: wire ids inside (here: the master's sync id on the pane)
    const payload = JSON.parse(JSON.stringify(cur.payload).split(`"${M}"`).join(`"${syncIdOfSync('mini:new')}"`)) as Record<string, unknown>
    const row: Row = { rev: cur.rev + 1, hash: await hashSection(payload), payload, fingerprint: mine[kind][0], ordinal: mine[kind][1], writer: B }
    daemon.rows.set(section, row)
    executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section, rev: row.rev, hash: row.hash!, writerClientId: B })
    await vi.advanceTimersByTimeAsync(60_000)

    expect(executor!.status()).toMatchObject({ profile: 'locked:schema', schemaLock: { section, verdict: 'sot-is-newer' } })
    expect(daemon.writes.slice(writesBefore)).toEqual([])
    expect(useTabStore.getState().tabs).toBe(tabsBefore) // no wire id was applied, nothing branded host-removed
    expect(daemon.rows.get(section)).toEqual(row)
  })

  it('the NEW side meets the old client\'s tabs row (i-am-newer): pulled, rewritten canonical ONCE, then silence', async () => {
    const { old, mine } = await tables()
    h.shape = mine
    world('named-by-B', [ws('wa1', ['ta1'])], [tab('ta1')])
    claim(M, 'mini:b')
    await attach(B, 'push')
    expect(executor!.status().profile).toBe('synced')
    problems.length = 0

    // the old client (shared, pre-fix ids) pins its tab: local ids on the pane, its own shape
    const cur = daemon.rows.get('tabs.wa1')!
    const legacy = JSON.parse(JSON.stringify(cur.payload).split(`"${syncIdOfSync('mini:b')}"`).join(`"${M}"`)) as { tabs: Record<string, { pinned: boolean }> }
    legacy.tabs.ta1.pinned = true
    const payload = legacy as unknown as Record<string, unknown>
    const row: Row = { rev: cur.rev + 1, hash: await hashSection(payload), payload, fingerprint: old.tabs[0], ordinal: old.tabs[1], writer: 'c_cccccccccccc' }
    daemon.rows.set('tabs.wa1', row)
    const writesBefore = daemon.writes.length
    executor!.onRemoteEvent({ hostId: M, profileId: PROFILE, section: 'tabs.wa1', rev: row.rev, hash: row.hash!, writerClientId: 'c_cccccccccccc' })
    await vi.advanceTimersByTimeAsync(60_000)

    expect(useTabStore.getState().tabs.ta1.pinned).toBe(true)
    expect((useTabStore.getState().tabs.ta1.layout as Extract<PaneLayout, { type: 'leaf' }>).pane.content).not.toHaveProperty('terminated')
    expect(daemon.writes.slice(writesBefore).map((w) => [w.key, w.outcome])).toEqual([['tabs.wa1', 'applied']])
    expect(daemon.rows.get('tabs.wa1')).toMatchObject({ fingerprint: mine.tabs[0], ordinal: mine.tabs[1], writer: B })
    expect(JSON.stringify(daemon.rows.get('tabs.wa1')!.payload)).toContain(syncIdOfSync('mini:b'))
    expect(executor!.status().profile).toBe('synced')
    const quiet = daemon.writes.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(daemon.writes.length).toBe(quiet)
  })
})

/* ─── host ownership H2d-1: concurrent shown-host toggles meet the existing per-section conflict (plan §0.6) ─── */

// codex plan review task-mufjfxo4-h4e2rf item 3: `settings` is replaced whole, but it syncs under per-section
// compare-and-swap. Two devices toggling different hosts from the same base → the second push gets the 409 and the
// section locks (`locked:conflict`); a human picks a side. No silent merge, no silent loss.
describe('host ownership H2d-1: two devices toggle different hosts from the same settings base', () => {
  afterEach(() => useShownHostsStore.setState({ ids: [] }))

  it('A hides a while B showed b → A\'s push is a conflict; each side keeps its own list; keep-sot lands B\'s', async () => {
    world('named', [ws('w1', ['t1'])], [tab('t1')])
    useShownHostsStore.setState({ ids: ['d1_a'] })
    await attach(A, 'push')
    expect(executor!.status().sections.settings).toBe('synced')
    const base = daemon.rows.get('settings')!
    expect(base.payload!['purdex-shown-hosts']).toEqual({ ids: ['d1_a'] })

    // the other device (B) shows b from the same base; this client has not heard of it yet
    const theirs = JSON.parse(JSON.stringify({ ...base.payload, 'purdex-shown-hosts': { ids: ['d1_a', 'd1_b'] } })) as Record<string, unknown>
    daemon.rows.set('settings', { ...base, rev: base.rev + 1, hash: await hashSection(theirs), payload: theirs, writer: B })

    useShownHostsStore.getState().hide('d1_a')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(executor!.status().sections.settings).toBe('locked:conflict')
    expect(daemon.rows.get('settings')!.payload!['purdex-shown-hosts']).toEqual({ ids: ['d1_a', 'd1_b'] })
    expect(useShownHostsStore.getState().ids).toEqual([])

    executor!.resolve('settings', 'sot')
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(1_000)
    expect(useShownHostsStore.getState().ids).toEqual(['d1_a', 'd1_b'])
    expect(executor!.status().sections.settings).toBe('synced')
  })
})
