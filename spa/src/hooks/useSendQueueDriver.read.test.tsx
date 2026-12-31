// spa/src/hooks/useSendQueueDriver.read.test.tsx — deck-send-lingering P1b (B4): the real driver and the real queue settle a read message without
// waiting, whichever of the stage and the item arrives first, and the screen never holds two copies of it.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { useSendQueueDriver } from './useSendQueueDriver'
import { clearAllSendQueues, READ_GRACE_MS, sendQueueFor, UNDO_MS } from '../lib/conversations/send-queue'
import { draftKey } from '../lib/conversations/draft-memory'
import { useUnattendedStore } from '../stores/useUnattendedStore'
import { DeckView } from '../components/deck/DeckView'
import { SessionInput } from '../components/deck/SessionInput'
import type { footerContext } from '../components/deck/footer-context'
import { emptyDoc } from '../lib/conversations/model'
import type { SendOutcome, SendPort } from '../lib/conversations/send'
import type { Stage, Turn, UserItem } from '../lib/conversations/types'

HTMLElement.prototype.scrollTo = function () {} as never

const KEY = draftKey('p', 'h', 's')
const calls: Array<(o: SendOutcome) => void> = []
let hold = false // leave the request unanswered: the entry stays `sending`
const port: SendPort = {
  submit: () => new Promise<SendOutcome>((resolve) => { calls.push(resolve); if (!hold) resolve({ kind: 'handed', mode: 'fill' }) }),
  interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
}
const item: UserItem = { id: 'u1', type: 'user', at: 1_002_000, index: 0, text: 'hello there', source: 'user' }
const footer = (ctx: ReturnType<typeof footerContext>) => <SessionInput {...ctx} onSwitchToTerminal={() => {}} sessionCode="c" pendingInStream />

function Pane({ items, stages }: { items: UserItem[]; stages: Record<string, Stage> }) {
  useSendQueueDriver('p', 'h', 's', items, undefined, stages)
  const turns: Turn[] = [{ id: 't0', index: 0, started_at: 1, outcome: 'running', items }]
  const header = { title: 't', status: 'running', backend: 'terminal', live: true }
  return <DeckView paneId="p" hostId="h" sessionId="s" onSwitchToTerminal={() => {}} footer={footer}
    entry={{ doc: { ...emptyDoc(), turns, header, capabilities: { send: 'keys' } }, status: 'live', reason: '', paging: false, subagents: {} }} />
}

beforeEach(() => { calls.length = 0; hold = false; vi.useFakeTimers(); vi.setSystemTime(1_000_000); useUnattendedStore.getState().reset() })
afterEach(() => { cleanup(); vi.useRealTimers(); clearAllSendQueues(); useUnattendedStore.getState().reset() })

async function sent() {
  const q = sendQueueFor(KEY, () => port)
  const view = render(<Pane items={[]} stages={{}} />)
  act(() => useUnattendedStore.getState().setStagesSupport('h', 'yes'))
  let id = ''
  act(() => { id = q.enqueue('hello there') })
  await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS) })
  expect(screen.getAllByText('hello there')).toHaveLength(1)
  const read: Record<string, Stage> = { [id]: { client_msg_id: id, stage: 'read', at: 1_003_000, item_id: 'u1' } }
  return { q, view, read }
}
const oneCopy = (q: ReturnType<typeof sendQueueFor>) => {
  expect(q.entries()).toEqual([])
  expect(screen.getAllByText('hello there')).toHaveLength(1)
}

describe('read is settled at once', () => {
  it('the item is loaded first, then the read stage: gone without the clock moving', async () => {
    const { q, view, read } = await sent()
    const loaded = [item]
    view.rerender(<Pane items={loaded} stages={{}} />)
    expect(q.entries()).toHaveLength(1) // stages mode: its text alone does not settle it
    view.rerender(<Pane items={loaded} stages={read} />)
    oneCopy(q)
  })

  it('the read stage arrives first, then the item: gone without the clock moving', async () => {
    const { q, view, read } = await sent()
    view.rerender(<Pane items={[]} stages={read} />)
    expect(q.entries()).toHaveLength(1)
    view.rerender(<Pane items={[item]} stages={read} />)
    oneCopy(q)
  })

  it('both in one render: never two copies on screen', async () => {
    const { q, view, read } = await sent()
    view.rerender(<Pane items={[item]} stages={read} />)
    oneCopy(q)
  })
})

describe('read with no item to settle it by', () => {
  it('not loaded: gone after 5 s, and the item loaded later is not given to another message of the same text', async () => {
    const { q, view, read } = await sent()
    view.rerender(<Pane items={[]} stages={read} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(READ_GRACE_MS) })
    expect(q.entries()).toEqual([])
    act(() => useUnattendedStore.getState().setStagesSupport('h', 'no')) // text matching is back
    view.rerender(<Pane items={[]} stages={{}} />)
    act(() => { q.enqueue('hello there') })
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS) })
    view.rerender(<Pane items={[{ ...item, at: Date.now() }]} stages={{}} />)
    expect(q.entries()).toHaveLength(1)
  })

  it('the item is another message\'s already: this one waits the 5 s', async () => {
    const { q, view, read } = await sent()
    let second = ''
    act(() => { second = q.enqueue('hello there') })
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS) })
    view.rerender(<Pane items={[item]} stages={{ ...read, [second]: { client_msg_id: second, stage: 'read', at: 1_003_000, item_id: 'u1' } }} />)
    expect(q.entries().map((e) => e.id)).toEqual([second])
    await act(async () => { await vi.advanceTimersByTimeAsync(READ_GRACE_MS) })
    expect(q.entries()).toEqual([])
  })

  it('settled while still sending: the next message goes out, and the late answer changes nothing', async () => {
    hold = true
    const q = sendQueueFor(KEY, () => port)
    const view = render(<Pane items={[]} stages={{}} />)
    let id = '', next = ''
    act(() => { id = q.enqueue('hello there'); next = q.enqueue('next') })
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS) })
    expect(calls).toHaveLength(1)
    view.rerender(<Pane items={[item]} stages={{ [id]: { client_msg_id: id, stage: 'read', at: 1_003_000, item_id: 'u1' } }} />)
    expect(calls).toHaveLength(2)
    await act(async () => { calls[0]({ kind: 'handed', mode: 'fill' }); await vi.advanceTimersByTimeAsync(0) })
    expect(q.entries().map((e) => e.id)).toEqual([next])
  })
})
