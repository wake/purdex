// spa/src/lib/conversations/send-queue.deadline.test.ts — when a handed message turns `maybe` (the deadline follows the daemon's stage), how it comes back
// to `sent`, and that only one request is ever out at a time.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SendQueue, UNDO_MS, clearAllSendQueues } from './send-queue'
import type { SendOutcome, SendPort } from './send'
import type { Stage } from './types'

interface Call { text: string; id: string; resolve: (o: SendOutcome) => void }

const calls: Call[] = []
const port: SendPort = {
  submit: (text, id) => new Promise<SendOutcome>((resolve) => { calls.push({ text, id, resolve }) }),
  interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
}
const st = (client_msg_id: string, stage: string): Stage => ({ client_msg_id, stage, at: 1_003_000 })
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const answer = async (o: SendOutcome, i = calls.length - 1) => { calls[i].resolve(o); await wait(0) }
const unknown: SendOutcome = { kind: 'unknown', reason: 'not_confirmed' }

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); calls.length = 0 })
afterEach(() => { vi.useRealTimers(); clearAllSendQueues() })

async function sending(q: SendQueue, text = 'hi') {
  const id = q.enqueue(text)
  await wait(UNDO_MS)
  return id
}
async function handed(q: SendQueue, text = 'hi') {
  const id = await sending(q, text)
  await answer({ kind: 'handed', mode: 'fill' })
  return id
}
const state = (q: SendQueue, id: string) => q.entries().find((e) => e.id === id)!.state

describe('the deadline follows the stage', () => {
  it('a message queued for 10 minutes is still sent, not 「可能已送出」', async () => {
    const q = new SendQueue(port)
    const id = await handed(q)
    q.setStages({ [id]: st(id, 'queued') })
    await wait(10 * 60_000)
    expect(state(q, id)).toBe('sent')
  })

  it.each(['received', 'filled', 'entered'])('%s holds for 60 s, then maybe', async (stage) => {
    const q = new SendQueue(port)
    const id = await handed(q)
    q.setStages({ [id]: st(id, stage) })
    await wait(59_000)
    expect(state(q, id)).toBe('sent')
    await wait(1000)
    expect(state(q, id)).toBe('maybe')
  })

  it('an expired `entered` does not come back when the same stage arrives again', async () => {
    const q = new SendQueue(port)
    const id = await handed(q)
    q.setStages({ [id]: st(id, 'entered') })
    await wait(60_000)
    q.setStages({ [id]: st(id, 'entered') })
    q.setStages({ [id]: { ...st(id, 'entered'), at: 1_004_000 } })
    expect(state(q, id)).toBe('maybe')
  })

  it('`queued` then back to `entered` puts the 60 s deadline back', async () => {
    const q = new SendQueue(port)
    const id = await handed(q)
    q.setStages({ [id]: st(id, 'queued') })
    await wait(30_000)
    q.setStages({ [id]: st(id, 'entered') })
    await wait(30_000)
    expect(state(q, id)).toBe('maybe')
  })
})

describe('a timer that fires before the clock says so', () => {
  it('is set again, so the message still turns maybe', async () => {
    let lag = 0
    const q = new SendQueue(port, () => Date.now() - lag)
    const id = await handed(q)
    lag = 1
    await wait(10_000)
    expect(state(q, id)).toBe('sent')
    await wait(1)
    expect(state(q, id)).toBe('maybe')
  })
})

describe('back from maybe', () => {
  it.each(['queued', 'read', 'entered'])('a late `%s` brings it back to sent, outcome cleared', async (stage) => {
    const q = new SendQueue(port)
    const id = await handed(q)
    await wait(10_000)
    expect(state(q, id)).toBe('maybe')
    q.setStages({ [id]: st(id, stage) })
    expect(q.entries()[0]).toMatchObject({ state: 'sent', mode: 'fill' })
    expect(q.entries()[0].outcome).toBeUndefined()
  })

  it('a ledger_lost maybe comes back when the daemon reports it again', async () => {
    const q = new SendQueue(port)
    q.setStagesMode(true)
    const id = await handed(q)
    q.setStages({ [id]: st(id, 'queued') })
    q.setStages({})
    expect(state(q, id)).toBe('maybe')
    q.setStages({ [id]: st(id, 'queued') })
    expect(state(q, id)).toBe('sent')
  })

  it('the stage arrives first and the HTTP answer says unknown: sent', async () => {
    const q = new SendQueue(port)
    const id = await sending(q)
    q.setStages({ [id]: st(id, 'queued') })
    await answer(unknown)
    expect(q.entries()[0]).toMatchObject({ state: 'sent', mode: 'fill' })
  })

  it('a stage and no `handed`: recovered, it still expires 60 s later', async () => {
    const q = new SendQueue(port)
    const id = await sending(q)
    q.setStages({ [id]: st(id, 'entered') })
    await answer(unknown)
    await wait(59_000)
    expect(state(q, id)).toBe('sent')
    await wait(1000)
    expect(state(q, id)).toBe('maybe')
  })

  it('a superseded entry stays superseded', async () => {
    const q = new SendQueue(port)
    const id = await handed(q)
    await wait(10_000)
    q.resend(id)
    q.setStages({ [id]: st(id, 'queued') })
    expect(state(q, id)).toBe('superseded')
  })
})

describe('one request at a time', () => {
  it('「再送一次」 while another message is being sent: one request; the resend goes after it', async () => {
    const q = new SendQueue(port)
    const first = await handed(q, 'one')
    await wait(10_000)
    await sending(q, 'two')
    expect(calls).toHaveLength(2)
    q.resend(first)
    await wait(0)
    expect(calls).toHaveLength(2)
    await answer({ kind: 'handed', mode: 'fill' })
    expect(calls.map((c) => c.text)).toEqual(['one', 'two', 'one'])
  })

  it('and while the other waits to retry a busy refusal', async () => {
    const q = new SendQueue(port)
    const first = await handed(q, 'one')
    await wait(10_000)
    await sending(q, 'two')
    await answer({ kind: 'refused', reason: 'busy', status: 429 })
    q.resend(first)
    await wait(0)
    expect(calls).toHaveLength(2)
    await wait(1000)
    expect(calls.map((c) => c.text)).toEqual(['one', 'two', 'two'])
  })
})
