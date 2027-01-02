// A reload or a reopened window forgets the page's queues; the main process's memory keeps what was sent with no outcome known (#4554):
// reading it back and judging with it. Writing it is send-queue.store.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { UNDO_MS, clearAllSendQueues } from './send-queue'
import { byId, deferred, fakeMain, held, heldEntry, openPage, st, user } from './send-queue-main-memory.fixture'

let main: ReturnType<typeof fakeMain>
const flush = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); main = fakeMain(); main.install() })
afterEach(() => { clearAllSendQueues(); main.uninstall(); vi.useRealTimers() })

type Page = ReturnType<typeof openPage>
const DAY = 24 * 60 * 60 * 1000

/** B: sent after A, its answer unknown, then gone from a whole ledger (entered at `enteredAt`). */
async function lostB(p: Page, enteredAt = 1_010_000): Promise<string> {
  const b = p.q.enqueue('hi')
  await vi.advanceTimersByTimeAsync(UNDO_MS)
  p.calls[p.calls.length - 1].resolve({ kind: 'unknown' })
  await flush()
  p.see(byId(st(b, 'entered', { entered_at: enteredAt })))
  p.see({})
  return b
}
function itemArrives(p: Page, ...items: ReturnType<typeof user>[]): void {
  p.q.reconcile(items)
  p.see({}, { items })
}
const ids = (p: Page) => p.q.entries().map((e) => e.id)
const seed = (h: HeldSends, from = 'old') => main.putNow(from, '|h|s', h, [])
const late = () => user('u1', 'hi', 1_012_000) // A's item, without an id

/** The three steps: A is forgotten with the page, B is sent and lost, A's item arrives. Returns B's id and the page. */
async function threeSteps() {
  const first = openPage()
  const a = first.q.enqueue('hi')
  await vi.advanceTimersByTimeAsync(UNDO_MS)
  first.calls[0].resolve({ kind: 'handed', mode: 'fill' })
  await flush()
  first.see(byId(st(a, 'queued', { entered_at: 1_001_000 })))
  await flush()
  clearAllSendQueues() // the page is gone

  const next = openPage()
  next.see({})
  await flush()
  const b = await lostB(next)
  itemArrives(next, late())
  await flush()
  return { next, b }
}

it('an item of the forgotten message does not settle the same text sent after a reload', async () => {
  const { next, b } = await threeSteps()
  expect(ids(next)).toEqual([b])
})

it('an App without the methods does what it does today', async () => {
  main.uninstall()
  const { next } = await threeSteps()
  expect(ids(next)).toEqual([])
  expect(main.take).not.toHaveBeenCalled()
  expect(main.put).not.toHaveBeenCalled()
})

describe('while the read has not come back', () => {
  it('an item without an id settles no lost message; once read, the forgotten one competes for it', async () => {
    seed(held([heldEntry('a')]))
    const reply = deferred<HeldPart[] | null>()
    main.take.mockImplementationOnce(() => reply.promise)
    const p = openPage({ pinned: false })
    const b = await lostB(p)
    itemArrives(p, late())
    expect(ids(p)).toEqual([b])
    reply.resolve(main.takeNow('new', '|h|s'))
    await flush()
    expect(ids(p)).toEqual([b])
    expect(p.q.entries()[0].stage?.reason).toBe('ledger_lost')
  })

  it('what was held back is judged as soon as the read is over', async () => {
    const reply = deferred<HeldPart[] | null>()
    main.take.mockImplementationOnce(() => reply.promise)
    const p = openPage({ pinned: false })
    const b = await lostB(p)
    itemArrives(p, late())
    expect(ids(p)).toEqual([b])
    reply.resolve([])
    await flush()
    expect(ids(p)).toEqual([])
  })

  it('a row seen in one frame is noted: the message is not called not delivered', async () => {
    const reply = deferred<HeldPart[] | null>()
    main.take.mockImplementationOnce(() => reply.promise)
    const p = openPage({ pinned: false })
    await lostB(p)
    p.see({}, { rawRows: [{ text: 'hi', at: 1_011_000, source: 'user' }] })
    p.see({})
    reply.resolve([])
    await vi.advanceTimersByTimeAsync(61_000)
    expect(p.q.entries()[0].stage?.reason).toBe('ledger_lost')
  })

  it('after 2 s it judges and sends as today; the reply that comes later is merged and written', async () => {
    seed(held([heldEntry('a')]))
    const reply = deferred<HeldPart[] | null>()
    main.take.mockImplementationOnce(() => reply.promise)
    const p = openPage()
    const b = p.q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(1999)
    expect(p.calls).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(p.calls).toHaveLength(1)
    expect(main.held().map((e) => e.id).sort()).toEqual(['a', b].sort())
    expect(main.put.mock.calls[0][3]).toEqual([])
    reply.resolve([{ page: 'old', gone: true, held: held([heldEntry('a')]) }])
    await flush()
    expect(main.put.mock.calls.at(-1)![2].entries.map((e) => e.id).sort()).toEqual(['a', b].sort())
    expect(main.put.mock.calls.at(-1)![3]).toEqual(['old'])
  })

  it('a reload after the 2 s and before the reply leaves the forgotten one for the next page', async () => {
    seed(held([heldEntry('a')]))
    main.take.mockImplementationOnce(() => new Promise(() => {}))
    openPage().q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(2000)
    clearAllSendQueues()
    const next = openPage()
    next.see({})
    await flush()
    const b = await lostB(next)
    itemArrives(next, late())
    await flush()
    expect(ids(next)).toEqual([b])
  })

  it.each([
    ['fails', () => Promise.reject(new Error('x'))],
    ['answers null', () => Promise.resolve(null)],
  ])('a read that %s is as today', async (_n, answer) => {
    main.take.mockImplementationOnce(answer)
    const p = openPage()
    const b = p.q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    expect(p.calls).toHaveLength(1)
    expect(main.held().map((e) => e.id)).toEqual([b])
  })
})

describe('what is read back', () => {
  /** A page that has read the seeded parts, with B lost in it and A's item in. */
  async function judged() {
    const p = openPage()
    p.see({})
    await flush()
    const b = await lostB(p)
    itemArrives(p, late())
    await flush()
    return { p, b }
  }

  it('one read as `sending` is `maybe`: the page that sent it may be gone', async () => {
    seed(held([heldEntry('a', { state: 'sending' })]))
    openPage()
    await flush()
    expect(main.held().map((e) => [e.id, e.state])).toEqual([['a', 'maybe']])
  })

  it('an id this page holds already is not added again', async () => {
    const reply = deferred<HeldPart[] | null>()
    main.take.mockImplementationOnce(() => reply.promise)
    const p = openPage({ pinned: false })
    const b = p.q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    reply.resolve([{ page: 'old', gone: true, held: held([heldEntry(b, { state: 'sending' })]) }])
    await flush()
    expect(main.put.mock.calls.at(-1)![2].entries.map((e) => e.id)).toEqual([b])
  })

  it('a conversation is read once per page, whatever its panes', async () => {
    openPage()
    openPage({ key: 'p2|h|s' })
    await flush()
    expect(main.take).toHaveBeenCalledTimes(1)
  })

  it('a part of a window still open competes and is not written back', async () => {
    seed(held([heldEntry('a')]), 'win')
    main.live.add('win')
    const { p, b } = await judged()
    expect(ids(p)).toEqual([b])
    expect(main.put.mock.calls.flatMap((c) => c[2].entries.map((e) => e.id))).not.toContain('a')
  })

  it('a part of a window still open is settled by the same evidence: one read stops competing, and is not written', async () => {
    seed(held([heldEntry('a')]), 'win')
    main.live.add('win')
    const p = openPage()
    p.see({})
    await flush()
    await lostB(p)
    const stages = byId(st('a', 'read', { item_id: 'ua' }))
    p.q.reconcile([late()])
    p.see(stages, { items: [late()] })
    await flush()
    expect(ids(p)).toEqual([])
    expect(main.put.mock.calls.flatMap((c) => c[2].entries.map((e) => e.id))).not.toContain('a')
  })

  it('a `failed` does not settle the copy of a window still open: that window tries again under an id the copy lacks', async () => {
    seed(held([heldEntry('a')]), 'win')
    main.live.add('win')
    const p = openPage()
    p.see({})
    await flush()
    const b = await lostB(p)
    p.q.reconcile([late()])
    p.see(byId(st('a', 'failed', { reason: 'busy' })), { items: [late()] })
    await flush()
    expect(ids(p)).toEqual([b])
  })

  it('`adopted` names only the gone parts of this read, until a write that says so', async () => {
    seed(held([heldEntry('a')]))
    seed(held([heldEntry('w')]), 'win')
    main.live.add('win')
    await judged()
    const named = main.put.mock.calls.map((c) => c[3])
    expect(named[0]).toEqual(['old'])
    expect(named.flat()).toEqual(['old'])
  })

  it('`adopted` is kept while the write that names it is refused', async () => {
    seed(held([heldEntry('a')]))
    main.put.mockImplementationOnce(async () => false)
    await judged()
    expect(main.put.mock.calls.slice(0, 2).map((c) => c[3])).toEqual([['old'], ['old']])
  })

  it('after 24 h of one page the forgotten one neither competes nor is written back', async () => {
    seed(held([heldEntry('a')]))
    const p = openPage()
    await flush()
    vi.setSystemTime(1_001_000 + DAY)
    await lostB(p, Date.now())
    itemArrives(p, user('u1', 'hi', Date.now() + 2000))
    await flush()
    expect(ids(p)).toEqual([])
    expect(main.put.mock.calls.at(-1)![2].entries.map((e) => e.id)).not.toContain('a')
  })

  it('the items that already have an owner come back: without them the forgotten one takes another\'s and B takes its', async () => {
    seed(held([heldEntry('a')], ['ux']))
    const p = openPage()
    p.see({})
    await flush()
    const b = await lostB(p)
    itemArrives(p, user('ux', 'hi', 1_005_000), late())
    await flush()
    expect(ids(p)).toEqual([b])
  })

  it('the covered rows come back: a settled message\'s row is not B\'s', async () => {
    seed(held([heldEntry('a', { text: 'other' })], [], [{ text: 'hi', at: 1_011_000 }]))
    const p = openPage()
    p.see({})
    await flush()
    await lostB(p)
    const rows = [{ text: 'hi', at: 1_011_000, source: 'user' }]
    p.see({}, { shownRows: rows, rawRows: rows })
    expect(p.q.entries()[0].stage?.stage).toBe('unknown')
  })
})
