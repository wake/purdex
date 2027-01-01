// #4567 B: a history window is read forward page by page, and the page that reaches the newest turn resumes the stream from the
// cursor of the jump (#4310). A fake daemon of `total` one-item turns; `hole` drops the older turns of an answer, as its size cap does.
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
const deferred = <T,>() => { let resolve!: (v: T) => void; let reject!: (e: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
/** Holds the next read and gives the handle that answers it. */
const holdRead = () => { const d = deferred<Snapshot>(); api.snapshot.mockImplementationOnce(() => d.promise); return d }

/** A snapshot frame in a history window whose item the daemon no longer has: the increment answers `snap`, which takes the window. */
const replacedWithItemGone = async (snap: Snapshot) => {
  api.increment.mockImplementationOnce(async () => ({ kind: 'snapshot', snapshot: snap }))
  api.snapshot.mockImplementationOnce(async () => { throw new ConversationApiError(404, 'item_not_found') })
  lastSock().opts.onFrame({ type: 'conversation.snapshot', seq: 2, value: snap } as Frame)
  await flush()
}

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
  // as the daemon does (http.go): a cursor of another epoch is answered with a whole snapshot, never with changes
  api.increment.mockReset().mockImplementation(async (_h, _s, cursor: string) => cursor.split(':')[0] === daemon.cursor.split(':')[0]
    ? { kind: 'changes', increment: changes(`${cursor}+`) }
    : { kind: 'snapshot', snapshot: answer({ turns: 20 }) })
  resetConversationStore()
})
afterEach(() => { resetConversationStore(); vi.useRealTimers() })

describe('loadAfter', () => {
  it('appends the next twenty turns without duplicates and stays detached', async () => {
    await jumped()
    expect(doc().detached).toBe(true)
    await store().loadAfter(H, S)
    expect(paged()).toEqual([[33, 20]]) // last 12, N 20
    expect(indexes()).toEqual(range(8, 32))
    expect(doc()).toMatchObject({ detached: true, cursor: 'e:1' })
    expect(entry().pagingNewer).toBe(false)
    daemon.total = 40
    await store().loadAfter(H, S)
    expect(paged()[1]).toEqual([53, 20]) // past the end: the daemon gives the newest ones, the held ones are skipped
    expect(indexes()).toEqual(range(8, 39))
    expect(doc().detached).toBe(false)
  })

  it('halves the page until the answer joins on', async () => {
    await jumped()
    daemon.hole = 7
    await store().loadAfter(H, S)
    expect(paged()).toEqual([[33, 20], [23, 10], [18, 5]])
    expect(indexes()).toEqual(range(8, 17))
  })

  it('stops at one turn, and applies nothing with a hole in it', async () => {
    await jumped()
    api.snapshot.mockImplementation(async () => window(60, 61))
    await store().loadAfter(H, S)
    expect(paged().map((p) => p[1])).toEqual([20, 10, 5, 2, 1])
    expect(indexes()).toEqual(range(8, 12))
    expect(entry().pagingNewer).toBe(false)
  })

  it('resumes from the cursor of the jump, fills what the window missed, and follows the new stream only', async () => {
    daemon.total = 25
    await jumped(3)
    const old = lastSock()
    const page = holdRead()
    const run = store().loadAfter(H, S)
    old.opts.onFrame(frame(changes('e:9', [item(3, 'edited')], 3))) // arrives while the page is read: the window is detached, only the cursor moves
    expect(doc().cursor).toBe('e:9')
    api.increment.mockImplementationOnce(async () => ({ kind: 'changes', increment: changes('e:9', [item(3, 'edited')], 3) }))
    page.resolve(answer({ turns: 20, before: 26 }))
    await run
    await flush()
    expect(api.increment.mock.calls.at(-1)![2]).toBe('e:1')
    expect(doc().turns.find((t) => t.index === 3)!.items[0]).toMatchObject({ text: 'edited' })
    expect(doc()).toMatchObject({ detached: false, windowCursor: '', cursor: 'e:9' })
    expect(old.closed).toBe(true)
    old.opts.onFrame(frame(changes('e:2', [item(3, 'stale')], 3)))
    expect(doc().turns.find((t) => t.index === 3)!.items[0]).toMatchObject({ text: 'edited' })
    lastSock().opts.onFrame(frame(changes('e:10', [item(25)], 25)))
    expect(indexes()).toEqual(range(1, 25))
  })

  it.each([
    ['a jump', async () => { await store().jumpTo(H, S, 'u60') }, range(58, 62)],
    ['returnToLive', async () => { await store().returnToLive(H, S) }, range(80, 99)],
    ['a replacing snapshot whose item is gone', async () => { await replacedWithItemGone(window(70, 100)) }, range(70, 99)],
  ])('is void after %s made while it is read', async (_name, act, left) => {
    await jumped()
    const page = holdRead()
    const run = store().loadAfter(H, S)
    await act()
    page.resolve(answer({ turns: 20, before: 33 }))
    await run
    await flush()
    expect(indexes()).toEqual(left)
    expect(entry().pagingNewer).toBe(false)
  })

  it('lets a jump made while the stream is resumed land last', async () => {
    daemon.total = 25
    await jumped(3)
    const inc = deferred<unknown>()
    api.increment.mockImplementationOnce(() => inc.promise)
    await store().loadAfter(H, S)
    const jump = store().jumpTo(H, S, 'u0')
    await flush()
    inc.resolve({ kind: 'snapshot', snapshot: window(5, 25) }) // the resume answered with a newest window: it must not land over the jump
    expect(await jump).toBe('ok')
    await flush()
    expect(indexes()).toEqual(range(0, 2))
  })

  it.each(['before the page lands', 'after the page lands', 'while the stream resumes'] as const)('with a send %s ends on the newest window', async (when) => {
    daemon.total = 25
    await jumped(3)
    const page = holdRead()
    const inc = deferred<unknown>()
    if (when === 'while the stream resumes') api.increment.mockImplementationOnce(() => inc.promise)
    const run = store().loadAfter(H, S)
    let sent: Promise<boolean> | undefined
    if (when === 'before the page lands') sent = store().returnToLive(H, S)
    page.resolve(answer({ turns: 20, before: 26 }))
    await run
    if (when !== 'before the page lands') sent = store().returnToLive(H, S)
    inc.resolve({ kind: 'changes', increment: changes('e:2') })
    expect(await sent).toBe(true)
    await flush()
    expect(doc().detached).toBe(false)
    expect(doc().cursor).not.toBe('')
    lastSock().opts.onFrame(frame(changes('e:3', [item(25, 'sent')], 25)))
    expect(doc().turns.at(-1)!.items[0]).toMatchObject({ text: 'sent' })
  })

  it('stays in the window when the page is of another epoch', async () => {
    await jumped()
    daemon.cursor = 'f:1'
    await store().loadAfter(H, S)
    await flush()
    expect(indexes()).toEqual(range(8, 12))
    expect(doc()).toMatchObject({ detached: true, cursor: 'f:1', windowCursor: 'f:1' })
  })

  it('does the same for an older page', async () => {
    await jumped()
    daemon.cursor = 'f:1'
    await store().loadBefore(H, S)
    await flush()
    expect(indexes()).toEqual(range(8, 12))
    expect(doc()).toMatchObject({ detached: true, cursor: 'f:1', windowCursor: 'f:1' })
  })

  it('takes a newest window when the increment is answered with one', async () => {
    daemon.total = 25
    await jumped(3)
    api.increment.mockImplementationOnce(async () => ({ kind: 'snapshot', snapshot: window(20, 25) }))
    await store().loadAfter(H, S)
    await flush()
    expect(indexes()).toEqual(range(20, 24))
    expect(doc().detached).toBe(false)
  })

  it('fills in on the reconnect when the increment fails', async () => {
    daemon.total = 25
    await jumped(3)
    api.increment
      .mockImplementationOnce(async () => { throw new ConversationApiError(500, 'boom') })
      .mockImplementationOnce(async () => ({ kind: 'changes', increment: changes('e:5', [item(3, 'edited')], 3) }))
    await store().loadAfter(H, S)
    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    expect(api.increment.mock.calls.map((c) => c[2])).toEqual(['e:1', 'e:1'])
    expect(doc().turns.find((t) => t.index === 3)!.items[0]).toMatchObject({ text: 'edited' })
  })
})

describe('a page kept out is asked for again', () => {
  const befores = () => paged().map((p) => p[0])

  it('still, when a snapshot that starts at the same turn came during the jump that then failed', async () => {
    store().acquire(H, S)
    await flush()
    const read = holdRead()
    const jump = store().jumpTo(H, S, 'u10')
    await store().loadBefore(H, S)
    lastSock().opts.onFrame({ type: 'conversation.snapshot', seq: 2, value: window(80, 100) } as Frame)
    read.reject(new ConversationApiError(404, 'item_not_found'))
    expect(await jump).toBe('item_not_found')
    await flush()
    expect(befores()).toEqual([80])
  })

  it.each([
    ['older', 'newer', 'loadBefore', 'loadAfter', [8, 33]],
    ['newer', 'older', 'loadAfter', 'loadBefore', [33, 8]],
  ] as const)('when the %s page holds the slot, the %s one follows it', async (_a, _b, first, second, asked) => {
    await jumped()
    const page = holdRead()
    const run = store()[first](H, S)
    await store()[second](H, S)
    expect(befores()).toEqual([asked[0]])
    page.resolve(answer({ turns: 20, before: asked[0] }))
    await run
    await flush()
    expect(befores()).toEqual(asked)
  })

  it.each([
    ['fails', async (d: ReturnType<typeof holdRead>) => { d.reject(new ConversationApiError(500, 'boom')) }],
    ['is cancelled', async () => { store().cancelJump(H, S) }],
  ])('in both directions when a jump %s', async (_name, end) => {
    await jumped()
    const read = holdRead()
    const jump = store().jumpTo(H, S, 'u60')
    await store().loadBefore(H, S)
    await store().loadAfter(H, S)
    expect(paged()).toEqual([])
    await end(read)
    if (_name === 'fails') await jump
    await flush()
    expect(befores().sort((a, b) => a! - b!)).toEqual([8, 33])
  })
})

describe('loadAfter cancelled after its answer is in', () => {
  it.each([
    ['returnToLive', () => { void store().returnToLive(H, S) }, range(5, 24)],
    ['a jump', () => { holdRead(); void store().jumpTo(H, S, 'u60') }, range(1, 5)],
  ])('applies nothing and resumes nothing when %s comes before the store goes on', async (_name, cancel, left) => {
    daemon.total = 25
    await jumped(3)
    const page = holdRead()
    const run = store().loadAfter(H, S)
    page.resolve(answer({ turns: 20, before: 26 }))
    await null // the reading helper has handed its answer back; the store has not gone on yet
    cancel()
    await run
    await flush()
    expect(api.increment).not.toHaveBeenCalled()
    expect(indexes()).toEqual(left)
  })
})

describe('a stream being resumed', () => {
  /** A history window joined to the live end, its catch-up read still out. */
  const joining = async (before: () => Promise<unknown> = async () => {}) => {
    daemon.total = 25
    await jumped(3)
    const inc = deferred<unknown>()
    api.increment.mockImplementationOnce(() => inc.promise)
    const page = holdRead()
    const run = store().loadAfter(H, S)
    await before()
    page.resolve(answer({ turns: 20, before: 26 }))
    await run
    await flush()
    return inc
  }
  const olderAsked = () => paged().filter((p) => p[0] === 1).length
  const caughtUp = { kind: 'changes', increment: changes('e:2', [item(0, 'edited')], 0) }

  it.each([
    ['kept out by the newer page', true],
    ['asked for while it resumes', false],
  ])('sends the older page %s only once caught up, so it is not older than what the increment skipped', async (_name, early) => {
    const inc = await joining(early ? () => store().loadBefore(H, S) : undefined)
    // the older page is answered with the daemon as it is when asked, and arrives last
    const late = deferred<void>()
    api.snapshot.mockImplementationOnce((_h, _s, o: Opts) => { const snap = answer(o); return late.promise.then(() => snap) })
    if (!early) void store().loadBefore(H, S)
    await flush()
    expect(olderAsked()).toBe(0)
    daemon.edits[0] = 'edited'
    inc.resolve(caughtUp)
    await flush()
    expect(olderAsked()).toBe(1)
    late.resolve()
    await flush()
    expect(doc().turns[0].items[0]).toMatchObject({ text: 'edited' })
  })

  it('drops the older page kept out when the catch-up answers with another window', async () => {
    const inc = await joining(() => store().loadBefore(H, S))
    inc.resolve({ kind: 'snapshot', snapshot: window(5, 25) })
    await flush()
    expect(olderAsked()).toBe(0)
  })

  it('drops the older page kept out when the catch-up fails', async () => {
    const inc = await joining(() => store().loadBefore(H, S))
    inc.reject(new ConversationApiError(500, 'boom'))
    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    expect(olderAsked()).toBe(0)
  })

  it('does not ask for a page kept out for a window that a snapshot replaced because its item is gone', async () => {
    await jumped()
    const page = holdRead()
    const run = store().loadAfter(H, S)
    await store().loadBefore(H, S)
    await replacedWithItemGone(window(70, 100))
    page.resolve(answer({ turns: 20, before: 33 }))
    await run
    await flush()
    expect(paged()).toEqual([[33, 20]])
  })

})
