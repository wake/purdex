// spa/src/lib/conversations/send-queue.sendnow.test.ts — deck-send-lingering P3: 「強制送出」 is remembered on the send queue and run once, when every
// marked message has reached Claude Code's queue. The real queue, a fake port, a fake clock; `run` stands for the adapter's sendNow.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SendQueue, UNDO_MS, clearAllSendQueues } from './send-queue'
import type { SendNowOutcome, SendOutcome, SendPort } from './send'
import type { Stage } from './types'

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
afterEach(() => { vi.useRealTimers(); clearAllSendQueues() })

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const flush = () => wait(0)
const ROW_AT = 1_002_000

function rig({ stagesHost = true, live = true } = {}) {
  const calls: Array<{ text: string; id: string; resolve: (o: SendOutcome) => void }> = []
  const port: SendPort = {
    submit: (text, id) => new Promise<SendOutcome>((resolve) => { calls.push({ text, id, resolve }) }),
    interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
  }
  const q = new SendQueue(port)
  if (stagesHost) q.setStagesMode(true)
  const asks: Array<(o: SendNowOutcome) => void> = []
  const run = vi.fn(() => new Promise<SendNowOutcome>((resolve) => { asks.push(resolve) }))
  const stages: Record<string, Stage> = {}
  const evidence = (on: boolean, queueCut = false) => q.setEvidence({ items: [], stages: {}, shownRows: [], rawRows: [], queueCut, coveredFrom: Infinity, live: on })
  if (live) evidence(true)
  const stage = (id: string, s: string) => {
    stages[id] = { client_msg_id: id, stage: s, at: 1_003_000 }
    q.setStages({ ...stages })
  }
  /** The daemon took the request in flight. */
  const take = async () => { calls[calls.length - 1].resolve({ kind: 'handed', mode: 'fill' }); await flush() }
  /** A message that went out and was handed over. */
  const handed = async (text: string) => {
    const id = q.enqueue(text)
    await wait(UNDO_MS)
    await take()
    return id
  }
  /** A message that is on Claude Code's queue. */
  const queued = async (text: string) => {
    const id = await handed(text)
    stage(id, 'queued')
    return id
  }
  const press = async () => { q.sendNow(run); await flush() }
  const answer = async (o: SendNowOutcome) => { asks[asks.length - 1](o); await flush() }
  const rush = () => q.entries().map((e) => e.rush)
  return { q, calls, run, stage, evidence, take, handed, queued, press, answer, rush }
}

describe('the five cases of the spec', () => {
  it('everything is on the queue: run at once, and the mark stays after `sent_now` until the message leaves the queue', async () => {
    const r = rig()
    const id = await r.queued('one')
    await r.press()
    expect(r.run).toHaveBeenCalledTimes(1)
    expect(r.rush()).toEqual(['going'])
    await r.answer({ kind: 'sent_now' })
    expect(r.rush()).toEqual(['sent'])
    r.stage(id, 'read')
    await flush()
    expect(r.rush()).toEqual([undefined])
  })

  it('still inside the take-back time: handed out at once, run when it is on the queue', async () => {
    const r = rig()
    const id = r.q.enqueue('one')
    await r.press()
    expect(r.calls).toHaveLength(1) // without the clock moving
    expect(r.rush()).toEqual(['wait'])
    await r.take()
    r.stage(id, 'entered')
    await flush()
    expect(r.run).not.toHaveBeenCalled()
    r.stage(id, 'queued')
    await flush()
    expect(r.run).toHaveBeenCalledTimes(1)
  })

  it('two on the way: one run, after both have arrived', async () => {
    const r = rig()
    const a = await r.handed('one')
    const b = await r.handed('two')
    await r.press()
    r.stage(a, 'queued')
    await flush()
    expect(r.run).not.toHaveBeenCalled()
    r.stage(b, 'queued')
    await flush()
    expect(r.run).toHaveBeenCalledTimes(1)
    expect(r.rush()).toEqual(['going', 'going'])
  })

  it('an idle Claude read it before it was ever queued: nothing is run', async () => {
    const r = rig()
    const id = await r.handed('one')
    await r.press()
    r.stage(id, 'read')
    await flush()
    expect(r.run).not.toHaveBeenCalled()
    expect(r.rush()).toEqual([undefined])
  })

  it('nothing at all (a draft is the input\'s business): the daemon is asked once, and no message is marked', async () => {
    const r = rig()
    await r.press()
    await r.press()
    expect(r.run).toHaveBeenCalledTimes(1)
  })
})

describe('messages that stop being waited for', () => {
  it('one that failed does not hold the other back', async () => {
    const r = rig()
    const a = await r.queued('one')
    r.q.enqueue('two')
    await wait(UNDO_MS)
    await r.press()
    expect(r.run).not.toHaveBeenCalled()
    r.calls[1].resolve({ kind: 'refused', reason: 'input_not_empty', status: 409 })
    await flush()
    expect(r.run).toHaveBeenCalledTimes(1)
    expect(r.q.entries().map((e) => [e.id === a, e.rush])).toEqual([[true, 'going'], [false, undefined]])
  })

  it('taken back, dismissed and recalled messages leave the intent', async () => {
    const r = rig()
    const a = await r.handed('recalled')
    r.q.enqueue('sending')
    await wait(UNDO_MS)
    const held = r.q.enqueue('taken back')
    await r.press()
    expect(r.rush()).toEqual(['wait', 'wait', 'wait'])
    expect(r.q.takeBack(held)).toEqual({ text: 'taken back' })
    r.stage(a, 'recalled')
    r.calls[1].resolve({ kind: 'unknown', reason: 'x' })
    await flush()
    r.q.dismiss(r.q.entries()[0].id)
    await flush()
    expect(r.q.entries()).toEqual([])
    expect(r.run).not.toHaveBeenCalled()
  })

  it('a resend does not inherit the mark', async () => {
    const r = rig()
    const id = r.q.enqueue('one')
    await r.press()
    r.calls[0].resolve({ kind: 'unknown', reason: 'x' })
    await flush()
    r.q.resend(id)
    await flush()
    expect(r.rush()).toEqual([undefined, undefined])
  })

  it('claimed a row but never `queued`: given up 60 s after the hand-out, on its own timer', async () => {
    const r = rig()
    await r.queued('one')
    const b = await r.handed('two')
    r.stage(b, 'entered')
    r.q.setHeaderQueue([{ text: 'two', at: ROW_AT }])
    await r.press()
    await wait(59_000)
    expect(r.run).not.toHaveBeenCalled()
    await wait(1000)
    expect(r.run).toHaveBeenCalledTimes(1)
    expect(r.rush()).toEqual(['going', undefined])
  })

  it('pressing again while one is waiting changes nothing', async () => {
    const r = rig()
    const id = await r.handed('one')
    await r.press()
    await r.press()
    expect(r.run).not.toHaveBeenCalled()
    r.stage(id, 'queued')
    await flush()
    await r.press()
    await r.answer({ kind: 'sent_now' })
    await r.press() // marked 'sent', nothing new
    expect(r.run).toHaveBeenCalledTimes(1)
  })
})

describe('only while the pane watches', () => {
  it('without a live link nothing is run and nothing is cancelled; a message that turned `maybe` comes back with its mark', async () => {
    const r = rig()
    const id = await r.handed('one')
    await r.press()
    r.evidence(false)
    await wait(20_000)
    expect(r.q.entries()[0]).toMatchObject({ state: 'maybe', rush: 'wait' })
    r.stage(id, 'queued')
    await flush()
    expect(r.run).not.toHaveBeenCalled()
    r.evidence(true)
    await flush()
    expect(r.run).toHaveBeenCalledTimes(1)
  })

  it('the pane gone (no evidence) is not live', async () => {
    const r = rig()
    const id = await r.handed('one')
    await r.press()
    r.q.setEvidence(null)
    r.stage(id, 'queued')
    await flush()
    expect(r.run).not.toHaveBeenCalled()
  })

  it.each(['dispose', 'retire'] as const)('%s drops the intent', async (how) => {
    const r = rig()
    const id = await r.handed('one')
    await r.press()
    r.stage(id, 'queued') // the judgement is pending
    r.q[how](() => {})
    await wait(120_000)
    expect(r.run).not.toHaveBeenCalled()
  })
})

describe('rows of Claude Code\'s queue line', () => {
  const row = { text: 'typed in the terminal', at: ROW_AT }

  it('only a terminal row is listed: it is marked and run', async () => {
    const r = rig()
    r.q.setHeaderQueue([row])
    await r.press()
    expect(r.run).toHaveBeenCalledTimes(1)
    expect(r.q.previewHeaderQueue([row]).rushed).toEqual([row])
    await r.answer({ kind: 'sent_now' })
    expect(r.q.previewHeaderQueue([row]).rushed).toEqual([row])
    r.q.setHeaderQueue([])
    await flush()
    expect(r.q.previewHeaderQueue([row]).rushed).toEqual([]) // the mark left with the row
  })

  it('two rows of one text and time are two marks; a row claimed by an unmarked message is not marked', async () => {
    const r = rig({ stagesHost: false })
    await r.handed('gone')
    r.q.setHeaderQueue([{ text: 'gone', at: ROW_AT }, row, row])
    await r.press()
    expect(r.q.previewHeaderQueue([{ text: 'gone', at: ROW_AT }, row, row]).rushed).toHaveLength(3) // its own message is on the queue: the claim, and the two rows
  })

  it('a host without stages: the row that stands for a marked message carries the mark', async () => {
    const r = rig({ stagesHost: false })
    await r.handed('one')
    await r.press()
    expect(r.run).not.toHaveBeenCalled()
    r.q.setHeaderQueue([{ text: 'one', at: ROW_AT }])
    await flush()
    expect(r.run).toHaveBeenCalledTimes(1)
    expect(r.q.previewHeaderQueue([{ text: 'one', at: ROW_AT }]).rushed).toEqual([{ text: 'one', at: ROW_AT }])
  })

  it('a host with stages: the bubble is the message, so its covered row is not in the row marks', async () => {
    const r = rig()
    await r.queued('one')
    r.q.setHeaderQueue([{ text: 'one', at: ROW_AT }])
    await r.press()
    expect(r.rush()).toEqual(['going'])
    expect(r.q.previewHeaderQueue([{ text: 'one', at: ROW_AT }]).rushed).toEqual([])
  })
})
