// A reload or a reopened window forgets the page's queues; the main process's memory keeps what was sent with no outcome known (#4554).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { UNDO_MS, clearAllSendQueues, sendQueueFor } from './send-queue'
import { byId, fakeMain, fakePort, st, user } from './send-queue-main-memory.fixture'
import type { LostEvidence } from './send-queue-lost'
import type { Stage } from './types'

let main: ReturnType<typeof fakeMain>
const flush = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); main = fakeMain(); main.install() })
afterEach(() => { clearAllSendQueues(); main.uninstall(); vi.useRealTimers() })

function page() {
  const { calls, port } = fakePort()
  const q = sendQueueFor('p1|h|s', () => port)
  q.setStagesMode(true)
  const see = (stages: Record<string, Stage>, over: Partial<LostEvidence> = {}) => {
    q.setStages(stages)
    q.setEvidence({ items: [], shownRows: [], rawRows: [], queueCut: false, stages, live: true, linked: true, coveredFrom: -Infinity, scope: '|h|s', ...over })
  }
  return { q, calls, see }
}

it('an item of the forgotten message does not settle the same text sent after a reload', async () => {
  const first = page()
  const a = first.q.enqueue('hi')
  await vi.advanceTimersByTimeAsync(UNDO_MS)
  first.calls[0].resolve({ kind: 'handed', mode: 'fill' })
  await flush()
  first.see(byId(st(a, 'queued', { entered_at: 1_001_000 })))
  await flush()
  clearAllSendQueues() // the page is gone

  const next = page()
  next.see({})
  await flush()
  const b = next.q.enqueue('hi')
  await vi.advanceTimersByTimeAsync(UNDO_MS)
  next.calls[0].resolve({ kind: 'unknown' })
  await flush()
  next.see(byId(st(b, 'entered', { entered_at: 1_010_000 })))
  next.see({}) // the ledger has neither any more
  const late = user('u1', 'hi', 1_012_000) // A's item, without an id
  next.q.reconcile([late])
  next.see({}, { items: [late] })
  await flush()
  expect(next.q.entries().map((e) => e.id)).toEqual([b])
})
