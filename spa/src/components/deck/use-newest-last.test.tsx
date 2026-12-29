// Where "my messages" stands (spec 2026-12-30 §5): newest at the bottom, older batches put in above without moving what is on screen.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SessionSidebar } from './SessionSidebar'
import { emptyDoc } from '../../lib/conversations/model'
import { ConversationApiError, type PromptEntry, type PromptsPage } from '../../lib/conversations/api'
import { forgetSidebar, openSidebarTab, readSidebar, setSidebarList } from '../../lib/conversations/sidebar-memory'
import type { ConversationItem, Turn } from '../../lib/conversations/types'
import { useConversationStore, type ConversationEntry } from '../../stores/useConversationStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { useNexHostStore } from '../../stores/useNexHostStore'

const fetchPrompts = vi.hoisted(() => vi.fn())
vi.mock('../../lib/conversations/api', async (orig) => ({ ...(await orig<typeof import('../../lib/conversations/api')>()), fetchPrompts }))

const P = 'pane-newest'
const B = 'h\0s1'
const t = useI18nStore.getState().t

// jsdom has no layout: the box is 200 px high, a row 100 px, the hint above the list 40 px while loading and 20 px at the start.
const ROW = 100
let view = 200
const isBox = (el: Element) => el.getAttribute('data-testid') === 'session-sidebar-scroll'
const rowsIn = (el: Element) => [...el.querySelectorAll('[data-testid="prompt-row"]')]
const hint = (el: Element) => (el.textContent!.includes(t('deck.paging')) ? 40 : 20)
/** What a re-wrap adds to the content. */
let wrapped = 0
const height = (el: Element) => hint(el) + rowsIn(el).length * ROW + wrapped
let tops: WeakMap<Element, number>
let resize: () => void

interface Ask { cursor?: string; resolve: (p: PromptsPage) => void; reject: (e: unknown) => void }
let asks: Ask[]

const p = (n: number): PromptEntry => ({ id: `u${n}`, turn_index: n, item_index: 0, at: 1, source: 'user', text: `m${n}` })
/** A batch as the daemon answers it, newest first. */
const batch = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => p(from - i))
const turn = (n: number): Turn => ({ id: `t${n}`, index: n, started_at: 1, outcome: 'done', items: [{ type: 'user', id: `u${n}`, at: 1, index: 0, text: `m${n}`, source: 'user' } as ConversationItem] })
const setTurns = (turns: Turn[]) => {
  const entry: ConversationEntry = { doc: { ...emptyDoc(), turns }, status: 'live', reason: '', paging: false, subagents: {} }
  act(() => useConversationStore.setState({ byKey: { [B]: entry } }))
}
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); await Promise.resolve() }) }
const land = async (i: number, prompts: PromptEntry[], cursor?: string) => { asks[i].resolve({ prompts, cursor }); await settle() }
const older = () => asks.filter((a) => a.cursor)
const mount = async () => {
  render(<SessionSidebar paneKey={P} binding={B} hostId="h" sessionId="s1" visible widthOverride={1000}><div /></SessionSidebar>)
  await settle()
}
const box = () => screen.getByTestId('session-sidebar-scroll')
const atBottom = () => height(box()) - view
const memory = () => readSidebar(P, B).scroll.prompts
const scrollTo = async (top: number) => { box().scrollTop = top; fireEvent.scroll(box()); await settle() }
/** Where the row stands on screen. */
const seenAt = (id: string) => rowsIn(box()).find((r) => r.getAttribute('data-row-id') === id)!.getBoundingClientRect().top
/** The first batch u9…u5 with more behind it, standing at the bottom. */
const opened = async (from = 9, to = 5) => { await mount(); await land(0, batch(from, to), 'c1') }

beforeEach(() => {
  asks = []
  wrapped = 0
  view = 200
  tops = new WeakMap()
  fetchPrompts.mockReset().mockImplementation((_h: string, _s: string, o: { cursor?: string }) =>
    new Promise<PromptsPage>((resolve, reject) => { asks.push({ cursor: o.cursor, resolve, reject }) }))
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) { return isBox(this) ? height(this) : 0 })
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) { return isBox(this) ? view : 0 })
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) { return tops.get(this) ?? 0 })
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, v: number) {
    tops.set(this, isBox(this) ? Math.max(0, Math.min(v, height(this) - view)) : v)
  })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const el = this.closest('[data-testid="session-sidebar-scroll"]')
    const i = el ? rowsIn(el).indexOf(this) : -1
    const top = el && i >= 0 ? hint(el) + i * ROW - (tops.get(el) ?? 0) : 0
    return { top, bottom: i >= 0 ? top + ROW : 0, width: 0, height: 0 } as DOMRect
  })
  vi.stubGlobal('ResizeObserver', class { constructor(c: () => void) { resize = c } observe() {} disconnect() {} unobserve() {} })
  forgetSidebar(P)
  useLayoutStore.setState({ sessionSidebarHidden: false })
  useNexHostStore.setState({ byHost: { h: { daemonCapabilities: ['conversations.prompts.v1'] } } } as never)
  useConversationStore.setState({ byKey: {} })
  setTurns([])
  openSidebarTab(P, B, 'prompts')
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); useNexHostStore.setState({ byHost: {} }) })

describe('"my messages" newest last', () => {
  it('opens at the bottom and asks for nothing older', async () => {
    await opened()
    expect(box().scrollTop).toBe(atBottom())
    expect(memory()).toBeUndefined()
    expect(asks).toHaveLength(1)
    expect(box().style.overflowAnchor).toBe('none')
  })

  it.each([['at the bottom', undefined], ['mid-list', 200]])('mounted again %s: back there, and the box not yet placed asks for nothing older', async (_n, at) => {
    await opened()
    if (at !== undefined) await scrollTo(at)
    cleanup()
    await mount()
    expect(box().scrollTop).toBe(at ?? atBottom())
    expect(older()).toHaveLength(0)
  })

  it('near the top the older batch is asked, and goes in above without moving what is on screen', async () => {
    await opened()
    await scrollTo(100)
    expect(older()).toHaveLength(1)
    const before = seenAt('u5')
    await land(1, batch(4, 3), 'c2')
    expect(seenAt('u5')).toBe(before)
    expect(memory()).toBe(box().scrollTop)
    await scrollTo(60)
    const again = seenAt('u3')
    await land(2, batch(2, 1)) // the last one: the hint above changes height too
    expect(screen.getByText(t('deck.history_start'))).toBeTruthy()
    expect(seenAt('u3')).toBe(again)
    expect(asks).toHaveLength(3)
  })

  it('rows added above and below in one change keep the place', async () => {
    await opened()
    await scrollTo(150)
    const before = seenAt('u6')
    const list = readSidebar(P, B).lists.prompts as { items: PromptEntry[] }
    act(() => setSidebarList(P, B, 'prompts', { ...list, items: [p(10), ...list.items, p(4)] }))
    expect(seenAt('u6')).toBe(before)
  })

  it('the row the reader was on is gone: nothing is made up', async () => {
    await opened()
    await scrollTo(150)
    const list = readSidebar(P, B).lists.prompts as { items: PromptEntry[] }
    act(() => setSidebarList(P, B, 'prompts', { ...list, items: list.items.filter((r) => r.id !== 'u6') }))
    expect(box().scrollTop).toBe(150)
  })

  it('a new message is followed at the bottom and not from further up', async () => {
    setTurns([turn(9)])
    await opened()
    setTurns([turn(9), turn(10)])
    expect(box().scrollTop).toBe(atBottom())
    await scrollTo(200)
    setTurns([turn(9), turn(10), turn(11)])
    expect(box().scrollTop).toBe(200)
  })

  it('a change of size keeps the bottom, and leaves the reader further up where they are', async () => {
    await opened()
    tops.set(box(), 0) // as a re-wrap leaves it: no scroll event
    act(() => resize())
    expect(box().scrollTop).toBe(atBottom())
    await scrollTo(200)
    act(() => resize())
    expect(box().scrollTop).toBe(200)
  })

  it('a scroll event that arrives late writes where the box is now', async () => {
    await opened()
    await scrollTo(atBottom() - 8)
    expect(memory()).toBeUndefined()
    await scrollTo(atBottom() - 9)
    expect(memory()).toBe(atBottom() - 9)
    await scrollTo(atBottom())
    await scrollTo(100)
    await land(1, batch(4, 3), 'c2')
    fireEvent.scroll(box())
    expect(memory()).toBe(box().scrollTop)
  })

  it('the late scroll event of its own move to the bottom, after another re-wrap, does not lose the bottom', async () => {
    await opened()
    wrapped = 50
    fireEvent.scroll(box())
    expect(memory()).toBeUndefined()
    act(() => resize())
    expect(box().scrollTop).toBe(atBottom())
  })

  it('a scroll whose event is still out when a new message lands counts: up is not pulled back, down to the bottom is followed', async () => {
    setTurns([turn(9)])
    await opened()
    box().scrollTop = 200
    setTurns([turn(9), turn(10)])
    fireEvent.scroll(box())
    expect(box().scrollTop).toBe(200)
    expect(memory()).toBe(200)
    box().scrollTop = atBottom()
    setTurns([turn(9), turn(10), turn(11)])
    fireEvent.scroll(box())
    expect(box().scrollTop).toBe(atBottom())
    expect(memory()).toBeUndefined()
  })

  it.each(['mounted again', 'grown'])('the remembered place is past the end of a box %s taller: that is the bottom, and followed', async (how) => {
    setTurns([turn(9)])
    await opened()
    await scrollTo(200)
    view = 400
    if (how === 'grown') act(() => resize())
    else { cleanup(); await mount() }
    setTurns([turn(9), turn(10)])
    expect(box().scrollTop).toBe(atBottom())
  })

  it('scrolling alone measures no row', async () => {
    await opened()
    const measured = vi.mocked(Element.prototype.getBoundingClientRect).mock.calls.length
    await scrollTo(300)
    expect(vi.mocked(Element.prototype.getBoundingClientRect).mock.calls).toHaveLength(measured)
  })

  it('a scroll before the first list is drawn writes nothing', async () => {
    await mount()
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(900)
    tops.set(box(), 100)
    fireEvent.scroll(box())
    expect(memory()).toBeUndefined()
  })

  it('emptied and read again: the bottom, and only the first batch', async () => {
    await opened()
    await scrollTo(100)
    asks[1].reject(new ConversationApiError(409, 'cursor_stale'))
    await settle()
    expect(asks).toHaveLength(3)
    expect(memory()).toBeUndefined()
    await land(2, batch(9, 5), 'c1')
    expect(box().scrollTop).toBe(atBottom())
    expect(asks).toHaveLength(3)
  })
})
