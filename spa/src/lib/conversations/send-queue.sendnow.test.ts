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

function rig({ stagesHost = true, live = true, now = Date.now } = {}) {
  const calls: Array<{ text: string; id: string; resolve: (o: SendOutcome) => void }> = []
  const port: SendPort = {
    submit: (text, id) => new Promise<SendOutcome>((resolve) => { calls.push({ text, id, resolve }) }),
    interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
  }
  const q = new SendQueue(port, now)
  if (stagesHost) q.setStagesMode(true)
  const asks: Array<(o: SendNowOutcome) => void> = []
  const run = vi.fn(() => new Promise<SendNowOutcome>((resolve) => { asks.push(resolve) }))
  const stages: Record<string, Stage> = {}
  /** `linked`: the pane is ready on a live socket; `on`: the stage ledger is complete too. */
  const evidence = (on: boolean, queueCut = false, linked = on) => q.setEvidence({ items: [], stages: {}, shownRows: [], rawRows: [], queueCut, coveredFrom: Infinity, live: on, linked })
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

describe('messages sent later are held while the intent runs (they would go out with the same key)', () => {
  /** One message queued, pressed, the request outside. */
  async function asking() {
    const r = rig()
    const id = await r.queued('first')
    await r.press()
    return { ...r, id }
  }
  const sent = (r: ReturnType<typeof rig>) => r.calls.map((c) => c.text)

  it('held while a marked message is still on its way, and while the request is outside; out once it is answered', async () => {
    const r = rig()
    const id = await r.handed('first')
    await r.press()
    r.q.enqueue('later')
    await wait(UNDO_MS)
    expect(sent(r)).toEqual(['first'])
    r.stage(id, 'queued')
    await flush()
    expect(r.run).toHaveBeenCalledTimes(1)
    expect(sent(r)).toEqual(['first'])
    expect(r.q.entries()[1]).toMatchObject({ state: 'undo', text: 'later' })
    await r.answer({ kind: 'sent_now' })
    expect(sent(r)).toEqual(['first', 'later'])
  })

  it('sent and pressed again while the request is outside: the first answer leaves it alone, then it is run once more', async () => {
    const r = await asking()
    const id = r.q.enqueue('second')
    await r.press()
    await wait(UNDO_MS)
    expect(sent(r)).toEqual(['first']) // not even a marked one goes out while the key may still be pressed
    await r.answer({ kind: 'sent_now' })
    expect(r.rush()).toEqual(['sent', 'wait'])
    await r.take()
    r.stage(id, 'queued')
    await flush()
    expect(r.run).toHaveBeenCalledTimes(2)
    await r.answer({ kind: 'sent_now' })
    expect(r.rush()).toEqual(['sent', 'sent'])
  })

  it('the message read before the answer comes: the answer changes nothing of it', async () => {
    const r = await asking()
    r.stage(r.id, 'read')
    await flush()
    await r.answer({ kind: 'sent_now' })
    expect(r.rush()).toEqual([undefined])
    await r.press()
    expect(r.run).toHaveBeenCalledTimes(2) // nothing left marked: the daemon is asked
  })

  it.each([['the link drops', false], ['the pane is gone', null]])('%s: the held message goes out, and the mark stays', async (_, ev) => {
    const r = await asking()
    r.q.enqueue('later')
    await wait(UNDO_MS)
    if (ev === null) r.q.setEvidence(null); else r.evidence(ev)
    expect(sent(r)).toEqual(['first', 'later'])
    expect(r.rush()).toEqual(['going', undefined])
  })

  it('the last marked message dismissed: the held one goes out with no other event', async () => {
    const r = rig()
    r.q.enqueue('first')
    await r.press()
    r.q.enqueue('later')
    r.calls[0].resolve({ kind: 'unknown', reason: 'x' })
    await flush()
    r.q.dismiss(r.q.entries()[0].id)
    await wait(UNDO_MS)
    expect(sent(r)).toEqual(['first', 'later'])
  })

  it('no longer than 60 s, on its own timer and without spinning; the intent goes on', async () => {
    const r = await asking()
    r.q.enqueue('later')
    await wait(30_000)
    expect(vi.getTimerCount()).toBe(1) // the limit's own, not a 0 ms one for a head past its take-back time
    await wait(29_999)
    expect(sent(r)).toEqual(['first'])
    await wait(1)
    expect(sent(r)).toEqual(['first', 'later'])
    expect(r.rush()).toEqual(['going', undefined])
  })

  it('a limit timer that fires a moment before the clock reaches it still lets the held message go', async () => {
    let lag = 0
    const r = rig({ now: () => Date.now() - lag })
    await r.queued('first')
    await r.press()
    r.q.enqueue('later')
    lag = 1
    await wait(60_000)
    expect(sent(r)).toEqual(['first', 'later'])
  })

  it('the 60 s are counted from the last press that marked something new, not from a repeat', async () => {
    const r = await asking()
    await wait(30_000)
    r.q.enqueue('second')
    await r.press()
    r.q.enqueue('third')
    await wait(20_000)
    await r.press() // 'third' is marked too: t = 50 s
    await wait(10_000)
    await r.press() // a repeat
    await wait(49_999)
    expect(sent(r)).toEqual(['first'])
    await wait(1)
    expect(sent(r)).toEqual(['first', 'second'])
  })

  it.each([['takeBack'], ['takeAllHeld']])('a held message can be taken back (%s) and is then never sent', async (how) => {
    const r = await asking()
    const id = r.q.enqueue('later')
    await wait(5000)
    expect(how === 'takeBack' ? r.q.takeBack(id) : r.q.takeAllHeld()[0]).toEqual({ text: 'later' })
    await r.answer({ kind: 'sent_now' })
    await wait(120_000)
    expect(sent(r)).toEqual(['first'])
  })
})

describe('the answer to the request', () => {
  const refused = (reason: string): SendNowOutcome => ({ kind: 'refused', reason })
  async function asking(queueCut = false) {
    const r = rig()
    if (queueCut) r.evidence(true, true)
    const id = await r.queued('first')
    await r.press()
    return { ...r, id }
  }

  it('`sent_now` is told once, to whoever asks for it next; the subscribers are woken', async () => {
    const r = await asking()
    const seen: unknown[] = []
    r.q.subscribe(() => { const n = r.q.takeSendNowNotice(); if (n) seen.push(n) })
    await r.answer({ kind: 'sent_now' })
    expect(seen).toEqual([{ kind: 'sent_now' }])
    expect(r.q.takeSendNowNotice()).toBeUndefined()
  })

  it('with nobody listening the result waits', async () => {
    const r = await asking()
    await r.answer(refused('dialog_open'))
    expect(r.q.takeSendNowNotice()).toEqual({ kind: 'refused', reason: 'dialog_open' })
    expect(r.q.takeSendNowNotice()).toBeUndefined()
  })

  it('`nothing_queued` for marked messages: they went already, nothing to tell', async () => {
    const r = await asking()
    await r.answer(refused('nothing_queued'))
    expect(r.rush()).toEqual(['sent'])
    expect(r.q.takeSendNowNotice()).toBeUndefined()
  })

  it('`nothing_queued` with nothing marked: there was nothing to send', async () => {
    const r = rig()
    await r.press()
    await r.answer(refused('nothing_queued'))
    expect(r.q.takeSendNowNotice()).toEqual({ kind: 'nothing_to_send' })
  })

  it('`nothing_queued` while the daemon may have under-read the queue: not sure, the mark goes', async () => {
    const r = await asking(true)
    await r.answer(refused('nothing_queued'))
    expect(r.rush()).toEqual([undefined])
    expect(r.q.takeSendNowNotice()).toEqual({ kind: 'unknown', reason: 'queue_cut' })
  })

  it.each<SendNowOutcome>([refused('input_not_empty'), { kind: 'unknown', reason: 'network' }])('$kind $reason: the marks of the request go (rows too), it is told, and it is not run again', async (o) => {
    const r = await asking()
    const row = { text: 'typed in the terminal', at: ROW_AT }
    r.q.setHeaderQueue([row])
    await r.press() // the row is new: marked 'wait', not part of the request outside
    expect(r.run).toHaveBeenCalledTimes(1) // it is on the queue already, and still waits for the one outside
    await r.answer(o)
    expect(r.rush()).toEqual([undefined])
    expect(r.q.takeSendNowNotice()).toEqual(o)
    expect(r.run).toHaveBeenCalledTimes(2) // once more, for the row only
    await r.answer(o)
    expect(r.q.previewHeaderQueue([row]).rushed).toEqual([])
    await wait(120_000)
    expect(r.run).toHaveBeenCalledTimes(2)
  })

  it('a `run` that rejects is an unknown result', async () => {
    const r = rig()
    r.run.mockImplementationOnce(() => Promise.reject(new Error('boom')))
    await r.queued('first')
    await r.press()
    expect(r.q.takeSendNowNotice()).toEqual({ kind: 'unknown', reason: 'network' })
    expect(r.rush()).toEqual([undefined])
  })

  it('busy (nothing was pressed): again after 1, 2 and 4 s, then a refusal', async () => {
    const r = await asking()
    for (const [ms, calls] of [[1000, 2], [2000, 3], [4000, 4]]) {
      await r.answer(refused('busy'))
      expect(r.rush()).toEqual(['going'])
      await wait(ms - 1)
      expect(r.run).toHaveBeenCalledTimes(calls - 1)
      await wait(1)
      expect(r.run).toHaveBeenCalledTimes(calls)
    }
    await r.answer(refused('busy'))
    expect(r.rush()).toEqual([undefined])
    expect(r.q.takeSendNowNotice()).toEqual({ kind: 'refused', reason: 'busy' })
    await wait(60_000)
    expect(r.run).toHaveBeenCalledTimes(4)
  })

  it('busy, and the pane stops watching: no retry, and the intent waits for it to come back', async () => {
    const r = await asking()
    await r.answer(refused('busy'))
    r.evidence(false)
    await wait(10_000)
    expect(r.run).toHaveBeenCalledTimes(1)
    expect(r.q.takeSendNowNotice()).toBeUndefined()
    r.evidence(true)
    await flush()
    expect(r.run).toHaveBeenCalledTimes(2)
  })

  it('busy, and every member has left: no retry', async () => {
    const r = await asking()
    await r.answer(refused('busy'))
    r.stage(r.id, 'read')
    await wait(10_000)
    expect(r.run).toHaveBeenCalledTimes(1)
    expect(r.q.takeSendNowNotice()).toBeUndefined()
  })
})

describe('a request goes out only while the pane watches', () => {
  const offline = { kind: 'refused', reason: 'offline' }
  const row = { text: 'typed in the terminal', at: ROW_AT }

  it('nothing to mark and not watching: no request, nothing remembered, told once', async () => {
    const r = rig({ live: false })
    await r.press()
    expect(r.run).not.toHaveBeenCalled()
    expect(r.q.takeSendNowNotice()).toEqual(offline)
    r.evidence(true)
    await flush()
    expect(r.run).not.toHaveBeenCalled()
    expect(r.q.takeSendNowNotice()).toBeUndefined()
  })

  it('a host with stages: on a live socket it waits for the whole ledger', async () => {
    const r = rig()
    await r.queued('one')
    r.evidence(false, false, true) // reconnected: the ledger has not been sent whole yet
    await r.press()
    expect(r.run).not.toHaveBeenCalled()
    r.evidence(true)
    await flush()
    expect(r.run).toHaveBeenCalledTimes(1)
  })

  it.each([[true, 1], [false, 0]])('a host without stages never sends a ledger: linked %s runs it %i times', async (linked, runs) => {
    const r = rig({ stagesHost: false })
    r.evidence(false, false, linked)
    r.q.setHeaderQueue([row])
    await r.press()
    expect(r.run).toHaveBeenCalledTimes(runs)
  })

  it.each(['the pane gone', 'retired'])('a subscriber told of the request leaves it with %s: nothing is run', async (how) => {
    const r = rig()
    await r.queued('one')
    const off = r.q.subscribe(() => {
      if (r.q.entries()[0]?.rush !== 'going') return
      off()
      if (how === 'retired') r.q.retire(() => {}); else r.q.setEvidence(null)
    })
    await r.press()
    expect(r.run).not.toHaveBeenCalled()
    if (how === 'retired') return
    expect(r.rush()).toEqual(['wait'])
    r.evidence(true)
    await flush()
    expect(r.run).toHaveBeenCalledTimes(1)
  })
})

describe('later messages are held for as long as a request is outside', () => {
  const sent = (r: ReturnType<typeof rig>) => r.calls.map((c) => c.text)
  /** Nothing to mark: the daemon was only asked. Something is sent after that. */
  async function askedOnly() {
    const r = rig()
    await r.press()
    r.q.enqueue('later')
    await wait(UNDO_MS)
    return r
  }

  it('a request with no member holds, and lets go when it is answered', async () => {
    const r = await askedOnly()
    expect(sent(r)).toEqual([])
    await r.answer({ kind: 'sent_now' })
    expect(sent(r)).toEqual(['later'])
  })

  it('a request with no member holds no longer than 60 s, and a repeat does not extend it', async () => {
    const r = rig()
    await r.press()
    await wait(30_000)
    await r.press() // nothing new
    r.q.enqueue('later')
    await wait(29_999)
    expect(sent(r)).toEqual([])
    await wait(1)
    expect(sent(r)).toEqual(['later'])
  })

  it('a request with no member lets go when the pane stops watching', async () => {
    const r = await askedOnly()
    r.evidence(false)
    expect(sent(r)).toEqual(['later'])
  })

  it('the last member read before the answer: still held', async () => {
    const r = rig()
    const id = await r.queued('first')
    await r.press()
    r.q.enqueue('later')
    await wait(UNDO_MS)
    r.stage(id, 'read')
    await wait(UNDO_MS)
    expect(sent(r)).toEqual(['first'])
    await r.answer({ kind: 'sent_now' })
    expect(sent(r)).toEqual(['first', 'later'])
  })
})

describe('what a request knew when it went out', () => {
  it('a cut queue line is remembered: the pane gone before an empty answer still reads as not sure', async () => {
    const r = rig()
    r.evidence(true, true)
    await r.queued('first')
    await r.press()
    r.q.setEvidence(null)
    await r.answer({ kind: 'refused', reason: 'nothing_queued' })
    expect(r.rush()).toEqual([undefined])
    expect(r.q.takeSendNowNotice()).toEqual({ kind: 'unknown', reason: 'queue_cut' })
  })
})

describe('a busy retry is judged again', () => {
  it('a member back on its way waits for evidence, and is run again once it is on the queue', async () => {
    const r = rig({ stagesHost: false })
    await r.handed('first')
    r.q.setHeaderQueue([{ text: 'first', at: ROW_AT }])
    await r.press()
    await r.answer({ kind: 'refused', reason: 'busy' })
    r.q.setHeaderQueue([{ text: 'typed in the terminal', at: ROW_AT + 1 }]) // its row left the line, the transcript has not said it yet
    await wait(1000)
    expect(r.run).toHaveBeenCalledTimes(1)
    expect(r.rush()).toEqual(['wait'])
    r.q.setHeaderQueue([{ text: 'first', at: ROW_AT }])
    await flush()
    expect(r.run).toHaveBeenCalledTimes(2)
  })
})

describe('one reading of the clock per judgement', () => {
  it('the 60 s passing in the middle of one still wakes it', async () => {
    let script: number[] = []
    const r = rig({ now: () => script.shift() ?? Date.now() })
    const id = await r.handed('one')
    r.stage(id, 'entered')
    r.q.setHeaderQueue([{ text: 'one', at: ROW_AT }])
    await r.press()
    const due = r.q.entries()[0].handedAt! + 60_000
    vi.setSystemTime(due) // no timer has fired
    script = [due - 1, due - 1]
    r.q.setHeaderQueue([{ text: 'one', at: ROW_AT }])
    await wait(5)
    expect(r.rush()).toEqual([undefined])
  })
})

describe('two rows of one text and time', () => {
  it('one leaves: the later mark stays (the daemon takes the oldest first)', async () => {
    const r = rig()
    const row = { text: 'again', at: ROW_AT }
    r.q.setHeaderQueue([row])
    await r.press()
    r.q.setHeaderQueue([row, row])
    await r.press()
    r.q.setHeaderQueue([row])
    await r.answer({ kind: 'sent_now' })
    expect(r.run).toHaveBeenCalledTimes(2) // the one still listed had not gone with the first request
  })
})

describe('the busy budget belongs to its members', () => {
  it('they all left during a wait: what was marked since has the whole 1 / 2 / 4 s', async () => {
    const r = rig()
    const busy: SendNowOutcome = { kind: 'refused', reason: 'busy' }
    const a = await r.queued('one')
    await r.press()
    await r.answer(busy)
    r.stage(a, 'read')
    await flush()
    const b = r.q.enqueue('two')
    await r.press()
    await wait(1000)
    await r.take()
    r.stage(b, 'queued')
    await flush()
    expect(r.run).toHaveBeenCalledTimes(2)
    for (const [i, delay] of [1000, 2000, 4000].entries()) {
      await r.answer(busy)
      await wait(delay - 1)
      expect(r.run).toHaveBeenCalledTimes(2 + i)
      await wait(1)
      expect(r.run).toHaveBeenCalledTimes(3 + i)
    }
    await r.answer(busy)
    expect(r.q.takeSendNowNotice()).toEqual(busy)
  })
})

describe('what a press is told while the ledger is not here', () => {
  it('linked but not yet watching, and nothing to mark: the session is not ready, no request', async () => {
    const r = rig({ live: false })
    r.evidence(false, false, true)
    await r.press()
    expect(r.run).not.toHaveBeenCalled()
    expect(r.q.takeSendNowNotice()).toEqual({ kind: 'refused', reason: 'no_owner' })
  })
})

describe('the members a busy budget was used on are let go with it', () => {
  const batch = (q: SendQueue) => (q as unknown as { intent: { batch: Set<unknown> } }).intent.batch

  it.each(['answered', 'everyone left', 'retired'])('%s', async (how) => {
    const r = rig()
    const id = await r.queued('one')
    await r.press()
    await r.answer({ kind: 'refused', reason: 'busy' })
    expect(batch(r.q).size).toBe(1)
    if (how === 'retired') r.q.retire(() => {})
    else if (how === 'everyone left') { r.stage(id, 'read'); await wait(1000) }
    else { await wait(1000); await r.answer({ kind: 'sent_now' }) }
    await flush()
    expect(batch(r.q).size).toBe(0)
  })
})

describe('a busy retry with no member and no pane', () => {
  it('is not dropped in silence: told once that the host was busy, nothing asked again', async () => {
    const r = rig()
    await r.press()
    await r.answer({ kind: 'refused', reason: 'busy' })
    r.evidence(false)
    await wait(10_000)
    expect(r.run).toHaveBeenCalledTimes(1)
    expect(r.q.takeSendNowNotice()).toEqual({ kind: 'refused', reason: 'busy' })
    r.evidence(true)
    await flush()
    expect(r.run).toHaveBeenCalledTimes(1)
    expect(r.q.takeSendNowNotice()).toBeUndefined()
  })
})
