// spa/src/lib/conversations/send-queue.read.test.ts — deck-send-lingering P1b (B4): a `read` message is settled as soon as the item the daemon names for it
// is there, and that item stays its own after it left.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { READ_GRACE_MS, SendQueue, UNDO_MS, clearAllSendQueues } from './send-queue'
import type { SendOutcome, SendPort } from './send'
import type { Stage, UserItem } from './types'

interface Call { text: string; id: string; resolve: (o: SendOutcome) => void }

function fakePort() {
  const calls: Call[] = []
  const port: SendPort = {
    submit: (text, id) => new Promise<SendOutcome>((resolve) => { calls.push({ text, id, resolve }) }),
    interrupt: vi.fn(() => Promise.resolve<SendOutcome>({ kind: 'accepted' })),
  }
  return { calls, port }
}
const flush = () => vi.advanceTimersByTimeAsync(0)
const read = (id: string, item_id?: string): Stage => ({ client_msg_id: id, stage: 'read', at: 1_003_000, ...(item_id ? { item_id } : {}) })
const byId = (...list: Stage[]): Record<string, Stage> => Object.fromEntries(list.map((s) => [s.client_msg_id, s]))
const user = (id: string, extra: Partial<UserItem> = {}): UserItem => ({ id, type: 'user', text: 'hi', at: 1_002_000, index: 0, source: 'user', ...extra })

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
afterEach(() => { vi.useRealTimers(); clearAllSendQueues() })

async function handedOne(q: SendQueue, calls: Call[]): Promise<string> {
  const id = q.enqueue('hi')
  await vi.advanceTimersByTimeAsync(UNDO_MS)
  calls[calls.length - 1].resolve({ kind: 'handed', mode: 'fill' })
  await flush()
  return id
}
const ids = (q: SendQueue) => q.entries().map((e) => e.id)

describe('read settles by the item the daemon names', () => {
  it('a sent entry goes at once, even by an item of a source the port does not echo from', async () => {
    const { calls, port } = fakePort()
    const q = new SendQueue(port)
    const id = await handedOne(q, calls)
    q.setStagesMode(true)
    q.setStages(byId(read(id, 'u1')))
    q.reconcile([user('u1', { source: 'queued' })])
    expect(q.entries()).toEqual([])
  })

  it('a maybe entry goes at once', async () => {
    const { calls, port } = fakePort()
    const q = new SendQueue(port)
    const id = q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    calls[0].resolve({ kind: 'unknown', reason: 'x' } as SendOutcome)
    await flush()
    q.setStages(byId(read(id, 'u1')))
    q.reconcile([user('u1')])
    expect(q.entries()).toEqual([])
  })

  it('a sending entry goes at once, the next one is sent, and the late answer changes nothing', async () => {
    const { calls, port } = fakePort()
    const q = new SendQueue(port)
    const id = q.enqueue('hi')
    const next = q.enqueue('next')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    q.setStages(byId(read(id, 'u1')))
    q.reconcile([user('u1')])
    expect(ids(q)).toEqual([next])
    expect(calls.map((c) => c.text)).toEqual(['hi', 'next'])
    calls[0].resolve({ kind: 'refused', reason: 'busy', status: 429 })
    await vi.advanceTimersByTimeAsync(5000)
    expect(ids(q)).toEqual([next])
    expect(calls).toHaveLength(2)
  })

  it('a superseded entry is left alone', async () => {
    const { calls, port } = fakePort()
    const q = new SendQueue(port)
    const id = q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    calls[0].resolve({ kind: 'refused', reason: 'x', status: 400 })
    await flush()
    q.setStages(byId(read(id, 'u1')))
    q.resend(id)
    q.reconcile([user('u1')])
    expect(q.entries().find((e) => e.id === id)?.state).toBe('superseded')
  })

  it('client_msg_id pairing comes first: the named item that carries another entry\'s id is that entry\'s', async () => {
    const { calls, port } = fakePort()
    const q = new SendQueue(port)
    const a = await handedOne(q, calls)
    const b = await handedOne(q, calls)
    q.setStages(byId(read(a, 'u1')))
    q.reconcile([user('u1', { client_msg_id: b })])
    expect(ids(q)).toEqual([a])
  })

  it('a named item carrying an id that is nobody\'s here is not taken', async () => {
    const { calls, port } = fakePort()
    const q = new SendQueue(port)
    const id = await handedOne(q, calls)
    q.setStages(byId(read(id, 'u1')))
    q.reconcile([user('u1', { client_msg_id: 'another-device' })])
    expect(ids(q)).toEqual([id])
  })

  it('an item already claimed by another message is not given twice: the second waits the 5 s', async () => {
    const { calls, port } = fakePort()
    const q = new SendQueue(port)
    const a = await handedOne(q, calls)
    const b = await handedOne(q, calls)
    q.setStages(byId(read(a, 'u1'), read(b, 'u1')))
    q.reconcile([user('u1')])
    expect(ids(q)).toEqual([b])
    await vi.advanceTimersByTimeAsync(READ_GRACE_MS)
    expect(q.entries()).toEqual([])
  })

  it('read without item_id (an older daemon) waits the 5 s', async () => {
    const { calls, port } = fakePort()
    const q = new SendQueue(port)
    const id = await handedOne(q, calls)
    q.setStagesMode(true)
    q.setStages(byId(read(id)))
    q.reconcile([user('u1')])
    await vi.advanceTimersByTimeAsync(READ_GRACE_MS - 1)
    expect(ids(q)).toEqual([id])
    await vi.advanceTimersByTimeAsync(1)
    expect(q.entries()).toEqual([])
  })
})

describe('the item of a read message stays its own after it left without it', () => {
  const leaves: Array<[string, (q: SendQueue, a: string) => unknown]> = [
    ['the 5 s fallback', () => vi.advanceTimersByTimeAsync(READ_GRACE_MS)],
    ['dismiss', (q, a) => q.dismiss(a)],
    ['stages mode off', (q) => { q.setStagesMode(true); q.setStagesMode(false) }],
    ['recalled', (q, a) => q.setStages(byId({ client_msg_id: a, stage: 'recalled', at: 1_004_000 }))],
  ]
  it.each(leaves)('%s: an item loaded later does not settle another message of the same text', async (_name, leave) => {
    const { calls, port } = fakePort()
    const q = new SendQueue(port)
    const a = await handedOne(q, calls)
    q.setStages(byId(read(a, 'u1')))
    await leave(q, a)
    const b = await handedOne(q, calls)
    q.reconcile([user('u1', { at: Date.now() })])
    expect(ids(q)).toEqual([b])
  })
})

describe('the daemon\'s two pairings may disagree', () => {
  it('an item kept for a message that left still settles the one whose client_msg_id it carries', async () => {
    const { calls, port } = fakePort()
    const q = new SendQueue(port)
    const a = await handedOne(q, calls)
    const b = await handedOne(q, calls)
    q.setStagesMode(true)
    q.setStages(byId(read(a, 'u1')))
    await vi.advanceTimersByTimeAsync(READ_GRACE_MS)
    expect(ids(q)).toEqual([b])
    q.reconcile([user('u1', { client_msg_id: b })])
    expect(q.entries()).toEqual([])
  })
})
