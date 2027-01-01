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
const lost = { rawRows: undefined, queueCut: false, coveredFrom: Infinity, live: true, linked: true }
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

// A busy refusal pressed no key; the pane stops watching (tab switched away, or the link dropped) before the retry is due.
describe('a busy retry the pane is not there for', () => {
  const sends: string[] = []
  const typed: SendPort = {
    ...port,
    submit: (text) => { sends.push(text); return Promise.resolve<SendOutcome>({ kind: 'handed', mode: 'fill' }) },
    echo: { sources: ['user', 'queued'], afterMs: 600_000 }, // the terminal's: a queued row is an echo too
  }
  const row: HeaderQueued = { text: 'hello', at: 1_002_000, source: 'user' }

  const CASES = (['unmounted', 'disconnected'] as const).flatMap((how) => [true, false].flatMap((stagesHost) => [true, false].map((read) => [how, stagesHost ? 'stages' : 'no stages', read ? 'read meanwhile' : 'still queued', how, stagesHost, read] as const)))

  it.each(CASES)('%s, %s host, %s', async (_a, _b, _c, how, stagesHost, read) => {
    sends.length = 0
    const q = sendQueueFor(KEY, () => typed)
    const mount = (f: Frame, live = true) => renderHook((p: Frame & { live: boolean }) => useSendQueueDriver('p', 'h', 's', p.items, p.rows, p.stages, { ...lost, live: p.live, linked: p.live }), { initialProps: { ...f, live } })
    const none: Frame = { items: [], rows: [], stages: {} }
    let view = mount(none)
    act(() => useUnattendedStore.getState().setStagesSupport('h', stagesHost ? 'yes' : 'no'))
    let id = ''
    act(() => { id = q.enqueue('hello') })
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS) })
    const stage = (s: string): Record<string, Stage> => stagesHost ? { [id]: { client_msg_id: id, stage: s, at: 1_003_000 } } : {}
    const queued: Frame = { items: [], rows: [row], stages: stage('queued') }
    await act(async () => { view.rerender({ ...queued, live: true }) })
    const run = vi.fn(() => Promise.resolve<SendNowOutcome>({ kind: 'refused', reason: 'busy' }))
    await act(async () => { q.sendNow(run) })
    expect(run).toHaveBeenCalledTimes(1)

    if (how === 'unmounted') view.unmount()
    else await act(async () => { view.rerender({ ...queued, live: false }) })
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) }) // past every retry
    expect(run).toHaveBeenCalledTimes(1)
    expect(q.takeSendNowNotice()).toBeUndefined()
    expect(q.entries()[0].rush).toBe('wait')

    run.mockImplementation(() => new Promise<SendNowOutcome>(() => {}))
    const back: Frame = !read ? queued : {
      rows: [], stages: stage('read'),
      items: stagesHost ? [] : [{ id: 'u1', type: 'user', at: 1_003_000, index: 0, text: 'hello', source: 'queued' }],
    }
    if (how === 'unmounted') view = mount(back)
    else await act(async () => { view.rerender({ ...back, live: true }) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(run).toHaveBeenCalledTimes(read ? 1 : 2)
    expect(q.takeSendNowNotice()).toBeUndefined()
    expect(q.entries().map((e) => e.rush)).toEqual(!read ? ['going'] : stagesHost ? [undefined] : [])
    if (!read) return
    act(() => { q.enqueue('later') })
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS) })
    expect(sends).toEqual(['hello', 'later'])
  })
})

// Holding asks only for a linked pane; running also asks for the whole ledger of the connection, which on a host with stages comes a frame later.
describe('what holds a message sent after the press', () => {
  async function held() {
    const sends: string[] = []
    const q = sendQueueFor(KEY, () => ({ ...port, submit: (text) => { sends.push(text); return Promise.resolve<SendOutcome>({ kind: 'handed', mode: 'fill' }) } }))
    const none: Frame = { items: [], rows: [], stages: {} }
    const view = renderHook((p: Frame & { live: boolean; linked: boolean }) => useSendQueueDriver('p', 'h', 's', p.items, p.rows, p.stages, { ...lost, live: p.live, linked: p.linked }), { initialProps: { ...none, live: false, linked: true } })
    let id = ''
    act(() => { id = q.enqueue('hello') })
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS) })
    let answer: (o: SendNowOutcome) => void = () => {}
    const run = vi.fn(() => new Promise<SendNowOutcome>((resolve) => { answer = resolve }))
    await act(async () => { q.sendNow(run) })
    act(() => { q.enqueue('later') })
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS) })
    expect(sends).toEqual(['hello'])
    return { view, none, id, run, sends, answer: (o: SendNowOutcome) => act(async () => { answer(o) }) }
  }

  it('the stages mode switched on before the ledger is here: still held; then run, then let go', async () => {
    const h = await held()
    await act(async () => { useUnattendedStore.getState().setStagesSupport('h', 'yes') })
    expect(h.sends).toEqual(['hello'])
    expect(h.run).not.toHaveBeenCalled()
    await act(async () => { h.view.rerender({ ...h.none, stages: { [h.id]: { client_msg_id: h.id, stage: 'queued', at: 1_003_000 } }, live: true, linked: true }) })
    expect(h.run).toHaveBeenCalledTimes(1)
    expect(h.sends).toEqual(['hello'])
    await h.answer({ kind: 'sent_now' })
    expect(h.sends).toEqual(['hello', 'later'])
  })

  it('the link goes: let go', async () => {
    const h = await held()
    await act(async () => { h.view.rerender({ ...h.none, live: false, linked: false }) })
    expect(h.sends).toEqual(['hello', 'later'])
  })
})
