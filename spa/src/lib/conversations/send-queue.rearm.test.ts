// the timer of a blocked minute (send-queue-lost.ts) dies with the screen, the link and the pane
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SendQueue, UNDO_MS } from './send-queue'
import type { SendPort } from './send'
import type { LostEvidence } from './send-queue-lost'

const port: SendPort = { submit: async () => ({ kind: 'handed', mode: 'fill' }), interrupt: async () => ({ kind: 'accepted' }) }
const ev: LostEvidence = { items: [], shownRows: [], rawRows: [], queueCut: true, stages: {}, live: true, coveredFrom: -Infinity }

describe('a blocked minute', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it.each([
    ['the pane unmounted', (q: SendQueue) => q.setEvidence(null)],
    ['the link not live', (q: SendQueue) => q.setEvidence({ ...ev, live: false })],
    ['the pane closed', (q: SendQueue) => q.dispose()],
    ['the pane moved on', (q: SendQueue) => q.retire(() => {})],
  ])('leaves no timer behind once %s', async (_name, gone) => {
    const q = new SendQueue(port)
    q.setStagesMode(true)
    const id = q.enqueue('x')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    q.setStages({ [id]: { client_msg_id: id, stage: 'entered', at: 1, entered_at: Date.now() } })
    q.setStages({})
    q.setEvidence(ev)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(vi.getTimerCount()).toBe(1)
    gone(q)
    expect(vi.getTimerCount()).toBe(0)
  })
})
