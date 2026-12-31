// spa/src/lib/conversations/send-queue.claim.test.ts — the daemon names the queue row an entry is (`queue_at`): it is claimed by that, not by the two
// machines' clocks, and stays covered until the header lets it go.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { READ_GRACE_MS, SendQueue, UNDO_MS, clearAllSendQueues } from './send-queue'
import { entriesToDismiss, snapshotOf } from './take-back-machine'
import type { SendOutcome, SendPort } from './send'
import type { Stage } from './types'

const calls: Array<(o: SendOutcome) => void> = []
const port: SendPort = {
  submit: () => new Promise<SendOutcome>((resolve) => { calls.push(resolve) }),
  interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
}
const AT = 990_000 // the host's clock is 10 s behind the App's: the time rule alone never takes this row
const st = (client_msg_id: string, stage: string, over: Partial<Stage> = {}): Stage => ({ client_msg_id, stage, at: 1_003_000, queue_at: AT, ...over })
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); calls.length = 0 })
afterEach(() => { vi.useRealTimers(); clearAllSendQueues() })

async function sending(q: SendQueue, text = 'hi') {
  const id = q.enqueue(text)
  await wait(UNDO_MS)
  return id
}
async function handed(q: SendQueue, text = 'hi') {
  const id = await sending(q, text)
  calls[calls.length - 1]({ kind: 'handed', mode: 'fill' })
  await wait(0)
  return id
}
const row = (text: string, at = AT) => ({ text, at })

describe('claimed by queue_at', () => {
  it('a row the clocks would refuse is claimed and covered', async () => {
    const q = new SendQueue(port)
    const id = await handed(q)
    q.setStages({ [id]: st(id, 'queued') })
    q.setHeaderQueue([row('hi')])
    expect(q.entries()[0].matched).toBe(true)
    expect(q.coveredRows()).toEqual([row('hi')])
  })

  it('an entry still being sent claims it too, and the same rows again say nothing', async () => {
    const q = new SendQueue(port)
    const id = await sending(q)
    q.setStages({ [id]: st(id, 'queued') })
    q.setHeaderQueue([row('hi')])
    expect(q.entries()[0]).toMatchObject({ state: 'sending', matched: true })
    expect(q.coveredRows()).toEqual([row('hi')])
    const on = vi.fn()
    q.subscribe(on)
    q.setHeaderQueue([row('hi')])
    expect(on).not.toHaveBeenCalled()
  })

  it.each([
    ['a long message', 'a'.repeat(2500), 'a'.repeat(2000)],
    ['an emoji across the cut (2000 code points, not UTF-16 units)', `${'a'.repeat(1999)}😀tail`, `${'a'.repeat(1999)}😀`],
    ['whitespace at the cut', `${'a'.repeat(1999)} tail`, `${'a'.repeat(1999)} `],
  ])('%s is claimed by the cut row, and stays covered by it after it leaves', async (_, text, shown) => {
    const q = new SendQueue(port)
    const id = await handed(q, text)
    q.setStages({ [id]: st(id, 'queued') })
    q.setHeaderQueue([row(shown)])
    expect(q.coveredRows()).toEqual([row(shown.trimEnd())])
    q.setStages({ [id]: st(id, 'read') })
    await wait(READ_GRACE_MS)
    expect(q.entries()).toHaveLength(0)
    q.setHeaderQueue([row(shown)])
    expect(q.coveredRows()).toEqual([row(shown.trimEnd())])
  })

  it('a take-back dismisses the entry that claimed a cut row', async () => {
    const q = new SendQueue(port)
    const text = 'a'.repeat(2500)
    const id = await handed(q, text)
    q.setStages({ [id]: st(id, 'queued') })
    const rows = [row('a'.repeat(2000))]
    q.setHeaderQueue(rows)
    expect(entriesToDismiss(snapshotOf(rows, q.entries()), q.entries())).toEqual([id])
  })

  it('someone else\'s row at the same time is not covered', async () => {
    const q = new SendQueue(port)
    const id = await handed(q)
    q.setStages({ [id]: st(id, 'queued') })
    q.setHeaderQueue([row('other')])
    expect(q.entries()[0].matched).toBeFalsy()
    expect(q.coveredRows()).toEqual([])
    q.setHeaderQueue([row('other'), row('hi')])
    expect(q.coveredRows()).toEqual([row('hi')])
  })

  it('a named row that is not listed is not traded for another row with the same text', async () => {
    const q = new SendQueue(port)
    const id = await handed(q)
    q.setStages({ [id]: st(id, 'queued') })
    q.setHeaderQueue([row('hi', 1_002_000)])
    expect(q.entries()[0].matched).toBeFalsy()
  })

  it('a claim that stands is not taken by another entry the daemon names that row for', async () => {
    const q = new SendQueue(port)
    const a = await handed(q)
    q.setHeaderQueue([row('hi', 1_002_000)])
    const b = await handed(q)
    q.setStages({ [b]: st(b, 'queued', { queue_at: 1_002_000 }) })
    q.setHeaderQueue([row('hi', 1_002_000)])
    expect(q.entries().map((e) => [e.id, e.matched === true])).toEqual([[a, true], [b, false]])
  })

  it.each([
    ['listed already', [row('hi', 1_002_000), row('hi')]],
    ['listed a step later', [row('hi', 1_002_000)]],
  ])('a time-guessed claim gives way to the row the daemon names (%s)', async (_, first) => {
    const q = new SendQueue(port)
    const id = await handed(q)
    q.setHeaderQueue([row('hi', 1_002_000)]) // someone else's row, taken by the clocks
    q.setStages({ [id]: st(id, 'queued') })
    q.setHeaderQueue(first)
    q.setHeaderQueue([row('hi', 1_002_000), row('hi')])
    expect(q.coveredRows()).toEqual([row('hi')])
    expect(q.entries()[0]).toMatchObject({ matched: true, claimAt: AT, claimText: 'hi' })
    const on = vi.fn()
    q.subscribe(on)
    q.setHeaderQueue([row('hi', 1_002_000), row('hi')])
    expect(on).not.toHaveBeenCalled()
  })

  it('a wrong claim is dropped even while the named row is not listed, and after its own row left', async () => {
    const q = new SendQueue(port)
    const id = await handed(q)
    q.setHeaderQueue([row('hi', 1_002_000)])
    q.setHeaderQueue([]) // not matched any more, claimAt kept
    q.setStages({ [id]: st(id, 'queued') })
    q.setHeaderQueue([])
    expect(q.entries()[0].claimAt).toBeUndefined()
    expect(q.entries()[0].claimText).toBeUndefined()
  })

  it('a claim the daemon contradicts is dropped while that row is still listed', async () => {
    const q = new SendQueue(port)
    const id = await handed(q)
    q.setHeaderQueue([row('hi', 1_002_000)])
    q.setStages({ [id]: st(id, 'queued') })
    q.setHeaderQueue([row('hi', 1_002_000)])
    expect(q.entries()[0]).toMatchObject({ matched: false })
    expect(q.entries()[0].claimAt).toBeUndefined()
    expect(q.coveredRows()).toEqual([])
  })

  it('previewing does not touch the queue', async () => {
    const q = new SendQueue(port)
    const id = await handed(q)
    q.setStages({ [id]: st(id, 'queued') })
    expect(q.previewHeaderQueue([row('hi')]).covered).toEqual([row('hi')])
    expect(q.entries()[0].matched).toBeFalsy()
  })
})

describe('after the entry left', () => {
  it('only ever seen `read`: the listed row stays hidden, and is forgotten once the header drops it', async () => {
    const q = new SendQueue(port)
    const id = await handed(q)
    q.setStages({ [id]: st(id, 'read') })
    await wait(READ_GRACE_MS) // left with no claim
    expect(q.entries()).toHaveLength(0)
    q.setHeaderQueue([row('hi')])
    expect(q.coveredRows()).toEqual([row('hi')])
    q.setHeaderQueue([])
    expect(q.coveredRows()).toEqual([])
  })

  // the row is stamped late enough that the time rule alone would give it to the second message
  it('the row it held is not claimed by a later message with the same text', async () => {
    const q = new SendQueue(port)
    const a = await handed(q)
    q.setStages({ [a]: st(a, 'queued', { queue_at: 1_010_000 }) })
    q.setHeaderQueue([row('hi', 1_010_000)])
    q.setStages({ [a]: st(a, 'read', { queue_at: 1_010_000 }) })
    await wait(READ_GRACE_MS)
    await handed(q)
    q.setHeaderQueue([row('hi', 1_010_000)])
    expect(q.entries()[0].matched).toBeFalsy()
    expect(q.coveredRows()).toEqual([row('hi', 1_010_000)])
  })
})
