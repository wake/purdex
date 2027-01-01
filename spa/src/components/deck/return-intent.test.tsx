// #4567 A: asking for the latest (the button, the row, a send) is kept until the live window shows, whoever brings it and whatever view
// is drawing by then.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { TabContent } from '../TabContent'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../../lib/module-registry'
import { createTab, type Tab } from '../../types/tab'
import { emptyDoc } from '../../lib/conversations/model'
import { clearAllFinds, findKey, patchFind, requestFind, seekFind } from '../../lib/conversations/find-memory'
import { userUnitId } from '../../lib/conversations/find-units'
import { forgetJumpsOfPane, requestJump } from '../../lib/conversations/jump-memory'
import { forgetScrollMemosWithPrefix } from '../../lib/nex/transcript-scroll-memory'
import type { ConversationItem, Turn } from '../../lib/conversations/types'
import { useConversationStore, type ConversationEntry } from '../../stores/useConversationStore'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { useHostConfigStore } from '../../stores/useHostConfigStore'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { ChatView } from './ChatView'
import { DeckView } from './DeckView'

const turn: Turn = { id: 't0', index: 0, started_at: 0, outcome: 'done', items: [{ type: 'user', id: 'u0', at: 1, index: 0, text: 'q', source: 'user' } as ConversationItem] }
type View = 'deck' | 'chat'
type Shown = { view: View; detached: boolean; turns: Turn[] }
const history: Shown = { view: 'deck', detached: true, turns: [turn] }
let shown = history
const subs = new Set<() => void>()
const show = (over: Partial<Shown>) => act(() => { shown = { ...shown, ...over }; subs.forEach((f) => f()) })
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f) } }

const returnToLive = vi.fn(async () => false) // the read failed: the store's retry brings the window later
const draw = (view: View, paneId: string, detached: boolean, turns: Turn[]) => {
  const entry: ConversationEntry = { doc: { ...emptyDoc(), turns, detached }, status: 'live', reason: '', paging: false, subagents: {} }
  return view === 'deck'
    ? <DeckView paneId={paneId} hostId="h" sessionId="s" entry={entry} />
    : <ChatView paneKey={paneId} hostId="h" sessionId="s" title="t" status="idle" turns={turns} detached={detached} onReturnToLive={returnToLive} active visible />
}
function Pane({ pane }: PaneRendererProps) {
  const s = useSyncExternalStore(subscribe, () => shown)
  return draw(s.view, pane.id, s.detached, s.turns)
}
const convTab: Tab = { ...createTab({ kind: 'execution', executionId: 'x', host: 'h' }), id: 't-conv' }
const dashTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
const PANE = (convTab.layout as { pane: { id: string } }).pane.id

// jsdom has no layout: every box is 2000 tall content in 500.
const tops = new WeakMap<Element, number>()
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 2000 })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 500 })
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', { configurable: true, get(this: Element) { return tops.get(this) ?? 0 }, set(this: Element, v: number) { tops.set(this, v) } })
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value(this: HTMLElement, o: ScrollToOptions) { tops.set(this, Math.min(o.top ?? 0, 1500)) } })
  // where the search bar takes the reader: a hit is at 100
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value(this: HTMLElement) {
    const b = this.closest('[data-testid$="-scroll"]')
    if (b) tops.set(b, 100)
  } })
  shown = history
  subs.clear()
  returnToLive.mockClear()
  useConversationStore.setState({ returnToLive, loadBefore: vi.fn(async () => {}) })
  clearModuleRegistry()
  registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: Pane }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div /> }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: ['h'] })
  useHostConfigStore.setState({ byHost: {}, ensureLoaded: async () => {} })
})
afterEach(() => {
  cleanup()
  clearAllFinds()
  for (const k of ['scrollHeight', 'clientHeight', 'scrollTop', 'scrollTo', 'scrollIntoView']) Reflect.deleteProperty(HTMLElement.prototype, k)
  for (const p of [PANE, 'p-a', 'p-b']) { forgetJumpsOfPane(p); forgetScrollMemosWithPrefix(p) }
})

const box = (view: View) => screen.getByTestId(`${view}-scroll`)
const scrollUp = (el: HTMLElement) => { el.scrollTop = 300; fireEvent.scroll(el) }
const press = async (el: HTMLElement) => { await act(async () => { fireEvent.click(el) }) }
const tabs = () => {
  const all = [convTab, dashTab]
  const { rerender } = render(<TabContent activeTab={convTab} allTabs={all} />)
  return {
    leave: () => { rerender(<TabContent activeTab={dashTab} allTabs={all} />); expect(screen.queryByTestId(`${shown.view}-scroll`)).toBeNull() },
    back: () => rerender(<TabContent activeTab={convTab} allTabs={all} />),
  }
}

describe('the intent to reach the end, with the real TabContent', () => {
  it('is kept while the deck is swapped for the chat mid-read', async () => {
    shown = { ...history, view: 'chat' }
    tabs()
    scrollUp(box('chat')) // the chat remembers a place of its own, away from the end
    show({ view: 'deck' })
    scrollUp(box('deck'))
    await press(screen.getByTestId('deck-to-bottom'))
    show({ view: 'chat' })
    expect(box('chat').scrollTop).toBe(300)
    show({ detached: false })
    expect(box('chat').scrollTop).toBe(1500)
  })

  it.each(['deck', 'chat'] as const)('is kept across a tab switch when the window of the %s lands while it is away', async (view) => {
    shown = { ...history, view }
    const t = tabs()
    scrollUp(box(view))
    await press(screen.getByTestId(`${view}-to-bottom`))
    t.leave()
    show({ detached: false })
    t.back()
    expect(box(view).scrollTop).toBe(1500)
  })

  it.each(['deck', 'chat'] as const)('is not spent on a %s that has nothing to draw yet', async (view) => {
    shown = { ...history, view }
    const t = tabs()
    scrollUp(box(view))
    await press(screen.getByTestId(`${view}-to-bottom`))
    t.leave()
    show({ detached: false, turns: [] })
    t.back()
    show({ turns: [turn] })
    expect(box(view).scrollTop).toBe(1500)
  })
})

describe.each(['deck', 'chat'] as const)('the intent to reach the end in the %s', (view) => {
  it('is void when a jump was asked for after the read failed', async () => {
    const { rerender } = render(draw(view, 'p-a', true, [turn]))
    scrollUp(box(view))
    await press(screen.getByTestId(`${view}-to-bottom`))
    act(() => { requestJump(findKey('p-a', 's'), { unitId: 'peer:none', turnIndex: 99 }) })
    rerender(draw(view, 'p-a', false, [turn]))
    expect(box(view).scrollTop).toBe(300)
  })

  it('moves only the pane that pressed, and only once', async () => {
    const both = (detached: boolean, turns: Turn[]) => <>{draw(view, 'p-a', detached, turns)}{draw(view, 'p-b', detached, turns)}</>
    const { rerender } = render(both(true, [turn]))
    const [a, b] = screen.getAllByTestId(`${view}-scroll`)
    scrollUp(a)
    scrollUp(b)
    await press(screen.getAllByTestId(`${view}-to-bottom`)[0])
    rerender(both(false, [turn]))
    expect([a.scrollTop, b.scrollTop]).toEqual([1500, 300])
    scrollUp(a)
    rerender(both(false, [turn, { ...turn, id: 't1', index: 1 }]))
    rerender(both(true, [turn]))
    rerender(both(false, [turn]))
    expect([a.scrollTop, b.scrollTop]).toEqual([300, 300])
  })
})

describe.each(['deck', 'chat'] as const)('the intent to reach the end with the ⌘F bar open in the %s', (view) => {
  const said = (id: string, index: number, text: string): Turn => ({ ...turn, id: `t${index}`, index, items: [{ type: 'user', id, at: 1, index: 0, text, source: 'user' } as ConversationItem] })
  const hits = [said('u0', 0, 'needle one'), said('u1', 1, 'needle two')]
  const open = (paneId: string) => {
    const key = findKey(paneId, 's')
    requestFind(key)
    patchFind(key, { query: 'needle' })
    return key
  }

  it('is not undone by the bar placing itself again on a remount', async () => {
    shown = { view, detached: true, turns: hits }
    const key = open(PANE)
    seekFind(key, { unitId: userUnitId('u0'), ordinal: 0, unitPos: -1 }) // a sidebar result from before: its seek must not count either
    const t = tabs()
    t.leave()
    t.back()
    expect(box(view).scrollTop).toBe(100) // no intent: the bar takes the reader to the hit again
    await press(screen.getByTestId(`${view}-to-bottom`))
    t.leave()
    show({ detached: false })
    t.back()
    expect(box(view).scrollTop).toBe(1500)
  })

  it('is void when the reader steps to another match before the window lands', async () => {
    open('p-a')
    const { rerender } = render(draw(view, 'p-a', true, hits))
    await press(screen.getByTestId(`${view}-to-bottom`))
    await press(screen.getByTestId('find-next'))
    rerender(draw(view, 'p-a', false, hits))
    expect(box(view).scrollTop).toBe(100)
  })

  it('is void when the reader types another word that has a hit before the window lands', async () => {
    open('p-a')
    const { rerender } = render(draw(view, 'p-a', true, hits))
    await press(screen.getByTestId(`${view}-to-bottom`))
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'needle two' } })
    rerender(draw(view, 'p-a', false, hits))
    expect(box(view).scrollTop).toBe(100)
  })
})
