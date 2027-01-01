// A screen that throws on being told of a send holds back neither the message, the other screens nor the caller.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SendQueue, UNDO_MS, clearAllSendQueues } from './send-queue'
import type { SendOutcome, SendPort } from './send'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); clearAllSendQueues() })

const failing = () => { throw new Error('screen') }
const port = (outcome: SendOutcome) => ({ submit: vi.fn(async () => outcome), interrupt: vi.fn(async () => ({ kind: 'accepted' as const })) }) satisfies SendPort

describe('a subscriber of the sends that throws', () => {
  it('is logged without the message; enqueue answers, the next subscriber hears it, and it goes out once', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const p = port({ kind: 'accepted' })
    const q = new SendQueue(p)
    const heard = vi.fn()
    q.onUserSend(failing)
    q.onUserSend(heard)
    const id = q.enqueue('secret words')
    expect(q.entries()[0].id).toBe(id)
    expect(heard).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    expect(p.submit).toHaveBeenCalledTimes(1)
    expect(logged).toHaveBeenCalledTimes(1)
    expect(String(logged.mock.calls[0])).not.toContain('secret words')
  })

  it('does not stop a message sent again either', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const p = port({ kind: 'rejected', status: 400, code: 'x' })
    const q = new SendQueue(p)
    q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    const heard = vi.fn()
    q.onUserSend(failing)
    q.onUserSend(heard)
    expect(q.resend(q.entries()[0].id)).toBeDefined()
    expect(heard).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(p.submit).toHaveBeenCalledTimes(2)
  })
})
