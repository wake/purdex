// spa/src/lib/rebuild/batch.test.ts — grouping and batch orchestration (spec §4.11).
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  BATCH_LOCK_OWNER,
  groupForBatch,
  planBatch,
  planForRecord,
  planGroups,
  recordsDisagree,
  runBatchRebuild,
} from './batch'
import { defaultResumeLookup } from '../resume-templates'
import { emptyHostConfigEntry, useHostConfigStore } from '../../stores/useHostConfigStore'
import { batchCandidates, collectRecordRows, type BatchCandidate } from './eligibility'
import { useRebuildStore, withOperationLock } from '../../stores/useRebuildStore'
import { useHostStore } from '../../stores/useHostStore'
import { useTabStore } from '../../stores/useTabStore'
import { useSessionStore } from '../../stores/useSessionStore'
import { rebuildPane } from './engine'
import type { Session } from '../host-api'
import type { ResumeTemplateOverrides } from '../host-config-api'
import type { ConversationRow } from '../nex/conversations-api'
import { conversationRebuildContent } from '../nex/open-conversation-rebuild'
import type { PaneRebuildRecord, Tab, TmuxSessionContent } from '../../types/tab'

// ---------------------------------------------------------------------------
// groupForBatch — the pure part
// ---------------------------------------------------------------------------

const pane = (paneId: string, over: Partial<BatchCandidate> = {}): BatchCandidate => ({
  paneId, tabId: 't1', hostId: 'h1', sessionCode: 'abc', tmuxInstance: '111:1000',
  record: {
    sessionName: 'dev', tmuxInstance: '111:1000', cwd: '/w', capturedAt: 1,
    agent: { type: 'cc', sessionId: 'S1', updatedAt: 1 },
  },
  ...over,
})

const realLoad = useHostConfigStore.getState().load
const realEnsureLoaded = useHostConfigStore.getState().ensureLoaded

/** Host config loaded (no overrides) for every host the fixtures use, so the
 *  planner's ensureLoaded never reaches the network. */
beforeEach(() => {
  useHostConfigStore.setState({
    byHost: { h1: emptyHostConfigEntry('ready'), h2: emptyHostConfigEntry('ready') },
    load: realLoad,
    ensureLoaded: realEnsureLoaded,
  })
})
const planned = (groups: Parameters<typeof planGroups>[0]) => planGroups(groups, () => defaultResumeLookup)

describe('groupForBatch', () => {
  it('merges two panes on the same dead session into one group', () => {
    const { groups } = groupForBatch([pane('p1'), pane('p2')])
    expect(groups).toHaveLength(1)
    expect(groups[0].paneIds).toEqual(['p1', 'p2'])
  })

  it('keeps the same code under different generations apart', () => {
    const { groups } = groupForBatch([pane('p1'), pane('p2', { tmuxInstance: '222:2000' })])
    expect(groups).toHaveLength(2)
  })

  it('never merges two panes without a session code (no binding to share)', () => {
    const { groups } = groupForBatch([pane('p1', { sessionCode: '' }), pane('p2', { sessionCode: '' })])
    expect(groups.map((g) => g.paneIds)).toEqual([['p1'], ['p2']])
  })

  it('keeps the same code on different hosts apart', () => {
    const { groups } = groupForBatch([pane('p1'), pane('p2', { hostId: 'h2' })])
    expect(groups).toHaveLength(2)
  })

  it('excludes panes with an unknown generation', () => {
    const { groups, excluded } = groupForBatch([pane('p1'), pane('p2', { tmuxInstance: '' })])
    expect(groups).toHaveLength(1)
    expect(excluded.map((p) => p.paneId)).toEqual(['p2'])
  })

  it('resolves conflicting hand-edits to the latest capturedAt', () => {
    const older = pane('p1')
    const newer = pane('p2', { record: { ...pane('p2').record, cwd: '/w/newer', capturedAt: 9 } })
    const { groups } = groupForBatch([older, newer])
    expect(groups[0].record.cwd).toBe('/w/newer')
    expect(groups[0].sourcePaneId).toBe('p2')
    // The loser is still re-pointed onto the winner's result.
    expect(groups[0].paneIds).toEqual(['p1', 'p2'])
  })

  it('skips the exact resume for unverified records', () => {
    const { groups } = groupForBatch([pane('p1', { record: { ...pane('p1').record, unverified: true } })])
    expect(planned(groups)[0].plan.runResume).toBe(false)
  })

  it('an agent nobody has a template for turns the resume off, not the pane', () => {
    // Spec §4.2: an unknown agent rebuilds as a plain shell. Turning an empty
    // command into an EXCLUSION would lose the session and its directory too.
    const { groups, excluded } = groupForBatch([
      pane('p1', { record: { ...pane('p1').record, agent: { type: 'aider', sessionId: 'S1', updatedAt: 1 } } }),
    ])
    expect(excluded).toEqual([])
    expect(groups).toHaveLength(1)
    expect(planned(groups)[0].plan).toEqual({ createSession: true, applyCwd: true, runResume: false })
  })

  it('an override keeps the resume on for an agent with no template', () => {
    const { groups } = groupForBatch([
      pane('p1', { record: {
        ...pane('p1').record,
        agent: { type: 'aider', sessionId: 'S1', updatedAt: 1 },
        resumeCommandOverride: 'aider --restore S1',
      } }),
    ])
    expect(planned(groups)[0].plan.runResume).toBe(true)
  })

  it('a record with an override that disagrees is a conflict', () => {
    const a = pane('p1').record
    const b = { ...a, resumeCommandOverride: 'cld-yolo -c' }
    expect(recordsDisagree(a, b)).toBe(true)
    expect(recordsDisagree(a, { ...a })).toBe(false)
  })

  it('skips the cwd for a record that never captured one', () => {
    const { groups } = groupForBatch([pane('p1', { record: { ...pane('p1').record, cwd: undefined } })])
    expect(planned(groups)[0].plan.applyCwd).toBe(false)
    expect(planned(groups)[0].plan.createSession).toBe(true)
  })

  it('groups carry no plan until planned (pass 1 is pure grouping)', () => {
    const { groups } = groupForBatch([pane('p1')])
    expect('plan' in groups[0]).toBe(false)
  })
})

describe('planBatch — per-host templates', () => {
  it('loads every involved host once, in parallel, then plans each group with ITS host\'s lookup', async () => {
    useHostConfigStore.setState({ byHost: {} })
    const ensure = vi.fn(async (hostId: string) => {
      // h1 blanks the cc template (resume off); h2 keeps the default (resume on).
      const resumeTemplates: ResumeTemplateOverrides = hostId === 'h1' ? { cc: { exact: '', fallback: '' } } : {}
      useHostConfigStore.setState((s) => ({ byHost: { ...s.byHost, [hostId]: { ...emptyHostConfigEntry('ready'), resumeTemplates } } }))
    })
    const { groups } = groupForBatch([pane('p1'), pane('p2', { hostId: 'h2' }), pane('p3', { hostId: 'h2', sessionCode: 'other' })])
    const plannedGroups = await planBatch(groups, ensure)
    expect(ensure.mock.calls.map(([h]) => h).sort()).toEqual(['h1', 'h2'])
    expect(plannedGroups.map((g) => [g.hostId, g.plan.runResume])).toEqual([['h1', false], ['h2', true], ['h2', true]])
  })
})

// ---------------------------------------------------------------------------
// Fixtures for everything that reads the stores
// ---------------------------------------------------------------------------

function session(over: Partial<Session>): Session {
  return { code: 'c', name: 'n', cwd: '', mode: 'terminal', ...over }
}

function seedHost(hostId: string) {
  useHostStore.setState({
    hosts: { [hostId]: { id: hostId, name: hostId, ip: '127.0.0.1', port: 7860, token: null, order: 0 } },
    hostOrder: [hostId], activeHostId: hostId, runtime: { [hostId]: { status: 'connected', attachReady: true } },
  })
}

function content(hostId: string, over: Partial<TmuxSessionContent> = {}): TmuxSessionContent {
  return {
    kind: 'tmux-session', hostId, sessionCode: 'old111', mode: 'terminal',
    cachedName: 'dev', tmuxInstance: '111:1000', terminated: 'tmux-restarted',
    rebuild: { sessionName: 'dev', tmuxInstance: '111:1000', cwd: '/w', capturedAt: 1,
      agent: { type: 'cc', sessionId: 'S1', updatedAt: 1 } },
    ...over,
  }
}

/** Add one single-pane tab, keeping the tabs already seeded. */
function seedPane(hostId: string, tabId: string, paneId: string, record: Partial<PaneRebuildRecord> = {},
                  over: Partial<TmuxSessionContent> = {}) {
  const base = content(hostId, over)
  const tab: Tab = {
    id: tabId, pinned: false, locked: false, createdAt: 0,
    layout: { type: 'leaf', pane: { id: paneId, content: {
      ...base,
      rebuild: base.rebuild ? { ...base.rebuild, ...record } : undefined,
    } } },
  }
  const prev = useTabStore.getState()
  useTabStore.setState({
    tabs: { ...prev.tabs, [tabId]: tab },
    tabOrder: [...prev.tabOrder.filter((id) => id !== tabId), tabId],
    activeTabId: tabId,
  })
}

function paneContent(tabId: string, paneId: string): TmuxSessionContent {
  const layout = useTabStore.getState().tabs[tabId].layout
  if (layout.type !== 'leaf' || layout.pane.id !== paneId) throw new Error('fixture is a leaf')
  const c = layout.pane.content
  if (c.kind !== 'tmux-session') throw new Error('fixture is a tmux pane')
  return c
}

function sessionCodeOfPane(tabId: string, paneId: string): string {
  return paneContent(tabId, paneId).sessionCode
}

/** Re-point a pane at someone else's session, mid-operation. */
function rebindPane(tabId: string, _paneId: string, sessionCode: string) {
  const tab = useTabStore.getState().tabs[tabId]
  const layout = tab.layout
  if (layout.type !== 'leaf') throw new Error('fixture is a leaf')
  useTabStore.setState({
    tabs: {
      ...useTabStore.getState().tabs,
      [tabId]: { ...tab, layout: { ...layout, pane: { ...layout.pane, content: { ...layout.pane.content, sessionCode } as never } } },
    },
  })
}

function deferred<T = void>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

function resetStores() {
  useRebuildStore.setState({ operations: {}, lockedBy: null })
  useSessionStore.setState({ sessions: {}, activeHostId: null, activeCode: null })
  useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null })
}

// ---------------------------------------------------------------------------
// runBatchRebuild — the orchestration the grouping exists for
// ---------------------------------------------------------------------------

describe('runBatchRebuild', () => {
  beforeEach(() => {
    resetStores()
    vi.unstubAllGlobals()
    seedHost('h1')
  })

  it('creates one session for a group and re-points every member, across tabs', async () => {
    seedPane('h1', 't1', 'p1', { sessionName: 'dev' })
    seedPane('h1', 't2', 'p2', { sessionName: 'dev' })   // same dead session, other tab
    const create = vi.fn(async () => session({ code: 'new1', name: 'dev', tmux_instance: '222:2000' }))
    const sendKeys = vi.fn()

    const report = await runBatchRebuild({ createSession: create, sendKeys })

    expect(report.status).toBe('ok')
    expect(create).toHaveBeenCalledTimes(1)
    expect(sendKeys).toHaveBeenCalledTimes(1)
    expect(sessionCodeOfPane('t1', 'p1')).toBe('new1')
    expect(sessionCodeOfPane('t2', 'p2')).toBe('new1')
    expect(report.groups[0].members.map((m) => [m.paneId, m.repointed])).toEqual([['p2', true]])
  })

  it('re-verifies each member binding before re-pointing it', async () => {
    seedPane('h1', 't1', 'p1', { sessionName: 'dev' })
    seedPane('h1', 't2', 'p2', { sessionName: 'dev' })
    await runBatchRebuild({
      createSession: vi.fn(async () => {
        rebindPane('t2', 'p2', 'someone-else')
        return session({ code: 'new1', name: 'dev', tmux_instance: '222:2000' })
      }),
      sendKeys: vi.fn(),
    })
    expect(sessionCodeOfPane('t1', 'p1')).toBe('new1')
    expect(sessionCodeOfPane('t2', 'p2')).toBe('someone-else')
  })

  it('runs one create per group and leaves the unknown generation out', async () => {
    seedPane('h1', 't1', 'p1', { sessionName: 'dev' })
    seedPane('h1', 't2', 'p2', { sessionName: 'other' }, { sessionCode: 'old222' })
    seedPane('h1', 't3', 'p3', { sessionName: 'lost' }, { tmuxInstance: '' })
    const create = vi.fn(async () => session({ code: 'new1', name: 'dev', tmux_instance: '222:2000' }))

    const report = await runBatchRebuild({ createSession: create, sendKeys: vi.fn() })

    expect(create).toHaveBeenCalledTimes(2)
    expect(report.excluded.map((p) => p.paneId)).toEqual(['p3'])
    expect(sessionCodeOfPane('t3', 'p3')).toBe('old111')
  })

  it('skips the resume for an unverified record', async () => {
    seedPane('h1', 't1', 'p1', { sessionName: 'dev', unverified: true })
    const sendKeys = vi.fn()
    const report = await runBatchRebuild({
      createSession: vi.fn(async () => session({ code: 'new1', name: 'dev', tmux_instance: '222:2000' })),
      sendKeys,
    })
    expect(sendKeys).not.toHaveBeenCalled()
    expect(report.groups[0].report.steps.resume.status).toBe('skipped')
    expect(sessionCodeOfPane('t1', 'p1')).toBe('new1')
  })

  it('takes the lock once as rebuild:batch and lets no engine call re-acquire it', async () => {
    seedPane('h1', 't1', 'p1', { sessionName: 'dev' })
    seedPane('h1', 't2', 'p2', { sessionName: 'dev' })
    const held: (string | null)[] = []
    await runBatchRebuild({
      createSession: vi.fn(async () => {
        held.push(useRebuildStore.getState().lockedBy)
        return session({ code: 'new1', name: 'dev', tmux_instance: '222:2000' })
      }),
      sendKeys: vi.fn(),
    })
    expect(held).toEqual([BATCH_LOCK_OWNER])
    expect(useRebuildStore.getState().lockedBy).toBeNull()
  })

  it('refuses to start while a single-pane rebuild holds the lock', async () => {
    seedPane('h1', 't1', 'p1', { sessionName: 'dev' })
    useRebuildStore.getState().acquireOperationLock('rebuild:p1')
    const create = vi.fn()
    const report = await runBatchRebuild({ createSession: create, sendKeys: vi.fn() })
    expect(report.status).toBe('blocked')
    expect(report.blockedBy).toBe('rebuild:p1')
    expect(create).not.toHaveBeenCalled()
    expect(useRebuildStore.getState().lockedBy).toBe('rebuild:p1')
  })

  it('blocks a single-pane rebuild while the batch is running', async () => {
    seedPane('h1', 't1', 'p1', { sessionName: 'dev' })
    // A pane the batch is NOT acting on (still live), so the refusal can only
    // come from the lock — not from the engine's same-pane guard.
    seedPane('h1', 't2', 'p2', { sessionName: 'other' }, { terminated: undefined, sessionCode: 'old222' })
    let blocked: Awaited<ReturnType<typeof rebuildPane>> | undefined
    await runBatchRebuild({
      createSession: vi.fn(async () => {
        blocked = await rebuildPane('h1', 't2', 'p2', { createSession: true, applyCwd: true, runResume: false })
        return session({ code: 'new1', name: 'dev', tmux_instance: '222:2000' })
      }),
      sendKeys: vi.fn(),
    })
    expect(blocked?.steps.create.status).toBe('failed')
    expect(blocked?.steps.create.error).toContain(BATCH_LOCK_OWNER)
  })

  it('skips a group whose source pane was re-pointed while an earlier group ran', async () => {
    // Two groups: t1/p1 runs first, t2/p2 second. While the first group's
    // create is in flight the user re-points p2 through the session picker, so
    // by the time the batch reaches group 2 its planned source is a different
    // session. The engine must refuse rather than rebuild whatever the pane
    // holds now — and overwrite the session the user just chose.
    seedPane('h1', 't1', 'p1', { sessionName: 'dev' })
    seedPane('h1', 't2', 'p2', { sessionName: 'other' }, { sessionCode: 'old222' })

    const firstCreateEntered = deferred<void>()
    const releaseFirstCreate = deferred<void>()
    const create = vi.fn(async (_hostId: string, name: string) => {
      if (name === 'dev') {
        firstCreateEntered.resolve()
        await releaseFirstCreate.promise
        return session({ code: 'new1', name: 'dev', tmux_instance: '222:2000' })
      }
      return session({ code: 'new2', name, tmux_instance: '222:2000' })
    })

    const run = runBatchRebuild({ createSession: create, sendKeys: vi.fn() })
    await firstCreateEntered.promise
    rebindPane('t2', 'p2', 'picked-live')
    releaseFirstCreate.resolve()
    const report = await run

    expect(create).toHaveBeenCalledTimes(1)
    expect(sessionCodeOfPane('t1', 'p1')).toBe('new1')
    expect(sessionCodeOfPane('t2', 'p2')).toBe('picked-live')
    const skipped = report.groups.find((g) => g.sourcePaneId === 'p2')
    expect(skipped?.report.steps.create.status).toBe('failed')
    expect(skipped?.report.steps.create.error).toMatch(/binding/)
  })

  it('does not re-point a group member once the host address has changed', async () => {
    // Two panes on one dead session: p1 is the source, p2 a member. The host
    // is re-addressed while the resume is in flight, so the code the group
    // created belongs to the old machine while both panes now resolve to the
    // new one. Neither may adopt it.
    seedPane('h1', 't1', 'p1', { sessionName: 'dev' })
    seedPane('h1', 't2', 'p2', { sessionName: 'dev' })

    const sending = deferred<void>()
    const finishSend = deferred<void>()
    const report = await (async () => {
      const run = runBatchRebuild({
        createSession: vi.fn(async () => session({ code: 'new1', name: 'dev', tmux_instance: '222:2000' })),
        sendKeys: vi.fn(async () => { sending.resolve(); await finishSend.promise }),
      })
      await sending.promise
      useHostStore.setState({
        hosts: { h1: { id: 'h1', name: 'h1', ip: '10.0.0.9', port: 7860, token: null, order: 0 } },
        hostOrder: ['h1'], activeHostId: 'h1', runtime: { h1: { status: 'connected', attachReady: true } },
      })
      finishSend.resolve()
      return run
    })()

    expect(sessionCodeOfPane('t1', 'p1')).toBe('old111')
    expect(sessionCodeOfPane('t2', 'p2')).toBe('old111')
    const member = report.groups[0].members[0]
    expect(member.repointed).toBe(false)
    expect(member.reason).toMatch(/host/)
  })

  it('refuses a second batch while the first is still running', async () => {
    // Both batches take the lock under the SAME owner name. Owner equality is
    // not identity: admitting the second would let it finish first and release
    // the lock out from under the batch that is still awaiting its create.
    seedPane('h1', 't1', 'p1', { sessionName: 'dev' })
    const creating = deferred<void>()
    const finishCreate = deferred<void>()
    const firstCreate = vi.fn(async () => {
      creating.resolve()
      await finishCreate.promise
      return session({ code: 'new1', name: 'dev', tmux_instance: '222:2000' })
    })

    const first = runBatchRebuild({ createSession: firstCreate, sendKeys: vi.fn() })
    await creating.promise

    const secondCreate = vi.fn()
    const second = await runBatchRebuild({ createSession: secondCreate, sendKeys: vi.fn() })
    expect(second.status).toBe('blocked')
    expect(second.blockedBy).toBe(BATCH_LOCK_OWNER)
    expect(secondCreate).not.toHaveBeenCalled()
    // The refused batch must not have dropped the running batch's lock.
    expect(useRebuildStore.getState().lockedBy).toBe(BATCH_LOCK_OWNER)

    finishCreate.resolve()
    await first
    expect(useRebuildStore.getState().lockedBy).toBeNull()
  })

  it('keeps another lock owner out for as long as a batch holds the lock', async () => {
    seedPane('h1', 't1', 'p1', { sessionName: 'dev' })
    const creating = deferred<void>()
    const finishCreate = deferred<void>()
    const first = runBatchRebuild({
      createSession: vi.fn(async () => {
        creating.resolve()
        await finishCreate.promise
        return session({ code: 'new1', name: 'dev', tmux_instance: '222:2000' })
      }),
      sendKeys: vi.fn(),
    })
    await creating.promise

    await expect(
      withOperationLock('other', async () => { useTabStore.setState({ tabs: {} }); return 'ran' }, (holder) => `refused:${holder}`),
    ).resolves.toBe(`refused:${BATCH_LOCK_OWNER}`)
    expect(Object.keys(useTabStore.getState().tabs)).toEqual(['t1'])

    finishCreate.resolve()
    await first
  })

  it('does not release the lock while a second batch is still running', async () => {
    // Two groups, and both batches run under the same owner name. Pre-fix the
    // second batch was admitted on owner equality, and the FIRST one's release
    // then freed the lock while the second was still awaiting its own create —
    // at which point another lock owner could replace the whole tab tree.
    seedPane('h1', 't1', 'p1', { sessionName: 'dev' })
    seedPane('h1', 't2', 'p2', { sessionName: 'other' }, { sessionCode: 'old222' })

    const firstEntered = deferred<void>()
    const releaseFirst = deferred<void>()
    const releaseSecond = deferred<void>()
    const first = runBatchRebuild({
      createSession: vi.fn(async () => {
        firstEntered.resolve()
        await releaseFirst.promise
        return session({ code: 'new1', name: 'dev', tmux_instance: '222:2000' })
      }),
      sendKeys: vi.fn(),
    })
    await firstEntered.promise

    let secondRunning = true
    const second = runBatchRebuild({
      // Only reached if the second batch is admitted at all.
      createSession: vi.fn(async () => {
        await releaseSecond.promise
        return session({ code: 'new2', name: 'other', tmux_instance: '222:2000' })
      }),
      sendKeys: vi.fn(),
    }).finally(() => { secondRunning = false })

    releaseFirst.resolve()
    await first

    expect(secondRunning).toBe(false)
    expect(useRebuildStore.getState().lockedBy).toBeNull()
    // Nothing is in flight, so the lock really did hand over rather than leak.
    await expect(
      withOperationLock('other', async () => 'ran', (holder) => `refused:${holder}`),
    ).resolves.toBe('ran')

    releaseSecond.resolve()
    expect((await second).status).toBe('blocked')
  })

  function addHostH2() {
    useHostStore.setState((s) => ({
      hosts: { ...s.hosts, h2: { id: 'h2', name: 'h2', ip: '127.0.0.2', port: 7860, token: null, order: 1 } },
      hostOrder: ['h1', 'h2'],
      runtime: { ...s.runtime, h2: { status: 'connected', attachReady: true } },
    }))
  }

  it('sends each host\'s own resume template for the same agent type', async () => {
    useHostConfigStore.setState({ byHost: {
      h1: { ...emptyHostConfigEntry('ready'), resumeTemplates: { cc: { exact: 'one --resume {id}', fallback: 'one -c' } } },
      h2: { ...emptyHostConfigEntry('ready'), resumeTemplates: { cc: { exact: 'two --resume {id}', fallback: 'two -c' } } },
    } })
    addHostH2()
    seedPane('h1', 't1', 'p1')
    seedPane('h2', 't2', 'p2')
    const sendKeys = vi.fn()
    await runBatchRebuild({
      createSession: vi.fn(async (hostId: string) => session({ code: `new-${hostId}`, name: 'dev', tmux_instance: '222:2000' })),
      sendKeys,
    })
    expect(sendKeys).toHaveBeenCalledWith('h1', 'new-h1', 'one --resume S1', '222:2000')
    expect(sendKeys).toHaveBeenCalledWith('h2', 'new-h2', 'two --resume S1', '222:2000')
  })

  it('loads an unloaded host\'s config once per host, then sends that host\'s override', async () => {
    // Amendment A4: the store starts EMPTY for both hosts. The load is mocked
    // to populate a different cc override per host; the real ensureLoaded
    // decides whether to call it.
    useHostConfigStore.setState({ byHost: {} })
    const load = vi.fn(async (hostId: string) => {
      useHostConfigStore.setState((s) => ({ byHost: { ...s.byHost, [hostId]: {
        ...emptyHostConfigEntry('ready'),
        resumeTemplates: { cc: { exact: `${hostId}-cld --resume {id}`, fallback: `${hostId}-cld -c` } },
      } } }))
    })
    const ensureLoaded = vi.spyOn(useHostConfigStore.getState(), 'ensureLoaded')
    useHostConfigStore.setState({ load })
    addHostH2()
    seedPane('h1', 't1', 'p1')
    seedPane('h2', 't2', 'p2')
    const sendKeys = vi.fn()
    await runBatchRebuild({
      createSession: vi.fn(async (hostId: string) => session({ code: `new-${hostId}`, name: 'dev', tmux_instance: '222:2000' })),
      sendKeys,
    })
    expect(load.mock.calls.map(([h]) => h).sort()).toEqual(['h1', 'h2'])
    expect(new Set(ensureLoaded.mock.calls.map(([h]) => h))).toEqual(new Set(['h1', 'h2']))
    expect(sendKeys).toHaveBeenCalledWith('h1', 'new-h1', 'h1-cld --resume S1', '222:2000')
    expect(sendKeys).toHaveBeenCalledWith('h2', 'new-h2', 'h2-cld --resume S1', '222:2000')
  })

  it('options.hostId restricts the batch to that host', async () => {
    addHostH2()
    seedPane('h1', 't1', 'p1')
    seedPane('h2', 't2', 'p2')
    const create = vi.fn(async (hostId: string) => session({ code: `new-${hostId}`, name: 'dev', tmux_instance: '222:2000' }))
    const report = await runBatchRebuild({ createSession: create, sendKeys: vi.fn() }, { hostId: 'h1' })
    expect(create.mock.calls.map(([h]) => h)).toEqual(['h1'])
    expect(report.groups.map((g) => g.hostId)).toEqual(['h1'])
  })

  it('reports an empty run without taking the lock hostage', async () => {
    const report = await runBatchRebuild({ createSession: vi.fn(), sendKeys: vi.fn() })
    expect(report.status).toBe('ok')
    expect(report.groups).toEqual([])
    expect(useRebuildStore.getState().lockedBy).toBeNull()
  })
})

describe('rebuildPane — a caller-supplied lock grant', () => {
  beforeEach(() => {
    resetStores()
    seedHost('h1')
    seedPane('h1', 't1', 'p1', { sessionName: 'dev' })
  })

  it('refuses a grant that is no longer the current holder', async () => {
    const grant = useRebuildStore.getState().acquireOperationLock(BATCH_LOCK_OWNER)!
    useRebuildStore.getState().releaseOperationLock(grant)
    useRebuildStore.getState().acquireOperationLock('snapshot:restoreAll')
    const create = vi.fn()
    const report = await rebuildPane('h1', 't1', 'p1', { createSession: true, applyCwd: true, runResume: false },
      { createSession: create, sendKeys: vi.fn(), lockGrant: grant })
    expect(create).not.toHaveBeenCalled()
    expect(report.steps.create.status).toBe('failed')
    expect(useRebuildStore.getState().lockedBy).toBe('snapshot:restoreAll')
  })

  it('does not release the caller lock when the borrowed run ends', async () => {
    const grant = useRebuildStore.getState().acquireOperationLock(BATCH_LOCK_OWNER)!
    await rebuildPane('h1', 't1', 'p1', { createSession: true, applyCwd: true, runResume: false }, {
      createSession: vi.fn(async () => session({ code: 'new1', name: 'dev', tmux_instance: '222:2000' })),
      sendKeys: vi.fn(),
      lockGrant: grant,
    })
    expect(useRebuildStore.getState().lockedBy).toBe(BATCH_LOCK_OWNER)
    useRebuildStore.getState().releaseOperationLock(grant)
    expect(useRebuildStore.getState().lockedBy).toBeNull()
  })

  it('refuses a stale grant even when the holder carries the same owner name', async () => {
    // Owner equality used to be enough. Two batches share `rebuild:batch`, so
    // a grant left over from a finished one must not open the running one.
    const stale = useRebuildStore.getState().acquireOperationLock(BATCH_LOCK_OWNER)!
    useRebuildStore.getState().releaseOperationLock(stale)
    useRebuildStore.getState().acquireOperationLock(BATCH_LOCK_OWNER)
    const create = vi.fn()
    const report = await rebuildPane('h1', 't1', 'p1', { createSession: true, applyCwd: true, runResume: false },
      { createSession: create, sendKeys: vi.fn(), lockGrant: stale })
    expect(create).not.toHaveBeenCalled()
    expect(report.steps.create.status).toBe('failed')
    expect(useRebuildStore.getState().lockedBy).toBe(BATCH_LOCK_OWNER)
  })
})

// ---------------------------------------------------------------------------
// The conversation rebuild pane (conversation entity spec §13.4, R-4-3): an
// ordinary closed terminal pane once opened — a Rebuild-all candidate when it
// was opened on the host's generation, excluded like any other closed pane
// without one, and rebuildable on its own either way.
// ---------------------------------------------------------------------------

describe('a conversation-ended pane', () => {
  const S = 'aaaaaaaa-1111-2222-3333-444444444444'
  const row: ConversationRow = {
    session_id: S, title: 'Fix the login bug', title_source: 'ai', cwd: '/w/proj', cwd_exists: true,
    last_activity_at: 5, last_in: 'terminal',
  }

  function seedConversation(tabId: string, paneId: string, tmuxInstance: string, conv: ConversationRow = row, name = 'proj-2') {
    const tab: Tab = {
      id: tabId, pinned: false, locked: false, createdAt: 0,
      layout: { type: 'leaf', pane: { id: paneId, content: conversationRebuildContent('h1', conv, name, tmuxInstance, 1) } },
    }
    const prev = useTabStore.getState()
    useTabStore.setState({ tabs: { ...prev.tabs, [tabId]: tab }, tabOrder: [...prev.tabOrder, tabId], activeTabId: tabId })
  }

  const rebuildAllDrafts = () => groupForBatch(batchCandidates(collectRecordRows(useTabStore.getState().tabs)))

  beforeEach(() => {
    resetStores()
    vi.unstubAllGlobals()
    seedHost('h1')
  })

  it('opened on the host generation, it is a Rebuild-all candidate', () => {
    seedConversation('t1', 'p1', '111:1000')
    const { groups, excluded } = rebuildAllDrafts()
    expect(excluded).toEqual([])
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({
      sourcePaneId: 'p1', paneIds: ['p1'], hostId: 'h1', tmuxInstance: '111:1000',
      record: { sessionName: 'proj-2', cwd: '/w/proj', agent: { type: 'cc', sessionId: S } },
    })
  })

  it('opened without a generation, it is excluded exactly as any closed pane without one', () => {
    seedConversation('t1', 'p1', '')
    seedPane('h1', 't2', 'p2', {}, { tmuxInstance: '' })
    const { groups, excluded } = rebuildAllDrafts()
    expect(groups).toEqual([])
    expect(excluded.map((c) => c.paneId)).toEqual(['p1', 'p2'])
  })

  for (const tmuxInstance of ['111:1000', '']) {
    it(`a single rebuild creates the named session in the cwd, resumes S, and leaves a live terminal pane (generation "${tmuxInstance}")`, async () => {
      seedConversation('t1', 'p1', tmuxInstance)
      const create = vi.fn(async () => session({ code: 'new1', name: 'proj-2', cwd: '/w/proj', tmux_instance: '222:2000' }))
      const sendKeys = vi.fn(async () => {})

      const report = await rebuildPane('h1', 't1', 'p1', { createSession: true, applyCwd: true, runResume: true },
        { createSession: create, sendKeys })

      expect(create).toHaveBeenCalledWith('h1', 'proj-2', '/w/proj', 'terminal', { conversation: S })
      expect(sendKeys).toHaveBeenCalledWith('h1', 'new1', `claude --resume ${S}`, '222:2000')
      expect(create.mock.invocationCallOrder[0]).toBeLessThan(sendKeys.mock.invocationCallOrder[0])
      expect(report.repointed).toBe(true)
      const c = paneContent('t1', 'p1')
      expect(c).toMatchObject({ kind: 'tmux-session', hostId: 'h1', sessionCode: 'new1', cachedName: 'proj-2', tmuxInstance: '222:2000' })
      expect(c.terminated).toBeUndefined()
      expect(c.conversation).toBeUndefined()
    })
  }

  // The pane exists to resume S: its record reads "running when last seen", so the batch plan resumes it.
  it('Rebuild all plans the resume for it', () => {
    const record = conversationRebuildContent('h1', row, 'proj-2', '111:1000', 1).rebuild!
    expect(record.agentExited).toBeUndefined()
    expect(planForRecord(record, defaultResumeLookup)).toEqual({ createSession: true, applyCwd: true, runResume: true })
  })

  // No tmux binding to share: an empty session code is never a reason to merge two panes.
  it('two of them on one host and generation are two groups: two creates, two resumes, each pane on its own session', async () => {
    const S2 = 'bbbbbbbb-1111-2222-3333-444444444444'
    seedConversation('t1', 'p1', '111:1000')
    seedConversation('t2', 'p2', '111:1000', { ...row, session_id: S2, cwd: '/w/other' }, 'other-1')

    const { groups } = rebuildAllDrafts()
    expect(groups.map((g) => g.paneIds)).toEqual([['p1'], ['p2']])

    const create = vi.fn(async (_h: string, name: string) => session({ code: `new-${name}`, name, tmux_instance: '222:2000' }))
    const sendKeys = vi.fn(async () => {})
    const report = await runBatchRebuild({ createSession: create, sendKeys })

    expect(report.status).toBe('ok')
    expect(create.mock.calls).toEqual([['h1', 'proj-2', '/w/proj', 'terminal', { conversation: S }], ['h1', 'other-1', '/w/other', 'terminal', { conversation: S2 }]])
    expect(sendKeys.mock.calls).toEqual([
      ['h1', 'new-proj-2', `claude --resume ${S}`, '222:2000'],
      ['h1', 'new-other-1', `claude --resume ${S2}`, '222:2000'],
    ])
    expect(sessionCodeOfPane('t1', 'p1')).toBe('new-proj-2')
    expect(sessionCodeOfPane('t2', 'p2')).toBe('new-other-1')
  })

  it('two ordinary panes bound to one session code still form one group', () => {
    seedPane('h1', 't1', 'p1', { sessionName: 'dev' })
    seedPane('h1', 't2', 'p2', { sessionName: 'dev' })
    const { groups } = rebuildAllDrafts()
    expect(groups.map((g) => g.paneIds)).toEqual([['p1', 'p2']])
  })
})
