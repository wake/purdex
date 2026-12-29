// A jump request (lib/conversations/jump-memory) brings one item of the deck into view; no UI asks for one yet, so the tests do.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { forgetFolds, isFolded } from '../../lib/conversations/fold-memory'
import { forgetScrollMemosWithPrefix } from '../../lib/nex/transcript-scroll-memory'
import { emptyDoc } from '../../lib/conversations/model'
import type { ConversationItem, Turn } from '../../lib/conversations/types'
import { findKey } from '../../lib/conversations/find-memory'
import { agentUnitId, fullTurnKey, userUnitId } from '../../lib/conversations/find-units'
import { forgetJumpsOfPane, readJump, requestJump } from '../../lib/conversations/jump-memory'
import type { ConversationEntry } from '../../stores/useConversationStore'
import { resetConversationStore, selectConversation, useConversationStore } from '../../stores/useConversationStore'
import type { Snapshot } from '../../lib/conversations/types'
import { DeckView } from './DeckView'

const api = vi.hoisted(() => ({ snapshot: vi.fn() }))
vi.mock('../../lib/conversations/api', async (orig) => ({ ...(await orig<typeof import('../../lib/conversations/api')>()), fetchConversationSnapshot: api.snapshot }))
vi.mock('../../lib/conversations/ws', () => ({ openConversationSocket: () => ({ close: () => {} }) }))

const PANE = 'p-jump'
const KEY = findKey(PANE, 's')
const props = { paneId: PANE, hostId: 'h', sessionId: 's', onSwitchToTerminal: () => {} }

const turn = (i: number): Turn => ({
  id: `t${i}`, index: i, started_at: i, outcome: 'done',
  items: [
    { type: 'user', id: `u${i}`, at: 1, index: 0, text: `question ${i}`, source: 'user' },
    { type: 'agent_text', id: `a${i}`, at: 1, index: 1, markdown: `answer ${i}` },
  ] as ConversationItem[],
})
const entry = (n: number): ConversationEntry =>
  ({ doc: { ...emptyDoc(), turns: Array.from({ length: n }, (_, i) => turn(i)) }, status: 'live', reason: '', paging: false, subagents: {} })

// The box is 400 high; every item and turn sits 1000 below its top and is 20 high: centring one adds 1000 - (400 - 20) / 2 = 810.
const CENTRE = 810
HTMLElement.prototype.scrollTo = function () {} as never
const geometry = (box: HTMLElement) => {
  const s = { top: 1500 }
  Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => 2000 })
  Object.defineProperty(box, 'clientHeight', { configurable: true, get: () => 500 })
  Object.defineProperty(box, 'scrollTop', { configurable: true, get: () => s.top, set: (v: number) => { s.top = v } })
  const scrollTo = vi.fn((o: ScrollToOptions) => { s.top = Math.min(o.top ?? 0, 1500) })
  box.scrollTo = scrollTo as never
  return { s, scrollTo }
}

beforeEach(() => {
  cleanup()
  forgetFolds(`${PANE}\0s`)
  forgetScrollMemosWithPrefix(PANE)
  forgetJumpsOfPane(PANE)
  useConversationStore.setState({ loadBefore: vi.fn(async () => {}) })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const inBox = this.hasAttribute('data-search-unit') || this.hasAttribute('data-turn-index')
    return { top: inBox ? 1000 : 0, height: inBox ? 20 : 400, bottom: 0, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) }
  })
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

const setup = (n = 30) => {
  const view = render(<DeckView {...props} entry={entry(n)} />)
  const g = geometry(screen.getByTestId('deck-scroll'))
  return { view, g, show: (m: number) => view.rerender(<DeckView {...props} entry={entry(m)} />) }
}

describe('a jump request in the deck', { timeout: 30_000 }, () => {
  it('centres the item, then lets go: a turn landing afterwards does not take the reader to the end', () => {
    const { g, show } = setup()
    act(() => { requestJump(KEY, { unitId: userUnitId('u25'), turnIndex: 25 }) })
    expect(g.s.top).toBe(1500 + CENTRE)
    act(() => show(31))
    expect(g.s.top).toBe(1500 + CENTRE)
  })

  it('a turn landing in the same commit, for a reader at the end, does not win over the jump', () => {
    const { g, show } = setup()
    act(() => { requestJump(KEY, { unitId: userUnitId('u25'), turnIndex: 25 }); show(31) })
    expect(g.s.top).toBe(1500 + CENTRE)
  })

  it('an agent text of a far (light) turn: the fold that draws its real text opens, then the item is centred', () => {
    const { g } = setup()
    expect(isFolded(`${PANE}\0s`, fullTurnKey('t2'))).toBe(false)
    act(() => { requestJump(KEY, { unitId: agentUnitId('a2'), turnIndex: 2 }) })
    expect(isFolded(`${PANE}\0s`, fullTurnKey('t2'))).toBe(true)
    expect(g.s.top).toBe(1500 + CENTRE)
    expect(readJump(KEY)).toBeNull()
  })

  it('an item with no element of its own (a chat peer line): the turn that holds it is centred', () => {
    const { g } = setup()
    act(() => { requestJump(KEY, { unitId: 'peer:none', turnIndex: 7 }) })
    expect(g.s.top).toBe(1500 + CENTRE)
    expect(readJump(KEY)).toBeNull()
  })

  it('an item that never appears: it waits 20 frames, gives up and clears the request', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
    const { g } = setup()
    act(() => { requestJump(KEY, { unitId: 'peer:none', turnIndex: 999 }) })
    expect(readJump(KEY)).not.toBeNull()
    act(() => { vi.advanceTimersByTime(16 * 30) })
    expect(readJump(KEY)).toBeNull()
    expect(g.s.top).toBe(1500)
  })

  it('a done jump does not scroll again when the view draws again', () => {
    const { g, show } = setup()
    act(() => { requestJump(KEY, { unitId: userUnitId('u25'), turnIndex: 25 }) })
    g.s.top = 50
    act(() => show(30))
    expect(g.s.top).toBe(50)
    expect(readJump(KEY)).toBeNull()
  })
})

// #4320: the reader presses 「跳到最底」 while a jump to an unloaded prompt is still being read: the later press wins.
describe('jump to the end while a jump is out, in the deck', { timeout: 30_000 }, () => {
  afterEach(() => { act(() => resetConversationStore()) })

  const snapOf = (from: number, to: number): Snapshot => ({
    conversation: { key: { host_id: 'h', provider: 'claude', session_id: 's' }, backend: 'terminal', provider: 'claude', title: 'T', status: 'idle', capabilities: { source: 'transcript' }, turns: Array.from({ length: to - from + 1 }, (_, i) => turn(from + i)) },
    header: { title: 'T', status: 'idle', backend: 'terminal', live: true },
    window: { first_index: from, last_index: to, total_turns: 30, has_more_before: from > 0 }, cursor: 'e:1',
  })
  const Held = () => {
    const held = useConversationStore(selectConversation('h', 's'))
    return held && held.doc.turns.length > 0 ? <DeckView {...props} entry={held} /> : null
  }

  it('the jump is dropped: the newest window stays and nothing scrolls to the old prompt', async () => {
    let answer!: (s: Snapshot) => void
    api.snapshot.mockReset().mockResolvedValueOnce(snapOf(10, 29)).mockReturnValueOnce(new Promise<Snapshot>((r) => { answer = r }))
    await act(async () => { useConversationStore.getState().acquire('h', 's') })
    render(<Held />)
    const g = geometry(screen.getByTestId('deck-scroll'))
    g.s.top = 50
    act(() => { fireEvent.scroll(screen.getByTestId('deck-scroll')) })
    let outcome = ''
    // what the sidebar does with a clicked prompt
    const jump = useConversationStore.getState().jumpTo('h', 's', 'u2').then((r) => {
      outcome = r
      if (r === 'ok') requestJump(KEY, { unitId: userUnitId('u2'), turnIndex: 2 })
    })
    act(() => { fireEvent.click(screen.getByTestId('deck-to-bottom')) })
    await act(async () => { answer(snapOf(0, 5)); await jump })
    expect(outcome).toBe('superseded')
    const doc = useConversationStore.getState().byKey['h\0s'].doc
    expect([doc.turns[0].index, doc.detached]).toEqual([10, false])
    expect(g.s.top).toBe(1500)
  })
})
