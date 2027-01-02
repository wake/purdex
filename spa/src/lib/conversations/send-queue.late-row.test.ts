// spa/src/lib/conversations/send-queue.late-row.test.ts — #4628, the App's own guess: a queue row stamped long after a message's Enter is not that
// message's (a dialog may have swallowed the Enter), the same limit the daemon applies before it names `queue_at`.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SendQueue, UNDO_MS, clearAllSendQueues } from './send-queue'
import type { SendOutcome, SendPort } from './send'
import type { Stage } from './types'

const calls: Array<(o: SendOutcome) => void> = []
const port: SendPort = {
  submit: () => new Promise<SendOutcome>((resolve) => { calls.push(resolve) }),
  interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
}
const ENTER = 990_000 // the host's clock: 10 s and more behind the App's
const LIMIT = 10_000
const st = (client_msg_id: string, stage: string, over: Partial<Stage> = {}): Stage => ({ client_msg_id, stage, at: 1_003_000, entered_at: ENTER, ...over })
const row = (at: number) => [{ text: 'hi', at }]
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); calls.length = 0 })
afterEach(() => { vi.useRealTimers(); clearAllSendQueues() })

const answer = async () => { calls[calls.length - 1]({ kind: 'handed', mode: 'fill' }); await wait(0) }
async function handed(q: SendQueue) {
  const id = q.enqueue('hi')
  await wait(UNDO_MS)
  await answer()
  return id
}
function queue() {
  const q = new SendQueue(port)
  q.setStagesMode(true)
  return q
}

describe('a row long after the Enter', () => {
  it.each([
    ['at the limit', LIMIT, true],
    ['a millisecond past it', LIMIT + 1, false],
  ])('is guessed %s only up to the limit', async (_, after, matched) => {
    const q = queue()
    const id = await handed(q)
    q.setStages({ [id]: st(id, 'entered') })
    q.setHeaderQueue(row(ENTER + after))
    expect(!!q.entries()[0].matched).toBe(matched)
  })

  it('is let go when the Enter time is learnt after the guess', async () => {
    const q = queue()
    const id = await handed(q)
    q.setHeaderQueue(row(ENTER + LIMIT + 1))
    expect(q.entries()[0].matched).toBe(true)
    q.setStages({ [id]: st(id, 'entered') })
    q.setHeaderQueue(row(ENTER + LIMIT + 1))
    expect(q.entries()[0]).toMatchObject({ matched: false, claimAt: undefined, claimText: undefined })
    expect(q.coveredRows()).toEqual([])
  })

  it('is left for the later message of the same text, whose row comes before its queued stage', async () => {
    const q = queue()
    const a = await handed(q)
    q.setStages({ [a]: st(a, 'entered') })
    q.enqueue('hi')
    await wait(UNDO_MS) // b is still going out when its row shows
    q.setHeaderQueue(row(ENTER + 20_000))
    expect(!!q.entries()[0].matched).toBe(false)
    await answer()
    q.setHeaderQueue(row(ENTER + 20_000))
    expect(q.entries().map((e) => !!e.matched)).toEqual([false, true])
  })

  it('stays claimed when the daemon names it', async () => {
    const q = queue()
    const id = await handed(q)
    q.setStages({ [id]: st(id, 'queued', { queue_at: ENTER + 60_000 }) })
    q.setHeaderQueue(row(ENTER + 60_000))
    const on = vi.fn()
    q.subscribe(on)
    q.setHeaderQueue(row(ENTER + 60_000))
    expect(on).not.toHaveBeenCalled() // not let go and taken again
    expect(q.entries()[0]).toMatchObject({ matched: true, claimAt: ENTER + 60_000 })
  })

  it('is guessed as before for a stage with no Enter time', async () => {
    const q = queue()
    const id = await handed(q)
    q.setStages({ [id]: st(id, 'entered', { entered_at: undefined }) })
    q.setHeaderQueue(row(ENTER + 60_000))
    expect(q.entries()[0].matched).toBe(true)
  })
})
