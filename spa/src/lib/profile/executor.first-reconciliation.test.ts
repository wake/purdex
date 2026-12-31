import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useWorkspaceStore } from '../../features/workspace/store'
import { useLocalProfilesStore } from '../../stores/useLocalProfilesStore'
import { useTabStore } from '../../stores/useTabStore'
import type { Workspace } from '../../types/tab'
import type { Failure, ProfileIndexEntry, Result, Section, SectionMeta } from './api'
import type { ApplyOutcome } from './apply-to-stores'
import { createExecutor, type Executor, type ExecutorDeps } from './executor'

// Orderings of the first reconciliation and of the empty-`tabs.*` placeholder, observed through
// ExecutorDeps and the mocked collaborators only. "#n §4.m" = test n of the executor split plan,
// ordering m of its spec.

const h = vi.hoisted(() => ({ stored: {} as Record<string, unknown> }))

vi.mock('./hash', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./hash')>()
  return { ...actual, hashSection: vi.fn(async (payload: unknown) => actual.structuralKey(payload)) }
})

vi.mock('./api', () => ({
  listProfiles: vi.fn(),
  getSection: vi.fn(),
  putSection: vi.fn(),
  deleteSection: vi.fn(),
}))

vi.mock('./apply-to-stores', async (importOriginal) => ({ INVALID_REASONS: (await importOriginal<typeof import('./apply-to-stores')>()).INVALID_REASONS, applySectionToStores: vi.fn() }))

vi.mock('./section-store', () => ({
  loadSectionStore: vi.fn((profileId: string) => ({ profileId, sections: h.stored })),
  saveSection: vi.fn(() => 'ok'),
  saveConflict: vi.fn(() => 'ok'),
  dropSection: vi.fn(() => 'ok'),
  dropStash: vi.fn(() => 'ok'),
  getStash: vi.fn(),
  pruneStash: vi.fn(() => 'ok'),
}))

// `shapeTable` is a crypto.subtle digest: fake timers cannot flush it. `hosts` is the generic, ungated sample key.
vi.mock('./projections', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./projections')>()
  return {
    ...actual,
    isRetiredSection: vi.fn(() => false),
    shapeTable: vi.fn(async () => ({ hosts: ['fp-hosts', 1], settings: ['fp-settings', 3], workspaces: ['fp-workspaces', 1], tabs: ['fp-tabs', 1] })),
  }
})

vi.mock('../client-identity', () => ({ getClientId: () => 'c_aaaaaaaaaaaa' }))

const api = vi.mocked(await import('./api'))
const store = vi.mocked(await import('./section-store'))
const { applySectionToStores } = vi.mocked(await import('./apply-to-stores'))
const projections = vi.mocked(await import('./projections'))

const HOST = 'host-1'
const PROFILE = 'p_0123456789ab'
const EMPTY = { order: [], tabs: {} }
const INVALID: ApplyOutcome = { ok: false, reason: 'invalid', code: 'rejected-settings', detail: 'refused' }

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const never = <T>(): Promise<T> => new Promise<T>(() => {})
const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0)
const failure = (reason: Failure['reason']): Failure => ({ kind: 'failed', reason, status: 0, message: reason })

function meta(section: string, rev: number, hash: string): SectionMeta {
  const kind = section.startsWith('tabs.') ? 'tabs' : section
  return { section, rev, hash, fingerprint: `fp-${kind}`, ordinal: kind === 'settings' ? 3 : 1, writer: 'c_bbbbbbbbbbbb', updatedAt: 0 }
}

function index(sections: SectionMeta[], id = PROFILE): Result<ProfileIndexEntry[]> {
  return { kind: 'ok', value: [{ id, name: 'p', createdAt: 0, updatedAt: 0, sections, attachments: [] }] }
}

const sectionOf = (m: SectionMeta, payload: Record<string, unknown> = {}): Result<Section | null> => ({ kind: 'ok', value: { ...m, payload } })

/** A persisted section that agrees with its base. */
const agreed = (rev: number, hash: string) => ({ base: { rev, hash }, currentHash: hash })
const ws = (id: string): Workspace => ({ id, name: id, tabs: [], activeTabId: null, moduleConfig: {} })
const setWorkspaces = (...ids: string[]): void => void useWorkspaceStore.setState({ workspaces: ids.map(ws), worldEpoch: 0 })
/** The other two stores have not caught up: master-world reads as unsettled. */
const unsettleWorld = (): void => void useWorkspaceStore.setState({ worldEpoch: 5 })

const emptyTabs = (ex: Executor, key: `tabs.${string}`, hash = 'E'): void => ex.onSection({ key, hash, payload: EMPTY })
const puts = (): string[] => api.putSection.mock.calls.map((c) => c[2])

type Direction = 'push' | 'pull' | null

let live: Executor[] = []

function make(direction: Direction = null, over: Partial<ExecutorDeps> = {}) {
  const env = { reachable: true }
  const dir = { value: direction }
  // what the start layer does in the callback: the direction is cleared
  const settled = vi.fn(() => void (dir.value = null))
  const problems: string[] = []
  const ex = createExecutor({
    hostId: HOST,
    profileId: PROFILE,
    isLeader: () => true,
    isReachable: () => env.reachable,
    autoSync: () => true,
    initialDirection: () => dir.value,
    onInitialSettled: settled,
    onProblem: (p) => problems.push(p.kind),
    ...over,
  })
  live.push(ex)
  return { ex, env, dir, settled, problems }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  h.stored = {}
  projections.isRetiredSection.mockReturnValue(false)
  projections.shapeTable.mockResolvedValue({ hosts: ['fp-hosts', 1], settings: ['fp-settings', 3], workspaces: ['fp-workspaces', 1], tabs: ['fp-tabs', 1] })
  store.loadSectionStore.mockImplementation((profileId) => ({ profileId, sections: h.stored }) as never)
  store.saveSection.mockReturnValue('ok')
  store.saveConflict.mockReturnValue('ok')
  store.dropSection.mockReturnValue('ok')
  store.dropStash.mockReturnValue('ok')
  store.pruneStash.mockReturnValue('ok')
  api.listProfiles.mockResolvedValue(failure('network'))
  api.getSection.mockResolvedValue(failure('network'))
  api.putSection.mockResolvedValue({ kind: 'applied', rev: 9 })
  api.deleteSection.mockResolvedValue(failure('network'))
  applySectionToStores.mockResolvedValue({ ok: false, reason: 'busy' })
  useWorkspaceStore.setState({ workspaces: [], worldId: 'master', worldEpoch: 0 })
  useTabStore.setState({ worldId: 'master', worldEpoch: 0 })
  useLocalProfilesStore.setState({ slaves: {}, slaveOrder: [], activeProfileId: 'master', parkedMaster: null, worldEpoch: 0 })
})

afterEach(() => {
  for (const ex of live) ex.dispose()
  live = []
  vi.useRealTimers()
})

describe('a `workspaces` apply in flight', () => {
  /** `workspaces` moved on the SOT and its pull reaches the apply; the SOT holds `tabs.w1` / `tabs.w2`; every
   *  `tabs.*` fetch hangs, so no base is ever agreed for them. */
  function workspacesMoved(): void {
    h.stored = { workspaces: agreed(1, 'W1') }
    api.listProfiles.mockResolvedValue(index([meta('workspaces', 2, 'W2'), meta('tabs.w1', 1, 'T1'), meta('tabs.w2', 1, 'T2')]))
    api.getSection.mockImplementation((_h, _p, key) => (key === 'workspaces' ? Promise.resolve(sectionOf(meta('workspaces', 2, 'W2'))) : never()))
  }

  // #1 §4.5
  it('under push, a world unsettled before the apply keeps every workspace it brings a placeholder, during and after', async () => {
    workspacesMoved()
    unsettleWorld()
    const apply = deferred<ApplyOutcome>()
    applySectionToStores.mockReturnValue(apply.promise)
    const { ex } = make('push')
    ex.onReconnected()
    await flush()
    expect(applySectionToStores).toHaveBeenCalledTimes(1)
    setWorkspaces('w1')
    emptyTabs(ex, 'tabs.w1')
    await flush()
    expect(puts()).toEqual([])
    expect(ex.status().sections['tabs.w1']).toBe('synced')

    apply.resolve({ ok: true, hash: 'W2' })
    await flush()
    expect(api.getSection.mock.calls.map((c) => c[2])).toEqual(['workspaces', 'tabs.w1'])
    emptyTabs(ex, 'tabs.w1')
    await flush()
    expect(puts()).toEqual([])
    expect(ex.status().sections['tabs.w1']).toBe('synced')
  })

  // #2, #3 §4.5
  it.each([
    ['is refused', () => Promise.resolve(INVALID)],
    ['throws', () => Promise.reject(new Error('boom'))],
  ])('when the apply %s, what appeared stays a placeholder and the guard is down for later workspaces', async (_name, finish) => {
    workspacesMoved()
    applySectionToStores.mockImplementation(() => {
      setWorkspaces('w1')
      return finish()
    })
    const { ex } = make('push')
    ex.onReconnected()
    await flush()
    emptyTabs(ex, 'tabs.w1')
    await flush()
    expect(puts()).toEqual([])
    expect(ex.status().sections['tabs.w1']).toBe('synced')

    setWorkspaces('w1', 'w2') // created here, after the apply ended
    emptyTabs(ex, 'tabs.w2')
    await flush()
    expect(puts()).toEqual(['tabs.w2'])
    expect(applySectionToStores).toHaveBeenCalledTimes(1)
  })

  // #4 §4.5
  it('the guard is still up while `apply-threw` is being reported', async () => {
    workspacesMoved()
    unsettleWorld()
    applySectionToStores.mockImplementation(() => Promise.reject(new Error('boom')))
    let reported = 0
    const { ex } = make('push', {
      onProblem: (p) => {
        if (p.kind !== 'apply-threw') return
        reported += 1
        setWorkspaces('w1')
        emptyTabs(ex, 'tabs.w1')
      },
    })
    ex.onReconnected()
    await flush()
    expect(reported).toBe(1)
    expect(puts()).toEqual([])
    expect(ex.status().sections['tabs.w1']).toBe('synced')
  })

  // #9 §4.5
  it('`pull-applied` follows the apply with no extra microtask in between', async () => {
    workspacesMoved()
    const apply = deferred<ApplyOutcome>()
    applySectionToStores.mockReturnValue(apply.promise)
    const log: string[] = []
    store.saveSection.mockImplementation((_p, key, s) => {
      if (key === 'workspaces' && s.base.rev === 2) log.push('pull-applied')
      return 'ok'
    })
    const { ex } = make('push')
    ex.onReconnected()
    await flush()
    apply.resolve({ ok: true, hash: 'W2' })
    queueMicrotask(() => log.push('microtask'))
    await flush()
    expect(log).toEqual(['pull-applied', 'microtask'])
  })

  // #14 §4.5
  it('the apply is called in the same synchronous run that reads the payload', async () => {
    workspacesMoved()
    const log: string[] = []
    api.getSection.mockResolvedValue({
      kind: 'ok',
      value: {
        ...meta('workspaces', 2, 'W2'),
        get payload() {
          log.push('payload')
          queueMicrotask(() => log.push('microtask'))
          return {}
        },
      },
    })
    applySectionToStores.mockImplementation(() => {
      log.push('apply')
      return never()
    })
    const { ex } = make('push')
    ex.onReconnected()
    await flush()
    expect(log).toEqual(['payload', 'apply', 'microtask'])
  })

  // #18 §4.5
  it('the guard is down by the time `pull-applied` is announced', async () => {
    workspacesMoved()
    applySectionToStores.mockImplementation(async () => {
      setWorkspaces('w1')
      return { ok: true, hash: 'W2' }
    })
    let announced = false
    const { ex } = make('push', {
      onStatus: (s) => {
        if (announced || s.detail.workspaces?.rev !== 2) return
        announced = true
        setWorkspaces('w1', 'w2') // created here
        emptyTabs(ex, 'tabs.w2')
        emptyTabs(ex, 'tabs.w1') // pulled in
      },
    })
    ex.onReconnected()
    await flush()
    expect(announced).toBe(true)
    expect(puts()).toEqual(['tabs.w2'])
    expect(ex.status().sections['tabs.w1']).toBe('synced')
  })
})

describe('held placeholders', () => {
  /** `hosts` is left `locked:invalid` (which keeps the period open) and a `workspaces` pull brings `w1` in. */
  async function w1PulledIn() {
    h.stored = { hosts: agreed(1, 'H1'), workspaces: agreed(1, 'W1') }
    const listed = [meta('hosts', 2, 'H9'), meta('workspaces', 2, 'W2')]
    api.listProfiles.mockResolvedValue(index(listed))
    api.getSection.mockImplementation(async (_h, _p, key) => sectionOf(key === 'hosts' ? meta('hosts', 2, 'H9') : meta('workspaces', 2, 'W2')))
    applySectionToStores.mockImplementation(async (key) => {
      if (key === 'hosts') return INVALID
      setWorkspaces('w1')
      return { ok: true, hash: 'W2' }
    })
    const run = make('push')
    run.ex.onReconnected()
    await flush()
    const second = deferred<Result<ProfileIndexEntry[]>>()
    api.listProfiles.mockReturnValueOnce(second.promise)
    run.ex.onReconnected()
    await flush()
    emptyTabs(run.ex, 'tabs.w1') // no state yet: held until the index lands
    await flush()
    expect(puts()).toEqual([])
    return { ...run, listed, second }
  }

  // #5 §4.6
  it('a held report of a pulled-in workspace is dropped and the SOT content pulled', async () => {
    const { listed, second, settled } = await w1PulledIn()
    const answer = index([...listed, meta('tabs.w1', 1, 'T1')])
    api.listProfiles.mockResolvedValue(answer)
    api.getSection.mockReturnValue(never())
    second.resolve(answer)
    await flush()
    expect(api.getSection.mock.calls.map((c) => c[2])).toContain('tabs.w1')
    expect(puts()).toEqual([])
    expect(settled).not.toHaveBeenCalled()
  })

  // #5 (control), #15 §4.6
  it('a held report the SOT has nothing for is delivered once, pushed, and no longer held', async () => {
    const { ex, listed, second, settled } = await w1PulledIn()
    api.listProfiles.mockResolvedValue(index(listed))
    second.resolve(index(listed))
    await flush()
    expect(puts()).toEqual(['tabs.w1'])
    expect(api.putSection.mock.calls[0][3]).toMatchObject({ baseRev: 0, hash: 'E' })
    expect(settled).not.toHaveBeenCalled() // `hosts` is still locked

    api.getSection.mockResolvedValue(sectionOf(meta('hosts', 3, 'H3')))
    applySectionToStores.mockResolvedValue({ ok: true, hash: 'H3' })
    ex.onRemoteEvent({ hostId: HOST, profileId: PROFILE, section: 'hosts', rev: 3, hash: 'H3', writerClientId: 'c_bbbbbbbbbbbb' })
    await flush()
    expect(settled).toHaveBeenCalledTimes(1)
  })

  // #6 §4.7
  it.each(['syncNow', 'onReconnected'] as const)('a report held while offline asks for the index on %s', async (wake) => {
    const { ex, env } = make()
    env.reachable = false
    emptyTabs(ex, 'tabs.w1')
    await flush()
    expect(api.listProfiles).not.toHaveBeenCalled()
    env.reachable = true
    ex[wake]()
    await flush()
    expect(api.listProfiles).toHaveBeenCalledTimes(1)
  })

  // #10 §4.6
  it('settles a copy of what was held: a report re-entering for a later key is overridden by the older one', async () => {
    setWorkspaces('w1', 'w2')
    const list = deferred<Result<ProfileIndexEntry[]>>()
    api.listProfiles.mockReturnValueOnce(list.promise).mockResolvedValue(index([]))
    let reentered = false
    const { ex } = make(null, {
      onStatus: (s) => {
        if (reentered || s.sections['tabs.w1'] === undefined) return
        reentered = true
        emptyTabs(ex, 'tabs.w2', 'E2-newer')
      },
    })
    emptyTabs(ex, 'tabs.w1', 'E1')
    emptyTabs(ex, 'tabs.w2', 'E2')
    await flush()
    list.resolve(index([]))
    await flush()
    expect(reentered).toBe(true)
    expect(store.saveSection.mock.calls.slice(0, 2).map((c) => [c[1], c[2].currentHash])).toEqual([['tabs.w1', 'E1'], ['tabs.w2', 'E2']])
    expect(api.putSection.mock.calls.map((c) => [c[2], c[3].hash])).toEqual([['tabs.w1', 'E1'], ['tabs.w2', 'E2']])
  })

  // #15 §4.6
  it('dropping a held report does not pump its section ahead of the others', async () => {
    setWorkspaces('wa', 'wb')
    h.stored = { workspaces: agreed(1, 'W1') }
    const answer = index([meta('workspaces', 1, 'W1'), meta('tabs.wa', 1, 'TA'), meta('tabs.wb', 1, 'TB')])
    const list = deferred<Result<ProfileIndexEntry[]>>()
    api.listProfiles.mockReturnValueOnce(list.promise).mockResolvedValue(answer)
    api.getSection.mockReturnValue(never())
    const { ex } = make()
    emptyTabs(ex, 'tabs.wb')
    await flush()
    list.resolve(answer)
    await flush()
    expect(api.getSection.mock.calls.map((c) => c[2])).toEqual(['tabs.wa', 'tabs.wb'])
    expect(puts()).toEqual([])
  })

  // #17 §4.6
  it('a held report whose index goes stale during the settle waits for the next index', async () => {
    const lists = [deferred<Result<ProfileIndexEntry[]>>(), deferred<Result<ProfileIndexEntry[]>>()]
    api.listProfiles.mockReturnValueOnce(lists[0].promise).mockReturnValueOnce(lists[1].promise).mockReturnValue(never())
    let reconnected = false
    const { ex, env } = make(null, {
      onStatus: (s) => {
        if (reconnected || s.sections['tabs.w1'] === undefined) return
        reconnected = true
        ex.onReconnected()
      },
    })
    const delivered = () => store.saveSection.mock.calls.filter((c) => c[1] === 'tabs.w2').map((c) => c[2].currentHash)
    env.reachable = false
    ex.onSection({ key: 'tabs.w2', hash: 'X', payload: {} }) // gives `tabs.w2` a state
    emptyTabs(ex, 'tabs.w1', 'E1')
    emptyTabs(ex, 'tabs.w2', 'E2')
    env.reachable = true
    ex.syncNow()
    await flush()
    lists[0].resolve(index([]))
    await flush()
    expect(reconnected).toBe(true)
    expect(api.listProfiles).toHaveBeenCalledTimes(2)
    expect(delivered()).toEqual(['X'])
    lists[1].resolve(index([]))
    await flush()
    expect(api.putSection.mock.calls.filter((c) => c[2] === 'tabs.w2').map((c) => c[3].hash)).toEqual(['E2'])
  })

  // #19 §4.7
  it('a held report survives a newer one whose judgement throws', async () => {
    const list = deferred<Result<ProfileIndexEntry[]>>()
    api.listProfiles.mockReturnValueOnce(list.promise).mockReturnValue(never())
    let boom: 'armed' | 'thrown' | null = null
    const { ex } = make(null, {
      initialDirection: () => {
        if (boom !== 'armed') return 'push'
        boom = 'thrown'
        throw new Error('boom')
      },
      onStatus: (s) => {
        if (boom !== null || s.sections['tabs.w1'] === undefined) return
        boom = 'armed'
        emptyTabs(ex, 'tabs.w1', 'E2')
      },
    })
    emptyTabs(ex, 'tabs.w1', 'E1')
    await flush()
    list.resolve(index([meta('tabs.w1', 1, 'T1')]))
    await flush()
    expect(boom).toBe('thrown')
    expect(api.putSection.mock.calls.map((c) => [c[2], c[3].hash])).toEqual([['tabs.w1', 'E1']])
  })
})

describe('the end of the period', () => {
  /** An index was accepted while a `hosts` push is out; then a held report asks for a second index, and everything
   *  but that request is cleared away. */
  async function onlyReindexLeft() {
    h.stored = { hosts: { base: { rev: 1, hash: 'H1' }, currentHash: 'H2' } }
    api.listProfiles.mockResolvedValue(index([meta('hosts', 1, 'H1')]))
    const put = deferred<{ kind: 'applied'; rev: number }>()
    api.putSection.mockReturnValueOnce(put.promise)
    const run = make('push')
    run.ex.onSection({ key: 'hosts', hash: 'H2', payload: {} })
    run.ex.onReconnected()
    await flush()
    const second = deferred<Result<ProfileIndexEntry[]>>()
    api.listProfiles.mockReturnValueOnce(second.promise)
    emptyTabs(run.ex, 'tabs.w5')
    await flush()
    run.ex.onSection({ key: 'tabs.w5', hash: null, payload: null }) // supersedes the held one; no state is made
    put.resolve({ kind: 'applied', rev: 2 })
    await flush()
    expect(api.listProfiles).toHaveBeenCalledTimes(2)
    expect(run.settled).not.toHaveBeenCalled()
    return { ...run, second }
  }

  // #7 §4.4
  it('a blocked host ends nothing; the period ends once after a reconnect', async () => {
    const { ex, settled, second } = await onlyReindexLeft()
    second.resolve(failure('unauthorized'))
    await flush()
    expect(settled).not.toHaveBeenCalled()
    api.listProfiles.mockResolvedValue(index([meta('hosts', 2, 'H2')]))
    ex.onReconnected()
    await flush()
    expect(settled).toHaveBeenCalledTimes(1)
  })

  // #7 §4.4
  it('a profile that is gone ends nothing, syncNow included', async () => {
    const { ex, settled, second, problems } = await onlyReindexLeft()
    second.resolve(index([], 'p_ffffffffffff'))
    await flush()
    expect(problems).toContain('profile-gone')
    ex.syncNow()
    await flush()
    expect(settled).not.toHaveBeenCalled()
  })

  /** One section, already agreed with the SOT: the first index ends the period. */
  function allAgreed(): void {
    h.stored = { hosts: agreed(1, 'H1') }
    api.listProfiles.mockResolvedValue(index([meta('hosts', 1, 'H1')]))
  }

  // #8 §4.2
  it('a dispose inside onInitialSettled stops the re-check: no stale-direction', async () => {
    allAgreed()
    const settled = vi.fn(() => {
      ex.dispose() // the direction is NOT cleared
    })
    const { ex, problems } = make('pull', { onInitialSettled: settled })
    ex.onReconnected()
    await flush()
    expect(settled).toHaveBeenCalledTimes(1)
    expect(problems).not.toContain('stale-direction')
  })

  it('a dispose inside onProblem(stale-direction) is the last the outside hears: the direction is not handed back (#4484)', async () => {
    allAgreed()
    const after: string[] = []
    let gone = false
    const hear = (what: string) => void (gone && after.push(what))
    const settled = vi.fn(() => hear('settled')) // the direction is NOT cleared → stale at once
    const { ex } = make('pull', {
      onInitialSettled: settled,
      onStatus: () => hear('status'),
      onProblem: (p) => {
        hear(p.kind)
        if (p.kind !== 'stale-direction') return
        ex.dispose()
        gone = true
      },
    })
    ex.onReconnected()
    await flush()
    expect(gone).toBe(true)
    expect(after).toEqual([])
    expect(settled).toHaveBeenCalledTimes(1) // the end of the period
  })

  // #13 §4.3
  it('the period is already over when onInitialSettled re-enters through syncNow', async () => {
    allAgreed()
    const settled = vi.fn(() => {
      dir.value = null
      if (settled.mock.calls.length === 1) ex.syncNow()
    })
    const { ex, dir, problems } = make('pull', { onInitialSettled: settled })
    ex.onReconnected()
    await flush()
    expect(settled).toHaveBeenCalledTimes(1)
    expect(problems).not.toContain('stale-direction')
  })

  // #20 §4.3
  it('a direction that reappears after the period is handed back even under a schema lock', async () => {
    allAgreed()
    const { ex, dir, settled, problems } = make('pull')
    ex.onReconnected()
    await flush()
    expect(settled).toHaveBeenCalledTimes(1)
    api.listProfiles.mockResolvedValue(index([{ ...meta('hosts', 2, 'H2'), fingerprint: 'fp-future', ordinal: 9 }]))
    ex.onReconnected()
    await flush()
    expect(ex.status().schemaLock).not.toBeNull()
    dir.value = 'push'
    ex.syncNow()
    await flush()
    expect(settled).toHaveBeenCalledTimes(2)
    expect(problems.filter((p) => p === 'stale-direction')).toHaveLength(1)
  })

  // #11 §4.4
  it('an orphan delete still out keeps the period open', async () => {
    h.stored = { workspaces: agreed(1, 'W1') }
    api.listProfiles.mockResolvedValue(index([meta('workspaces', 1, 'W1'), meta('tabs.w7', 3, 'T7')]))
    const del = deferred<{ kind: 'applied'; rev: number }>()
    api.deleteSection.mockReturnValue(del.promise)
    const { ex, settled } = make('push')
    ex.onReconnected()
    await flush()
    expect(api.deleteSection).toHaveBeenCalledTimes(1)
    expect(settled).not.toHaveBeenCalled()
    del.resolve({ kind: 'applied', rev: 4 })
    await flush()
    expect(settled).toHaveBeenCalledTimes(1)
  })

  // #12 §4.1
  it('the direction is first asked, once, after the section store was restored and retired sections dropped', () => {
    projections.isRetiredSection.mockImplementation((key) => key === 'hosts')
    h.stored = { hosts: agreed(1, 'H1'), settings: agreed(1, 'S1') }
    const log: string[] = []
    store.loadSectionStore.mockImplementation((profileId) => {
      log.push('load')
      return { profileId, sections: h.stored } as never
    })
    store.dropSection.mockImplementation((_p, key) => {
      log.push(`drop:${key}`)
      return 'ok'
    })
    make(null, {
      initialDirection: () => {
        log.push('direction')
        return 'push'
      },
    })
    expect(log).toEqual(['load', 'drop:hosts', 'direction'])
  })
})

// #16 §4.8
describe('the order in which an index lands', () => {
  function recordWrites(): string[] {
    const writes: string[] = []
    api.putSection.mockImplementation(async (_h, _p, key) => {
      writes.push(`put:${key}`)
      return { kind: 'applied', rev: 9 }
    })
    return writes
  }

  /** `workspaces` and `hosts` agree with the SOT, which also holds the orphan `tabs.w7`. */
  const listed = [meta('hosts', 1, 'H1'), meta('workspaces', 1, 'W1'), meta('tabs.w7', 3, 'T7')]

  /** While the next index is out: `hosts` is edited and a placeholder of a workspace made here is held. */
  async function landWithHeld(ex: Executor): Promise<void> {
    const list = deferred<Result<ProfileIndexEntry[]>>()
    api.listProfiles.mockReturnValueOnce(list.promise).mockReturnValue(never()) // no later index: only this landing is observed
    ex.onReconnected()
    await flush()
    ex.onSection({ key: 'hosts', hash: 'H2', payload: {} })
    emptyTabs(ex, 'tabs.w5')
    await flush()
    list.resolve(index(listed))
    await flush()
  }

  it('delivering a held report already sweeps orphans: the delete goes out before the other writes', async () => {
    h.stored = { hosts: agreed(1, 'H1'), workspaces: agreed(1, 'W1') }
    const writes = recordWrites()
    api.deleteSection.mockImplementation(async (_h, _p, key) => {
      writes.push(`delete:${key}`)
      return { kind: 'applied', rev: 4 }
    })
    const { ex } = make('push')
    await landWithHeld(ex)
    expect(writes).toEqual(['delete:tabs.w7', 'put:hosts'])
  })

  it('an orphan delete that failed is retryable already when the held report is delivered', async () => {
    h.stored = { hosts: agreed(1, 'H1'), workspaces: agreed(1, 'W1') }
    const writes = recordWrites()
    api.listProfiles.mockResolvedValue(index(listed))
    const { ex } = make('push')
    ex.onReconnected()
    await flush()
    expect(api.deleteSection).toHaveBeenCalledTimes(1)
    api.deleteSection.mockImplementation(async (_h, _p, key) => {
      writes.push(`delete:${key}`)
      return { kind: 'applied', rev: 4 }
    })
    await landWithHeld(ex)
    expect(writes).toEqual(['delete:tabs.w7', 'put:hosts'])
  })

  it('held reports are delivered, then the section set is reported, then the answer counts as a success', async () => {
    setWorkspaces('w5')
    h.stored = { workspaces: agreed(1, 'W1') }
    const answer = index([meta('workspaces', 1, 'W1'), meta('tabs.w5', 3, 'E'), meta('tabs.w7', 3, 'T7')])
    const list = deferred<Result<ProfileIndexEntry[]>>()
    api.listProfiles.mockReturnValueOnce(list.promise).mockResolvedValue(answer)
    api.deleteSection.mockReturnValue(never())
    const log: string[] = []
    const note = (entry: string): void => void (log.includes(entry) || log.push(entry))
    // `push` and a SOT that holds the same empty tabs: the held report is delivered and agrees at once
    const { ex } = make('push', {
      onProblem: (p) => note(p.kind),
      onStatus: (s) => {
        if (s.detail['tabs.w5']?.rev === 3) note('delivered')
        if (s.lastSuccessAt !== null) note('success')
      },
    })
    emptyTabs(ex, 'tabs.w5')
    await flush()
    list.resolve(answer)
    await flush()
    expect(log).toEqual(['delivered', 'sections-unrendered', 'success'])
  })
})
