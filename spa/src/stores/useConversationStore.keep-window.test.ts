// #4583: a reconnect (a daemon restart starts a new epoch) is answered with a whole snapshot; a reader in a history window stays there.
// The fake daemon of useConversationStore.newer.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { resetConversationStore, selectConversation, useConversationStore } from './useConversationStore'
import { ConversationApiError } from '../lib/conversations/api'
import type { ConversationItem, Frame, Increment, Snapshot, Turn } from '../lib/conversations/types'
import type { ConversationSocketOptions } from '../lib/conversations/ws'

const api = vi.hoisted(() => ({ snapshot: vi.fn(), increment: vi.fn() }))
vi.mock('../lib/conversations/api', async (orig) => ({
  ...(await orig<typeof import('../lib/conversations/api')>()),
  fetchConversationSnapshot: api.snapshot,
  fetchConversationIncrement: api.increment,
}))
const socks = vi.hoisted(() => ({ list: [] as { opts: ConversationSocketOptions; closed: boolean }[] }))
vi.mock('../lib/conversations/ws', () => ({
  openConversationSocket: (opts: ConversationSocketOptions) => {
    const s = { opts, closed: false }
    socks.list.push(s)
    return { close: () => { s.closed = true } }
  },
}))

const H = 'h1'
const S = 's1'
const item = (n: number, text = `said ${n}`): ConversationItem => ({ type: 'user', id: `u${n}`, at: 1, index: 0, text, source: 'user' }) as ConversationItem
const turn = (n: number): Turn => ({ id: `t${n}`, index: n, started_at: n, outcome: 'done', items: [item(n, daemon.edits[n])] })
const header = { title: 'T', status: 'idle' as const, backend: 'terminal' as const, live: true }

const daemon = { total: 100, cursor: 'e:1', hole: 0, edits: {} as Record<number, string> }
const window = (from: number, to: number): Snapshot => ({
  conversation: { key: { host_id: H, provider: 'claude', session_id: S }, backend: 'terminal', provider: 'claude', title: 'T', status: 'idle', capabilities: { source: 'transcript' }, turns: Array.from({ length: to - from }, (_, i) => turn(from + i)) },
  header,
  window: { first_index: from, last_index: to - 1, total_turns: daemon.total, has_more_before: from > 0 },
  cursor: daemon.cursor,
})
type Opts = { turns: number; before?: number; around?: string }
const answer = (o: Opts): Snapshot => {
  if (o.around) { const at = Number(o.around.slice(1)); return window(Math.max(0, at - 2), at + 3) }
  const end = Math.min(o.before ?? daemon.total, daemon.total)
  // the cap drops older turns: at most `hole` turns fit (0 = all)
  const n = daemon.hole ? Math.min(o.turns, daemon.hole) : o.turns
  return window(Math.max(0, end - n), end)
}
const serve = async (_h: string, _s: string, o: Opts) => answer(o)
const changes = (cursor: string, items: ConversationItem[] = [], index = 0): Increment => ({
  changes: items.length ? [{ turn: { id: `t${index}`, index, started_at: index, outcome: 'done' }, items }] : [], header, cursor,
})
const frame = (value: Increment): Frame => ({ type: 'conversation.changes', seq: 1, value }) as Frame

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
const store = () => useConversationStore.getState()
const doc = () => selectConversation(H, S)(store())!.doc
const entry = () => selectConversation(H, S)(store())!
const indexes = () => doc().turns.map((t) => t.index)
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i)
const lastSock = () => socks.list[socks.list.length - 1]
const paged = () => api.snapshot.mock.calls.map((c) => c[2] as Opts).filter((o) => o.before !== undefined).map((o) => [o.before, o.turns])
const arounds = () => api.snapshot.mock.calls.map((c) => c[2] as Opts).filter((o) => o.around !== undefined).map((o) => [o.around, o.turns])
const deferred = <T,>() => { let resolve!: (v: T) => void; let reject!: (e: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
/** Holds the next read and gives the handle that answers it. */
const holdRead = () => { const d = deferred<Snapshot>(); api.snapshot.mockImplementationOnce(() => d.promise); return d }

/** Open, then jump to turn `at`: the window is at-2..at+2. */
const jumped = async (at = 10) => {
  store().acquire(H, S)
  await flush()
  await store().jumpTo(H, S, `u${at}`)
  await flush()
}

beforeEach(() => {
  vi.useFakeTimers()
  socks.list = []
  daemon.total = 100; daemon.cursor = 'e:1'; daemon.hole = 0; daemon.edits = {}
  api.snapshot.mockReset().mockImplementation(serve)
  api.increment.mockReset().mockImplementation(async (_h, _s, cursor: string) => ({ kind: 'changes', increment: changes(`${cursor}+`) }))
  resetConversationStore()
})
afterEach(() => { resetConversationStore(); vi.useRealTimers() })

/** The daemon restarts: a new epoch, and the next increment is answered with a snapshot of it. */
const restart = () => {
  daemon.cursor = 'f:1'
  api.increment.mockImplementationOnce(async () => ({ kind: 'snapshot', snapshot: window(80, 100) }))
}
/** The stream drops and the reconnect (1 s back-off) runs. */
const reconnect = async () => {
  lastSock().opts.onClose({ gap: false, failed: false })
  await vi.advanceTimersByTimeAsync(1000)
  await flush()
}
const apiError = (status: number, code: string) => async () => { throw new ConversationApiError(status, code) }

describe('a reconnect answered with a snapshot, in a history window', () => {
  it('keeps the window, takes the new cursor, and live frames go on without mixing into it', async () => {
    await jumped()
    restart()
    const seen: number[][] = []
    const off = useConversationStore.subscribe(() => seen.push(indexes()))
    await reconnect()
    off()
    expect(arounds().at(-1)).toEqual(['u10', 5])
    expect(indexes()).toEqual(range(8, 12))
    expect(seen.every((w) => w[0] === 8)).toBe(true) // the newest window was never on screen
    expect(doc()).toMatchObject({ detached: true, cursor: 'f:1', windowCursor: 'f:1', totalTurns: 100 })
    expect(lastSock().opts.cursor).toBe('f:1')
    lastSock().opts.onFrame(frame(changes('f:2', [item(100)], 100)))
    expect(indexes()).toEqual(range(8, 12))
    expect(doc().cursor).toBe('f:2')
  })

  it('goes on from the cursor of the snapshot when the window now reaches the newest turn', async () => {
    await jumped()
    daemon.total = 13
    daemon.cursor = 'f:2'
    api.increment.mockImplementationOnce(async () => ({ kind: 'snapshot', snapshot: { ...window(0, 13), cursor: 'f:1' } }))
    await reconnect()
    expect(indexes()).toEqual(range(8, 12))
    expect(doc()).toMatchObject({ detached: false, windowCursor: '', cursor: 'f:1' })
    expect(lastSock().opts.cursor).toBe('f:1')
  })

  it.each([[404, 'item_not_found'], [422, 'item_not_shown']])('takes the newest window when the item is gone (%i %s)', async (status, code) => {
    await jumped()
    restart()
    api.snapshot.mockImplementationOnce(apiError(status, code))
    await reconnect()
    expect(indexes()).toEqual(range(80, 99))
    expect(doc()).toMatchObject({ detached: false, cursor: 'f:1' })
  })

  it.each([[400, 'bad_around'], [500, 'too_large']])('takes the newest window when the read would be refused every time (%i %s)', async (status, code) => {
    await jumped()
    restart()
    api.snapshot.mockImplementationOnce(apiError(status, code))
    await reconnect()
    expect(indexes()).toEqual(range(80, 99))
    expect(doc()).toMatchObject({ detached: false, cursor: 'f:1' })
    expect(socks.list).toHaveLength(2)
    expect(lastSock().opts.cursor).toBe('f:1')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(api.increment).toHaveBeenCalledTimes(1) // no retry is waiting
  })

  it.each([['a network error', async () => { throw new TypeError('offline') }], ['a 500', apiError(500, 'read_failed')]])('keeps the window through %s and retries', async (_n, fail) => {
    await jumped()
    restart()
    api.snapshot.mockImplementationOnce(fail)
    await reconnect()
    expect(indexes()).toEqual(range(8, 12))
    expect(doc().cursor).toBe('e:1')
    expect(entry().status).toBe('reconnecting')
    restart()
    await vi.advanceTimersByTimeAsync(2000)
    await flush()
    expect(api.increment.mock.calls.map((c) => c[2])).toEqual(['e:1', 'e:1'])
    expect(doc()).toMatchObject({ detached: true, cursor: 'f:1' })
    expect(indexes()).toEqual(range(8, 12))
  })

  it('gives the second read its own deadline, and one that never answers is retried', async () => {
    await jumped()
    const inc = deferred<unknown>()
    api.increment.mockImplementationOnce(() => inc.promise)
    api.snapshot.mockImplementationOnce((_h, _s, o: Opts & { signal: AbortSignal }) => new Promise((_r, no) => o.signal.addEventListener('abort', () => no(new DOMException('', 'AbortError')))))
    await reconnect()
    await vi.advanceTimersByTimeAsync(10_000)
    inc.resolve({ kind: 'snapshot', snapshot: window(80, 100) })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(api.increment).toHaveBeenCalledTimes(1) // 20 s after the connect, 10 s into the second read: still waiting
    await vi.advanceTimersByTimeAsync(7_000) // the deadline, then the back-off
    await flush()
    expect(api.increment).toHaveBeenCalledTimes(2) // timed out, and retried from the same cursor
    expect(api.increment.mock.calls[1][2]).toBe('e:1')
    expect(indexes()).toEqual(range(8, 12))
  })

  it('keeps the window of a jump made while the old one is read', async () => {
    await jumped()
    restart()
    const read = holdRead()
    await reconnect()
    await store().jumpTo(H, S, 'u60')
    read.resolve(window(8, 13))
    await flush()
    expect(arounds().at(-1)).toEqual(['u60', 5])
    expect(indexes()).toEqual(range(58, 62))
    expect(doc()).toMatchObject({ detached: true, cursor: 'f:1' })
  })

  it('keeps the window of a jump that lands between that read and the apply', async () => {
    await jumped()
    restart()
    const read = holdRead()
    await reconnect()
    const jumpRead = holdRead()
    const jump = store().jumpTo(H, S, 'u60')
    read.resolve(window(8, 13))
    jumpRead.resolve(answer({ turns: 20, around: 'u60' })) // answered second: it lands before the connect has gone on to apply
    expect(await jump).toBe('ok')
    await flush()
    expect(arounds().at(-1)).toEqual(['u60', 5])
    expect(indexes()).toEqual(range(58, 62))
    expect(doc()).toMatchObject({ detached: true, cursor: 'f:1' })
    expect(socks.list).toHaveLength(2)
    expect(lastSock().opts.cursor).toBe('f:1')
  })

  it('goes back to the newest window on returnToLive made while it is read', async () => {
    await jumped()
    restart()
    const read = holdRead()
    await reconnect()
    await store().returnToLive(H, S)
    read.resolve(window(8, 13))
    await flush()
    expect(indexes()).toEqual(range(80, 99))
    expect(doc().detached).toBe(false)
  })

  it('keeps the window of a jump made after the first read of a resumed stream failed', async () => {
    daemon.total = 25
    await jumped(3)
    api.increment.mockImplementationOnce(apiError(500, 'boom'))
    await store().loadAfter(H, S) // joins the newest turn; the resume read fails and waits for its retry
    await flush()
    await store().jumpTo(H, S, 'u5')
    expect(doc().detached).toBe(false) // already in the joined window
    daemon.total = 100
    await store().jumpTo(H, S, 'u50')
    daemon.cursor = 'f:1'
    api.increment.mockImplementationOnce(async () => ({ kind: 'snapshot', snapshot: window(80, 100) }))
    await vi.advanceTimersByTimeAsync(1000)
    await flush()
    expect(indexes()).toEqual(range(48, 52))
    expect(doc()).toMatchObject({ detached: true, cursor: 'f:1' })
  })
})

describe('a snapshot frame in the middle of the stream', () => {
  const push = () => lastSock().opts.onFrame({ type: 'conversation.snapshot', seq: 2, value: window(80, 100) } as Frame)

  it('is read again from the held cursor in a history window, once', async () => {
    await jumped()
    const old = lastSock()
    restart()
    push()
    await flush()
    expect(old.closed).toBe(true)
    expect(api.increment.mock.calls.map((c) => c[2])).toEqual(['e:1'])
    expect(indexes()).toEqual(range(8, 12))
    expect(doc()).toMatchObject({ detached: true, cursor: 'f:1' })
    expect(socks.list).toHaveLength(2)
  })

  it('and a reconnect replace the newest window as before', async () => {
    store().acquire(H, S)
    await flush()
    restart()
    await reconnect()
    expect(indexes()).toEqual(range(80, 99))
    push()
    await flush()
    expect(api.increment).toHaveBeenCalledTimes(1)
    expect(arounds()).toEqual([])
  })
})

it('asks the waiting page again after a jump that another window outdated (#4583)', async () => {
  await jumped()
  restart()
  const read = holdRead()
  const jump = store().jumpTo(H, S, 'u60')
  await store().loadBefore(H, S)
  await reconnect() // the window is replaced by itself: same first turn, another generation
  read.resolve(answer({ turns: 20, around: 'u60' }))
  expect(await jump).toBe('superseded')
  await flush()
  expect(paged()).toEqual([[8, 20]])
})

// #4589: the reader reaches an edge of the window before the reconnect has run, and the page comes back from the new epoch.
describe('a page read across a daemon restart, in a history window', () => {
  const newestReads = () => api.snapshot.mock.calls.filter((c) => { const o = c[2] as Opts; return o.before === undefined && o.around === undefined }).length
  /** The stream drops, and the reader pages before the back-off has run out. */
  const dropped = () => {
    daemon.cursor = 'f:1'
    lastSock().opts.onClose({ gap: false, failed: false })
  }

  it.each([['loadBefore', range(0, 12)], ['loadAfter', range(8, 32)]] as const)('%s keeps the window, and the next one reads in the new epoch', async (load, paged) => {
    await jumped()
    const newest = newestReads()
    restart()
    dropped()
    await store()[load](H, S)
    await flush()
    expect(indexes()).toEqual(range(8, 12))
    expect(doc()).toMatchObject({ detached: true, cursor: 'f:1', windowCursor: 'f:1' })
    expect(newestReads()).toBe(newest)
    await store()[load](H, S)
    await flush()
    expect(indexes()).toEqual(paged)
  })

  it('does not ask over and over when the increment is answered with changes', async () => {
    await jumped()
    dropped()
    await store().loadBefore(H, S)
    await vi.advanceTimersByTimeAsync(60_000)
    await flush()
    expect(api.increment).toHaveBeenCalledTimes(1)
    expect(paged()).toEqual([[8, 20]])
    expect(indexes()).toEqual(range(8, 12))
    expect(doc().detached).toBe(true)
  })

  it('ends on the target of a jump made while it reconnects', async () => {
    await jumped()
    dropped()
    const inc = deferred<unknown>()
    api.increment.mockImplementationOnce(() => inc.promise)
    await store().loadBefore(H, S)
    const jump = store().jumpTo(H, S, 'u60')
    inc.resolve({ kind: 'snapshot', snapshot: window(80, 100) })
    expect(await jump).toBe('ok')
    await flush()
    expect(indexes()).toEqual(range(58, 62))
    expect(doc()).toMatchObject({ detached: true, cursor: 'f:1' })
  })

  // rt.returning then holds a reconnect that keeps the window: it is no read of the newest one.
  it.each(['loadBefore', 'loadAfter'] as const)('%s: returnToLive made while it reconnects reads the newest window, and the late answer changes nothing', async (load) => {
    await jumped()
    dropped()
    const inc = deferred<unknown>()
    api.increment.mockImplementationOnce(() => inc.promise)
    await store()[load](H, S)
    const back = store().returnToLive(H, S)
    await flush()
    expect(indexes()).toEqual(range(80, 99))
    inc.resolve({ kind: 'snapshot', snapshot: window(0, 20) })
    await flush()
    expect(await back).toBe(true)
    expect(indexes()).toEqual(range(80, 99))
    expect(doc()).toMatchObject({ detached: false, cursor: 'f:1' })
  })

  it('returnToLive shares the resume of a window that joined the newest turn', async () => {
    daemon.total = 25
    await jumped(3)
    const newest = newestReads()
    const inc = deferred<unknown>()
    api.increment.mockImplementationOnce(() => inc.promise)
    await store().loadAfter(H, S)
    const back = store().returnToLive(H, S)
    inc.resolve({ kind: 'changes', increment: changes('e:2') })
    expect(await back).toBe(true)
    expect(api.increment).toHaveBeenCalledTimes(1)
    expect(newestReads()).toBe(newest)
  })
})
