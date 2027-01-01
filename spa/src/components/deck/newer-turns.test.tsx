// #4567 B, on screen: a history window is read forward as the reader nears its bottom, and what lands there does not move them.
// Fake layout (older-turns-layout): jsdom has none. 300 px a turn in a 600 px box.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { TabContent } from '../TabContent'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../../lib/module-registry'
import { createTab, type Tab } from '../../types/tab'
import { emptyDoc } from '../../lib/conversations/model'
import { findKey } from '../../lib/conversations/find-memory'
import { forgetJumpsOfPane, wantEnd } from '../../lib/conversations/jump-memory'
import { forgetFolds } from '../../lib/conversations/fold-memory'
import { forgetScrollMemosWithPrefix } from '../../lib/nex/transcript-scroll-memory'
import { clearAllPanels } from '../../lib/conversations/panel-memory'
import type { ConversationItem, Turn } from '../../lib/conversations/types'
import { useConversationStore, type ConversationEntry } from '../../stores/useConversationStore'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { useHostConfigStore } from '../../stores/useHostConfigStore'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { DeckView } from './DeckView'
import { ChatPane } from './ChatPane'
import { installFakeLayout, uninstallFakeLayout, layout, turnTop } from './older-turns-layout'

const turn = (n: number): Turn => ({ id: `t${n}`, index: n, started_at: n, outcome: 'done', items: [{ type: 'user', id: `u${n}`, at: 1, index: 0, text: `said ${n}`, source: 'user' } as ConversationItem] })
type Shown = { last: number; detached: boolean; paging: boolean; generation: number }
const entryOf = ({ last, detached, paging, generation }: Shown): ConversationEntry => ({
  doc: { ...emptyDoc(), turns: Array.from({ length: last - 9 }, (_, i) => turn(10 + i)), detached, generation },
  status: 'live', reason: '', paging: false, pagingNewer: paging, subagents: {},
})
const views = {
  deck: (s: Shown, pane: string) => <DeckView paneId={pane} hostId="h" sessionId="s" entry={entryOf(s)} />,
  chat: (s: Shown, pane: string) => <ChatPane paneId={pane} conversation={{ state: 'ready', hostId: 'h', sessionId: 's', entry: entryOf(s) } as never} title="t" isActive isFocusTarget={false} />,
}
const history: Shown = { last: 19, detached: true, paging: false, generation: 1 } // turns 10..19: 3000 px
const PANE = 'p-new'
const load = vi.fn(async () => {})

beforeEach(() => {
  clearAllPanels()
  for (const p of [PANE]) { forgetFolds(`${p}\0s`); forgetScrollMemosWithPrefix(p); forgetJumpsOfPane(p) }
  installFakeLayout()
  layout.turnH = 300; layout.client = 600
  load.mockClear()
  useConversationStore.setState({ loadAfter: load, loadBefore: vi.fn(async () => {}) })
})
afterEach(() => { cleanup(); vi.useRealTimers(); uninstallFakeLayout() })

describe.each(['deck', 'chat'] as const)('newer turns in the %s', (name) => {
  const mount = (over: Partial<Shown> = {}) => {
    let shown = { ...history, ...over }
    const r = render(views[name](shown, PANE))
    const box = () => screen.getByTestId(`${name}-scroll`)
    const to = (top: number) => { box().scrollTop = top; fireEvent.scroll(box()) }
    const show = (next: Partial<Shown>) => { shown = { ...shown, ...next }; act(() => { r.rerender(views[name](shown, PANE)) }) }
    const bottom = () => box().scrollHeight - box().clientHeight
    return { box, to, show, bottom }
  }

  it('asks only within reach of the bottom, and once while a page is out', () => {
    const { to, show, bottom } = mount()
    load.mockClear() // the window opened at the bottom: asked at once
    to(1000)
    expect(load).not.toHaveBeenCalled()
    to(bottom() - 100)
    expect(load).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledWith('h', 's')
    show({ paging: true })
    to(bottom())
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('backs off when a page fails', () => {
    vi.useFakeTimers()
    const { to, show, bottom } = mount()
    load.mockClear()
    to(bottom())
    show({ paging: true })
    show({ paging: false })
    for (let i = 0; i < 5; i++) to(bottom())
    expect(load).toHaveBeenCalledTimes(1)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('says it is loading, and keeps the way to the latest', () => {
    const { show } = mount()
    const row = () => screen.getByTestId(`${name}-newer-below`)
    show({ paging: true })
    expect(row()).toHaveTextContent(/Loading|載入中/)
    expect(row()).toHaveTextContent(/Jump to latest|跳到最新/)
  })

  it('leaves the reader at the bottom where they are when a page lands, and stops a glide still travelling', () => {
    const { box, show, to, bottom } = mount()
    to(bottom())
    const el = box()
    const at = el.scrollTop
    const writes: number[] = []
    let top = at
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { writes.push(v); top = v } })
    const scrollTo = vi.fn()
    el.scrollTo = scrollTo as never
    show({ last: 29 })
    expect(writes).toEqual([at])
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('follows again only once the reader reaches the bottom of what joined the live end', () => {
    const { box, show, to, bottom } = mount()
    const at = box().scrollTop
    show({ last: 29, detached: false })
    expect(screen.queryByTestId(`${name}-newer-below`)).toBeNull()
    show({ last: 30 })
    expect(box().scrollTop).toBe(at)
    to(bottom())
    show({ last: 31 })
    expect(box().scrollTop).toBe(bottom())
  })

  it('does not release a reader of a window that all fits', () => {
    layout.turnH = 20
    const { box, show, bottom } = mount({ last: 11 })
    show({ last: 13, detached: false })
    show({ last: 60 })
    expect(box().scrollTop).toBe(bottom())
    expect(box().scrollTop).toBeGreaterThan(0)
  })

  it('follows a window replaced by a newer generation', () => {
    const { box, show, bottom } = mount()
    show({ last: 40, detached: false, generation: 2 })
    expect(box().scrollTop).toBe(bottom())
  })

  it('neither asks nor holds the reader back once they asked for the latest', () => {
    const { box, show, to, bottom } = mount()
    load.mockClear()
    wantEnd(findKey(PANE, 's'))
    to(bottom())
    expect(load).not.toHaveBeenCalled()
    show({ last: 29, detached: false })
    expect(box().scrollTop).toBe(bottom())
  })
})

// ---- a tab switch unmounts the view ----
let shown: Shown & { view: 'deck' | 'chat' } = { ...history, view: 'deck' }
const subs = new Set<() => void>()
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f) } }
const change = (over: Partial<typeof shown>) => act(() => { shown = { ...shown, ...over }; subs.forEach((f) => f()) })
function Pane({ pane }: PaneRendererProps) {
  const s = useSyncExternalStore(subscribe, () => shown)
  return views[s.view](s, pane.id)
}
const convTab: Tab = { ...createTab({ kind: 'execution', executionId: 'x', host: 'h' }), id: 't-conv' }
const dashTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
const TAB_PANE = (convTab.layout as { pane: { id: string } }).pane.id

describe.each(['deck', 'chat'] as const)('a history window of the %s left at its bottom, with the real TabContent', (view) => {
  beforeEach(() => {
    shown = { ...history, view }
    subs.clear()
    forgetScrollMemosWithPrefix(TAB_PANE)
    forgetJumpsOfPane(TAB_PANE)
    clearModuleRegistry()
    registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: Pane }] })
    registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div /> }] })
    useUISettingsStore.setState({ keepAliveCount: 0 })
    useShownHostsStore.setState({ ids: ['h'] })
    useHostConfigStore.setState({ byHost: {}, ensureLoaded: async () => {} })
  })

  it.each([
    ['nothing changed', {}],
    ['a page landed while away', { last: 29 }],
    ['the window joined the live end while away', { last: 25, detached: false }],
  ])('comes back to the same place when %s', (_name, over) => {
    const all = [convTab, dashTab]
    const { rerender } = render(<TabContent activeTab={convTab} allTabs={all} />)
    const box = () => screen.getByTestId(`${view}-scroll`)
    box().scrollTop = box().scrollHeight
    fireEvent.scroll(box())
    const before = turnTop(box(), 19)
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId(`${view}-scroll`)).toBeNull()
    change(over)
    rerender(<TabContent activeTab={convTab} allTabs={all} />)
    expect(turnTop(box(), 19)).toBe(before)
  })
})

// The places remembered for a history window, against what is there on the way back.
describe.each(['deck', 'chat'] as const)('coming back to a %s left at the bottom of a history window, with the real TabContent', (view) => {
  beforeEach(() => {
    shown = { ...history, view }
    subs.clear()
    forgetScrollMemosWithPrefix(TAB_PANE)
    forgetJumpsOfPane(TAB_PANE)
    clearModuleRegistry()
    registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: Pane }] })
    registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div /> }] })
    useUISettingsStore.setState({ keepAliveCount: 0 })
    useShownHostsStore.setState({ ids: ['h'] })
    useHostConfigStore.setState({ byHost: {}, ensureLoaded: async () => {} })
  })
  const leaveAtTheBottom = () => {
    const all = [convTab, dashTab]
    const { rerender } = render(<TabContent activeTab={convTab} allTabs={all} />)
    const box = () => screen.getByTestId(`${view}-scroll`)
    box().scrollTop = box().scrollHeight
    fireEvent.scroll(box())
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId(`${view}-scroll`)).toBeNull()
    return { box, back: () => rerender(<TabContent activeTab={convTab} allTabs={all} />), bottom: () => box().scrollHeight - box().clientHeight }
  }

  it('goes to the end when a newest window replaced it while away, though the turn indexes overlap', () => {
    const t = leaveAtTheBottom()
    change({ last: 25, detached: false, generation: 2 })
    t.back()
    expect(t.box().scrollTop).toBe(t.bottom())
  })

  it('keeps following when the window joined the live end while away and all of it fits', () => {
    layout.turnH = 20 // 10 turns: 200 px in a 600 px box, no scroll event can ever come
    const t = leaveAtTheBottom()
    change({ last: 21, detached: false })
    t.back()
    change({ last: 60 }) // the next live content, taller than the tolerance in one step
    expect(t.bottom()).toBeGreaterThan(24)
    expect(t.box().scrollTop).toBe(t.bottom())
  })
})

// A reconnect may keep the same stretch: the same last turn, another window. What gave up on it asks again.
describe.each(['deck', 'chat'] as const)('a newer page of the %s that was given up on', (name) => {
  it.each([['the box cannot scroll', 20], ['the box can scroll', 300]])('is asked for again when the window is replaced with the same last turn (%s)', (_name, turnH) => {
    vi.useFakeTimers()
    layout.turnH = turnH
    let shown = history
    const r = render(views[name](shown, PANE))
    const show = (next: Partial<Shown>) => { shown = { ...shown, ...next }; act(() => { r.rerender(views[name](shown, PANE)) }) }
    const fail = () => { show({ paging: true }); show({ paging: false }); act(() => { vi.advanceTimersByTime(8000) }) }
    load.mockClear()
    fail(); fail(); fail(); fail()
    const gaveUp = load.mock.calls.length
    fail()
    expect(load).toHaveBeenCalledTimes(gaveUp)
    show({ generation: 2 })
    expect(load).toHaveBeenCalledTimes(gaveUp + 1)
    show({ paging: true })
    show({ paging: false }) // it failed once more: the back-off starts over at 1 s
    act(() => { vi.advanceTimersByTime(1000) })
    expect(load).toHaveBeenCalledTimes(gaveUp + 2)
  })
})
