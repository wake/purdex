// The queue tells its screens of a send only after the message is on its way: a screen that throws must not hold it back.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SendQueue, UNDO_MS, clearAllSendQueues } from './send-queue'
import type { SendOutcome, SendPort } from './send'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); clearAllSendQueues() })

const failing = () => { throw new Error('screen') }
const port = (outcome: SendOutcome) => ({ submit: vi.fn(async () => outcome), interrupt: vi.fn(async () => ({ kind: 'accepted' as const })) }) satisfies SendPort

describe('a subscriber of the sends that throws', () => {
  it('does not stop an enqueued message from going out', async () => {
    const p = port({ kind: 'accepted' })
    const q = new SendQueue(p)
    q.onUserSend(failing)
    expect(() => q.enqueue('hi')).toThrow('screen')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    expect(p.submit).toHaveBeenCalledTimes(1)
  })

  it('does not stop a message sent again from going out', async () => {
    const p = port({ kind: 'rejected', status: 400, code: 'x' })
    const q = new SendQueue(p)
    q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    q.onUserSend(failing)
    expect(() => q.resend(q.entries()[0].id)).toThrow('screen')
    await vi.advanceTimersByTimeAsync(0)
    expect(p.submit).toHaveBeenCalledTimes(2)
  })
})
