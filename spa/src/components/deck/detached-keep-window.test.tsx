// #4583: a daemon restart must not move a reader who is in a history window — the real store under the real DeckView.
import { it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { forgetScrollMemosWithPrefix } from '../../lib/nex/transcript-scroll-memory'
import type { ConversationItem, Snapshot } from '../../lib/conversations/types'
import type { ConversationSocketOptions } from '../../lib/conversations/ws'
import { resetConversationStore, selectConversation, useConversationStore } from '../../stores/useConversationStore'
import { DeckView } from './DeckView'

const api = vi.hoisted(() => ({ snapshot: vi.fn(), increment: vi.fn() }))
vi.mock('../../lib/conversations/api', async (orig) => ({
  ...(await orig<typeof import('../../lib/conversations/api')>()),
  fetchConversationSnapshot: api.snapshot,
  fetchConversationIncrement: api.increment,
}))
const socks = vi.hoisted(() => ({ list: [] as ConversationSocketOptions[] }))
vi.mock('../../lib/conversations/ws', () => ({
  openConversationSocket: (opts: ConversationSocketOptions) => { socks.list.push(opts); return { close: () => {} } },
}))

const window = (from: number, to: number, cursor: string): Snapshot => ({
  conversation: {
    key: { host_id: 'h', provider: 'claude', session_id: 's' }, backend: 'terminal', provider: 'claude', title: 'T', status: 'idle', capabilities: { source: 'transcript' },
    turns: Array.from({ length: to - from }, (_, i) => ({ id: `t${from + i}`, index: from + i, started_at: 0, outcome: 'done' as const, items: [{ type: 'user', id: `u${from + i}`, at: 1, index: 0, text: `q${from + i}`, source: 'user' } as ConversationItem] })),
  },
  header: { title: 'T', status: 'idle', backend: 'terminal', live: true },
  window: { first_index: from, last_index: to - 1, total_turns: 100, has_more_before: from > 0 },
  cursor,
})

const PANE = 'p-keep'
const Pane = () => {
  const entry = useConversationStore(selectConversation('h', 's'))
  return entry ? <DeckView paneId={PANE} hostId="h" sessionId="s" entry={entry} /> : null
}
const flush = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve() })

beforeEach(() => {
  vi.useFakeTimers()
  HTMLElement.prototype.scrollTo = (() => {}) as never
  socks.list = []
  resetConversationStore()
})
afterEach(() => { cleanup(); resetConversationStore(); forgetScrollMemosWithPrefix(PANE); vi.useRealTimers() })

it('leaves the scroll position and the newer-messages row as they were', async () => {
  api.snapshot.mockImplementation(async (_h, _s, o: { around?: string }) => (o.around ? window(8, 13, socks.list.length > 1 ? 'f:1' : 'e:1') : window(80, 100, 'e:1')))
  api.increment.mockResolvedValue({ kind: 'snapshot', snapshot: window(80, 100, 'f:1') })
  useConversationStore.getState().acquire('h', 's')
  render(<Pane />)
  await flush()
  // The layout first: at jsdom's zero height the reader is at the bottom, and the landed window would read its newer pages by itself.
  const box = screen.getByTestId('deck-scroll')
  Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 2000 })
  Object.defineProperty(box, 'clientHeight', { configurable: true, value: 500 })
  Object.defineProperty(box, 'scrollTop', { configurable: true, writable: true, value: 300 })
  const asked = api.snapshot.mock.calls.length
  await act(async () => { await useConversationStore.getState().jumpTo('h', 's', 'u10') })
  fireEvent.scroll(box)
  box.scrollTop = 250 // up: the reader's own move ends the smooth follow of the jump
  fireEvent.scroll(box)
  const scrollTo = vi.fn()
  box.scrollTo = scrollTo as never
  const generation = selectConversation('h', 's')(useConversationStore.getState())!.doc.generation

  act(() => socks.list[0].onClose({ gap: false, failed: false }))
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  await flush()

  expect(selectConversation('h', 's')(useConversationStore.getState())!.doc.generation).toBeGreaterThan(generation)
  expect(box.scrollTop).toBe(250)
  expect(scrollTo).not.toHaveBeenCalled()
  expect(screen.getByTestId('deck-newer-below')).toBeTruthy()
  expect(screen.getByText('q8')).toBeTruthy()
  expect(screen.queryByText('q99')).toBeNull()
  expect(api.snapshot.mock.calls.slice(asked).filter((c) => c[2].before !== undefined)).toEqual([]) // no page of either end since the jump
})
