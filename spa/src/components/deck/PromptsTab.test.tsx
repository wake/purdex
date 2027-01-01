// The "my messages" tab, drawn inside the real sidebar (spec §4.3).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SessionSidebar } from './SessionSidebar'
import { emptyDoc } from '../../lib/conversations/model'
import { ConversationApiError, type PromptEntry, type PromptsPage } from '../../lib/conversations/api'
import { findKey } from '../../lib/conversations/find-memory'
import { userUnitId } from '../../lib/conversations/find-units'
import { forgetJumpsOfPane, readJump, takeEnd, wantEnd } from '../../lib/conversations/jump-memory'
import { forgetSidebar, openSidebarTab, readSidebar, rebindSidebar, setSidebarList } from '../../lib/conversations/sidebar-memory'
import type { ConversationItem, Snapshot, Turn } from '../../lib/conversations/types'
import { formatHandoffTime } from '../../lib/relay/handoff-time'
import { resetConversationStore, useConversationStore, type ConversationEntry } from '../../stores/useConversationStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import type { PagedList } from './usePagedList'

const fetchPrompts = vi.hoisted(() => vi.fn())
const fetchSnapshot = vi.hoisted(() => vi.fn())
vi.mock('../../lib/conversations/api', async (orig) => ({
  ...(await orig<typeof import('../../lib/conversations/api')>()), fetchPrompts, fetchConversationSnapshot: fetchSnapshot,
}))
vi.mock('../../lib/conversations/ws', () => ({ openConversationSocket: () => ({ close: () => {} }) }))
const realJumpTo = useConversationStore.getState().jumpTo

const P = 'pane-prompts'
const B = 'h\0s1'
const KEY = findKey(P, 's1')
const t = useI18nStore.getState().t

const OLD = new Date(2020, 0, 2, 3, 4).getTime()
const NOW = Date.now()
const prompt = (id: string, turn_index: number, text: string, at = NOW): PromptEntry => ({ id, turn_index, item_index: 0, at, source: 'user', text })
const PAGE: PromptsPage = { prompts: [prompt('u9', 9, 'newest words'), prompt('u1', 1, 'old words', OLD)] }

const user = (id: string, index: number, text: string, source = 'user') => ({ type: 'user', id, at: NOW, index, text, source }) as ConversationItem
const turn = (index: number, ...items: ConversationItem[]): Turn => ({ id: `t${index}`, index, started_at: 1, outcome: 'done', items })
const setTurns = (turns: Turn[]) => {
  const entry: ConversationEntry = { doc: { ...emptyDoc(), turns }, status: 'live', reason: '', paging: false, subagents: {} }
  act(() => useConversationStore.setState({ byKey: { [B]: entry } }))
}

const jumpTo = vi.fn<(h: string, s: string, id: string) => Promise<string>>()
const rows = () => screen.queryAllByTestId('prompt-row')
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
const mount = async (width = 1000) => {
  render(<SessionSidebar paneKey={P} binding={B} hostId="h" sessionId="s1" visible widthOverride={width}><div /></SessionSidebar>)
  await flush()
}
const click = async (text: string) => {
  fireEvent.click(screen.getByText(text))
  await flush()
}

beforeEach(() => {
  fetchPrompts.mockReset().mockResolvedValue(PAGE)
  jumpTo.mockReset().mockResolvedValue('ok')
  forgetSidebar(P); forgetJumpsOfPane(P)
  useLayoutStore.setState({ sessionSidebarHidden: false })
  useNexHostStore.setState({ byHost: { h: { daemonCapabilities: ['conversations.prompts.v1'] } } } as never)
  useConversationStore.setState({ byKey: {}, jumpTo })
  setTurns([turn(9, user('u9', 0, 'newest words'))])
  openSidebarTab(P, B, 'prompts')
})
afterEach(() => { cleanup(); vi.useRealTimers(); useNexHostStore.setState({ byHost: {} }) })

describe('PromptsTab', () => {
  it('draws each prompt as its time and the start of its text, newest at the bottom', async () => {
    await mount()
    expect(fetchPrompts).toHaveBeenCalledTimes(1)
    expect(fetchPrompts.mock.calls[0].slice(0, 2)).toEqual(['h', 's1'])
    expect(fetchPrompts.mock.calls[0][2]).toMatchObject({ limit: 100 })
    expect(rows().map((r) => r.textContent)).toEqual([
      `${formatHandoffTime(OLD, Date.now())}old words`,
      `${formatHandoffTime(NOW, Date.now())}newest words`,
    ])
  })

  it('the top says it is loading while there is a cursor, and the start of the conversation when there is none', async () => {
    fetchPrompts.mockResolvedValueOnce({ ...PAGE, cursor: 'c1' }).mockReturnValue(new Promise(() => {}))
    await mount()
    expect(screen.getByText(t('deck.paging'))).toBeTruthy()
    cleanup(); forgetSidebar(P); openSidebarTab(P, B, 'prompts')
    fetchPrompts.mockReset().mockResolvedValue(PAGE)
    await mount()
    expect(screen.getByText(t('deck.history_start'))).toBeTruthy()
    expect(screen.queryByText(t('deck.paging'))).toBeNull()
  })

  it('a newer message of the loaded conversation appears at the bottom, once, without asking the daemon', async () => {
    await mount()
    setTurns([
      turn(0, user('u0', 0, 'older than the list')),
      turn(9, user('u9', 0, 'newest words')),
      turn(10, user('u10', 0, 'just sent', 'queued'), user('p', 1, 'from a peer', 'peer')),
    ])
    expect(rows().map((r) => r.textContent?.replace(/^[\d: -]+/, ''))).toEqual(['old words', 'newest words', 'just sent'])
    setTurns([turn(10, user('u10', 0, 'just sent', 'queued'))])
    expect(rows()).toHaveLength(3)
    expect(fetchPrompts).toHaveBeenCalledTimes(1)
  })

  it('a row whose message is in a loaded turn goes through jumpTo too, and jumps once that is ok', async () => {
    await mount()
    await click('newest words')
    expect(jumpTo).toHaveBeenCalledWith('h', 's1', 'u9')
    expect(readJump(KEY)).toMatchObject({ unitId: userUnitId('u9'), turnIndex: 9 })
  })

  it('a row whose message is not loaded asks for its window first, and jumps once that is ok', async () => {
    let done!: (r: string) => void
    jumpTo.mockReturnValue(new Promise((r) => { done = r }))
    await mount()
    await click('old words')
    expect(jumpTo).toHaveBeenCalledWith('h', 's1', 'u1')
    expect(readJump(KEY)).toBeNull()
    await act(async () => { done('ok') })
    expect(readJump(KEY)).toMatchObject({ unitId: userUnitId('u1'), turnIndex: 1 })
  })

  // #4567: the click is the later action from the moment it is made, not from the moment its jump answers (or fails)
  it.each([['is still being read', () => new Promise<string>(() => {})], ['answers not_ready', async () => 'not_ready']])(
    'a click whose jump %s voids a pending "take me to the end"', async (_name, answer) => {
      jumpTo.mockImplementation(answer)
      await mount()
      wantEnd(KEY)
      await click('old words')
      expect(takeEnd(KEY)).toBe(false)
    })

  it.each(['item_not_found', 'item_not_shown'])('%s says so under the row and jumps nowhere', async (code) => {
    jumpTo.mockResolvedValue(code)
    await mount()
    await click('old words')
    expect(readJump(KEY)).toBeNull()
    expect(rows()[0].textContent).toContain(t('panel.gone'))
    expect(rows()[1].textContent).not.toContain(t('panel.gone'))
  })

  it.each(['superseded', 'not_ready', 'network', 'not_open'])('%s jumps nowhere and shows nothing', async (code) => {
    jumpTo.mockResolvedValue(code)
    await mount()
    await click('old words')
    expect(readJump(KEY)).toBeNull()
    expect(screen.queryByText(t('panel.gone'))).toBeNull()
  })

  it('an older jump that answers superseded does not override the later one', async () => {
    let done!: (r: string) => void
    jumpTo.mockReturnValueOnce(new Promise((r) => { done = r }))
    await mount()
    await click('old words')
    await click('newest words')
    await act(async () => { done('superseded') })
    expect(readJump(KEY)).toMatchObject({ unitId: userUnitId('u9') })
  })

  it('with the real store, a loaded row clicked while an older window is being read keeps the window and the jump', async () => {
    const snap = (tn: Turn): Snapshot => ({
      conversation: {
        key: { host_id: 'h', provider: 'claude', session_id: 's1' }, backend: 'terminal', provider: 'claude', title: 'T', status: 'idle',
        capabilities: { source: 'transcript' }, turns: [tn],
      },
      header: { title: 'T', status: 'idle', backend: 'terminal', live: true },
      window: { first_index: tn.index, last_index: tn.index, total_turns: 10, has_more_before: true },
      cursor: 'e:1',
    })
    let answer!: (s: Snapshot) => void
    fetchSnapshot.mockReset().mockResolvedValueOnce(snap(turn(9, user('u9', 0, 'newest words'))))
      .mockReturnValueOnce(new Promise<Snapshot>((r) => { answer = r }))
    useConversationStore.setState({ byKey: {}, jumpTo: realJumpTo })
    try {
      await act(async () => { useConversationStore.getState().acquire('h', 's1') })
      await mount()
      await click('old words')
      expect(fetchSnapshot).toHaveBeenCalledTimes(2)
      await click('newest words')
      await act(async () => { answer(snap(turn(1, user('u1', 0, 'old words')))) })
      expect(useConversationStore.getState().byKey[B].doc.turns.map((tn) => tn.id)).toEqual(['t9'])
      expect(readJump(KEY)).toMatchObject({ unitId: userUnitId('u9'), turnIndex: 9 })
    } finally {
      cleanup()
      act(() => resetConversationStore())
    }
  })

  it('a narrow pane collapses the content after the jump; a wide one keeps it', async () => {
    await mount(1000)
    await click('newest words')
    expect(readSidebar(P, B).tab).toBe('prompts')
    cleanup()
    await mount(600)
    await click('newest words')
    expect(readSidebar(P, B).tab).toBeNull()
  })

  it('a narrow pane is not collapsed when another tab was opened while the jump was out', async () => {
    let done!: (r: string) => void
    jumpTo.mockReturnValue(new Promise((r) => { done = r }))
    await mount(600)
    await click('old words')
    act(() => openSidebarTab(P, B, 'search'))
    await act(async () => { done('ok') })
    expect(readSidebar(P, B).tab).toBe('search')
    expect(readJump(KEY)).toMatchObject({ unitId: userUnitId('u1'), turnIndex: 1 })
  })

  it('a narrow pane is not collapsed by the jump of an instance that is gone, after my messages was opened again', async () => {
    let done!: (r: string) => void
    jumpTo.mockReturnValue(new Promise((r) => { done = r }))
    await mount(600)
    await click('old words')
    cleanup()
    act(() => openSidebarTab(P, B, 'prompts'))
    await mount(600)
    await act(async () => { done('ok') })
    expect(readSidebar(P, B).tab).toBe('prompts')
    expect(readJump(KEY)).toMatchObject({ unitId: userUnitId('u1'), turnIndex: 1 })
  })

  const marked = () => rows().filter((r) => r.querySelector('[aria-current]')).map((r) => r.getAttribute('data-row-id'))
  /** A jump the test answers itself. */
  const pending = () => {
    let done!: (r: string) => void
    jumpTo.mockReturnValue(new Promise((r) => { done = r }))
    return (r: string) => act(async () => { done(r) })
  }

  it('the hint stands above the list', async () => {
    await mount()
    expect(screen.getByText(t('deck.history_start')).compareDocumentPosition(rows()[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('rows wear the colours of the person\'s block: a purple line between them, its tint on hover and focus, its frame on the one last jumped to', async () => {
    await mount()
    expect(rows()[0].parentElement!.className).toContain('divide-purple-500/30')
    const [old, newest] = rows().map((r) => r.querySelector('button')!)
    expect(old).toHaveClass('hover:bg-[#8b5cf6]/20', 'focus-visible:bg-[#8b5cf6]/20')
    expect(old.className).not.toContain('ring-purple-500')
    expect(old.firstElementChild!.className).toContain('var(--color-purple-500)')
    expect(old.firstElementChild).toHaveClass('group-hover:text-text-primary', 'group-focus-visible:text-text-primary')
    await click('newest words')
    expect(newest).toHaveClass('bg-[#8b5cf6]/20', 'ring-1', 'ring-purple-500', 'ring-inset')
    expect(newest.getAttribute('aria-current')).toBe('true')
    expect(newest.firstElementChild).toHaveClass('text-text-primary')
    expect(newest.firstElementChild!.className).not.toContain('color-mix')
    expect(old.getAttribute('aria-current')).toBeNull()
  })

  it('the last one jumped to is still marked after the tab is opened again, and not in another conversation', async () => {
    await mount()
    await click('old words')
    await click('newest words')
    cleanup()
    await mount()
    expect(marked()).toEqual(['u9'])
    act(() => rebindSidebar(P, 'h\0s2'))
    expect(readSidebar(P, 'h\0s2').marked).toBeUndefined()
  })

  it.each(['item_not_found', 'superseded'])('a jump answered %s marks nothing', async (code) => {
    jumpTo.mockResolvedValue(code)
    await mount()
    await click('old words')
    expect(marked()).toEqual([])
  })

  it('a jump that answers after the conversation changed writes nothing into the new one', async () => {
    const done = pending()
    await mount()
    await click('old words')
    act(() => { rebindSidebar(P, 'h\0s2') })
    const now = readSidebar(P, 'h\0s2')
    await done('ok')
    expect(readSidebar(P, 'h\0s2')).toBe(now)
  })

  it('nor when the pane is back on the same conversation: its mark was cleared in between', async () => {
    const done = pending()
    await mount()
    await click('old words')
    act(() => { rebindSidebar(P, 'h\0s2'); rebindSidebar(P, B); openSidebarTab(P, B, 'prompts') })
    await flush()
    expect(rows()).toHaveLength(2)
    await done('ok')
    expect(readSidebar(P, B).marked).toBeUndefined()
  })

  it('the list of the same conversation read again meanwhile does not lose the mark', async () => {
    const done = pending()
    await mount()
    await click('old words')
    act(() => setSidebarList(P, B, 'prompts', undefined))
    await flush()
    expect(rows()).toHaveLength(2)
    await done('ok')
    expect(readSidebar(P, B).marked).toBe('u1')
  })

  it('a jump that answers after another tab was opened still marks its row', async () => {
    const done = pending()
    await mount()
    await click('old words')
    act(() => openSidebarTab(P, B, 'search'))
    await done('ok')
    expect(readSidebar(P, B)).toMatchObject({ tab: 'search', marked: 'u1' })
  })

  it.each([[1000, 600, null], [600, 1000, 'prompts']])('the pane went from %i to %i wide while the jump was out: the width now decides', async (from, to, tab) => {
    const done = pending()
    const at = (width: number) => <SessionSidebar paneKey={P} binding={B} hostId="h" sessionId="s1" visible widthOverride={width}><div /></SessionSidebar>
    const { rerender } = render(at(from))
    await flush()
    await click('old words')
    rerender(at(to))
    await done('ok')
    expect(readSidebar(P, B).tab).toBe(tab)
  })

  it('the list scroll is remembered and restored', async () => {
    // taller than the box, or 40 would be "at the bottom"
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(900)
    await mount()
    const box = screen.getByTestId('session-sidebar-scroll')
    box.scrollTop = 40
    fireEvent.scroll(box)
    cleanup()
    await mount()
    expect(screen.getByTestId('session-sidebar-scroll').scrollTop).toBe(40)
    expect(rows()).toHaveLength(2)
    expect(fetchPrompts).toHaveBeenCalledTimes(2) // the first batch, and the check against the daemon's newest on the second mount
    vi.restoreAllMocks()
  })
})

// The list against the daemon's newest batch (spec §4.3). A request without a cursor waits in `asks` until the test answers it; one with a
// cursor (the next older batch) never answers, unless the test refuses it (`refuse`).
describe('PromptsTab, kept in step with the daemon', () => {
  interface Ask { signal: AbortSignal; resolve: (p: PromptsPage) => void; reject: (e: unknown) => void }
  let asks: Ask[]
  let refuse: (e: unknown) => void
  const d = (id: string, turn_index: number) => prompt(id, turn_index, id)
  const own = (id: string, index: number, source = 'user') => turn(index, user(id, 0, id, source))
  const CACHED = [d('d1', 1), d('d0', 0)]
  const LATEST = [d('w9', 9), d('w8', 8), d('m7', 7), d('m6', 6), ...CACHED]
  const FAR = [d('w9', 9), d('w8', 8), d('m7', 7)]
  const W = [own('w8', 8), own('w9', 9)]
  const stored = () => readSidebar(P, B).lists.prompts as PagedList<PromptEntry> | undefined
  const ids = () => stored()?.items.map((r) => r.id)
  const doc = () => useConversationStore.getState().byKey[B].doc
  const settle = async () => { for (let i = 0; i < 4; i++) await flush() }
  const land = async (i: number, prompts: PromptEntry[], cursor?: string) => { asks[i].resolve({ prompts, cursor }); await settle() }
  /** A new window of the conversation: the generation goes up. */
  const regen = async (detached = false) => {
    const e = useConversationStore.getState().byKey[B]
    act(() => useConversationStore.setState({ byKey: { [B]: { ...e, doc: { ...e.doc, detached, generation: e.doc.generation + 1 } } } }))
    await settle()
  }
  /** The tab was read while the daemon's newest was d1 and closed; the conversation went on, and the tab opens again with `window` loaded:
   *  the window's own messages are on top before the check (asks[1]) is answered, so the first row is not the daemon's newest. */
  const cached = async (...window: Turn[]) => {
    setTurns([own('d1', 1)])
    await mount()
    await land(0, CACHED, 'c1')
    expect(stored()).toMatchObject({ items: CACHED, cursor: 'c1', done: false })
    cleanup()
    setTurns(window)
    const top = window.map((tn) => tn.items[0].id).reverse()
    expect(doc()).toMatchObject({ generation: 0, detached: false })
    expect(doc().turns.map((tn) => tn.items[0].id).reverse()).toEqual(top)
    await mount()
    expect(ids()).toEqual([...top, 'd1', 'd0'])
    expect(asks).toHaveLength(2)
  }
  /** `cached`, then a newest batch that no longer holds d1: the list is read again and is FAR. */
  const reread = async () => {
    await cached(...W)
    await land(1, FAR, 'c9')
    expect(stored()).toBeUndefined()
    expect(rows()).toHaveLength(0)
    expect(asks).toHaveLength(3)
    await land(2, FAR)
    expect(stored()).toMatchObject({ items: FAR, cursor: null, done: true })
  }

  beforeEach(() => {
    asks = []
    fetchPrompts.mockImplementation((_h: string, _s: string, o: { cursor?: string; signal: AbortSignal }) =>
      o.cursor ? new Promise((_, reject) => { refuse = reject }) : new Promise<PromptsPage>((resolve, reject) => { asks.push({ signal: o.signal, resolve, reject }) }))
  })

  it('what the daemon has between the window and the cached rows is put in, each row once', async () => {
    await cached(...W)
    await land(1, LATEST, 'c9')
    expect(ids()).toEqual(['w9', 'w8', 'm7', 'm6', 'd1', 'd0'])
    expect(stored()).toMatchObject({ cursor: 'c1', done: false })
    expect(rows()).toHaveLength(6)
  })

  it('a newest batch without the row the daemon last answered: the old rows go and the list is read again', reread)

  it('a row of the window that the daemon does not have yet stays on top', async () => {
    await cached(...W, own('q1', 10, 'queued'))
    await land(1, LATEST)
    expect(ids()).toEqual(['q1', 'w9', 'w8', 'm7', 'm6', 'd1', 'd0'])
  })

  it('with nothing cached the first batch is the only request', async () => {
    setTurns([own('d1', 1)])
    expect(stored()).toBeUndefined()
    await mount()
    await land(0, CACHED)
    expect(ids()).toEqual(['d1', 'd0'])
    expect(fetchPrompts).toHaveBeenCalledTimes(1)
  })

  it('checks again on a new window that reaches the newest turn, and not while detached', async () => {
    await cached(...W)
    await land(1, LATEST)
    await regen()
    expect(asks).toHaveLength(3)
    await land(2, LATEST)
    await regen(true)
    await regen(true)
    expect(doc()).toMatchObject({ generation: 3, detached: true })
    expect(asks).toHaveLength(3)
    await regen()
    expect(asks).toHaveLength(4)
  })

  it('the row to match moves on: nothing new writes nothing, and one new message adds one row', async () => {
    await cached(...W)
    await land(1, LATEST)
    const merged = stored()
    await regen()
    await land(2, LATEST)
    expect(stored()).toBe(merged)
    await regen()
    await land(3, [d('n1', 11), ...LATEST])
    expect(ids()).toEqual(['n1', 'w9', 'w8', 'm7', 'm6', 'd1', 'd0'])
  })

  it('a failed check changes nothing and shows nothing; the next window checks again', async () => {
    await cached(...W)
    const before = stored()
    asks[1].reject(new Error('down'))
    await settle()
    expect(stored()).toBe(before)
    expect(rows()).toHaveLength(4)
    expect(screen.queryByText(t('panel.gone'))).toBeNull()
    expect(asks).toHaveLength(2)
    await regen()
    await land(2, LATEST)
    expect(ids()).toEqual(['w9', 'w8', 'm7', 'm6', 'd1', 'd0'])
  })

  it('unmounted before the check answers: the request is aborted and a late answer is not written', async () => {
    await cached(...W)
    const before = stored()
    cleanup()
    expect(asks[1].signal.aborted).toBe(true)
    await land(1, LATEST)
    expect(stored()).toBe(before)
  })

  it('after the list was read again, closing and opening the tab keeps the new rows', async () => {
    await reread()
    cleanup()
    await mount()
    expect(ids()).toEqual(['w9', 'w8', 'm7'])
    expect(asks).toHaveLength(4)
    await land(3, FAR)
    expect(ids()).toEqual(['w9', 'w8', 'm7'])
  })

  it('an empty newest batch changes nothing and reads nothing again', async () => {
    await cached(...W)
    const before = stored()
    await land(1, [])
    expect(stored()).toBe(before)
    expect(asks).toHaveLength(2)
  })

  /** The first batch was empty; the tab is closed and opened again, and the check (asks[1]) is out. */
  const emptied = async () => {
    setTurns([])
    await mount()
    await land(0, [])
    expect(stored()).toMatchObject({ items: [], done: true })
    cleanup()
    await mount()
    expect(asks).toHaveLength(2)
  }

  it('a list whose first batch was empty is read again once the daemon has messages', async () => {
    await emptied()
    await land(1, FAR)
    expect(asks).toHaveLength(3)
    await land(2, FAR, 'c5')
    expect(stored()).toMatchObject({ items: FAR, first: FAR[0], cursor: 'c5', done: false })
  })

  it('a list whose first batch was empty is left alone while the daemon has none', async () => {
    await emptied()
    const before = stored()
    await land(1, [])
    expect(stored()).toBe(before)
    expect(asks).toHaveLength(2)
  })

  it('a first batch that answers after its deadline, once the retry is in, changes neither the list nor what the check matches', async () => {
    vi.useFakeTimers()
    setTurns([])
    await mount()
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000) })
    expect(asks).toHaveLength(2)
    await land(1, CACHED)
    const b = stored()
    expect(b).toMatchObject({ items: CACHED, first: CACHED[0] })
    await land(0, FAR)
    expect(stored()).toBe(b)
    await regen()
    expect(asks).toHaveLength(3)
    await land(2, CACHED)
    expect(stored()).toBe(b)
  })

  it('a check that answers after the list was emptied (cursor_stale) and read again is dropped: the list is read again once', async () => {
    await cached(...W)
    const { rev } = stored()!
    refuse(new ConversationApiError(409, 'cursor_stale'))
    await settle()
    expect(asks).toHaveLength(3)
    await land(2, CACHED, 'c1')
    const again = stored()
    expect(again).toMatchObject({ first: CACHED[0], cursor: 'c1' })
    expect(again!.rev).not.toBe(rev)
    await land(1, FAR)
    expect(stored()).toBe(again)
    expect(asks).toHaveLength(3)
  })
})
