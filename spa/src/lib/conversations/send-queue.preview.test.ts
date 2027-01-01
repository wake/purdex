// spa/src/lib/conversations/send-queue.preview.test.ts — `previewHeaderQueue` is a look: the claim it shows is not written onto the queue.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SendQueue, UNDO_MS, clearAllSendQueues } from './send-queue'
import type { SendOutcome, SendPort } from './send'

const port: SendPort = {
  submit: () => Promise.resolve<SendOutcome>({ kind: 'handed', mode: 'fill' }),
  interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
afterEach(() => { vi.useRealTimers(); clearAllSendQueues() })

describe('previewHeaderQueue', () => {
  it('claims on copies: the queue\'s own entries, covered rows and subscribers are untouched', async () => {
    const q = new SendQueue(port)
    const id = q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    q.setStages({ [id]: { client_msg_id: id, stage: 'queued', at: 1_003_000 } })
    const on = vi.fn()
    q.subscribe(on)
    const before = q.entries()
    const seen = q.previewHeaderQueue([{ text: 'hi', at: 1_002_000 }])
    expect(seen.entries[0].matched).toBe(true)
    expect(seen.covered).toEqual([{ text: 'hi', at: 1_002_000 }])
    expect(q.entries()).toBe(before)
    expect(q.entries()[0].matched).toBeUndefined()
    expect(q.coveredRows()).toEqual([])
    expect(on).not.toHaveBeenCalled()
  })
})
