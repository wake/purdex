import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  BACKOFF_MAX_MS, BACKOFF_START_MS, CLOSE_AFTER_MS, NOT_FOUND_RETRY_MS, READ_TIMEOUT_MS, conversationKey, resetConversationStore, selectConversation,
  useConversationStore, firstPagePending, type ConversationEntry,
} from './useConversationStore'
import { ConversationApiError } from '../lib/conversations/api'
import type { ConversationItem, Frame, Increment, Snapshot, Turn } from '../lib/conversations/types'
import type { ConversationSocketOptions } from '../lib/conversations/ws'

const api = vi.hoisted(() => ({ snapshot: vi.fn(), increment: vi.fn(), subagent: vi.fn() }))
vi.mock('../lib/conversations/api', async (orig) => ({
  ...(await orig<typeof import('../lib/conversations/api')>()),
  fetchConversationSnapshot: api.snapshot,
  fetchConversationIncrement: api.increment,
  fetchConversationSubagent: api.subagent,
}))

interface FakeSock { opts: ConversationSocketOptions; closed: boolean }
const socks = vi.hoisted(() => ({ list: [] as FakeSock[] }))
vi.mock('../lib/conversations/ws', () => ({
  openConversationSocket: (opts: ConversationSocketOptions) => {
    const s: FakeSock = { opts, closed: false }
    socks.list.push(s)
    return { close: () => { s.closed = true } }
  },
}))

const H = 'h1'
const S = 'aaaaaaaa-1111-4111-8111-111111111111'

const user = (id: string, index: number): ConversationItem => ({ type: 'user', id, at: 1, index, text: id, source: 'user' }) as ConversationItem
const turn = (idx: number, items: ConversationItem[]): Turn => ({ id: `t${idx}`, index: idx, started_at: idx, outcome: 'done', items })
const snap = (turns: Turn[], over: { cursor?: string; hasMore?: boolean; total?: number; reset?: boolean } = {}): Snapshot => ({
  reset: over.reset,
  conversation: {
    key: { host_id: H, provider: 'claude', session_id: S }, backend: 'terminal', provider: 'claude', title: 'T', status: 'idle',
    capabilities: { source: 'transcript' }, turns,
  },
  header: { title: 'T', status: 'idle', backend: 'terminal', live: true },
  window: { first_index: turns[0]?.index ?? 0, last_index: turns[turns.length - 1]?.index ?? 0, total_turns: over.total ?? (turns[turns.length - 1]?.index ?? -1) + 1, has_more_before: over.hasMore ?? false },
  cursor: over.cursor ?? 'e:1',
})
const incr = (cursor: string, items: ConversationItem[] = []): Increment => ({
  changes: items.length ? [{ turn: { id: 't0', index: 0, started_at: 0, outcome: 'running' }, items }] : [],
  header: { title: 'T', status: 'running', backend: 'terminal', live: true }, cursor,
})
const f = (seq: number, type: string, value: unknown): Frame => ({ type, seq, value }) as Frame

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
const lastSock = () => socks.list[socks.list.length - 1]
const entry = () => selectConversation(H, S)(useConversationStore.getState())
const deferred = <T,>() => { let resolve!: (v: T) => void; let reject!: (e: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }

beforeEach(() => {
  vi.useFakeTimers()
  socks.list = []
  api.snapshot.mockReset().mockImplementation(async () => snap([turn(0, [user('u0', 0)])]))
  api.increment.mockReset().mockImplementation(async (_h, _s, cursor: string) => ({ kind: 'changes', increment: incr(`${cursor}+`) }))
  api.subagent.mockReset()
  resetConversationStore()
})
afterEach(() => {
  resetConversationStore()
  vi.useRealTimers()
})

describe('acquire — the first read, then the stream', () => {
  it('reads a snapshot, then opens the stream from its cursor with the window size', async () => {
    useConversationStore.getState().acquire(H, S)
    expect(entry()?.status).toBe('loading')
    await flush()
    expect(api.snapshot).toHaveBeenCalledTimes(1)
    expect(api.snapshot.mock.calls[0][0]).toBe(H)
    expect(entry()?.doc.turns.map((t) => t.id)).toEqual(['t0'])
    expect(socks.list).toHaveLength(1)
    expect(lastSock().opts).toMatchObject({ hostId: H, sessionId: S, cursor: 'e:1', turns: 20 })
    expect(entry()?.status).toBe('loading') // live only when a frame has come
    lastSock().opts.onFrame(f(1, 'conversation.changes', incr('e:2', [user('u1', 1)])))
    expect(entry()?.status).toBe('live')
    expect(entry()?.doc.cursor).toBe('e:2')
  })

  it('applies every frame kind to the document', async () => {
    useConversationStore.getState().acquire(H, S)
    await flush()
    const on = lastSock().opts.onFrame
    on(f(1, 'conversation.snapshot', snap([turn(3, [user('u3', 0)])], { cursor: 'e:5', total: 4 })))
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([3])
    on(f(2, 'conversation.header', { header: { title: 'New', status: 'idle', backend: 'terminal', live: true }, cursor: 'e:6' }))
    expect(entry()?.doc.header?.title).toBe('New')
    on(f(3, 'conversation.capabilities', { capabilities: { send: 'prompt' } }))
    expect(entry()?.doc.capabilities).toEqual({ send: 'prompt' })
    on(f(4, 'approvals.snapshot', { approvals: [{ id: 'a1' }] }))
    on(f(5, 'approval', { op: 'opened', approval: { id: 'a2' } }))
    on(f(6, 'approval', { op: 'closed', approval: { id: 'a1' } }))
    expect(entry()?.doc.approvals.map((a) => a.id)).toEqual(['a2'])
    on(f(6.5, 'conversation.stages', { stages: [{ client_msg_id: 'm1', stage: 'queued', at: 1 }] }))
    expect(entry()?.doc.stages.m1?.stage).toBe('queued')
    on(f(7, 'conversation.reset', {}))
    on(f(8, 'something.new', {})) // a later version's frame: ignored
    expect(entry()?.status).toBe('live')
  })
})

describe('conversation.stages: what replaces the held stages', () => {
  const held = { client_msg_id: 'm1', stage: 'queued', at: 1 }
  it.each([
    ['full with an empty list', { full: true, stages: [] }, []],
    ['full without the field', { full: true }, ['m1']],
    ['full with null', { full: true, stages: null }, ['m1']],
    ['full: false', { full: false, stages: [] }, ['m1']],
  ])('%s', async (_name, value, left) => {
    useConversationStore.getState().acquire(H, S)
    await flush()
    lastSock().opts.onFrame(f(1, 'conversation.stages', { stages: [held] }))
    lastSock().opts.onFrame(f(2, 'conversation.stages', value))
    expect(Object.keys(entry()!.doc.stages)).toEqual(left)
  })
})

describe('ref-counting and the 30 s close', () => {
  it('two holders share one connection', async () => {
    const { acquire } = useConversationStore.getState()
    acquire(H, S)
    acquire(H, S)
    await flush()
    expect(api.snapshot).toHaveBeenCalledTimes(1)
    expect(socks.list).toHaveLength(1)
  })

  it('closes 30 s after the last holder lets go, and drops the entry', async () => {
    const release = useConversationStore.getState().acquire(H, S)
    await flush()
    release()
    await vi.advanceTimersByTimeAsync(CLOSE_AFTER_MS - 1)
    expect(lastSock().closed).toBe(false)
    expect(entry()).toBeDefined()
    await vi.advanceTimersByTimeAsync(2)
    expect(lastSock().closed).toBe(true)
    expect(entry()).toBeUndefined()
  })

  it('a holder that comes back within the 30 s keeps the connection (a tab switch)', async () => {
    const r1 = useConversationStore.getState().acquire(H, S)
    await flush()
    r1()
    await vi.advanceTimersByTimeAsync(10_000)
    const r2 = useConversationStore.getState().acquire(H, S)
    await vi.advanceTimersByTimeAsync(CLOSE_AFTER_MS * 2)
    expect(lastSock().closed).toBe(false)
    expect(socks.list).toHaveLength(1)
    expect(api.snapshot).toHaveBeenCalledTimes(1)
    r2()
  })

  it('one of two holders letting go closes nothing; a release is idempotent', async () => {
    const r1 = useConversationStore.getState().acquire(H, S)
    useConversationStore.getState().acquire(H, S)
    await flush()
    r1()
    r1()
    await vi.advanceTimersByTimeAsync(CLOSE_AFTER_MS * 2)
    expect(lastSock().closed).toBe(false)
    expect(entry()).toBeDefined()
  })

  it('after the close a new holder starts over with a fresh snapshot', async () => {
    useConversationStore.getState().acquire(H, S)()
    await flush()
    await vi.advanceTimersByTimeAsync(CLOSE_AFTER_MS + 1)
    useConversationStore.getState().acquire(H, S)
    await flush()
    expect(api.snapshot).toHaveBeenCalledTimes(2)
    expect(socks.list).toHaveLength(2)
  })

  it('conversations are kept apart by host and session', async () => {
    useConversationStore.getState().acquire(H, S)
    useConversationStore.getState().acquire('h2', S)
    await flush()
    expect(socks.list).toHaveLength(2)
    expect(Object.keys(useConversationStore.getState().byKey).sort()).toEqual([conversationKey(H, S), conversationKey('h2', S)].sort())
  })
})

describe('reconnecting', () => {
  it('a closed stream reconnects with backoff, reading the increment from the held cursor first', async () => {
    useConversationStore.getState().acquire(H, S)
    await flush()
    lastSock().opts.onFrame(f(1, 'conversation.changes', incr('e:2')))
    lastSock().opts.onClose({ gap: false, failed: false })
    expect(entry()?.status).toBe('reconnecting')
    await vi.advanceTimersByTimeAsync(BACKOFF_START_MS - 1)
    expect(api.increment).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2)
    expect(api.increment).toHaveBeenCalledTimes(1)
    expect(api.increment.mock.calls[0][2]).toBe('e:2')
    expect(socks.list).toHaveLength(2)
    expect(socks.list[1].opts.cursor).toBe('e:2+') // the catch-up moved it
    expect(api.snapshot).toHaveBeenCalledTimes(1) // not a second snapshot
  })

  it('the backoff doubles up to the cap and a frame resets it', async () => {
    useConversationStore.getState().acquire(H, S)
    await flush()
    const delays: number[] = []
    for (let i = 0; i < 7; i++) {
      const before = socks.list.length
      lastSock().opts.onClose({ gap: false, failed: true })
      let waited = 0
      while (socks.list.length === before && waited < BACKOFF_MAX_MS * 2) {
        await vi.advanceTimersByTimeAsync(500)
        waited += 500
      }
      delays.push(waited)
    }
    expect(delays[0]).toBe(BACKOFF_START_MS)
    expect(delays[1]).toBe(BACKOFF_START_MS * 2)
    expect(delays[2]).toBe(BACKOFF_START_MS * 4)
    expect(Math.max(...delays)).toBe(BACKOFF_MAX_MS)
    lastSock().opts.onFrame(f(1, 'conversation.changes', incr('x')))
    const before = socks.list.length
    lastSock().opts.onClose({ gap: false, failed: false })
    await vi.advanceTimersByTimeAsync(BACKOFF_START_MS + 10)
    expect(socks.list.length).toBe(before + 1)
  })

  it('a question that came without an approvals.snapshot goes with its connection too', async () => {
    useConversationStore.getState().acquire(H, S)
    await flush()
    lastSock().opts.onFrame(f(1, 'approval', { op: 'opened', approval: { id: 'a1' } }))
    expect(entry()?.doc.approvals).toHaveLength(1)
    lastSock().opts.onClose({ gap: false, failed: false })
    expect(entry()?.doc.approvals).toEqual([])
  })

  // the approvals are the current connection's atomic set: with it gone they are unknown, never "still open"
  it('the open approvals are cleared when the stream is lost and come back with the next approvals.snapshot', async () => {
    useConversationStore.getState().acquire(H, S)
    await flush()
    lastSock().opts.onFrame(f(1, 'approvals.snapshot', { approvals: [{ id: 'a1' }] }))
    expect(entry()?.doc.approvals).toHaveLength(1)
    lastSock().opts.onClose({ gap: false, failed: false })
    expect(entry()?.doc.approvals).toEqual([])
    expect(entry()?.doc.approvalsKnown).toBe(false)
    await vi.advanceTimersByTimeAsync(BACKOFF_START_MS + 1)
    lastSock().opts.onFrame(f(1, 'approvals.snapshot', { approvals: [{ id: 'a2' }] }))
    expect(entry()?.doc.approvals.map((a) => a.id)).toEqual(['a2'])
  })

  it('a seq gap reconnects at once, with no waiting', async () => {
    useConversationStore.getState().acquire(H, S)
    await flush()
    lastSock().opts.onClose({ gap: true, failed: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(socks.list).toHaveLength(2)
  })

  it('a stale cursor is answered with a snapshot, which replaces the document', async () => {
    useConversationStore.getState().acquire(H, S)
    await flush()
    api.increment.mockImplementationOnce(async () => ({ kind: 'snapshot', snapshot: snap([turn(9, [user('u9', 0)])], { cursor: 'f:1', total: 10, reset: true }) }))
    lastSock().opts.onClose({ gap: false, failed: false })
    await vi.advanceTimersByTimeAsync(BACKOFF_START_MS + 1)
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([9])
    expect(socks.list[1].opts.cursor).toBe('f:1')
  })

  it('a close from an earlier attempt’s socket does not start another reconnect', async () => {
    useConversationStore.getState().acquire(H, S)
    await flush()
    const first = socks.list[0]
    first.opts.onClose({ gap: false, failed: false })
    await vi.advanceTimersByTimeAsync(BACKOFF_START_MS + 1)
    expect(socks.list).toHaveLength(2)
    first.opts.onClose({ gap: false, failed: false }) // late, from the retired socket
    first.opts.onFrame(f(1, 'conversation.header', { header: { title: 'LATE', status: 'idle', backend: '', live: false }, cursor: 'z' }))
    await vi.advanceTimersByTimeAsync(BACKOFF_MAX_MS * 2)
    expect(socks.list).toHaveLength(2)
    expect(entry()?.doc.header?.title).toBe('T')
  })
})

describe('unreadable and failing reads', () => {
  // a half-open connection neither answers nor fails: without a deadline the loop would wait for it for ever
  it('a read that never answers is given up on after the deadline and retried with backoff', async () => {
    api.snapshot.mockImplementationOnce((_h: string, _s: string, o: { signal: AbortSignal }) =>
      new Promise((_r, rej) => o.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))))
    useConversationStore.getState().acquire(H, S)
    await flush()
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1)
    expect(entry()?.status).toBe('loading')
    await vi.advanceTimersByTimeAsync(2)
    expect(entry()?.status).toBe('reconnecting')
    await vi.advanceTimersByTimeAsync(BACKOFF_START_MS + 1)
    expect(api.snapshot).toHaveBeenCalledTimes(2)
    expect(socks.list).toHaveLength(1)
  })

  it('stopping while a read is out leaves no deadline timer behind', async () => {
    api.snapshot.mockImplementationOnce(() => new Promise(() => {}))
    const release = useConversationStore.getState().acquire(H, S)
    await flush()
    release()
    await vi.advanceTimersByTimeAsync(CLOSE_AFTER_MS + 1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('not_found is unreadable and asked again every few seconds; it recovers when the transcript appears', async () => {
    api.snapshot.mockRejectedValueOnce(new ConversationApiError(404, 'not_found'))
    useConversationStore.getState().acquire(H, S)
    await flush()
    expect(entry()).toMatchObject({ status: 'unreadable', reason: 'not_found' })
    expect(socks.list).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(NOT_FOUND_RETRY_MS + 1)
    expect(api.snapshot).toHaveBeenCalledTimes(2)
    expect(socks.list).toHaveLength(1)
    lastSock().opts.onFrame(f(1, 'conversation.changes', incr('e:2')))
    expect(entry()).toMatchObject({ status: 'live', reason: '' })
  })

  it('provider_unsupported is unreadable for good: no retry', async () => {
    api.snapshot.mockRejectedValue(new ConversationApiError(404, 'provider_unsupported'))
    useConversationStore.getState().acquire(H, S)
    await flush()
    await vi.advanceTimersByTimeAsync(NOT_FOUND_RETRY_MS * 10)
    expect(entry()).toMatchObject({ status: 'unreadable', reason: 'provider_unsupported' })
    expect(api.snapshot).toHaveBeenCalledTimes(1)
  })

  it('a busy or unreachable host is an error that retries with backoff', async () => {
    api.snapshot.mockRejectedValueOnce(new ConversationApiError(503, 'busy')).mockRejectedValueOnce(new Error('network'))
    useConversationStore.getState().acquire(H, S)
    await flush()
    expect(entry()?.status).toBe('reconnecting')
    await vi.advanceTimersByTimeAsync(BACKOFF_START_MS + 1)
    expect(api.snapshot).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(BACKOFF_START_MS * 2 + 1)
    expect(api.snapshot).toHaveBeenCalledTimes(3)
    expect(socks.list).toHaveLength(1)
  })

  it('a bad_cursor starts over from a snapshot', async () => {
    useConversationStore.getState().acquire(H, S)
    await flush()
    api.increment.mockRejectedValueOnce(new ConversationApiError(400, 'bad_cursor'))
    lastSock().opts.onClose({ gap: false, failed: false })
    await vi.advanceTimersByTimeAsync(BACKOFF_START_MS + 1)
    await vi.advanceTimersByTimeAsync(BACKOFF_START_MS * 2 + 1)
    expect(api.snapshot).toHaveBeenCalledTimes(2)
  })

  it('letting go while the first read is out opens no stream', async () => {
    const gate = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => gate.promise)
    const release = useConversationStore.getState().acquire(H, S)
    release()
    await vi.advanceTimersByTimeAsync(CLOSE_AFTER_MS + 1)
    gate.resolve(snap([turn(0, [])]))
    await flush()
    expect(socks.list).toHaveLength(0)
  })
})

describe('paging and jumping', () => {
  const live = async (over: Parameters<typeof snap>[1] = {}) => {
    api.snapshot.mockImplementationOnce(async () => snap([turn(5, [user('u5', 0)]), turn(6, [user('u6', 0)])], { hasMore: true, total: 7, ...over }))
    useConversationStore.getState().acquire(H, S)
    await flush()
  }

  it('loadBefore asks for the turns before the first held and prepends them; the live cursor stays', async () => {
    await live({ cursor: 'e:9' })
    api.snapshot.mockImplementationOnce(async () => snap([turn(3, [user('u3', 0)]), turn(4, [user('u4', 0)])], { hasMore: false, cursor: 'PAGE', total: 7 }))
    await useConversationStore.getState().loadBefore(H, S)
    expect(api.snapshot.mock.calls[1][2]).toMatchObject({ before: 5, turns: 20 })
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([3, 4, 5, 6])
    expect(entry()?.doc.cursor).toBe('e:9')
    expect(entry()?.doc.hasMoreBefore).toBe(false)
    expect(entry()?.paging).toBe(false)
  })

  it('does nothing when there is nothing older, or a page is already being read', async () => {
    await live({ hasMore: false })
    await useConversationStore.getState().loadBefore(H, S)
    expect(api.snapshot).toHaveBeenCalledTimes(1)
  })

  it('a second loadBefore while one is out is not sent', async () => {
    await live()
    const gate = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => gate.promise)
    const first = useConversationStore.getState().loadBefore(H, S)
    expect(entry()?.paging).toBe(true)
    await useConversationStore.getState().loadBefore(H, S)
    expect(api.snapshot).toHaveBeenCalledTimes(2)
    gate.resolve(snap([turn(4, [user('u4', 0)])], { hasMore: true, total: 7 }))
    await first
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([4, 5, 6])
  })

  it('a page that comes back after a reset snapshot replaced the document is dropped', async () => {
    await live()
    const gate = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => gate.promise)
    const page = useConversationStore.getState().loadBefore(H, S)
    lastSock().opts.onFrame(f(1, 'conversation.snapshot', snap([turn(9, [user('u9', 0)])], { reset: true, cursor: 'f:1', total: 10 })))
    gate.resolve(snap([turn(4, [user('stale4', 0)])], { hasMore: true, total: 7 }))
    await page
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([9])
  })

  it('a jump while a page is out aborts the page, resets paging, and the late page changes nothing', async () => {
    await live()
    const gate = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => gate.promise)
    const page = useConversationStore.getState().loadBefore(H, S)
    api.snapshot.mockImplementationOnce(async () => snap([turn(1, [user('u1', 0)]), turn(2, [user('u2', 0)])], { hasMore: true, total: 7 }))
    const outcome = await useConversationStore.getState().jumpTo(H, S, 'u1')
    expect(outcome).toBe('ok')
    expect(api.snapshot.mock.calls[2][2]).toMatchObject({ around: 'u1' })
    expect((api.snapshot.mock.calls[1][2] as { signal: AbortSignal }).signal.aborted).toBe(true)
    gate.resolve(snap([turn(4, [user('late', 0)])], { hasMore: true, total: 7 }))
    await page
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([1, 2])
    expect(entry()?.doc.detached).toBe(true)
    expect(entry()?.paging).toBe(false)
  })

  it('two jumps: the earlier one is aborted and reports superseded, the later one wins', async () => {
    await live()
    const gate = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => gate.promise)
    const first = useConversationStore.getState().jumpTo(H, S, 'old')
    api.snapshot.mockImplementationOnce(async () => snap([turn(2, [user('new', 0)])], { total: 7 }))
    const second = await useConversationStore.getState().jumpTo(H, S, 'new')
    gate.resolve(snap([turn(0, [user('old', 0)])], { total: 7 }))
    expect(await first).toBe('superseded')
    expect(second).toBe('ok')
    expect(entry()?.doc.turns.map((t) => t.id)).toEqual(['t2'])
  })

  // a real fetch REJECTS (AbortError) when the next navigation aborts it: that is a supersede, not a network error
  it('a jump whose fetch rejects because it was aborted reports superseded', async () => {
    await live()
    api.snapshot.mockImplementationOnce((_h: string, _s: string, o: { signal: AbortSignal }) =>
      new Promise((_r, rej) => o.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))))
    const first = useConversationStore.getState().jumpTo(H, S, 'old')
    api.snapshot.mockImplementationOnce(async () => snap([turn(2, [user('new', 0)])], { total: 7 }))
    await useConversationStore.getState().jumpTo(H, S, 'new')
    expect(await first).toBe('superseded')
  })

  it('a jump the daemon refuses returns its code and leaves the document alone', async () => {
    await live()
    api.snapshot.mockRejectedValueOnce(new ConversationApiError(404, 'item_not_found'))
    expect(await useConversationStore.getState().jumpTo(H, S, 'nope')).toBe('item_not_found')
    api.snapshot.mockRejectedValueOnce(new ConversationApiError(422, 'item_not_shown'))
    expect(await useConversationStore.getState().jumpTo(H, S, 'big')).toBe('item_not_shown')
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([5, 6])
    expect(await useConversationStore.getState().jumpTo(H, 'unheld', 'x')).toBe('not_open')
  })

  it('returnToLive reads the newest window again and ends the detachment', async () => {
    await live({ total: 10 })
    api.snapshot.mockImplementationOnce(async () => snap([turn(2, [user('u2', 0)])], { hasMore: true, total: 10 }))
    await useConversationStore.getState().jumpTo(H, S, 'u2')
    expect(entry()?.doc.detached).toBe(true)
    api.snapshot.mockImplementationOnce(async () => snap([turn(8, [user('u8', 0)]), turn(9, [user('u9', 0)])], { hasMore: true, total: 10, cursor: 'e:20' }))
    await useConversationStore.getState().returnToLive(H, S)
    expect(entry()?.doc.detached).toBe(false)
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([8, 9])
  })

  // a frame of the stream that was open when the reader left the jump must not be overwritten by, or mixed into, the new read
  it('returnToLive retires the stream: a late frame of the old one is ignored, and a new stream follows the new window', async () => {
    await live({ total: 10 })
    api.snapshot.mockImplementationOnce(async () => snap([turn(2, [user('u2', 0)])], { hasMore: true, total: 10 }))
    await useConversationStore.getState().jumpTo(H, S, 'u2')
    const oldSock = lastSock()
    const gate = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => gate.promise)
    const back = useConversationStore.getState().returnToLive(H, S)
    oldSock.opts.onFrame(f(1, 'conversation.changes', incr('e:99', [user('late', 5)])))
    gate.resolve(snap([turn(9, [user('u9', 0)])], { total: 10, cursor: 'e:20' }))
    await back
    expect(oldSock.closed).toBe(true)
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([9])
    expect(entry()?.doc.cursor).toBe('e:20')
    expect(lastSock()).not.toBe(oldSock)
    expect(lastSock().opts.cursor).toBe('e:20')
  })

  // #4273: the later navigation wins, whichever answer comes first
  const jumpedOver = async (order: 'newest first' | 'jump first') => {
    await live({ total: 10 })
    api.snapshot.mockImplementationOnce(async () => snap([turn(2, [user('u2', 0)])], { hasMore: true, total: 10 }))
    await useConversationStore.getState().jumpTo(H, S, 'u2')
    const newest = deferred<Snapshot>()
    const around = deferred<Snapshot>()
    api.snapshot.mockImplementation((_h: string, _s: string, o: { around?: string }) => (o.around ? around.promise : newest.promise))
    const back = useConversationStore.getState().returnToLive(H, S)
    const jump = useConversationStore.getState().jumpTo(H, S, 'u5')
    const answers = [
      () => newest.resolve(snap([turn(9, [user('u9', 0)])], { total: 10, cursor: 'e:20' })),
      () => around.resolve(snap([turn(5, [user('u5', 0)])], { hasMore: true, total: 10 })),
    ]
    if (order === 'jump first') answers.reverse()
    for (const answer of answers) { answer(); await flush() }
    expect(await back).toBe(false)
    expect(await jump).toBe('ok')
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([5])
    expect(entry()?.doc.detached).toBe(true)
  }

  it('a jump made while returnToLive is out wins: the newest window answers first', () => jumpedOver('newest first'))

  it('a jump made while returnToLive is out wins: the jump answers first', () => jumpedOver('jump first'))

  const detach = async () => {
    await live({ total: 10 })
    api.snapshot.mockImplementationOnce(async () => snap([turn(2, [user('u2', 0)])], { hasMore: true, total: 10 }))
    await useConversationStore.getState().jumpTo(H, S, 'u2')
  }
  const newestSnap = () => snap([turn(9, [user('u9', 0)])], { hasMore: true, total: 10, cursor: 'e:20' })

  it('a second returnToLive while the read is out shares it instead of starting over', async () => {
    await detach()
    const gate = deferred<Snapshot>()
    api.snapshot.mockReset().mockImplementation(() => gate.promise)
    const first = useConversationStore.getState().returnToLive(H, S)
    const second = useConversationStore.getState().returnToLive(H, S)
    expect(api.snapshot).toHaveBeenCalledTimes(1)
    gate.resolve(newestSnap())
    expect(await first).toBe(false)
    expect(await second).toBe(true)
    expect(entry()?.doc.detached).toBe(false)
  })

  it('a press while a failed read waits to be retried reads at once', async () => {
    await detach()
    api.snapshot.mockReset().mockRejectedValueOnce(new ConversationApiError(503, 'busy')).mockImplementationOnce(async () => newestSnap())
    expect(await useConversationStore.getState().returnToLive(H, S)).toBe(false)
    expect(await useConversationStore.getState().returnToLive(H, S)).toBe(true)
    expect(api.snapshot).toHaveBeenCalledTimes(2)
  })

  it('a press while a jump waits for returnToLive voids the jump', async () => {
    await detach()
    const gate = deferred<Snapshot>()
    api.snapshot.mockReset().mockImplementation(() => gate.promise)
    void useConversationStore.getState().returnToLive(H, S)
    const jump = useConversationStore.getState().jumpTo(H, S, 'u5')
    const back = useConversationStore.getState().returnToLive(H, S)
    gate.resolve(newestSnap())
    expect(await jump).toBe('superseded')
    expect(await back).toBe(true)
    expect(api.snapshot).toHaveBeenCalledTimes(1) // the jump never read
    expect(entry()?.doc.detached).toBe(false)
  })

  it('a press shares the re-read a jump started itself, and that jump never lands', async () => {
    await live({ total: 10 })
    const gate = deferred<Snapshot>()
    // the window around the item reaches the newest turn but is ahead of the stream: the jump reads the newest window first
    api.snapshot.mockReset().mockImplementation((_h: string, _s: string, o: { around?: string }) =>
      (o.around ? Promise.resolve(snap([turn(9, [user('x9', 0)])], { hasMore: true, total: 10, cursor: 'e:7' })) : gate.promise))
    const jump = useConversationStore.getState().jumpTo(H, S, 'x9')
    await flush()
    expect(api.snapshot).toHaveBeenCalledTimes(2)
    const back = useConversationStore.getState().returnToLive(H, S)
    expect(api.snapshot).toHaveBeenCalledTimes(2)
    gate.resolve(newestSnap())
    expect(await jump).toBe('superseded')
    expect(await back).toBe(true)
    expect(api.snapshot).toHaveBeenCalledTimes(2)
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([9])
    expect(entry()?.doc.detached).toBe(false)
    expect(entry()?.doc.cursor).toBe('e:20')
  })

  it('returnToLive says true when this call ended on the newest window, false when it failed', async () => {
    await live({ total: 10 })
    api.snapshot.mockImplementationOnce(async () => snap([turn(2, [user('u2', 0)])], { hasMore: true, total: 10 }))
    await useConversationStore.getState().jumpTo(H, S, 'u2')
    api.snapshot.mockRejectedValueOnce(new ConversationApiError(503, 'busy'))
    expect(await useConversationStore.getState().returnToLive(H, S)).toBe(false)
    expect(entry()?.doc.detached).toBe(true)
    api.snapshot.mockImplementationOnce(async () => snap([turn(9, [user('u9', 0)])], { hasMore: true, total: 10, cursor: 'e:20' }))
    expect(await useConversationStore.getState().returnToLive(H, S)).toBe(true)
  })

  // a failed returnToLive leaves an empty cursor: the retry reads the newest window and would put it over any jump
  it('a jump made while the newest window has not landed answers not_ready and asks for nothing', async () => {
    await live({ total: 10 })
    api.snapshot.mockImplementationOnce(async () => snap([turn(2, [user('u2', 0)])], { hasMore: true, total: 10 }))
    await useConversationStore.getState().jumpTo(H, S, 'u2')
    api.snapshot.mockRejectedValueOnce(new ConversationApiError(503, 'busy'))
    await useConversationStore.getState().returnToLive(H, S)
    expect(await useConversationStore.getState().jumpTo(H, S, 'u5')).toBe('not_ready')
    expect(api.snapshot.mock.calls.some((c) => (c[2] as { around?: string }).around === 'u5')).toBe(false)
    api.snapshot.mockImplementationOnce(async () => snap([turn(9, [user('u9', 0)])], { hasMore: true, total: 10, cursor: 'e:20' }))
    await vi.advanceTimersByTimeAsync(BACKOFF_START_MS + 1)
    expect(entry()?.doc.detached).toBe(false)
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([9])
  })

  it('a jump whose window was replaced while it was out answers superseded and changes nothing', async () => {
    await live()
    const gate = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => gate.promise)
    const jump = useConversationStore.getState().jumpTo(H, S, 'u1')
    lastSock().opts.onFrame(f(1, 'conversation.snapshot', snap([turn(9, [user('u9', 0)])], { reset: true, cursor: 'f:1', total: 10 })))
    gate.resolve(snap([turn(1, [user('u1', 0)])], { hasMore: true, total: 10 }))
    expect(await jump).toBe('superseded')
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([9])
  })

  it('returnToLive says false when its read failed, also for a document that was already on the newest window', async () => {
    await live()
    api.snapshot.mockRejectedValueOnce(new ConversationApiError(503, 'busy'))
    expect(await useConversationStore.getState().returnToLive(H, S)).toBe(false)
  })

  it('a page asked for while a jump is out does not abort the jump', async () => {
    await live()
    const gate = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => gate.promise)
    const jump = useConversationStore.getState().jumpTo(H, S, 'u1')
    await useConversationStore.getState().loadBefore(H, S)
    expect((api.snapshot.mock.calls[1][2] as { signal: AbortSignal }).signal.aborted).toBe(false)
    expect(api.snapshot).toHaveBeenCalledTimes(2) // the first read and the jump: no page
    expect(entry()?.paging).toBe(false)
    gate.resolve(snap([turn(1, [user('u1', 0)])], { hasMore: true, total: 7 }))
    expect(await jump).toBe('ok')
  })

  // the reconnect can go out on a good cursor and come back bad_cursor after the jump was asked: the retry would land over the jump
  it('a jump that comes back while the newest window is being read again answers not_ready and applies nothing', async () => {
    await live()
    const gate = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => gate.promise)
    const jump = useConversationStore.getState().jumpTo(H, S, 'u1')
    api.increment.mockRejectedValueOnce(new ConversationApiError(400, 'bad_cursor'))
    lastSock().opts.onClose({ gap: false, failed: false })
    await vi.advanceTimersByTimeAsync(BACKOFF_START_MS + 1)
    expect(entry()?.doc.cursor).toBe('')
    gate.resolve(snap([turn(1, [user('u1', 0)])], { hasMore: true, total: 7 }))
    expect(await jump).toBe('not_ready')
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([5, 6])
    api.snapshot.mockImplementationOnce(async () => snap([turn(9, [user('u9', 0)])], { hasMore: true, total: 10, cursor: 'e:20' }))
    await vi.advanceTimersByTimeAsync(BACKOFF_START_MS * 2 + 1)
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([9])
    expect(entry()?.doc.detached).toBe(false)
  })

  // the page a jump kept out: a jump that did not replace the window leaves the reader at the top with nothing to ask again
  const blockedPage = async () => {
    await live()
    const around = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => around.promise)
    const jump = useConversationStore.getState().jumpTo(H, S, 'u1')
    await useConversationStore.getState().loadBefore(H, S)
    const pages = () => api.snapshot.mock.calls.filter((c) => (c[2] as { before?: number }).before !== undefined).length
    expect(pages()).toBe(0)
    return { around, jump, pages }
  }

  it('a page kept out by a jump that failed is asked for again', async () => {
    const { around, jump, pages } = await blockedPage()
    const page = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => page.promise)
    around.reject(new ConversationApiError(404, 'item_not_found'))
    expect(await jump).toBe('item_not_found')
    expect(pages()).toBe(1)
    expect(entry()?.paging).toBe(true)
    page.resolve(snap([turn(4, [user('u4', 0)])], { hasMore: false, total: 7 }))
    await flush()
    expect(entry()?.paging).toBe(false)
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([4, 5, 6])
  })

  it('a page kept out by a jump that landed is not asked for: the window is another one', async () => {
    const { around, jump, pages } = await blockedPage()
    around.resolve(snap([turn(1, [user('u1', 0)])], { hasMore: true, total: 7 }))
    expect(await jump).toBe('ok')
    await flush()
    expect(pages()).toBe(0)
  })

  const aborted = () => new DOMException('aborted', 'AbortError')

  it('a page kept out by a jump that returnToLive cancelled is not asked for', async () => {
    const { around, jump, pages } = await blockedPage()
    api.snapshot.mockImplementationOnce(async () => snap([turn(9, [user('u9', 0)])], { hasMore: true, total: 10, cursor: 'e:20' }))
    const back = useConversationStore.getState().returnToLive(H, S)
    around.reject(aborted())
    expect(await jump).toBe('superseded')
    await back
    await flush()
    expect(pages()).toBe(0)
  })

  it('a page kept out by a jump of a closed conversation is not asked for by the reopened one', async () => {
    const { around, jump, pages } = await blockedPage()
    resetConversationStore()
    api.snapshot.mockImplementationOnce(async () => snap([turn(9, [user('u9', 0)])], { hasMore: true, total: 10 }))
    useConversationStore.getState().acquire(H, S)
    await flush()
    around.reject(aborted())
    await jump
    await flush()
    expect(pages()).toBe(0)
  })

  // P3c-2: an item already in the window needs no read, and the jump still out must not take the reader away from it
  const still = () => { const d = entry()!.doc; return { generation: d.generation, detached: d.detached, turns: d.turns } }

  it('a jump to an item already in the window reads nothing and leaves the window', async () => {
    await live()
    const before = still()
    expect(await useConversationStore.getState().jumpTo(H, S, 'u5')).toBe('ok')
    expect(api.snapshot).toHaveBeenCalledTimes(1)
    expect(still()).toEqual(before)
  })

  it('a jump to a loaded item cancels the jump still out', async () => {
    await live()
    const before = still()
    const gate = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => gate.promise)
    const old = useConversationStore.getState().jumpTo(H, S, 'u1')
    expect(await useConversationStore.getState().jumpTo(H, S, 'u5')).toBe('ok')
    gate.resolve(snap([turn(1, [user('u1', 0)])], { hasMore: true, total: 7 }))
    expect(await old).toBe('superseded')
    expect(still()).toEqual(before)
  })

  it('a jump to a loaded item leaves the page in flight alone: it still lands', async () => {
    await live()
    const gate = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => gate.promise)
    const page = useConversationStore.getState().loadBefore(H, S)
    expect(await useConversationStore.getState().jumpTo(H, S, 'u5')).toBe('ok')
    expect((api.snapshot.mock.calls[1][2] as { signal: AbortSignal }).signal.aborted).toBe(false)
    gate.resolve(snap([turn(4, [user('u4', 0)])], { hasMore: true, total: 7 }))
    await page
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([4, 5, 6])
  })

  // the page a jump aborted has not rejected yet: `paging` is still true while the navigation in flight is the jump
  it('a jump to a loaded item cancels the jump that aborted a page, before that page has settled', async () => {
    await live()
    const before = still()
    const page = deferred<Snapshot>()
    const around = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => page.promise).mockImplementationOnce(() => around.promise)
    void useConversationStore.getState().loadBefore(H, S)
    const old = useConversationStore.getState().jumpTo(H, S, 'u1')
    expect(entry()?.paging).toBe(true)
    expect(await useConversationStore.getState().jumpTo(H, S, 'u6')).toBe('ok')
    around.resolve(snap([turn(1, [user('u1', 0)])], { hasMore: true, total: 7 }))
    expect(await old).toBe('superseded')
    expect(still()).toEqual(before)
  })

  it('a page kept out by a jump that a loaded item cancelled is asked for', async () => {
    const { pages } = await blockedPage()
    api.snapshot.mockImplementationOnce(async () => snap([turn(4, [user('u4', 0)])], { hasMore: false, total: 7 }))
    expect(await useConversationStore.getState().jumpTo(H, S, 'u5')).toBe('ok')
    await flush()
    expect(pages()).toBe(1)
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([4, 5, 6])
  })

  it('a jump to a loaded item answers ok while the newest window is being read again', async () => {
    await live()
    api.snapshot.mockRejectedValueOnce(new ConversationApiError(503, 'busy'))
    await useConversationStore.getState().returnToLive(H, S)
    expect(entry()?.doc.cursor).toBe('')
    expect(await useConversationStore.getState().jumpTo(H, S, 'u5')).toBe('ok')
  })

  // #4320: 「跳到最底」 on the live window cancels the jump still out
  it('cancelJump supersedes the jump still out, asks for the page it kept out, and leaves the window', async () => {
    const { around, jump, pages } = await blockedPage()
    const before = still()
    api.snapshot.mockImplementationOnce(() => new Promise(() => {}))
    useConversationStore.getState().cancelJump(H, S)
    expect((api.snapshot.mock.calls[1][2] as { signal: AbortSignal }).signal.aborted).toBe(true)
    expect(pages()).toBe(1)
    around.resolve(snap([turn(1, [user('u1', 0)])], { hasMore: true, total: 7 }))
    expect(await jump).toBe('superseded')
    expect(still()).toEqual(before)
  })

  it('cancelJump with only a page out leaves it alone', async () => {
    await live()
    const gate = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => gate.promise)
    const page = useConversationStore.getState().loadBefore(H, S)
    useConversationStore.getState().cancelJump(H, S)
    expect((api.snapshot.mock.calls[1][2] as { signal: AbortSignal }).signal.aborted).toBe(false)
    gate.resolve(snap([turn(4, [user('u4', 0)])], { hasMore: true, total: 7 }))
    await page
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([4, 5, 6])
  })

  it('cancelJump supersedes a jump that is still waiting for returnToLive', async () => {
    await live()
    const gate = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => gate.promise)
    const back = useConversationStore.getState().returnToLive(H, S)
    const jump = useConversationStore.getState().jumpTo(H, S, 'u1')
    useConversationStore.getState().cancelJump(H, S)
    gate.resolve(snap([turn(9, [user('u9', 0)])], { total: 10 }))
    await back
    expect(await jump).toBe('superseded')
    expect(api.snapshot).toHaveBeenCalledTimes(2)
  })

  // #4310: an around window that reaches the newest turn may be older than a live change already received
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => turn(from + i, [user(`u${from + i}`, 0)]))
  const mid: Increment = { ...incr('e:2'), changes: [{ turn: { id: 't7', index: 7, started_at: 7, outcome: 'running' }, items: [user('mid', 0)] }] }
  const toTheEnd = () => snap(range(1, 6), { hasMore: true, total: 7 })

  it.each(['on the newest window', 'detached'])('a change received while an around read to the newest turn is out is not lost (%s)', async (from) => {
    await live({ total: 7 })
    if (from === 'detached') {
      api.snapshot.mockImplementationOnce(async () => snap(range(2, 2), { hasMore: true, total: 7 }))
      await useConversationStore.getState().jumpTo(H, S, 'u2')
      expect(entry()?.doc.detached).toBe(true)
    }
    const around = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(() => around.promise)
    const jump = useConversationStore.getState().jumpTo(H, S, 'u1')
    lastSock().opts.onFrame(f(1, 'conversation.changes', mid))
    api.snapshot.mockImplementationOnce(async () => snap([...range(1, 6), turn(7, [user('mid', 0)])], { hasMore: true, total: 8, cursor: 'e:2' }))
    around.resolve(toTheEnd())
    expect(await jump).toBe('ok')
    expect(entry()?.doc.turns.flatMap((t) => t.items.map((i) => i.id))).toContain('mid')
    expect(entry()?.doc.detached).toBe(false)
    expect(lastSock().opts.cursor).toBe('e:2')
  })

  it('an around read to the newest turn with nothing received meanwhile is applied as it is', async () => {
    await live({ total: 7 })
    const sock = lastSock()
    api.snapshot.mockImplementationOnce(async () => toTheEnd())
    expect(await useConversationStore.getState().jumpTo(H, S, 'u1')).toBe('ok')
    expect(api.snapshot).toHaveBeenCalledTimes(2)
    expect(sock.closed).toBe(false)
    expect(socks.list).toHaveLength(1)
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([1, 2, 3, 4, 5, 6])
    expect(entry()?.doc.detached).toBe(false)
  })

  // a snapshot ahead of the stream: the frames between the two would land late and set a turn back
  it('an around read to the newest turn whose cursor is ahead of the stream reads the newest window again', async () => {
    await live({ total: 7 })
    api.snapshot.mockImplementationOnce(async () => snap(range(1, 6), { hasMore: true, total: 7, cursor: 'e:3' }))
      .mockImplementationOnce(async () => snap(range(1, 7), { hasMore: true, total: 8, cursor: 'e:3' }))
    expect(await useConversationStore.getState().jumpTo(H, S, 'u1')).toBe('ok')
    expect(api.snapshot).toHaveBeenCalledTimes(3)
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(lastSock().opts.cursor).toBe('e:3')
  })

  // the around read reaches the newest turn; the read of the newest window that follows is held by the test
  const rereading = async () => {
    await live({ total: 7 })
    const newest = deferred<Snapshot>()
    api.snapshot.mockImplementationOnce(async () => toTheEnd()).mockImplementationOnce(() => newest.promise)
    const jump = useConversationStore.getState().jumpTo(H, S, 'u1')
    lastSock().opts.onFrame(f(1, 'conversation.changes', mid)) // the cursor moves while the around read is out
    await flush()
    expect(api.snapshot).toHaveBeenCalledTimes(3)
    return { jump, newest }
  }

  it('a later navigation during the re-read supersedes the jump', async () => {
    const { jump, newest } = await rereading()
    useConversationStore.getState().cancelJump(H, S)
    newest.resolve(snap(range(1, 7), { hasMore: true, total: 8 }))
    expect(await jump).toBe('superseded')
  })

  it('a re-read that fails does not answer ok and leaves nothing half done', async () => {
    const { jump, newest } = await rereading()
    newest.reject(new ConversationApiError(503, 'busy'))
    expect(await jump).toBe('not_ready')
    expect(entry()?.paging).toBe(false)
    // nothing is left in flight: a page goes out, and a later jump does not wait
    api.snapshot.mockImplementationOnce(async () => snap(range(4, 4), { hasMore: true, total: 7 }))
    await useConversationStore.getState().loadBefore(H, S)
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([4, 5, 6, 7])
    expect(await useConversationStore.getState().jumpTo(H, S, 'u1')).toBe('not_ready')
  })

  it('a target the newest window has left behind is read around once more', async () => {
    const { jump, newest } = await rereading()
    api.snapshot.mockImplementationOnce(async () => snap(range(1, 3), { hasMore: true, total: 30 }))
    newest.resolve(snap(range(10, 29), { hasMore: true, total: 30 }))
    expect(await jump).toBe('ok')
    expect(api.snapshot.mock.calls[3][2]).toMatchObject({ around: 'u1' })
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([1, 2, 3])
  })

  it('a second around read that reaches the newest turn too is given up, not read again and again', async () => {
    const { jump, newest } = await rereading()
    // bounded, so that a missing limit fails here instead of looping
    api.snapshot.mockImplementationOnce(async () => { lastSock().opts.onFrame(f(1, 'conversation.changes', mid)); return toTheEnd() })
      .mockImplementationOnce(async () => snap(range(10, 29), { total: 30 }))
      .mockImplementationOnce(async () => snap(range(1, 3), { total: 30 }))
    newest.resolve(snap(range(10, 29), { hasMore: true, total: 30 }))
    expect(await jump).toBe('superseded')
    expect(api.snapshot).toHaveBeenCalledTimes(4)
    expect(entry()?.doc.turns[0].index).toBe(10)
  })

  // the old socket is closed by hand, so its onClose never runs: a failed read must drop its approvals itself
  const asked = async () => {
    await live()
    lastSock().opts.onFrame(f(1, 'approvals.snapshot', { approvals: [{ id: 'a1' }] }))
  }

  it('a failed connect read drops the approvals of the connection it replaced', async () => {
    await asked()
    api.snapshot.mockRejectedValueOnce(new ConversationApiError(503, 'busy'))
    await useConversationStore.getState().returnToLive(H, S)
    expect(entry()?.doc.approvals).toEqual([])
    expect(entry()?.doc.approvalsKnown).toBe(false)
  })

  it('a connect read that succeeds keeps the approvals until the new connection sends its own set', async () => {
    await asked()
    await useConversationStore.getState().returnToLive(H, S)
    expect(entry()?.doc.approvals.map((a) => a.id)).toEqual(['a1'])
  })

  // a half-open connection never answers and never fails: a navigation read has the connect read's deadline
  const hang = (_h: string, _s: string, o: { signal: AbortSignal }) => new Promise<Snapshot>((_r, rej) => o.signal.addEventListener('abort', () => rej(aborted())))

  it('an around read that does not answer is given up as a network failure, and the page it kept out is asked for', async () => {
    await live()
    api.snapshot.mockImplementationOnce(hang).mockImplementationOnce(async () => snap([turn(4, [user('u4', 0)])], { hasMore: false, total: 7 }))
    let outcome = ''
    void useConversationStore.getState().jumpTo(H, S, 'u1').then((r) => { outcome = r })
    await useConversationStore.getState().loadBefore(H, S)
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS)
    expect(outcome).toBe('network')
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([4, 5, 6])
  })

  it('a page read that does not answer is given up, and can be asked for again', async () => {
    await live()
    api.snapshot.mockImplementationOnce(hang).mockImplementationOnce(async () => snap([turn(4, [user('u4', 0)])], { hasMore: false, total: 7 }))
    void useConversationStore.getState().loadBefore(H, S)
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS)
    expect(entry()?.paging).toBe(false)
    await useConversationStore.getState().loadBefore(H, S)
    expect(entry()?.doc.turns.map((t) => t.index)).toEqual([4, 5, 6])
  })

  it('nothing is done for a conversation nobody holds', async () => {
    await useConversationStore.getState().loadBefore(H, S)
    await useConversationStore.getState().returnToLive(H, S)
    expect(api.snapshot).not.toHaveBeenCalled()
  })
})

describe('subagents on demand', () => {
  it('an answer that outlives its conversation is not written into the one opened after it', async () => {
    const release = useConversationStore.getState().acquire(H, S)
    await flush()
    const gate = deferred<{ items: never[]; partial: boolean }>()
    api.subagent.mockImplementationOnce(() => gate.promise)
    const asked = useConversationStore.getState().loadSubagent(H, S, 'ag1')
    release()
    await vi.advanceTimersByTimeAsync(CLOSE_AFTER_MS + 1)
    expect(entry()).toBeUndefined()
    useConversationStore.getState().acquire(H, S)
    await flush()
    gate.resolve({ items: [], partial: false })
    await asked
    expect(entry()?.subagents).toEqual({})
  })

  it('loads once, keeps the answer, and a failure is a state to retry from', async () => {
    useConversationStore.getState().acquire(H, S)
    await flush()
    api.subagent.mockResolvedValueOnce({ items: [{ type: 'agent_text', id: 'x', at: 1, markdown: 'hi' }], partial: false })
    await useConversationStore.getState().loadSubagent(H, S, 'ag1')
    expect(entry()?.subagents.ag1).toMatchObject({ state: 'ready' })
    await useConversationStore.getState().loadSubagent(H, S, 'ag1')
    expect(api.subagent).toHaveBeenCalledTimes(1)
    api.subagent.mockRejectedValueOnce(new ConversationApiError(404, 'not_found'))
    await useConversationStore.getState().loadSubagent(H, S, 'ag2')
    expect(entry()?.subagents.ag2).toMatchObject({ state: 'error' })
    api.subagent.mockResolvedValueOnce({ items: [], partial: true })
    await useConversationStore.getState().loadSubagent(H, S, 'ag2')
    expect(entry()?.subagents.ag2).toMatchObject({ state: 'ready', answer: { partial: true } })
  })
})

describe('firstPagePending', () => {
  const of = (status: ConversationEntry['status'], cursor = '', turns: Turn[] = []) =>
    firstPagePending({ doc: { turns, cursor }, status } as unknown as ConversationEntry)

  it('is true only while no first page has been read', () => {
    expect(of('loading')).toBe(true)
    expect(of('loading', 'c1')).toBe(false)
    expect(of('reconnecting')).toBe(true)
    expect(of('reconnecting', 'c1')).toBe(false)
    expect(of('live')).toBe(false)
    expect(of('reconnecting', '', [turn(0, [])])).toBe(false)
  })
})
