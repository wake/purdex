// spa/src/lib/conversations/send-queue.fields.test.ts — the stage's optional ids and times (entered_at, queue_at, item_id) reach the entry's mark, and a
// frame that changes only one of them is not "the same stage".
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SendQueue, UNDO_MS, clearAllSendQueues } from './send-queue'
import type { SendOutcome, SendPort } from './send'
import type { Stage } from './types'

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
afterEach(() => { vi.useRealTimers(); clearAllSendQueues() })

describe('the stage fields', () => {
  it.each([
    ['entered_at', 1_002_000],
    ['queue_at', 1_002_500],
    ['item_id', 'u9'],
  ] as const)('%s alone makes it a new stage, and the mark carries it', async (field, value) => {
    const calls: Array<(o: SendOutcome) => void> = []
    const port: SendPort = {
      submit: () => new Promise<SendOutcome>((resolve) => { calls.push(resolve) }),
      interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
    }
    const q = new SendQueue(port)
    const id = q.enqueue('hi')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    calls[0]({ kind: 'handed', mode: 'fill' })
    await vi.advanceTimersByTimeAsync(0)
    const base: Stage = { client_msg_id: id, stage: 'queued', at: 1_003_000 }
    q.setStages({ [id]: base })
    const on = vi.fn()
    q.subscribe(on)
    q.setStages({ [id]: { ...base, [field]: value } })
    expect(on).toHaveBeenCalledTimes(1)
    expect(q.entries()[0].stage).toMatchObject({ [field]: value })
    q.setStages({ [id]: { ...base, [field]: value } })
    expect(on).toHaveBeenCalledTimes(1)
  })
})
