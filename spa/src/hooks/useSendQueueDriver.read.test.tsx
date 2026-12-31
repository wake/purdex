// spa/src/hooks/useSendQueueDriver.read.test.tsx — deck-send-lingering P1b (B4): the real driver and the real queue settle a read message without
// waiting, whichever of the stage and the item arrives first, and the screen never holds two copies of it.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, renderHook, screen } from '@testing-library/react'
import { useEffect, useState, type Dispatch, type ReactElement, type SetStateAction } from 'react'
import { useSendQueueDriver } from './useSendQueueDriver'
import { clearAllSendQueues, READ_GRACE_MS, sendQueueFor, UNDO_MS } from '../lib/conversations/send-queue'
import { draftKey } from '../lib/conversations/draft-memory'
import { useUnattendedStore } from '../stores/useUnattendedStore'
import { DeckView } from '../components/deck/DeckView'
import { SessionInput } from '../components/deck/SessionInput'
import type { footerContext } from '../components/deck/footer-context'
import { emptyDoc } from '../lib/conversations/model'
import type { SendOutcome, SendPort } from '../lib/conversations/send'
import type { HeaderQueued, Stage, Turn, UserItem } from '../lib/conversations/types'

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

/** The pane fed by its own state, so a test can change it outside `act`, which would flush every effect before it can look. */
let feed: Dispatch<SetStateAction<{ items: UserItem[]; stages: Record<string, Stage> }>>
function Fed() {
  const [p, set] = useState<{ items: UserItem[]; stages: Record<string, Stage> }>({ items: [], stages: {} })
  useEffect(() => { feed = set }, [])
  return <Pane {...p} />
}
const task = () => new Promise<void>((resolve) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); resolve() }; c.port2.postMessage(null) })

beforeEach(() => { calls.length = 0; hold = false; vi.useFakeTimers(); vi.setSystemTime(1_000_000); useUnattendedStore.getState().reset() })
afterEach(() => { cleanup(); vi.useRealTimers(); clearAllSendQueues(); useUnattendedStore.getState().reset() })

async function sent(node: ReactElement = <Pane items={[]} stages={{}} />) {
  const q = sendQueueFor(KEY, () => port)
  const view = render(node)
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

  it('both in one render: never two copies on screen, not even before the passive effects run', async () => {
    const { q, read } = await sent(<Fed />)
    const painted: number[] = [] // copies at each point the browser could paint: an observer reports when the task that changed the DOM ends
    const seeing = new MutationObserver(() => painted.push(screen.queryAllByText('hello there').length))
    seeing.observe(document.body, { childList: true, subtree: true, characterData: true })
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    env.IS_REACT_ACT_ENVIRONMENT = false
    try {
      feed({ items: [item], stages: read })
      for (let i = 0; i < 5; i++) await task()
    } finally {
      env.IS_REACT_ACT_ENVIRONMENT = true
      seeing.disconnect()
    }
    expect(painted.length).toBeGreaterThan(0)
    expect(painted.filter((n) => n !== 1)).toEqual([])
    oneCopy(q)
  })

  it('the queue row left covered is the one `queue_at` names, even when the settle runs before the header is read again', async () => {
    const q = sendQueueFor(KEY, () => port)
    const row = (at: number): HeaderQueued => ({ text: 'hello there', at, source: 'user' })
    const others = row(1_002_000), own = row(1_005_000)
    const items: UserItem[] = [], loaded = [item]
    const none: Record<string, Stage> = {}
    const { rerender } = renderHook((p) => useSendQueueDriver('p', 'h', 's', p.items, p.queued, p.stages),
      { initialProps: { items, queued: [] as HeaderQueued[], stages: none } })
    act(() => useUnattendedStore.getState().setStagesSupport('h', 'yes'))
    let id = ''
    act(() => { id = q.enqueue('hello there') })
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS) })
    rerender({ items, queued: [others], stages: none }) // claimed by time: someone else's row
    expect(q.coveredRows()).toEqual([])
    rerender({ items: loaded, queued: [others], stages: none })
    rerender({ items: loaded, queued: [others, own], stages: none }) // the header effect now subscribes after the reconcile one
    rerender({ items: loaded, queued: [others, own], stages: { [id]: { client_msg_id: id, stage: 'read', at: 1_006_000, item_id: 'u1', queue_at: own.at } } })
    expect(q.entries()).toEqual([])
    expect(q.coveredRows()).toEqual([{ text: 'hello there', at: own.at }])
  })

  it('the item, the read stage and the header in one batch: the stage is applied before the item settles the message', async () => {
    const q = sendQueueFor(KEY, () => port)
    const row = (at: number): HeaderQueued => ({ text: 'hello there', at, source: 'user' })
    const others = row(1_002_000), own = row(1_005_000)
    const none: Record<string, Stage> = {}
    const { rerender } = renderHook((p) => useSendQueueDriver('p', 'h', 's', p.items, p.queued, p.stages),
      { initialProps: { items: [] as UserItem[], queued: [] as HeaderQueued[], stages: none } })
    act(() => useUnattendedStore.getState().setStagesSupport('h', 'yes'))
    let id = ''
    act(() => { id = q.enqueue('hello there') })
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS) })
    const entered: Record<string, Stage> = { [id]: { client_msg_id: id, stage: 'entered', at: 1_002_000 } }
    rerender({ items: [], queued: [others], stages: entered }) // claimed by time: someone else's row
    rerender({ items: [{ ...item, client_msg_id: id }], queued: [others, own], stages: { [id]: { client_msg_id: id, stage: 'read', at: 1_006_000, item_id: 'u1', queue_at: own.at } } })
    expect(q.entries()).toEqual([])
    expect(q.coveredRows()).toEqual([{ text: 'hello there', at: own.at }])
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
