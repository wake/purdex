import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { UnresolvedSends, type HeldEntry, type HeldSends, type PageOwner } from './unresolved-sends'

const DAY = 24 * 60 * 60 * 1000
const NOW = 10 * DAY
let now = NOW
let store: UnresolvedSends
let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  now = NOW
  store = new UnresolvedSends(() => now)
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => warn.mockRestore())

const owner = () => {
  const o = { dead: false, isDestroyed: () => o.dead }
  return o
}
const entry = (id: string, over: Partial<HeldEntry> = {}): HeldEntry =>
  ({ id, ids: [id], text: `synthetic ${id}`, state: 'sent', createdAt: NOW, undoUntil: NOW, startedAt: NOW, ...over })
const held = (entries: HeldEntry[], owned: string[] = [], spent: HeldSends['spent'] = []): HeldSends => ({ entries, owned, spent })
const many = (n: number, prefix: string, startedAt: (i: number) => number = (i) => NOW - n + i) =>
  Array.from({ length: n }, (_, i) => entry(`${prefix}${i}`, { startedAt: startedAt(i) }))

const put = (o: PageOwner, page: string, h: HeldSends, adopted: string[] = [], conv = '|h|s') => store.put(o, page, conv, h, adopted)
/** What another window reads: every page's part. */
const read = (conv = '|h|s') => store.take(owner(), 'reader', conv)!
const ids = (conv = '|h|s') => read(conv).flatMap((p) => p.held.entries.map((e) => e.id)).sort()

describe('parts and pages', () => {
  const full = entry('a', {
    ids: ['a', 'a2'], state: 'maybe', settledAt: 1, handedAt: 2, mode: 'keys', matched: true, claimAt: 3, claimText: 'synthetic claim',
    stage: { stage: 'queued', at: 4, reason: 'r', mode: 'fill', entered_at: 5, queue_at: 6, item_id: 'i' },
    lost: { from: 7, at: 8, sawQueued: false },
  })

  it('gives a page what other pages wrote, every field kept, and not its own', () => {
    const a = owner()
    const h = held([full], ['item-1'], [{ text: 'synthetic row', at: 9 }])
    expect(put(a, 'p1', h)).toBe(true)
    expect(read()).toEqual([{ page: 'p1', gone: false, held: h }])
    expect(store.take(a, 'p1', '|h|s')).toEqual([])
  })

  it('calls a part gone when the same webContents uses another page id, by reading or by writing', () => {
    const a = owner()
    const b = owner()
    put(a, 'p1', held([entry('a')]))
    put(b, 'q1', held([entry('b')]))
    expect(read().map((p) => p.gone)).toEqual([false, false])
    expect(store.take(a, 'p2', '|h|s')!.find((p) => p.page === 'p1')!.gone).toBe(true)
    put(b, 'q2', held([]), [], '|h|other')
    expect(read().find((p) => p.page === 'q1')!.gone).toBe(true)
  })

  it('calls a part gone when its webContents is destroyed', () => {
    const a = owner()
    put(a, 'p1', held([entry('a')]))
    a.dead = true
    expect(read().map((p) => p.gone)).toEqual([true])
  })

  it('changes nothing by reading', () => {
    const a = owner()
    put(a, 'p1', held([entry('a')]))
    a.dead = true
    expect(read()).toEqual(read())
    expect(ids()).toEqual(['a'])
  })

  it('deletes an adopted part that is gone, keeps a live one and an unlisted one', () => {
    const dead = owner()
    const unlisted = owner()
    put(dead, 'p1', held([entry('a')]))
    put(unlisted, 'p2', held([entry('b')]))
    put(owner(), 'p3', held([entry('c')]))
    dead.dead = unlisted.dead = true
    expect(put(owner(), 'p4', held([entry('a')]), ['p1', 'p3'])).toBe(true)
    expect(read().map((p) => p.page).sort()).toEqual(['p2', 'p3', 'p4'])
  })

  it('keeps all 50 of a live window when another reads and writes its own, and other conversations', () => {
    const a = owner()
    const b = owner()
    put(a, 'p1', held(many(50, 'a')))
    put(a, 'p1', held([entry('z')]), [], '|h|other')
    store.take(b, 'p2', '|h|s')
    put(b, 'p2', held([]))
    expect(ids()).toEqual(many(50, 'a').map((e) => e.id).sort())
    expect(ids('|h|other')).toEqual(['z'])
  })

  it('replaces the page\'s own part, and drops it when there is no entry left', () => {
    const a = owner()
    put(a, 'p1', held([entry('a'), entry('b')]))
    put(a, 'p1', held([entry('b')]))
    expect(ids()).toEqual(['b'])
    put(a, 'p1', held([], ['item-1']))
    expect(read()).toEqual([])
  })

  it('handles `adopted` with an empty write too', () => {
    const dead = owner()
    put(dead, 'p1', held([entry('a')]))
    dead.dead = true
    put(owner(), 'p2', held([]), ['p1'])
    expect(read()).toEqual([])
  })

  it('gives an id held by several parts from the last written one only', () => {
    const a = owner()
    const b = owner()
    put(a, 'p1', held([entry('a', { state: 'sending' }), entry('b')]))
    put(b, 'p2', held([entry('a', { state: 'maybe' })]))
    expect(read().flatMap((p) => p.held.entries.map((e) => `${p.page} ${e.id} ${e.state}`)).sort()).toEqual(['p1 b sent', 'p2 a maybe'])
  })
})

describe('limits', () => {
  // each write is a page of its own, so each needs an id of its own
  const page = (h: HeldSends, conv?: string, name = conv ?? 'p1') => put(owner(), name, h, [], conv)

  it('keeps 100 conversations, dropping the one written longest ago', () => {
    const a = owner()
    for (let i = 0; i < 100; i++) put(a, 'p1', held([entry(`e${i}`)]), [], `c${i}`)
    put(a, 'p1', held([entry('e0')]), [], 'c0')
    put(a, 'p1', held([entry('e100')]), [], 'c100')
    expect(read('c1')).toEqual([])
    expect(ids('c0')).toEqual(['e0'])
    expect(ids('c100')).toEqual(['e100'])
  })

  it('keeps 50 messages a conversation across parts, dropping the oldest startedAt wherever it is', () => {
    page(held([...many(25, 'a'), entry('old', { startedAt: NOW - 1000 })]))
    page(held(many(25, 'b')), undefined, 'p2')
    expect(ids()).toHaveLength(50)
    expect(ids()).not.toContain('old')
  })

  it('counts an id held twice once', () => {
    page(held(many(30, 'a')))
    page(held(many(30, 'a')), undefined, 'p2')
    expect(ids()).toHaveLength(30)
  })

  it('keeps the newest 50 by startedAt of one write, whatever the order', () => {
    page(held(many(51, 'a', (i) => NOW - i)))
    expect(ids()).toHaveLength(50)
    expect(ids()).not.toContain('a50')
    expect(ids()).toContain('a0')
  })

  it('validates at most the 200 newest entries of a write', () => {
    const oldBad = entry('bad', { state: 'nope' as never, startedAt: NOW - 1000 })
    expect(page(held([...many(200, 'a'), oldBad]))).toBe(true)
    expect(ids()).toHaveLength(50)
  })

  it('cuts a write over 200 by startedAt, not by place', () => {
    page(held([entry('newest'), ...many(200, 'a', (i) => NOW - 1000 + i)]))
    expect(ids()).toContain('newest')
  })

  it('does not cut away an entry whose startedAt is no number: the write is refused', () => {
    expect(page(held([entry('bad', { startedAt: 'x' as never }), ...many(200, 'a')]))).toBe(false)
    expect(warn.mock.calls).toEqual([['[unresolved-sends] rejected', 'startedAt']])
  })

  it('keeps the last 500 owned and the last 100 spent', () => {
    const owned = Array.from({ length: 501 }, (_, i) => `i${i}`)
    const spent = Array.from({ length: 101 }, (_, i) => ({ text: 'synthetic', at: i }))
    page(held([entry('a')], owned, spent))
    const got = read()[0].held
    expect(got.owned).toEqual(owned.slice(1))
    expect(got.spent).toEqual(spent.slice(1))
  })

  it('keeps all strings within 8 MB, dropping the oldest message and its part once empty', () => {
    const big = (id: string, startedAt: number) => entry(id, { text: 'x'.repeat(999_000), startedAt })
    page(held([big('old', NOW - 10)], ['item-old']), 'c-old')
    for (let i = 0; i < 3; i++) page(held([big(`n${i}`, NOW - 5 + i)]), `c${i}`)
    expect(ids('c0')).toEqual(['n0'])
    expect(read('c-old')).toHaveLength(1)
    page(held([big('n3', NOW)]), 'c3')
    expect(read('c-old')).toEqual([])
    expect(ids('c0')).toEqual(['n0'])
  })
})

describe('expiry', () => {
  it('drops a message 24 hours after it started, not a millisecond before', () => {
    put(owner(), 'p1', held([entry('a')]))
    now = NOW + DAY - 1
    expect(ids()).toEqual(['a'])
    now = NOW + DAY
    expect(read()).toEqual([])
  })

  it('counts a startedAt in the future from when it arrived', () => {
    put(owner(), 'p1', held([entry('a', { startedAt: NOW + 5 * DAY })]))
    now = NOW + DAY
    expect(read()).toEqual([])
  })

  it('drops expired ones on sweep, with nobody reading or writing', () => {
    put(owner(), 'p1', held([entry('a')]))
    now = NOW + DAY
    store.sweep()
    now = NOW
    expect(read()).toEqual([])
  })

  it('drops expired ones on a write, before the limits count them', () => {
    put(owner(), 'p1', held([entry('a')]))
    now = NOW + DAY
    put(owner(), 'p2', held([entry('b', { startedAt: now })]), [], '|h|other')
    now = NOW
    expect(read()).toEqual([])
  })
})

describe('untrusted input', () => {
  const good = () => entry('a', { stage: { stage: 'queued', at: 1 }, lost: { from: 1, at: 2, sawQueued: true } })
  const withEntry = (over: Record<string, unknown>) => ({ held: held([{ ...good(), ...over } as never]) })
  const long = (n: number) => 'x'.repeat(n)
  /** `[<hole>, value]` */
  const holey = <T,>(value: T) => Object.assign(new Array<T>(2), { 1: value })
  const BAD: [string, string, { page?: unknown; conversation?: unknown; held?: unknown; adopted?: unknown }][] = [
    ['an empty page', 'page', { page: '' }],
    ['a long page', 'page', { page: long(65) }],
    ['a page that is no string', 'page', { page: 1 }],
    ['an empty conversation', 'conversation', { conversation: '' }],
    ['a long conversation', 'conversation', { conversation: long(513) }],
    ['no held object', 'held', { held: null }],
    ['entries that are no array', 'entries', { held: { entries: 'x', owned: [], spent: [] } }],
    ['an entry that is no object', 'entry', { held: held([null as never]) }],
    ['an empty id', 'id', withEntry({ id: '' })],
    ['a long id', 'id', withEntry({ id: long(257) })],
    ['no ids', 'ids', withEntry({ ids: [] })],
    ['33 ids', 'ids', withEntry({ ids: Array(33).fill('a') })],
    ['a bad one among ids', 'ids', withEntry({ ids: ['a', 1] })],
    ['a long text', 'text', withEntry({ text: long(1_000_001) })],
    ['a long claimText', 'claimText', withEntry({ claimText: long(1_000_001) })],
    ['an unknown state', 'state', withEntry({ state: 'undo' })],
    ['a missing time', 'createdAt', withEntry({ createdAt: undefined })],
    ['an infinite time', 'startedAt', withEntry({ startedAt: Infinity })],
    ['a NaN time', 'undoUntil', withEntry({ undoUntil: NaN })],
    ['a time that is a string', 'settledAt', withEntry({ settledAt: '1' })],
    ['a bad handedAt', 'handedAt', withEntry({ handedAt: null })],
    ['a bad claimAt', 'claimAt', withEntry({ claimAt: '1' })],
    ['an unknown mode', 'mode', withEntry({ mode: 'paste' })],
    ['a matched that is no boolean', 'matched', withEntry({ matched: 1 })],
    ['a stage that is no object', 'stage', withEntry({ stage: 'queued' })],
    ['an empty stage name', 'stage.stage', withEntry({ stage: { stage: '', at: 1 } })],
    ['a stage without a time', 'stage.at', withEntry({ stage: { stage: 'read' } })],
    ['a long reason', 'stage.reason', withEntry({ stage: { stage: 'read', at: 1, reason: long(257) } })],
    ['a bad stage mode', 'stage.mode', withEntry({ stage: { stage: 'read', at: 1, mode: 'x' } })],
    ['a bad entered_at', 'stage.entered_at', withEntry({ stage: { stage: 'read', at: 1, entered_at: 'x' } })],
    ['a bad queue_at', 'stage.queue_at', withEntry({ stage: { stage: 'read', at: 1, queue_at: 'x' } })],
    ['a long item_id', 'stage.item_id', withEntry({ stage: { stage: 'read', at: 1, item_id: long(257) } })],
    ['a lost that is no object', 'lost', withEntry({ lost: true })],
    ['a bad lost.from', 'lost.from', withEntry({ lost: { at: 1, sawQueued: true } })],
    ['a bad lost.at', 'lost.at', withEntry({ lost: { from: 1, sawQueued: true } })],
    ['a bad lost.sawQueued', 'lost.sawQueued', withEntry({ lost: { from: 1, at: 1 } })],
    ['owned that is no array', 'owned', { held: { entries: [], owned: {}, spent: [] } }],
    ['an empty owned id', 'owned', { held: held([], ['']) }],
    ['spent that is no array', 'spent', { held: { entries: [], owned: [] } }],
    ['a spent row that is no object', 'spent', { held: held([], [], [null as never]) }],
    ['a long spent text', 'spent.text', { held: held([], [], [{ text: long(1_000_001), at: 1 }]) }],
    ['a bad spent time', 'spent.at', { held: held([], [], [{ text: 'x', at: NaN }]) }],
    ['adopted that is no array', 'adopted', { adopted: 'p0' }],
    ['101 adopted', 'adopted', { adopted: Array(101).fill('p0') }],
    ['a bad adopted page', 'adopted', { adopted: [long(65)] }],
    ['a field that throws', 'unreadable', { held: held([Object.defineProperty(good(), 'text', { get: () => { throw new Error('synthetic secret') } })]) }],
    ['a hole in entries', 'entry', { held: { entries: holey(good()), owned: [], spent: [] } }],
    ['a hole in ids', 'ids', withEntry({ ids: holey('a') })],
    ['a hole in owned', 'owned', { held: held([], holey('a')) }],
    ['a hole in spent', 'spent', { held: held([], [], holey({ text: 'x', at: 1 })) }],
    ['a hole in adopted', 'adopted', { adopted: holey('p0') }],
  ]

  it.each(BAD)('refuses a whole write with %s, and keeps what was there', (_what, code, bad) => {
    const a = owner()
    put(a, 'p1', held([entry('kept')]))
    const args = { page: 'p1', conversation: '|h|s', held: held([entry('new')]), adopted: [], ...bad }
    expect(store.put(a, args.page, args.conversation, args.held, args.adopted)).toBe(false)
    expect(ids()).toEqual(['kept'])
    expect(warn.mock.calls).toEqual([['[unresolved-sends] rejected', code]])
  })

  it('refuses a page id another live webContents is using, and leaves its part alone', () => {
    const a = owner()
    put(a, 'p1', held([entry('a')]))
    expect(put(owner(), 'p1', held([]))).toBe(false)
    expect(put(owner(), 'p1', held([]), [], '|h|other')).toBe(false)
    expect(read()).toMatchObject([{ page: 'p1', gone: false, held: { entries: [{ id: 'a' }] } }])
    expect(warn.mock.calls[0]).toEqual(['[unresolved-sends] rejected', 'page'])
    a.dead = true
    expect(put(owner(), 'p1', held([]))).toBe(true)
  })

  it('does not take a refused write as the webContents moving to another page id', () => {
    const a = owner()
    put(a, 'p1', held([entry('a')]))
    expect(put(a, 'p2', null as never)).toBe(false)
    expect(put(a, 'p3', held([]), 'x' as never)).toBe(false)
    expect(read().map((p) => p.gone)).toEqual([false])
  })

  it('does not delete an adopted part on a refused write', () => {
    const dead = owner()
    put(dead, 'p1', held([entry('a')]))
    dead.dead = true
    put(owner(), 'p2', null as never, ['p1'])
    expect(ids()).toEqual(['a'])
  })

  it('accepts every limit exactly', () => {
    const e = entry(long(256), { ids: Array(32).fill(long(256)), text: long(1_000_000) })
    expect(store.put(owner(), long(64), long(512), held([e]), Array(100).fill(long(64)))).toBe(true)
  })

  it('drops fields it does not know', () => {
    put(owner(), 'p1', { entries: [{ ...good(), draft: 'x', reset: undefined, stage: { stage: 'read', at: 1, extra: 1 } } as never], owned: [], spent: [{ text: 'x', at: 1, extra: 1 } as never], extra: 1 } as never)
    expect(read()[0].held).toStrictEqual(held([{ ...good(), stage: { stage: 'read', at: 1 } }], [], [{ text: 'x', at: 1 }]))
  })

  it('answers null to a read with bad arguments, without throwing', () => {
    expect(store.take(owner(), '', '|h|s')).toBeNull()
    expect(store.take(owner(), 'p1', {})).toBeNull()
    expect(store.take(null as never, 'p1', '|h|s')).toBeNull()
  })
})
