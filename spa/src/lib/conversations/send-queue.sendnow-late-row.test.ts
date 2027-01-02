// spa/src/lib/conversations/send-queue.sendnow-late-row.test.ts — #4701: 「強制送出」 pressed while the App took a terminal row for its own message. When the
// guess is given up the press must not end in silence: the row was on the queue when it was pressed, so the press is the row's.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SendQueue, UNDO_MS, clearAllSendQueues } from './send-queue'
import type { SendNowOutcome, SendOutcome, SendPort } from './send'
import type { Stage, UserItem } from './types'

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
afterEach(() => { vi.useRealTimers(); clearAllSendQueues() })

const ENTER = 1_001_500
const LATE = ENTER + 10_001
const WAY_MS = 60_000
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const live = () => ({ items: [], stages: {}, shownRows: [], rawRows: [], queueCut: false, coveredFrom: Infinity, live: true, linked: true })
const row = (at: number) => [{ text: 'hi', at }]

/** A message handed out, its Enter time not known, that took the row at `at` for its own. */
async function rig(at = LATE) {
  const port: SendPort = {
    submit: () => Promise.resolve<SendOutcome>({ kind: 'handed', mode: 'fill' }),
    interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
  }
  const q = new SendQueue(port)
  q.setStagesMode(true)
  q.setEvidence(live())
  const answers: Array<(o: SendNowOutcome) => void> = []
  const run = vi.fn(() => new Promise<SendNowOutcome>((resolve) => { answers.push(resolve) }))
  const id = q.enqueue('hi')
  await wait(UNDO_MS)
  const stage = (s: string, over: Partial<Stage> = {}) => q.setStages({ [id]: { client_msg_id: id, stage: s, at: ENTER, ...over } })
  const show = async (rows: Array<{ text: string; at: number }>) => { q.setHeaderQueue(rows); await wait(0) }
  const press = async () => { q.sendNow(run); await wait(0) }
  const answer = async (o: SendNowOutcome) => { answers[answers.length - 1](o); await wait(0) }
  stage('entered')
  await show(row(at))
  expect(q.entries()[0]).toMatchObject({ matched: true, claimAt: at })
  return { q, run, stage, show, press, answer }
}

describe('send now on a row the App took for its own message', () => {
  it('goes out for the row once the Enter time rules the guess out and the message is not waited for any more', async () => {
    const r = await rig()
    await r.press()
    expect(r.run).not.toHaveBeenCalled()
    r.stage('entered', { entered_at: ENTER })
    await r.show(row(LATE))
    expect(r.q.entries()[0].matched).toBe(false)
    await wait(WAY_MS)
    expect(r.run).toHaveBeenCalledTimes(1)
    await r.answer({ kind: 'sent_now' })
    expect(r.q.takeSendNowNotice()).toEqual({ kind: 'sent_now' })
    await wait(2 * WAY_MS)
    expect(r.run).toHaveBeenCalledTimes(1)
  })

  it('also when the stage is judged before the queue line is read again', async () => {
    const r = await rig()
    await r.press()
    r.stage('entered', { entered_at: ENTER })
    r.q.setEvidence(live())
    await wait(0)
    await r.show(row(LATE))
    await wait(WAY_MS)
    expect(r.run).toHaveBeenCalledTimes(1)
  })

  it('at once when the message turns out to be read and the row is another\'s', async () => {
    const r = await rig()
    await r.press()
    r.stage('read', { entered_at: ENTER, item_id: 'u1' })
    r.q.reconcile([{ type: 'user', id: 'u1', at: ENTER, index: 0, text: 'hi', source: 'user' }]) // it leaves the queue before the line is read again
    await r.show(row(LATE))
    expect(r.q.entries()).toEqual([])
    expect(r.run).toHaveBeenCalledTimes(1)
  })

  it('goes out for the row when the Enter time never comes', async () => {
    const r = await rig()
    await r.press()
    await wait(WAY_MS)
    expect(r.run).toHaveBeenCalledTimes(1)
  })

  it('is one request when the daemon names another row for the message', async () => {
    const r = await rig()
    await r.press()
    r.stage('queued', { queue_at: ENTER + 1 })
    await r.show([...row(ENTER + 1), ...row(LATE)])
    expect(r.run).toHaveBeenCalledTimes(1)
    await r.answer({ kind: 'sent_now' })
    await r.show(row(LATE)) // the queue line leaves it a moment longer
    await wait(2 * WAY_MS)
    expect(r.run).toHaveBeenCalledTimes(1)
  })

  it('is one request when the guess is given up while it is out: it had the row too', async () => {
    const r = await rig()
    await r.press()
    r.stage('queued')
    await r.show(row(LATE))
    expect(r.run).toHaveBeenCalledTimes(1)
    r.stage('queued', { entered_at: ENTER })
    await r.show(row(LATE))
    await r.answer({ kind: 'sent_now' })
    await r.show([...row(LATE), { text: 'other', at: LATE + 1 }]) // the queue line leaves it a moment longer
    await wait(2 * WAY_MS)
    expect(r.run).toHaveBeenCalledTimes(1)
  })

  it('the busy retry goes out for the row when the message was read meanwhile', async () => {
    const r = await rig()
    await r.press()
    r.stage('queued')
    await r.show(row(LATE))
    await r.answer({ kind: 'refused', reason: 'busy' })
    r.stage('read', { entered_at: ENTER })
    await r.show(row(LATE))
    await wait(1000)
    expect(r.run).toHaveBeenCalledTimes(2)
  })

  // two messages of one text, each taking the row in turn; the order of the stage and the queue line is the two ways the driver can report them
  it.each([['the queue line in the same turn', false], ['a judge in between', true]])('goes out for a row two messages took one after the other (%s)', async (_name, between) => {
    const r = await rig()
    const b = r.q.enqueue('hi')
    await wait(UNDO_MS)
    const [a] = r.q.entries().map((e) => e.id)
    const st = (id: string, entered_at?: number): Stage => ({ client_msg_id: id, stage: 'entered', at: ENTER, entered_at })
    await r.press()
    const late = async (stages: Record<string, Stage>) => {
      r.q.setStages(stages)
      if (between) { r.q.setEvidence(live()); await wait(0) }
      await r.show(row(LATE))
    }
    await late({ [a]: st(a, ENTER), [b]: st(b) })
    expect(r.q.entries().map((e) => !!e.matched)).toEqual([false, true])
    await late({ [a]: st(a, ENTER), [b]: st(b, ENTER) })
    expect(r.q.entries().map((e) => !!e.matched)).toEqual([false, false])
    await wait(2 * WAY_MS)
    expect(r.run).toHaveBeenCalledTimes(1)
  })

  it('goes out for the row when the Enter time came unwatched and the ledger lost the message, found read on return', async () => {
    const r = await rig()
    await r.press()
    r.q.setEvidence(null)
    r.stage('entered', { entered_at: ENTER })
    r.q.setStages({})
    const item: UserItem = { type: 'user', id: 'u1', at: ENTER + 1, index: 0, text: 'hi', source: 'user' }
    r.q.setEvidence({ ...live(), items: [item] })
    await r.show(row(LATE))
    expect(r.q.entries()).toEqual([])
    expect(r.run).toHaveBeenCalledTimes(1)
  })

  it.each([['after', false], ['before', true]])('keeps the busy retries used when the row takes over (the message is read %s the answer)', async (_name, readFirst) => {
    const r = await rig()
    await r.press()
    r.stage('queued')
    await r.show(row(LATE))
    const busy = () => r.answer({ kind: 'refused', reason: 'busy' })
    if (!readFirst) await busy()
    r.stage('read', { entered_at: ENTER })
    await r.show(row(LATE))
    if (readFirst) await busy()
    for (const ms of [1000, 2000, 4000]) { await wait(ms); await busy() }
    expect(r.run).toHaveBeenCalledTimes(4)
    expect(r.q.takeSendNowNotice()).toEqual({ kind: 'refused', reason: 'busy' })
    await wait(WAY_MS)
    expect(r.run).toHaveBeenCalledTimes(4)
  })

  it('a message marked by a new press while the last request is out has the whole budget', async () => {
    const r = await rig(ENTER + 300)
    const busy = () => r.answer({ kind: 'refused', reason: 'busy' })
    const queued = { entered_at: ENTER, queue_at: ENTER + 300 }
    r.stage('queued', queued)
    await r.press()
    await busy()
    await wait(1000)
    await busy()
    await wait(2000)
    expect(r.run).toHaveBeenCalledTimes(3)
    r.q.setStages({}) // the ledger lost it: the mark goes
    await r.show([])
    expect(r.q.entries()[0].rush).toBeUndefined()
    r.stage('queued', queued)
    await r.show(row(ENTER + 300))
    await r.press()
    await busy() // the first press's last retry, which the second one's message now waits for
    for (const ms of [4000, 1000, 2000, 4000]) { await wait(ms); await busy() }
    expect(r.run).toHaveBeenCalledTimes(7)
    expect(r.q.takeSendNowNotice()).toEqual({ kind: 'refused', reason: 'busy' })
  })

  it('tells the screen when the row takes the mark, the message still on its way', async () => {
    const r = await rig()
    await r.press()
    r.stage('entered', { entered_at: ENTER })
    r.q.setHeaderQueue(row(LATE))
    const on = vi.fn()
    r.q.subscribe(on)
    await wait(0)
    expect(on).toHaveBeenCalled()
    expect(r.q.previewHeaderQueue(row(LATE)).rushed).toEqual(row(LATE))
  })

  it('is not run for a row that was the message\'s own and is listed a moment after it was read', async () => {
    const r = await rig(ENTER + 300)
    await r.press()
    r.stage('read', { entered_at: ENTER })
    await r.show(row(ENTER + 300))
    await wait(2 * WAY_MS)
    expect(r.run).not.toHaveBeenCalled()
  })

  it('is not run for a row that came after the press', async () => {
    const r = await rig(ENTER + 300)
    await r.show([])
    await r.press()
    await r.show(row(LATE))
    r.stage('entered', { entered_at: ENTER })
    await r.show(row(LATE))
    await wait(2 * WAY_MS)
    expect(r.run).not.toHaveBeenCalled()
  })

  it('is not run when the row has left the queue line', async () => {
    const r = await rig()
    await r.press()
    r.stage('entered', { entered_at: ENTER })
    await r.show([])
    await wait(2 * WAY_MS)
    expect(r.run).not.toHaveBeenCalled()
  })
})
