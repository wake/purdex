// spa/src/hooks/useSendQueueDriver.sendnow.test.tsx — deck-send-lingering P3 through the real driver: the stage, the queue row and the transcript
// arrive as separate frames, in any order, and the remembered send-now runs once.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { useSendQueueDriver } from './useSendQueueDriver'
import { clearAllSendQueues, sendQueueFor, UNDO_MS } from '../lib/conversations/send-queue'
import { draftKey } from '../lib/conversations/draft-memory'
import { useUnattendedStore } from '../stores/useUnattendedStore'
import type { SendNowOutcome, SendOutcome, SendPort } from '../lib/conversations/send'
import type { ConversationItem, HeaderQueued, Stage } from '../lib/conversations/types'

const KEY = draftKey('p', 'h', 's')
const port: SendPort = {
  submit: () => Promise.resolve<SendOutcome>({ kind: 'handed', mode: 'fill' }),
  interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
}
const lost = { rawRows: undefined, queueCut: false, coveredFrom: Infinity, live: true }
interface Frame { items: ConversationItem[]; rows: HeaderQueued[]; stages: Record<string, Stage> }

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); useUnattendedStore.getState().reset() })
afterEach(() => { cleanup(); vi.useRealTimers(); clearAllSendQueues(); useUnattendedStore.getState().reset() })

async function pressed(run = vi.fn(() => new Promise<SendNowOutcome>(() => {}))) {
  const q = sendQueueFor(KEY, () => port)
  const view = renderHook((f: Frame) => useSendQueueDriver('p', 'h', 's', f.items, f.rows, f.stages, lost), { initialProps: { items: [], rows: [], stages: {} } as Frame })
  act(() => useUnattendedStore.getState().setStagesSupport('h', 'yes'))
  let id = ''
  act(() => { id = q.enqueue('hello') })
  await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS) })
  await act(async () => { q.sendNow(run) })
  return { q, view, run, id }
}

const ORDERS = [['stage', 'row', 'item'], ['stage', 'item', 'row'], ['row', 'stage', 'item'], ['row', 'item', 'stage'], ['item', 'stage', 'row'], ['item', 'row', 'stage']] as const

describe('a remembered send-now under the real driver', () => {
  it.each(ORDERS)('%s, %s, %s: run once', async (...order) => {
    const { view, run, id } = await pressed()
    let f: Frame = { items: [], rows: [], stages: {} }
    const next = {
      stage: (): Partial<Frame> => ({ stages: { [id]: { client_msg_id: id, stage: 'queued', at: 1_003_000 } } }),
      row: (): Partial<Frame> => ({ rows: [{ text: 'hello', at: 1_002_000, source: 'user' }] }),
      item: (): Partial<Frame> => ({ items: [{ id: 'u0', type: 'user', at: 900_000, index: 0, text: 'earlier', source: 'user' }] }),
    }
    for (const part of order) {
      f = { ...f, ...next[part]() }
      await act(async () => { view.rerender(f) })
    }
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('a `run` that changes the queue before it returns does not start a second one', async () => {
    let queue: ReturnType<typeof sendQueueFor> | null = null
    const run = vi.fn((): Promise<SendNowOutcome> => {
      queue!.sendNow(run)
      queue!.setHeaderQueue([])
      queue!.enqueue('from inside')
      return new Promise<SendNowOutcome>(() => {})
    })
    const { q, view, id } = await pressed(run)
    queue = q
    await act(async () => { view.rerender({ items: [], rows: [], stages: { [id]: { client_msg_id: id, stage: 'queued', at: 1_003_000 } } }) })
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS) })
    expect(run).toHaveBeenCalledTimes(1)
  })
})
