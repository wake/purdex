// A worker replays a client_msg_id it already has (#4737): sending a `maybe` message again keeps its id. Through the real worker port.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SendQueue, UNDO_MS, clearAllSendQueues } from './send-queue'
import { SUBMIT_TIMEOUT_MS } from './send'
import type { UserItem } from './types'
import { clearAllWorkerLeases, registerWorkerLease, workerAdapter } from './worker-adapter'
import { NexApiError } from '../nex/types'
import * as api from '../nex/nex-api'

vi.mock('../nex/nex-api', () => ({ sendMessage: vi.fn(), interruptExecution: vi.fn(), uploadWorkerFile: vi.fn() }))

const H = 'h', E = 'exc_1', T0 = 1_000_000
const SENT_AT = T0 + UNDO_MS
const ensureLease = vi.fn<() => Promise<string>>()
const dropped = new NexApiError(0, 'network', 'dropped')
const send = vi.mocked(api.sendMessage)
const sentIds = () => send.mock.calls.map((c) => c[4])
const flush = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(T0)
  clearAllWorkerLeases(); clearAllSendQueues()
  send.mockReset().mockResolvedValue({ turn_id: 't', delivery: 'delivered' })
  ensureLease.mockReset().mockResolvedValue('lease-1')
  registerWorkerLease(H, E, { ensureLease, forget: vi.fn() })
})
afterEach(() => vi.useRealTimers())

/** One message whose answer was lost, a minute ago. */
async function lost() {
  send.mockRejectedValueOnce(dropped)
  const q = new SendQueue(workerAdapter(H, E).port())
  const id = q.enqueue('run the tests')
  await vi.advanceTimersByTimeAsync(UNDO_MS + 10)
  expect(q.entries()[0].state).toBe('maybe')
  vi.setSystemTime(SENT_AT + 60_000)
  return { q, id }
}
async function again(q: SendQueue, id: string) {
  const next = q.resend(id)
  await flush()
  return next
}

describe('sending a worker\'s `maybe` message again', () => {
  it('is the same message under the same id: one bubble, nothing superseded', async () => {
    const { q, id } = await lost()
    expect(await again(q, id)).toBe(id)
    expect(sentIds()).toEqual([id, id])
    expect(q.entries().map((e) => [e.id, e.ids, e.state])).toEqual([[id, [id], 'sent']])
  })

  it('is still settled by a row stamped at the first hand-out', async () => {
    const { q, id } = await lost()
    await again(q, id)
    q.reconcile([{ type: 'user', id: 'u1', at: SENT_AT, index: 0, text: 'run the tests', source: 'user' } as UserItem])
    expect(q.entries()).toEqual([])
  })

  it('is settled by a row stamped at the second hand-out too, when that answer was lost as well', async () => {
    const { q, id } = await lost()
    send.mockRejectedValueOnce(dropped)
    await again(q, id)
    expect(q.entries()[0].state).toBe('maybe')
    q.reconcile([{ type: 'user', id: 'u1', at: SENT_AT + 60_500, index: 0, text: 'run the tests', source: 'user' } as UserItem])
    expect(q.entries()).toEqual([])
  })

  it('stays `maybe` when no lease comes, and the third try still uses the id', async () => {
    const { q, id } = await lost()
    ensureLease.mockReturnValueOnce(new Promise(() => {}))
    await again(q, id)
    await vi.advanceTimersByTimeAsync(SUBMIT_TIMEOUT_MS + 1)
    expect(q.entries().map((e) => [e.id, e.state, e.outcome])).toEqual([[id, 'maybe', { kind: 'network' }]])
    await again(q, id)
    expect(sentIds()).toEqual([id, id])
  })

  it.each<[string, () => void]>([
    ['a turn that will never run', () => { send.mockResolvedValueOnce({ turn_id: 't', delivery: 'stalled' }) }],
    ['a refusal by the engine', () => { send.mockRejectedValueOnce(new NexApiError(409, 'lease_held', 'held')) }],
  ])('answered with %s is `failed`, and the next try takes a new id', async (_name, answer) => {
    const { q, id } = await lost()
    answer()
    expect(await again(q, id)).toBe(id)
    expect(q.entries()[0].state).toBe('failed')
    const next = await again(q, id)
    expect(next).not.toBe(id)
    expect(sentIds()).toEqual([id, id, next])
  })
})

it('a first send that got no lease in time is `failed`, not `maybe`', async () => {
  ensureLease.mockReturnValueOnce(new Promise(() => {}))
  const q = new SendQueue(workerAdapter(H, E).port())
  q.enqueue('run the tests')
  await vi.advanceTimersByTimeAsync(UNDO_MS + SUBMIT_TIMEOUT_MS + 10)
  expect(q.entries()[0].state).toBe('failed')
  expect(send).not.toHaveBeenCalled()
})
