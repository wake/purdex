// The search tab, drawn inside the real sidebar (spec §4.4). The word comes from the ⌘F bar's memory (no bar is mounted here).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SessionSidebar } from './SessionSidebar'
import { emptyDoc } from '../../lib/conversations/model'
import { ConversationApiError, type SearchHit, type SearchPage } from '../../lib/conversations/api'
import { clearAllFinds, closeFind, findKey, patchFind, readFind, requestFind } from '../../lib/conversations/find-memory'
import { agentUnitId, userUnitId } from '../../lib/conversations/find-units'
import { forgetJumpsOfPane, readJump, takeEnd, wantEnd } from '../../lib/conversations/jump-memory'
import { forgetSidebar, openSidebarTab, readSidebar } from '../../lib/conversations/sidebar-memory'
import type { ConversationItem, Turn } from '../../lib/conversations/types'
import { formatHandoffTime } from '../../lib/relay/handoff-time'
import { useConversationStore, type ConversationEntry } from '../../stores/useConversationStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { useNexHostStore } from '../../stores/useNexHostStore'

const searchConversation = vi.hoisted(() => vi.fn())
vi.mock('../../lib/conversations/api', async (orig) => ({
  ...(await orig<typeof import('../../lib/conversations/api')>()), searchConversation,
}))

const P = 'pane-search'
const B = 'h\0s1'
const KEY = findKey(P, 's1')
const t = useI18nStore.getState().t

const OLD = new Date(2020, 0, 2, 3, 4).getTime()
const NOW = Date.now()
const hit = (id: string, over: Partial<SearchHit> = {}): SearchHit =>
  ({ item_id: id, turn_index: 9, item_index: 0, at: NOW, kind: 'user', source: 'user', snippet: 'the Needle here', ...over })

const user = (id: string, text: string, source = 'user') => ({ type: 'user', id, at: NOW, index: 0, text, source }) as ConversationItem
const agent = (id: string, markdown: string) => ({ type: 'agent_text', id, at: NOW, index: 1, markdown }) as ConversationItem
const turn = (index: number, ...items: ConversationItem[]): Turn => ({ id: `t${index}`, index, started_at: 1, outcome: 'done', items })
const setTurns = (turns: Turn[]) => {
  const entry: ConversationEntry = { doc: { ...emptyDoc(), turns, header: { usage: { model: 'claude-sonnet-5' } } as never }, status: 'live', reason: '', paging: false, subagents: {} }
  act(() => useConversationStore.setState({ byKey: { [B]: entry } }))
}

const jumpTo = vi.fn<(h: string, s: string, id: string) => Promise<string>>()
const rows = () => screen.queryAllByTestId('search-row')
const button = (i: number) => rows()[i].querySelector('button')!
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const calls = () => searchConversation.mock.calls.map((c) => c[2] as { q: string; cursor?: string; limit?: number; signal: AbortSignal })
const type = async (query: string, wait = 250) => { act(() => patchFind(KEY, { query })); await tick(wait) }
const el = (width = 1000, chat = false) => (
  <SessionSidebar paneKey={P} binding={B} hostId="h" sessionId="s1" visible chat={chat} widthOverride={width}><div /></SessionSidebar>
)
const mount = async (width = 1000, chat?: boolean) => { render(el(width, chat)); await tick() }
const answer = (results: SearchHit[], cursor?: string): SearchPage => ({ results, cursor })
const click = async (i = 0) => { fireEvent.click(button(i)); await tick() }

beforeEach(() => {
  vi.useFakeTimers()
  searchConversation.mockReset().mockResolvedValue(answer([hit('u9')]))
  jumpTo.mockReset().mockResolvedValue('ok')
  forgetSidebar(P); forgetJumpsOfPane(P); clearAllFinds()
  useLayoutStore.setState({ sessionSidebarHidden: false })
  useNexHostStore.setState({ byHost: { h: { daemonCapabilities: ['conversations.search.v1', 'conversations.prompts.v1'] } } } as never)
  useConversationStore.setState({ byKey: {}, jumpTo })
  setTurns([turn(9, user('u9', 'the needle is here'), agent('a9', 'see [this](http://x.test/needle)'))])
  requestFind(KEY)
  openSidebarTab(P, B, 'search')
})
afterEach(() => { cleanup(); vi.useRealTimers(); useNexHostStore.setState({ byHost: {} }) })

describe('SearchTab: asking', () => {
  it('asks 250 ms after the typing stops, with the normalized word', async () => {
    await mount()
    act(() => patchFind(KEY, { query: 'ne' }))
    await tick(200)
    act(() => patchFind(KEY, { query: '  nee\u0301 ' }))
    await tick(249)
    expect(searchConversation).not.toHaveBeenCalled()
    await tick(1)
    expect(calls().map((c) => [c.q, c.cursor, c.limit])).toEqual([['ne\u00e9', undefined, 30]])
    expect(searchConversation.mock.calls[0].slice(0, 2)).toEqual(['h', 's1'])
  })

  it('a mount with a word that has no list waits the pause as typing does', async () => {
    patchFind(KEY, { query: 'needle' })
    await mount()
    await tick(249)
    expect(searchConversation).not.toHaveBeenCalled()
    await tick(1)
    expect(searchConversation).toHaveBeenCalledTimes(1)
  })

  it('a word too short asks nothing and empties the list, and going back to the old word asks again', async () => {
    await mount()
    await type('needle')
    expect(rows()).toHaveLength(1)
    await type('n', 0)
    expect(rows()).toHaveLength(0)
    expect(readSidebar(P, B).lists.search).toBeUndefined()
    expect(screen.queryByText(t('room.search.none'))).toBeNull()
    expect(screen.queryByText(t('deck.paging'))).toBeNull()
    await tick(500)
    expect(searchConversation).toHaveBeenCalledTimes(1)
    act(() => patchFind(KEY, { query: 'needle' }))
    await tick(249)
    expect(searchConversation).toHaveBeenCalledTimes(1)
    await tick(1)
    expect(searchConversation).toHaveBeenCalledTimes(2)
  })

  it('over 256 code points is not sent; 256 is', async () => {
    await mount()
    await type('\u{20000}'.repeat(257))
    expect(searchConversation).not.toHaveBeenCalled()
    await type('\u{20000}'.repeat(256))
    expect(searchConversation).toHaveBeenCalledTimes(1)
  })

  it('a new word aborts the old request, and its late answer is not shown', async () => {
    let late!: (p: SearchPage) => void
    searchConversation.mockReturnValueOnce(new Promise((r) => { late = r })).mockResolvedValue(answer([hit('new', { snippet: 'second word' })]))
    await mount()
    await type('first')
    await type('second')
    expect(calls()[0].signal.aborted).toBe(true)
    await act(async () => { late(answer([hit('old', { snippet: 'first word' })])) })
    expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining('second word')])
    expect(searchConversation).toHaveBeenCalledTimes(2)
    expect(readSidebar(P, B).lists.search).toMatchObject({ key: 'second' })
  })

  it('an empty batch with a cursor asks the next one by itself', async () => {
    searchConversation.mockResolvedValueOnce(answer([], 'c1')).mockResolvedValue(answer([hit('u9')]))
    await mount()
    await type('needle')
    expect(calls().map((c) => c.cursor)).toEqual([undefined, 'c1'])
    expect(rows()).toHaveLength(1)
  })

  it.each([[409, 'cursor_stale'], [400, 'bad_cursor']])('%s %s starts the search over', async (status, code) => {
    searchConversation.mockResolvedValueOnce(answer([hit('u9')], 'c1')).mockRejectedValueOnce(new ConversationApiError(status, code))
    await mount()
    await type('needle')
    await tick()
    expect(calls().map((c) => c.cursor)).toEqual([undefined, 'c1', undefined])
  })

  it('503 busy asks the same word again', async () => {
    searchConversation.mockRejectedValueOnce(new ConversationApiError(503, 'busy'))
    await mount()
    await type('needle')
    expect(screen.getByText(t('deck.paging'))).toBeTruthy()
    await tick(1000)
    expect(calls().map((c) => c.q)).toEqual(['needle', 'needle'])
    expect(rows()).toHaveLength(1)
  })

  const content = () => screen.getByTestId('session-sidebar-scroll').textContent

  it.each([[400, 'query_too_short'], [400, 'query_too_long'], [403, 'forbidden'], [404, 'not_found']])('%s %s is asked once and draws nothing', async (status, code) => {
    searchConversation.mockRejectedValue(new ConversationApiError(status, code))
    await mount()
    await type('needle')
    await tick(30_000)
    expect(searchConversation).toHaveBeenCalledTimes(1)
    expect(content()).toBe('')
  })

  it('a refusal stays with its list: another rail tab and back asks nothing and draws nothing', async () => {
    searchConversation.mockRejectedValue(new ConversationApiError(404, 'not_found'))
    await mount()
    await type('needle')
    act(() => openSidebarTab(P, B, 'prompts'))
    act(() => openSidebarTab(P, B, 'search'))
    await tick(30_000)
    expect(searchConversation).toHaveBeenCalledTimes(1)
    expect(content()).toBe('')
  })

  it('a later batch refused: the rows stay, the end says nothing, and it is not asked again', async () => {
    searchConversation.mockResolvedValueOnce(answer([hit('u9'), hit('a9')], 'c1')).mockRejectedValue(new ConversationApiError(403, 'forbidden'))
    await mount()
    await type('needle')
    await tick(30_000)
    expect(rows()).toHaveLength(2)
    for (const key of ['deck.paging', 'deck.history_start', 'room.search.none']) expect(screen.queryByText(t(key))).toBeNull()
    expect(searchConversation).toHaveBeenCalledTimes(2)
  })

  it('a word refused by one host still searches on another', async () => {
    searchConversation.mockRejectedValueOnce(new ConversationApiError(404, 'not_found'))
    await mount()
    await type('needle')
    cleanup()
    useNexHostStore.setState({ byHost: { h2: { daemonCapabilities: ['conversations.search.v1'] } } } as never)
    const other = 'h2\0s1'
    openSidebarTab(P, other, 'search')
    render(<SessionSidebar paneKey={P} binding={other} hostId="h2" sessionId="s1" visible widthOverride={1000}><div /></SessionSidebar>)
    await tick(250)
    expect(rows()).toHaveLength(1)
  })

})

describe('SearchTab: rows', () => {
  it('each row has its time, who said it, and every hit of the word marked whatever its case', async () => {
    searchConversation.mockResolvedValue(answer([
      hit('u9', { snippet: 'a NEEDLE and a needle' }),
      hit('a9', { kind: 'agent', source: undefined, at: OLD }),
      hit('p', { source: 'peer', from: { kind: 'peer', name: 'freya' } }),
      hit('b', { source: 'background' }),
      hit('s', { source: 'schedule' }),
      hit('q', { source: 'queued' }),
    ]))
    await mount()
    await type('Needle')
    const who = rows().map((r) => r.querySelector('[data-testid="search-who"]')!)
    const you = t('deck.user.you', { time: '' }).replace(/[\s·]+$/, '')
    expect([0, 2, 3, 4, 5].map((i) => who[i].textContent)).toEqual([you, 'freya', t('deck.user.background'), t('deck.user.schedule'), you])
    expect(you).not.toContain('·')
    expect(who[1].querySelector('[data-testid="model-icon-sonnet"]')).not.toBeNull()
    expect(rows()[0].textContent).toContain(formatHandoffTime(NOW, Date.now()))
    expect(rows()[1].textContent).toContain(formatHandoffTime(OLD, Date.now()))
    expect([...rows()[0].querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['NEEDLE', 'needle'])
    expect(rows()[0].textContent).toContain('a NEEDLE and a needle')
  })

  it('the end says: looking, the start of the conversation, or no results', async () => {
    searchConversation.mockResolvedValueOnce(answer([hit('u9')], 'c1')).mockReturnValueOnce(new Promise(() => {}))
    await mount()
    await type('needle')
    expect(screen.getByText(t('deck.paging'))).toBeTruthy()
    searchConversation.mockResolvedValueOnce(answer([hit('u9')]))
    await type('here')
    expect(screen.getByText(t('deck.history_start'))).toBeTruthy()
    searchConversation.mockResolvedValueOnce(answer([]))
    await type('nothing')
    expect(screen.getByText(t('room.search.none'))).toBeTruthy()
    expect(screen.queryByText(t('deck.history_start'))).toBeNull()
  })

  it('another rail tab and back: the list is still there and is not asked again', async () => {
    await mount()
    await type('needle')
    act(() => openSidebarTab(P, B, 'prompts'))
    expect(rows()).toHaveLength(0)
    act(() => openSidebarTab(P, B, 'search'))
    await tick(1000)
    expect(rows()).toHaveLength(1)
    cleanup()
    await mount()
    await tick(1000)
    expect(rows()).toHaveLength(1)
    expect(searchConversation).toHaveBeenCalledTimes(1)
  })
})

describe('SearchTab: a click', () => {
  const search = async (results: SearchHit[], width?: number, chat?: boolean) => {
    searchConversation.mockResolvedValue(answer(results))
    await mount(width, chat)
    await type('needle')
  }

  it('a hit the drawn text holds makes the bar go there, with no jump of its own', async () => {
    await search([hit('u9')])
    await click()
    expect(jumpTo).toHaveBeenCalledWith('h', 's1', 'u9')
    expect(readFind(KEY)).toMatchObject({ seek: 1, sel: { unitId: userUnitId('u9'), ordinal: 0 } })
    expect(readJump(KEY)).toBeNull()
  })

  it('a hit the drawn text does not hold (only in a link URL) jumps to the item', async () => {
    await search([hit('a9', { kind: 'agent', source: undefined })])
    await click()
    expect(readJump(KEY)).toMatchObject({ unitId: agentUnitId('a9'), turnIndex: 9 })
    expect(readFind(KEY).seek).toBe(0)
  })

  it('a hit not in the loaded turns reads its window first', async () => {
    let done!: (r: string) => void
    jumpTo.mockReturnValue(new Promise((r) => { done = r }))
    await search([hit('u1', { turn_index: 1 })])
    await click()
    expect(readFind(KEY).seek).toBe(0)
    expect(readJump(KEY)).toBeNull()
    setTurns([turn(1, user('u1', 'an old needle'))])
    await act(async () => { done('ok') })
    expect(readFind(KEY)).toMatchObject({ seek: 1, sel: { unitId: userUnitId('u1') } })
    expect(readJump(KEY)).toBeNull()
  })

  it.each(['item_not_found', 'item_not_shown'])('%s says so under the row and goes nowhere', async (code) => {
    jumpTo.mockResolvedValue(code)
    await search([hit('u9')])
    await click()
    expect(rows()[0].textContent).toContain(t('panel.gone'))
    expect(readFind(KEY).seek).toBe(0)
    expect(readJump(KEY)).toBeNull()
  })

  it.each(['superseded', 'not_ready'])('%s goes nowhere and shows nothing', async (code) => {
    jumpTo.mockResolvedValue(code)
    await search([hit('u9')])
    await click()
    expect(rows()[0].textContent).not.toContain(t('panel.gone'))
    expect(readFind(KEY).seek).toBe(0)
    expect(readJump(KEY)).toBeNull()
  })

  it('in the chat a peer line has no unit: it jumps to the turn', async () => {
    setTurns([turn(9, user('p', 'needle from a peer', 'peer'))])
    await search([hit('p', { source: 'peer' })], 1000, true)
    await click()
    expect(readJump(KEY)).toMatchObject({ unitId: userUnitId('p'), turnIndex: 9 })
    expect(readFind(KEY).seek).toBe(0)
  })

  it('in the deck the same peer message is a unit the bar goes to', async () => {
    setTurns([turn(9, user('p', 'needle from a peer', 'peer'))])
    await search([hit('p', { source: 'peer' })])
    await click()
    expect(readFind(KEY)).toMatchObject({ seek: 1, sel: { unitId: userUnitId('p') } })
  })

  it('a narrow pane collapses the content after the jump; a wide one keeps it', async () => {
    await search([hit('u9')], 1000)
    await click()
    expect(readSidebar(P, B).tab).toBe('search')
    cleanup()
    await mount(600)
    await click()
    expect(readSidebar(P, B).tab).toBeNull()
  })

  it('a narrow pane is not collapsed when another tab was opened while the jump was out', async () => {
    let done!: (r: string) => void
    jumpTo.mockReturnValue(new Promise((r) => { done = r }))
    await search([hit('u9')], 600)
    await click()
    act(() => openSidebarTab(P, B, 'prompts'))
    await act(async () => { done('ok') })
    expect(readSidebar(P, B).tab).toBe('prompts')
    expect(readFind(KEY).seek).toBe(0)
  })

  it('the word changed while the jump was out: the bar stays, the jump is still asked, nothing collapses', async () => {
    let done!: (r: string) => void
    jumpTo.mockReturnValue(new Promise((r) => { done = r }))
    await search([hit('u9')], 600)
    await click()
    await type('here')
    await act(async () => { done('ok') })
    expect(readFind(KEY)).toMatchObject({ seek: 0, sel: null })
    expect(readJump(KEY)).toMatchObject({ unitId: userUnitId('u9'), turnIndex: 9 })
    expect(readSidebar(P, B).tab).toBe('search')
  })

  it.each([
    ['the bar is closed', () => closeFind(KEY)],
    ['the tab is left', () => openSidebarTab(P, B, 'prompts')],
  ])('%s while the jump is out: no seek, the jump is still asked', async (_n, leave) => {
    let done!: (r: string) => void
    jumpTo.mockReturnValue(new Promise((r) => { done = r }))
    await search([hit('u9')])
    await click()
    act(leave)
    await tick()
    expect(rows()).toHaveLength(0)
    await act(async () => { done('ok') })
    expect(readFind(KEY).seek).toBe(0)
    expect(readJump(KEY)).toMatchObject({ unitId: userUnitId('u9'), turnIndex: 9 })
  })

  it('a narrow pane is not collapsed by the jump of an instance that is gone', async () => {
    let done!: (r: string) => void
    jumpTo.mockReturnValue(new Promise((r) => { done = r }))
    await search([hit('u9')], 600)
    await click()
    cleanup()
    await mount(600)
    await act(async () => { done('ok') })
    expect(readSidebar(P, B).tab).toBe('search')
    expect(readFind(KEY).seek).toBe(0)
    expect(readJump(KEY)).toMatchObject({ unitId: userUnitId('u9') })
  })
})

// #4567: also on the path that ends in `seekFind`, which asks jump-memory for nothing
describe('SearchTab: a click is the later action', () => {
  it('voids a pending "take me to the end" at once, before the jump answers', async () => {
    jumpTo.mockReturnValue(new Promise(() => {}))
    await mount()
    await type('needle')
    wantEnd(KEY)
    await click()
    expect(takeEnd(KEY)).toBe(false)
  })

  it('and stays void when the hit goes to the ⌘F bar', async () => {
    await mount()
    await type('needle')
    wantEnd(KEY)
    const { seek } = readFind(KEY)
    await click()
    expect(readFind(KEY).seek).toBe(seek + 1)
    expect(takeEnd(KEY)).toBe(false)
  })
})
