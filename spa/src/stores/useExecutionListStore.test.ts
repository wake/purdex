// spa/src/stores/useExecutionListStore.test.ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  LIST_REFRESH_DEBOUNCE_MS,
  resetExecutionListForTests,
  startExecutionListInvalidation,
  useExecutionListStore,
} from './useExecutionListStore'
import { startNexHostInvalidation, useNexHostStore, type NexHostEntry } from './useNexHostStore'
import { useHostStore } from './useHostStore'
import { subscriptionSlots, capFor } from '../lib/nex/subscription-slots'
import { SITE_STREAM_KINDS } from '../lib/nex/execution-list-effects'
import { NexApiError, type ExecutionSummary, type ExecutionsPage } from '../lib/nex/types'
import type { NexInfo } from '../lib/host-api'
import * as api from '../lib/nex/nex-api'
import * as sse from '../lib/nex/nex-sse'
import type { NexSseOptions } from '../lib/nex/nex-sse'
import { SseParser } from '../lib/nex/sse-parser'
import { useExecutionStore } from './useExecutionStore'
import sitewidePeerSse from '../lib/nex/__fixtures__/peer-mailbox/event-peer-message.sitewide.sse?raw'

vi.mock('../lib/nex/nex-api', () => ({ listExecutions: vi.fn() }))
vi.mock('../lib/nex/nex-sse', () => ({ openNexSse: vi.fn() }))
// The nex host effects read the daemon's /api/info (#4038); no test here has a daemon, so it fails as it would with none.
vi.mock('../lib/host-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-api')>()), fetchInfo: () => Promise.reject(new Error('no network')) }))

const A = 'host-a'
const B = 'host-b'

const row = (id: string): ExecutionSummary =>
  ({ id, state: 'idle', provider: 'claude', principal_id: 'p', cwd: '/w', mount_kind: 'dev', brief: 'b', labels: {}, created_at: 0, updated_at: 0, duration_ms: null, event_count: 0, observers: 0, archived: false }) as ExecutionSummary
const page = (...ids: string[]): ExecutionsPage => ({ items: ids.map(row), next_cursor: '' })

const nexInfo = (ready: boolean): NexInfo => ({ configured: true, mounted: true, ready, init_error: '', effective: null })
const nexEntry = (ready: boolean, fingerprint = '1:1:'): NexHostEntry =>
  ({ info: nexInfo(ready), capabilities: null, phase: ready ? 'ready' : 'unavailable', error: null, fetchedAt: 1, generation: 1, fingerprint })

const setNexReady = (hostId: string, ready: boolean) =>
  useNexHostStore.setState((s) => ({ byHost: { ...s.byHost, [hostId]: nexEntry(ready) } }))

interface OpenedSse { opts: NexSseOptions; close: ReturnType<typeof vi.fn<() => void>> }
let opened: OpenedSse[]
const sseFor = (hostId: string): OpenedSse => {
  const found = [...opened].reverse().find((o) => o.opts.hostId === hostId)
  if (!found) throw new Error(`no SSE opened for ${hostId}`)
  return found
}
const frame = (id: string | null = null) => ({ id, event: 'execution.updated', data: '{}' })

type Deferred = { resolve: (p: ExecutionsPage) => void; reject: (e: unknown) => void }
const deferList = (): Deferred => {
  const d = {} as Deferred
  vi.mocked(api.listExecutions).mockImplementationOnce(() => new Promise<ExecutionsPage>((resolve, reject) => { d.resolve = resolve; d.reject = reject }))
  return d
}

const flush = () => vi.advanceTimersByTimeAsync(0)
const cache = (hostId: string) => useExecutionListStore.getState().byHost[hostId]
const listCallsFor = (hostId: string) => vi.mocked(api.listExecutions).mock.calls.filter((c) => c[0] === hostId).length

let stopWatchers: () => void

describe('useExecutionListStore', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    opened = []
    subscriptionSlots.resetForTests()
    resetExecutionListForTests()
    useExecutionListStore.setState({ byHost: {} })
    useNexHostStore.setState({ byHost: { [A]: nexEntry(true), [B]: nexEntry(true) } })
    useHostStore.setState({
      hosts: {
        [A]: { id: A, name: 'A', ip: '1', port: 1, token: 't', order: 0 },
        [B]: { id: B, name: 'B', ip: '2', port: 2, token: 't', order: 1 },
      },
      hostOrder: [A, B],
      activeHostId: A,
      runtime: {},
    })
    vi.mocked(sse.openNexSse).mockReset().mockImplementation((o) => {
      const h: OpenedSse = { opts: o, close: vi.fn<() => void>() }
      opened.push(h)
      return { close: h.close }
    })
    vi.mocked(api.listExecutions).mockReset().mockResolvedValue(page('exc_1'))
    vi.spyOn(subscriptionSlots, 'reserve')
    vi.spyOn(subscriptionSlots, 'unreserve')
    const stopNex = startNexHostInvalidation()
    const stopList = startExecutionListInvalidation()
    stopWatchers = () => { stopNex(); stopList() }
  })
  afterEach(() => {
    stopWatchers()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('two subscribers share one SSE and one reservation; the last unsubscribe closes and unreserves but keeps the rows', async () => {
    const u1 = useExecutionListStore.getState().subscribe(A)
    const u2 = useExecutionListStore.getState().subscribe(A)
    expect(sse.openNexSse).toHaveBeenCalledTimes(1)
    expect(sseFor(A).opts.url.split('?')[0]).toBe('/api/nex/v1/events')
    expect(subscriptionSlots.reserve).toHaveBeenCalledTimes(1)
    expect(subscriptionSlots.reserve).toHaveBeenCalledWith(A, 'site-wide')
    expect(capFor(A)).toBe(3)
    expect(api.listExecutions).toHaveBeenCalledTimes(1)
    expect(api.listExecutions).toHaveBeenCalledWith(A, { includeArchived: false, limit: 500 })
    expect(cache(A).phase).toBe('loading')

    await flush()
    expect(cache(A).phase).toBe('ready')
    expect(cache(A).items.map((r) => r.id)).toEqual(['exc_1'])

    u1()
    expect(sseFor(A).close).not.toHaveBeenCalled()
    expect(subscriptionSlots.unreserve).not.toHaveBeenCalled()

    u2()
    expect(sseFor(A).close).toHaveBeenCalledTimes(1)
    expect(subscriptionSlots.unreserve).toHaveBeenCalledTimes(1)
    expect(capFor(A)).toBe(4)
    expect(cache(A).phase).toBe('ready')
    expect(cache(A).items.map((r) => r.id)).toEqual(['exc_1'])
  })

  it('unsubscribe is idempotent per token', () => {
    const u1 = useExecutionListStore.getState().subscribe(A)
    const u2 = useExecutionListStore.getState().subscribe(A)
    u1()
    u1()
    u1()
    expect(sseFor(A).close).not.toHaveBeenCalled()
    u2()
    expect(sseFor(A).close).toHaveBeenCalledTimes(1)
    u2()
    expect(sseFor(A).close).toHaveBeenCalledTimes(1)
    expect(subscriptionSlots.unreserve).toHaveBeenCalledTimes(1)
  })

  it('frames are coalesced into one debounced refetch', async () => {
    useExecutionListStore.getState().subscribe(A)
    await flush()
    expect(api.listExecutions).toHaveBeenCalledTimes(1)

    sseFor(A).opts.onFrame(frame())
    sseFor(A).opts.onFrame(frame())
    sseFor(A).opts.onFrame(frame())
    await vi.advanceTimersByTimeAsync(LIST_REFRESH_DEBOUNCE_MS - 1)
    expect(api.listExecutions).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(api.listExecutions).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(LIST_REFRESH_DEBOUNCE_MS)
    expect(api.listExecutions).toHaveBeenCalledTimes(2)
  })

  // Phase E: the site-level stream (`/api/nex/v1/events`) opens with no `kind=`
  // filter, so a title-only event still reaches it. onFrame reacts on any
  // frame regardless of `event`/`data` (execution-list-effects.ts:169-176) —
  // this frame's payload is stripped (`data: ''`) to prove the refetch it
  // schedules never depended on reading it.
  it('a site-level execution.title_changed frame (payload stripped) schedules a debounced refetch', async () => {
    useExecutionListStore.getState().subscribe(A)
    await flush()
    expect(api.listExecutions).toHaveBeenCalledTimes(1)

    sseFor(A).opts.onFrame({ id: null, event: 'execution.title_changed', data: '' })
    await vi.advanceTimersByTimeAsync(LIST_REFRESH_DEBOUNCE_MS - 1)
    expect(api.listExecutions).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(api.listExecutions).toHaveBeenCalledTimes(2)
  })

  // #1866: the site stream used to carry every frame of every execution —
  // token deltas and raw provider frames included — and each one pushed the
  // trailing debounce back, so a host with one streaming worker never
  // refreshed its list. It now asks only for the kinds that can change a row.
  it('the site stream asks only for the kinds that can change a list row', () => {
    useExecutionListStore.getState().subscribe(A)
    const url = new URL(sseFor(A).opts.url, 'http://x')
    expect(url.pathname).toBe('/api/nex/v1/events')
    const kinds = url.searchParams.getAll('kind')
    expect(kinds).toEqual([...SITE_STREAM_KINDS])
    // peer_message (Nexen v0.20.0): a peer-created turn publishes it instead of
    // execution.message_accepted, and it changes turn_count on the row.
    // execution.state_changed (Nexen v0.23.0): the row's running -> idle, which no other kind announces.
    for (const k of ['execution.running', 'execution.terminal', 'permission.requested', 'permission.resolved', 'tool_use', 'task_end', 'execution.archived', 'result', 'peer_message', 'execution.state_changed']) {
      expect(kinds).toContain(k)
    }
    for (const k of ['stream_event', 'stream_snapshot', 'lease.renewed', 'assistant', 'user', 'system', 'rate_limit_event', 'control_request']) {
      expect(kinds).not.toContain(k)
    }
  })

  // Peer mailbox spec §7: a peer wake moves a row (idle → running) with no
  // execution.message_accepted, so the list must hear peer_message. The
  // site-wide frame is stripped (msg_id / template_version / turn_id only) and
  // only refreshes the list — no pane's reducer sees it, no turn opens.
  it('the recorded site-wide peer_message frame schedules a refetch and reaches no pane', async () => {
    useExecutionListStore.getState().subscribe(A)
    await flush()
    expect(api.listExecutions).toHaveBeenCalledTimes(1)
    const parser = new SseParser()
    // The capture stops after `data:`; the dispatching blank line is the next byte on the wire.
    const frames = [...parser.push(sitewidePeerSse), ...parser.push('\n')]
    expect(frames).toEqual([{ id: '9', event: 'peer_message', data: expect.stringContaining('"turn_id"') }])

    const panes = useExecutionStore.getState().executions
    sseFor(A).opts.onFrame(frames[0])
    expect(cache(A).lastSeq).toBe(9)
    await vi.advanceTimersByTimeAsync(LIST_REFRESH_DEBOUNCE_MS)
    expect(api.listExecutions).toHaveBeenCalledTimes(2)
    expect(useExecutionStore.getState().executions).toBe(panes)
  })

  it('noise frames from a server that ignores kind= neither schedule nor postpone a refetch, but still advance lastSeq', async () => {
    useExecutionListStore.getState().subscribe(A)
    await flush()
    expect(api.listExecutions).toHaveBeenCalledTimes(1)
    const { opts } = sseFor(A)

    opts.onFrame({ id: '10', event: 'permission.requested', data: '{}' })
    // A worker keeps streaming: token deltas and raw frames every 100 ms.
    for (let t = 0; t < 4; t++) {
      await vi.advanceTimersByTimeAsync(100)
      opts.onFrame({ id: null, event: 'stream_event', data: '{}' })
      opts.onFrame({ id: String(11 + t), event: 'assistant', data: '{}' })
    }
    await vi.advanceTimersByTimeAsync(100)
    expect(api.listExecutions).toHaveBeenCalledTimes(2)
    expect(cache(A).lastSeq).toBe(14)

    for (let t = 0; t < 10; t++) {
      opts.onFrame({ id: null, event: 'stream_event', data: '{}' })
      opts.onFrame({ id: null, event: 'stream_snapshot', data: '{}' })
      opts.onFrame({ id: String(20 + t), event: 'user', data: '{}' })
      await vi.advanceTimersByTimeAsync(100)
    }
    await vi.advanceTimersByTimeAsync(LIST_REFRESH_DEBOUNCE_MS)
    expect(api.listExecutions).toHaveBeenCalledTimes(2)
  })

  it('a durable frame id advances lastSeq and is replayed as Last-Event-ID on reconnect', () => {
    useExecutionListStore.getState().subscribe(A)
    const { opts } = sseFor(A)
    expect(opts.getLastEventId()).toBeNull()

    opts.onFrame(frame(null))
    expect(cache(A).lastSeq).toBeNull()
    opts.onFrame(frame('7'))
    opts.onFrame(frame('5'))
    opts.onFrame(frame(null))
    expect(cache(A).lastSeq).toBe(7)
    expect(opts.getLastEventId()).toBe(7)
  })

  it('reconnecting then open refetches', async () => {
    useExecutionListStore.getState().subscribe(A)
    await flush()
    const { opts } = sseFor(A)
    opts.onStatus('connecting')
    opts.onStatus('open')
    await vi.advanceTimersByTimeAsync(LIST_REFRESH_DEBOUNCE_MS)
    expect(api.listExecutions).toHaveBeenCalledTimes(1)

    opts.onStatus('reconnecting')
    opts.onStatus('open')
    await vi.advanceTimersByTimeAsync(LIST_REFRESH_DEBOUNCE_MS)
    expect(api.listExecutions).toHaveBeenCalledTimes(2)
  })

  it('not info-ready: subscribe opens nothing; readiness flipping true opens exactly once', () => {
    setNexReady(A, false)
    useExecutionListStore.getState().subscribe(A)
    useExecutionListStore.getState().subscribe(A)
    expect(sse.openNexSse).not.toHaveBeenCalled()
    expect(api.listExecutions).not.toHaveBeenCalled()
    expect(subscriptionSlots.reserve).not.toHaveBeenCalled()
    expect(cache(A).phase).toBe('idle')

    setNexReady(A, true)
    expect(sse.openNexSse).toHaveBeenCalledTimes(1)
    expect(subscriptionSlots.reserve).toHaveBeenCalledTimes(1)
    expect(api.listExecutions).toHaveBeenCalledTimes(1)

    setNexReady(A, true)
    expect(sse.openNexSse).toHaveBeenCalledTimes(1)
  })

  it('readiness turning false invalidates an in-flight fetch and pending debounce', async () => {
    const first = deferList()
    useExecutionListStore.getState().subscribe(A)
    sseFor(A).opts.onFrame(frame())

    setNexReady(A, false)
    expect(sseFor(A).close).toHaveBeenCalledTimes(1)
    expect(subscriptionSlots.unreserve).toHaveBeenCalledTimes(1)

    first.resolve(page('stale'))
    await flush()
    expect(cache(A).items).toEqual([])
    expect(cache(A).phase).toBe('idle')

    await vi.advanceTimersByTimeAsync(LIST_REFRESH_DEBOUNCE_MS)
    expect(api.listExecutions).toHaveBeenCalledTimes(1)
  })

  it('host fingerprint change drops cached rows and reconnects only after the new host is ready', async () => {
    useExecutionListStore.getState().subscribe(A)
    await flush()
    sseFor(A).opts.onFrame(frame('9'))
    expect(cache(A).items).toHaveLength(1)
    expect(cache(A).lastSeq).toBe(9)

    useHostStore.setState((s) => ({ hosts: { ...s.hosts, [A]: { ...s.hosts[A], ip: '9.9.9.9' } } }))
    expect(sseFor(A).close).toHaveBeenCalledTimes(1)
    expect(subscriptionSlots.unreserve).toHaveBeenCalledTimes(1)
    expect(cache(A).items).toEqual([])
    expect(cache(A).lastSeq).toBeNull()
    expect(cache(A).phase).toBe('idle')
    expect(sse.openNexSse).toHaveBeenCalledTimes(1)

    setNexReady(A, true)
    expect(sse.openNexSse).toHaveBeenCalledTimes(2)
    expect(subscriptionSlots.reserve).toHaveBeenCalledTimes(2)
    expect(sseFor(A).opts.getLastEventId()).toBeNull()
    expect(listCallsFor(A)).toBe(2)
  })

  it('identity change with a live subscriber re-ensures nex readiness and reopens once it is ready', async () => {
    const realEnsure = useNexHostStore.getState().ensure
    const ensure = vi.fn<(hostId: string) => Promise<void>>().mockResolvedValue(undefined)
    useNexHostStore.setState({ ensure })
    try {
      useExecutionListStore.getState().subscribe(A)
      await flush()
      expect(sse.openNexSse).toHaveBeenCalledTimes(1)

      // The nex-host watcher (registered first, as in main.tsx) has already
      // dropped A's entry when ours runs, so `ensure` fetches fresh info.
      useHostStore.setState((s) => ({ hosts: { ...s.hosts, [A]: { ...s.hosts[A], token: 'rotated' } } }))
      expect(useNexHostStore.getState().byHost[A]).toBeUndefined()
      expect(ensure).toHaveBeenCalledTimes(1)
      expect(ensure).toHaveBeenCalledWith(A)
      expect(sse.openNexSse).toHaveBeenCalledTimes(1)

      // The fresh info lands ready → the readiness watcher reopens exactly once.
      setNexReady(A, true)
      expect(sse.openNexSse).toHaveBeenCalledTimes(2)
      expect(listCallsFor(A)).toBe(2)
      setNexReady(A, true)
      expect(sse.openNexSse).toHaveBeenCalledTimes(2)
    } finally {
      useNexHostStore.setState({ ensure: realEnsure })
    }
  })

  it('identity change without a subscriber does not re-ensure nex readiness', async () => {
    const realEnsure = useNexHostStore.getState().ensure
    const ensure = vi.fn<(hostId: string) => Promise<void>>().mockResolvedValue(undefined)
    useNexHostStore.setState({ ensure })
    try {
      const unsubscribe = useExecutionListStore.getState().subscribe(A)
      await flush()
      unsubscribe()
      useHostStore.setState((s) => ({ hosts: { ...s.hosts, [A]: { ...s.hosts[A], token: 'rotated' } } }))
      expect(cache(A).items).toEqual([])
      expect(ensure).not.toHaveBeenCalled()
    } finally {
      useNexHostStore.setState({ ensure: realEnsure })
    }
  })

  it('a host removed and re-added with a new identity mid-fetch does not commit the old daemon rows', async () => {
    const first = deferList()
    useExecutionListStore.getState().subscribe(A)

    useHostStore.setState((s) => {
      const hosts = { ...s.hosts }
      delete hosts[A]
      return { hosts }
    })
    useHostStore.setState((s) => ({ hosts: { ...s.hosts, [A]: { id: A, name: 'A', ip: '9.9.9.9', port: 1, token: 't', order: 0 } } }))

    first.resolve(page('old-daemon'))
    await flush()
    expect(cache(A).items).toEqual([])
    expect(cache(A).phase).not.toBe('ready')
  })

  it('clearHost while subscribed drops data, releases the lane, and later readiness reopens exactly once', async () => {
    useExecutionListStore.getState().subscribe(A)
    await flush()
    sseFor(A).opts.onFrame(frame('3'))
    expect(cache(A).items).toHaveLength(1)

    useExecutionListStore.getState().clearHost(A)
    useNexHostStore.setState((s) => {
      const byHost = { ...s.byHost }
      delete byHost[A]
      return { byHost }
    })
    expect(cache(A)).toBeUndefined()
    expect(sseFor(A).close).toHaveBeenCalledTimes(1)
    expect(subscriptionSlots.unreserve).toHaveBeenCalledTimes(1)
    expect(capFor(A)).toBe(4)

    setNexReady(A, true)
    expect(sse.openNexSse).toHaveBeenCalledTimes(2)
    expect(subscriptionSlots.reserve).toHaveBeenCalledTimes(2)
    expect(sseFor(A).opts.getLastEventId()).toBeNull()
    await flush()
    expect(cache(A).items).toHaveLength(1)
    setNexReady(A, true)
    expect(sse.openNexSse).toHaveBeenCalledTimes(2)
  })

  it('terminal SSE close releases the reserved lane and does not double-unreserve on cleanup', async () => {
    const unsubscribe = useExecutionListStore.getState().subscribe(A)
    await flush()
    expect(capFor(A)).toBe(3)

    sseFor(A).opts.onStatus('closed', new NexApiError(503, 'nex_unavailable', 'init failed'))
    expect(subscriptionSlots.unreserve).toHaveBeenCalledTimes(1)
    expect(capFor(A)).toBe(4)
    expect(cache(A).phase).toBe('error')
    expect(cache(A).error).toBe('nex_unavailable')
    expect(cache(A).items).toHaveLength(1)

    useExecutionListStore.getState().refetch(A)
    expect(sse.openNexSse).toHaveBeenCalledTimes(2)
    expect(subscriptionSlots.reserve).toHaveBeenCalledTimes(2)
    expect(capFor(A)).toBe(3)
    await flush()
    expect(cache(A).phase).toBe('ready')
    expect(cache(A).error).toBeNull()

    sseFor(A).opts.onStatus('closed', new Error('nex sse: HTTP 401'))
    expect(subscriptionSlots.unreserve).toHaveBeenCalledTimes(2)
    expect(cache(A).error).toBe('nex sse: HTTP 401')

    unsubscribe()
    expect(subscriptionSlots.unreserve).toHaveBeenCalledTimes(2)
    expect(capFor(A)).toBe(4)
  })

  it('a synchronous terminal close from openNexSse leaves no handle, releases the lane and does not fetch', async () => {
    // Mocked: the stream reports `closed` + error before openNexSse returns.
    const closeMock = vi.fn<() => void>()
    vi.mocked(sse.openNexSse).mockImplementationOnce((o) => {
      o.onStatus('closed', new NexApiError(0, 'host_removed', 'host removed'))
      return { close: closeMock }
    })
    useExecutionListStore.getState().subscribe(A)
    expect(sse.openNexSse).toHaveBeenCalledTimes(1)
    expect(api.listExecutions).not.toHaveBeenCalled()
    expect(capFor(A)).toBe(4)
    expect(subscriptionSlots.reserve).toHaveBeenCalledTimes(1)
    expect(subscriptionSlots.unreserve).toHaveBeenCalledTimes(1)
    expect(closeMock).toHaveBeenCalledTimes(1)
    expect(cache(A).phase).toBe('error')
    expect(cache(A).error).toBe('host_removed')

    // No handle was kept: refetch re-opens (not just re-fetches) and re-reserves.
    useExecutionListStore.getState().refetch(A)
    expect(sse.openNexSse).toHaveBeenCalledTimes(2)
    expect(subscriptionSlots.reserve).toHaveBeenCalledTimes(2)
    expect(capFor(A)).toBe(3)
    expect(api.listExecutions).toHaveBeenCalledTimes(1)
    await flush()
    expect(cache(A).phase).toBe('ready')
    expect(cache(A).error).toBeNull()
  })

  it('the real openNexSse closing synchronously for a removed host leaves no handle, releases the lane and does not fetch', async () => {
    const actual = await vi.importActual<typeof sse>('../lib/nex/nex-sse')
    vi.mocked(sse.openNexSse).mockImplementationOnce(actual.openNexSse)
    // Host gone from the host store (nex info still says ready — the window
    // between removal and the nex-host watcher catching up).
    useHostStore.setState((s) => {
      const hosts = { ...s.hosts }
      delete hosts[A]
      return { hosts }
    })
    useExecutionListStore.getState().subscribe(A)
    expect(sse.openNexSse).toHaveBeenCalledTimes(1)
    expect(api.listExecutions).not.toHaveBeenCalled()
    expect(capFor(A)).toBe(4)
    expect(subscriptionSlots.unreserve).toHaveBeenCalledTimes(1)
    expect(cache(A).phase).toBe('error')
    expect(cache(A).error).toBe('host_removed')

    useExecutionListStore.getState().refetch(A)
    expect(sse.openNexSse).toHaveBeenCalledTimes(2)
    expect(subscriptionSlots.reserve).toHaveBeenCalledTimes(2)
    expect(capFor(A)).toBe(3)
  })

  it('a non-error closed status (our own close) is not treated as terminal', async () => {
    const unsubscribe = useExecutionListStore.getState().subscribe(A)
    await flush()
    const { opts } = sseFor(A)
    unsubscribe()
    opts.onStatus('closed')
    expect(cache(A).phase).toBe('ready')
    expect(cache(A).error).toBeNull()
  })

  it('stale fetch after generation bump is ignored', async () => {
    const first = deferList()
    useExecutionListStore.getState().subscribe(A)
    setNexReady(A, false)
    const second = deferList()
    setNexReady(A, true)
    expect(api.listExecutions).toHaveBeenCalledTimes(2)

    first.resolve(page('stale'))
    await flush()
    expect(cache(A).items).toEqual([])

    second.resolve(page('fresh'))
    await flush()
    expect(cache(A).items.map((r) => r.id)).toEqual(['fresh'])
    expect(cache(A).phase).toBe('ready')
  })

  it('a fetch failure surfaces the error code and keeps the previous rows', async () => {
    useExecutionListStore.getState().subscribe(A)
    await flush()
    const failing = deferList()
    useExecutionListStore.getState().refetch(A)
    failing.reject(new NexApiError(503, 'nex_unavailable', 'down'))
    await flush()
    expect(cache(A).phase).toBe('error')
    expect(cache(A).error).toBe('nex_unavailable')
    expect(cache(A).items).toHaveLength(1)
  })

  it('a truncated walk commits its rows ready with truncated, a later complete walk clears it, an error keeps it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(api.listExecutions).mockImplementation(async (_h, opts) => {
      const n = Number(opts?.cursor ?? 0)
      return { items: [row(`exc_${n}`)], next_cursor: String(n + 1) }
    })
    useExecutionListStore.getState().subscribe(A)
    await flush()
    expect(cache(A).phase).toBe('ready')
    expect(cache(A).truncated).toBe(true)
    expect(warn).toHaveBeenCalledWith('nex: executions list truncated', { hostId: A, pageLimit: 500, maxPages: 20 })
    expect(cache(A).items.length).toBeGreaterThan(0)
    const count = cache(A).items.length

    vi.mocked(api.listExecutions).mockReset().mockRejectedValue(new NexApiError(503, 'nex_unavailable', 'down'))
    useExecutionListStore.getState().refetch(A)
    await flush()
    expect(cache(A).phase).toBe('error')
    expect(cache(A).truncated).toBe(true)
    expect(cache(A).items).toHaveLength(count)

    vi.mocked(api.listExecutions).mockReset().mockResolvedValue(page('exc_1'))
    useExecutionListStore.getState().refetch(A)
    await flush()
    expect(cache(A).phase).toBe('ready')
    expect(cache(A).truncated).toBe(false)
  })

  it('a repeated cursor commits the fetched rows ready, not truncated, and warns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(api.listExecutions).mockResolvedValue({ items: [row('exc_9')], next_cursor: 'c' } as unknown as ExecutionsPage)
    useExecutionListStore.getState().subscribe(A)
    await flush()
    expect(cache(A).items.map((r) => r.id)).toEqual(['exc_9'])
    expect(cache(A).phase).toBe('ready')
    expect(cache(A).error).toBeNull()
    expect(cache(A).truncated).toBe(false)
    expect(warn).toHaveBeenCalledWith('nex: executions cursor repeated', { hostId: A, page: 2 })
  })

  it('a fresh cache is not truncated', () => {
    useExecutionListStore.getState().subscribe(A)
    expect(cache(A).truncated).toBe(false)
  })

  // `complete`: the last successful walk answered in FULL, so a row missing from it says the execution is not listed
  // (the worker projection clears such a worker's light). A walk that dropped a malformed row, stopped on a repeated
  // cursor or hit the page cap is committed ready with its rows, but a missing row there says nothing.
  describe('complete', () => {
    it('a fresh cache is not complete (nothing answered yet)', () => {
      useExecutionListStore.getState().subscribe(A)
      expect(cache(A).complete).toBe(false)
    })

    it('a walk to the last page with every row well-formed is complete', async () => {
      useExecutionListStore.getState().subscribe(A)
      await flush()
      expect(cache(A).phase).toBe('ready')
      expect(cache(A).complete).toBe(true)
    })

    it('a walk that dropped a malformed row is ready but not complete; the next full walk is complete again', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.mocked(api.listExecutions).mockResolvedValueOnce({
        items: [row('exc_ok'), { ...row('exc_bad'), state: 42 }],
        next_cursor: '',
      } as unknown as ExecutionsPage)
      useExecutionListStore.getState().subscribe(A)
      await flush()
      expect(cache(A).phase).toBe('ready')
      expect(cache(A).items.map((r) => r.id)).toEqual(['exc_ok'])
      expect(cache(A).complete).toBe(false)

      useExecutionListStore.getState().refetch(A)
      await flush()
      expect(cache(A).complete).toBe(true)
    })

    it('a walk stopped by a repeated cursor is ready but not complete', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.mocked(api.listExecutions)
        .mockResolvedValueOnce({ items: [row('exc_1')], next_cursor: 'c1' } as unknown as ExecutionsPage)
        .mockResolvedValueOnce({ items: [], next_cursor: 'c1' } as unknown as ExecutionsPage)
      useExecutionListStore.getState().subscribe(A)
      await flush()
      expect(cache(A).phase).toBe('ready')
      expect(cache(A).truncated).toBe(false)
      expect(cache(A).complete).toBe(false)
    })

    it('a walk cut at the page cap is not complete', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.mocked(api.listExecutions).mockImplementation(async (_h, opts) => {
        const n = Number(opts?.cursor ?? 0)
        return { items: [row(`exc_${n}`)], next_cursor: String(n + 1) }
      })
      useExecutionListStore.getState().subscribe(A)
      await flush()
      expect(cache(A).truncated).toBe(true)
      expect(cache(A).complete).toBe(false)
    })

    it('a failed refresh keeps the previous value with the previous rows, either way', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      useExecutionListStore.getState().subscribe(A)
      await flush()
      expect(cache(A).complete).toBe(true)
      vi.mocked(api.listExecutions).mockRejectedValueOnce(new NexApiError(503, 'nex_unavailable', 'down'))
      useExecutionListStore.getState().refetch(A)
      await flush()
      expect(cache(A).phase).toBe('error')
      expect(cache(A).complete).toBe(true)

      vi.mocked(api.listExecutions).mockResolvedValueOnce({ items: [{ ...row('exc_bad'), state: 42 }], next_cursor: '' } as unknown as ExecutionsPage)
      useExecutionListStore.getState().refetch(A)
      await flush()
      expect(cache(A).complete).toBe(false)
      vi.mocked(api.listExecutions).mockRejectedValueOnce(new NexApiError(503, 'nex_unavailable', 'down'))
      useExecutionListStore.getState().refetch(A)
      await flush()
      expect(cache(A).phase).toBe('error')
      expect(cache(A).complete).toBe(false)
    })
  })

  it('two hosts maintain independent SSEs, reservations, cursors, debounces, and teardown', async () => {
    const uA = useExecutionListStore.getState().subscribe(A)
    useExecutionListStore.getState().subscribe(B)
    await flush()
    expect(sse.openNexSse).toHaveBeenCalledTimes(2)
    expect(sseFor(A).opts.hostId).toBe(A)
    expect(sseFor(B).opts.hostId).toBe(B)
    expect(capFor(A)).toBe(3)
    expect(capFor(B)).toBe(3)
    expect(listCallsFor(A)).toBe(1)
    expect(listCallsFor(B)).toBe(1)

    sseFor(A).opts.onFrame(frame())
    sseFor(B).opts.onFrame(frame('3'))
    expect(cache(A).lastSeq).toBeNull()
    expect(cache(B).lastSeq).toBe(3)
    expect(sseFor(A).opts.getLastEventId()).toBeNull()
    expect(sseFor(B).opts.getLastEventId()).toBe(3)

    await vi.advanceTimersByTimeAsync(LIST_REFRESH_DEBOUNCE_MS / 2)
    sseFor(B).opts.onFrame(frame())
    await vi.advanceTimersByTimeAsync(LIST_REFRESH_DEBOUNCE_MS / 2)
    expect(listCallsFor(A)).toBe(2)
    expect(listCallsFor(B)).toBe(1)
    await vi.advanceTimersByTimeAsync(LIST_REFRESH_DEBOUNCE_MS / 2)
    expect(listCallsFor(B)).toBe(2)

    uA()
    expect(sseFor(A).close).toHaveBeenCalledTimes(1)
    expect(sseFor(B).close).not.toHaveBeenCalled()
    expect(capFor(A)).toBe(4)
    expect(capFor(B)).toBe(3)
    expect(cache(B).items).toHaveLength(1)
  })

  it('refreshRevision increments per refresh cycle', async () => {
    useExecutionListStore.getState().subscribe(A)
    expect(cache(A).refreshRevision).toBe(0)
    await flush()
    expect(cache(A).refreshRevision).toBe(1)

    sseFor(A).opts.onFrame(frame())
    await vi.advanceTimersByTimeAsync(LIST_REFRESH_DEBOUNCE_MS)
    expect(cache(A).refreshRevision).toBe(2)

    sseFor(A).opts.onStatus('reconnecting')
    sseFor(A).opts.onStatus('open')
    await vi.advanceTimersByTimeAsync(LIST_REFRESH_DEBOUNCE_MS)
    expect(cache(A).refreshRevision).toBe(3)

    useExecutionListStore.getState().refetch(A)
    await flush()
    expect(cache(A).refreshRevision).toBe(4)
  })

  it('a first page whose items is not a list is an error, not an empty ready list', async () => {
    vi.mocked(api.listExecutions).mockResolvedValueOnce({ items: {} } as unknown as ExecutionsPage)
    useExecutionListStore.getState().subscribe(A)
    await flush()
    expect(cache(A).items).toEqual([])
    expect(cache(A).phase).toBe('error')
    expect(cache(A).error).toContain('malformed executions page 1')
  })

  it('a refresh whose second page is malformed keeps the ready rows and sets phase error', async () => {
    useExecutionListStore.getState().subscribe(A)
    await flush()
    expect(cache(A).phase).toBe('ready')
    vi.mocked(api.listExecutions)
      .mockResolvedValueOnce({ ...page('exc_2'), next_cursor: 'c1' } as unknown as ExecutionsPage)
      .mockResolvedValueOnce({ items: {} } as unknown as ExecutionsPage)
    useExecutionListStore.getState().refetch(A)
    await flush()
    expect(cache(A).items.map((r) => r.id)).toEqual(['exc_1'])
    expect(cache(A).phase).toBe('error')
  })

  it('a row with labels: null is kept with {} and a row without an id is dropped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(api.listExecutions).mockResolvedValueOnce({
      items: [{ ...row('exc_ok'), labels: null }, { ...row('exc_noid'), id: undefined }],
      next_cursor: '',
    } as unknown as ExecutionsPage)
    useExecutionListStore.getState().subscribe(A)
    await flush()
    expect(cache(A).phase).toBe('ready')
    expect(cache(A).items.map((r) => r.id)).toEqual(['exc_ok'])
    expect(cache(A).items[0].labels).toEqual({})
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('dropped'), expect.objectContaining({ hostId: A, dropped: 1 }))
  })

  it('refreshRevision also increments when a refresh attempt fails', async () => {
    useExecutionListStore.getState().subscribe(A)
    await flush()
    expect(cache(A).refreshRevision).toBe(1)
    const failing = deferList()
    useExecutionListStore.getState().refetch(A)
    failing.reject(new NexApiError(503, 'nex_unavailable', 'down'))
    await flush()
    expect(cache(A).phase).toBe('error')
    expect(cache(A).refreshRevision).toBe(2)
    expect(cache(A).items).toHaveLength(1)
  })

  it('refetch with no subscribers opens nothing', () => {
    useExecutionListStore.getState().refetch(A)
    expect(sse.openNexSse).not.toHaveBeenCalled()
    expect(api.listExecutions).not.toHaveBeenCalled()
  })
})
