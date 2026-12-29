// The right sidebar through the shell (spec 2026-12-30-right-sidebar-adjust §3): real TabArea, TabContent, DeckPane / ChatPane and tab
// store. jsdom has no layout, so the grid's alignment and the terminal's size are measured in the screenshot kit, not here.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { create } from 'zustand'
import { TabArea } from './TabArea'
import { TabContent } from './TabContent'
import { SidebarSlotContext } from './sidebar-slot'
import { DeckPane } from './deck/DeckPane'
import { ChatPane } from './deck/ChatPane'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../lib/module-registry'
import { getPrimaryPane } from '../lib/pane-tree'
import { emptyDoc } from '../lib/conversations/model'
import { forgetSidebar, readSidebar } from '../lib/conversations/sidebar-memory'
import { clearAllFinds, findKey, patchFind, readFind } from '../lib/conversations/find-memory'
import { IS_MAC } from '../lib/find-shortcut'
import type { ConversationItem, Turn } from '../lib/conversations/types'
import { useConversationStore, type ConversationEntry } from '../stores/useConversationStore'
import { useI18nStore } from '../stores/useI18nStore'
import { useLayoutStore } from '../stores/useLayoutStore'
import { useNexHostStore } from '../stores/useNexHostStore'
import { usePaneFocusStore } from '../stores/usePaneFocusStore'
import { useShownHostsStore } from '../stores/useShownHostsStore'
import { useTabStore } from '../stores/useTabStore'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { createTab } from '../types/tab'
import type { PaneLayout, Tab } from '../types/tab'

const fetchPrompts = vi.hoisted(() => vi.fn())
const searchConversation = vi.hoisted(() => vi.fn())
vi.mock('../lib/conversations/api', async (orig) => ({ ...(await orig<typeof import('../lib/conversations/api')>()), fetchPrompts, searchConversation }))

const H = 'h'
const turn = (sid: string): Turn => ({ id: 't0', index: 9, started_at: 1, outcome: 'done', items: [{ type: 'user', id: 'u9', at: 1, index: 0, text: `said in ${sid}`, source: 'user' } as ConversationItem] })
const entryOf = (sid: string): ConversationEntry => ({ doc: { ...emptyDoc(), turns: [turn(sid)] }, status: 'live', reason: '', paging: false, subagents: {} })
const entries: Record<string, ConversationEntry> = { s1: entryOf('s1'), s2: entryOf('s2') }

/** What the panes show: the deck, the chat, a terminal (no sidebar), a pane with no conversation; with or without an input. */
const useView = create<{ view: 'deck' | 'chat' | 'terminal' | 'off'; input: boolean }>(() => ({ view: 'deck', input: true }))
const footer = () => <div data-testid="session-input"><textarea /></div>

function Renderer({ pane, isActive, isFocusTarget = false }: PaneRendererProps) {
  const { view, input } = useView()
  const sid = (pane.content as { executionId: string }).executionId
  if (view === 'terminal') return <div />
  const props = {
    paneId: pane.id, isActive, isFocusTarget, footer: input ? footer : undefined,
    conversation: (view === 'off' ? { state: 'off' } : { state: 'ready', hostId: H, sessionId: sid, entry: entries[sid] }) as never,
  }
  // the pane views are `absolute inset-0`: inside a split leaf they need a box, as SessionPaneContent gives them
  return <div className="relative h-full w-full">{view === 'chat' ? <ChatPane {...props} title="chat" /> : <DeckPane {...props} />}</div>
}

const execTab = (id: string, sid: string): Tab => ({ ...createTab({ kind: 'execution', executionId: sid, host: H, mode: 'deck' }), id })
const A = execTab('tab-a', 's1'), B = execTab('tab-b', 's2')
const paneA = getPrimaryPane(A.layout).id, paneB = getPrimaryPane(B.layout).id

function Shell() {
  const { tabs, tabOrder, activeTabId } = useTabStore()
  return (
    <TabArea bar={<div />}>
      <TabContent activeTab={activeTabId ? tabs[activeTabId] : null} allTabs={tabOrder.map((id) => tabs[id])} />
    </TabArea>
  )
}

const t = () => useI18nStore.getState().t
const icon = (key: string, root: HTMLElement = slot()) => within(root).getByRole('button', { name: t()(key) })
const slot = () => screen.getByTestId('sidebar-slot')
const inSlot = (testId: string) => within(slot()).queryByTestId(testId)
const gaps = () => screen.queryAllByTestId('session-sidebar-gap')
const rows = () => within(slot()).queryAllByTestId('prompt-row').map((r) => r.textContent!.replace(/^[\d: -]+/, ''))
const box = () => inSlot('session-sidebar-scroll')!
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
const scrollTo = async (top: number) => { box().scrollTop = top; fireEvent.scroll(box()); await flush() }
const show = async (id: string) => { act(() => useTabStore.getState().setActiveTab(id)); await flush() }
const frameOf = (el: Element) => el.closest('[data-testid^="session-view-"]') as HTMLElement
const inputs = () => [...document.querySelectorAll('textarea')]
const open = async (key = 'sidebar.prompts') => { fireEvent.click(icon(key)); await flush() }

beforeEach(() => {
  clearModuleRegistry()
  registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: Renderer }] })
  useView.setState({ view: 'deck', input: true })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  useLayoutStore.setState({ sessionSidebarHidden: false, sessionSidebarWidth: 280 })
  useNexHostStore.setState({ byHost: { [H]: { daemonCapabilities: ['conversations.prompts.v1', 'conversations.search.v1'] } } } as never)
  useConversationStore.setState({ byKey: { [`${H}\0s1`]: entries.s1, [`${H}\0s2`]: entries.s2 }, loadBefore: vi.fn(async () => {}) })
  useTabStore.setState({ tabs: { [A.id]: A, [B.id]: B }, tabOrder: [A.id, B.id], activeTabId: A.id })
  usePaneFocusStore.setState({ recent: {} })
  forgetSidebar(paneA); forgetSidebar(paneB); clearAllFinds()
  fetchPrompts.mockReset().mockImplementation(async (_h: string, sid: string) => ({ prompts: [{ id: 'u9', turn_index: 9, item_index: 0, at: 1, source: 'user', text: `said in ${sid}` }], cursor: '' }))
  searchConversation.mockReset().mockImplementation(async (_h: string, sid: string) => ({ results: [{ item_id: 'u9', turn_index: 9, item_index: 0, at: 1, kind: 'user', source: 'user', snippet: `said in ${sid}` }] }))
  // the sidebar's list is taller than its box, so only the reader's scrolling moves it
  const isList = (el: Element) => el.getAttribute('data-testid') === 'session-sidebar-scroll'
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) { return isList(this) ? 900 : 0 })
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) { return isList(this) ? 200 : 0 })
  HTMLElement.prototype.scrollTo = function () {} as never
})
afterEach(() => { cleanup(); useNexHostStore.setState({ byHost: {} }); vi.restoreAllMocks() })

describe('the right sidebar in the shell', { timeout: 60_000 }, () => {
  it.each(['deck', 'chat'] as const)('a lone %s pane: the sidebar stands in the slot, the pane holds a gap of its width, both follow a drag', async (view) => {
    useView.setState({ view })
    render(<Shell />)
    await open()
    const content = inSlot('session-sidebar-content')!
    expect(within(slot()).getByRole('navigation')).toBeTruthy()
    expect(within(screen.getByTestId('session-sidebar-frame')).queryByRole('navigation')).toBeNull()
    expect([content.style.width, gaps()[0].style.width]).toEqual(['280px', '308px'])
    fireEvent.mouseDown(inSlot('resize-hit')!, { clientX: 500 })
    fireEvent.mouseMove(document, { clientX: 450 })
    expect([content.style.width, gaps()[0].style.width]).toEqual(['330px', '358px'])
    fireEvent.mouseUp(document)
    expect(useLayoutStore.getState().sessionSidebarWidth).toBe(330)
  })

  it('hidden, collapsed, the terminal, no conversation: nothing, the rail alone, nothing, nothing', async () => {
    render(<Shell />)
    await open()
    act(() => useLayoutStore.setState({ sessionSidebarHidden: true }))
    expect(slot().childElementCount).toBe(0)
    act(() => useLayoutStore.setState({ sessionSidebarHidden: false }))
    await open() // the same icon again collapses
    expect(inSlot('session-sidebar-content')).toBeNull()
    expect(within(slot()).getByRole('navigation')).toBeTruthy()
    for (const view of ['terminal', 'off'] as const) {
      act(() => useView.setState({ view }))
      expect(slot().childElementCount).toBe(0)
    }
  })

  it('a split keeps each sidebar in its pane; back to one pane the tab, the list and the place are back', async () => {
    render(<Shell />)
    await open()
    await scrollTo(120)
    const other = { type: 'leaf', pane: { id: paneB, content: getPrimaryPane(B.layout).content } } as PaneLayout
    const split: PaneLayout = { type: 'split', id: 'sp', direction: 'h', sizes: [50, 50], children: [A.layout, other] }
    act(() => useTabStore.getState().setTabLayout(A.id, split))
    await flush()
    expect(slot().childElementCount).toBe(0)
    expect(gaps()).toHaveLength(0)
    expect(screen.getAllByRole('navigation')).toHaveLength(2)
    act(() => useTabStore.getState().setTabLayout(A.id, A.layout))
    await flush()
    expect(rows()).toEqual(['said in s1'])
    expect(box().scrollTop).toBe(120)
  })

  it('a slot that appears, hiding and collapsing leave the chat node the same one', async () => {
    const tabs = [A]
    const at = (el: HTMLElement | null) => <SidebarSlotContext.Provider value={el}><TabContent activeTab={A} allTabs={tabs} /></SidebarSlotContext.Provider>
    const target = document.body.appendChild(document.createElement('div'))
    const { rerender } = render(at(null))
    const chat = screen.getByTestId('session-sidebar-frame').firstElementChild
    const same = () => expect(screen.getByTestId('session-sidebar-frame').firstElementChild).toBe(chat)
    rerender(at(target))
    expect(target.querySelector('nav')).not.toBeNull(); same()
    fireEvent.click(icon('sidebar.prompts', target)); await flush(); same()
    act(() => useLayoutStore.setState({ sessionSidebarHidden: true })); same()
    act(() => useLayoutStore.setState({ sessionSidebarHidden: false })); same()
    fireEvent.click(icon('sidebar.prompts', target)); same()
    target.remove()
  })

  it.each([0, 2])('two tabs, keepAliveCount %i: the slot holds only the front one, and each place is kept', async (keepAliveCount) => {
    useUISettingsStore.setState({ keepAliveCount })
    render(<Shell />)
    await open()
    await scrollTo(120)
    await show(B.id)
    await open('room.search.placeholder')
    act(() => patchFind(findKey(paneB, 's2'), { query: 'said' }))
    await vi.waitFor(() => expect(inSlot('search-row')).not.toBeNull())
    await scrollTo(40)
    for (let i = 0; i < 2; i++) {
      await show(A.id)
      expect(within(slot()).getAllByTestId('session-sidebar-content')).toHaveLength(1)
      expect(rows()).toEqual(['said in s1'])
      expect(box().scrollTop).toBe(120)
      expect(gaps()).toHaveLength(keepAliveCount ? 2 : 1)
      await show(B.id)
      expect(within(slot()).getAllByTestId('session-sidebar-content')).toHaveLength(1)
      expect(inSlot('search-row')!.textContent).toContain('said in s2')
      expect(box().scrollTop).toBe(40)
    }
  })

  it.each([[0, true], [2, true], [0, false], [2, false]])('focus in the sidebar, then another tab (keepAliveCount %i, input %s)', async (keepAliveCount, input) => {
    useUISettingsStore.setState({ keepAliveCount })
    useView.setState({ input })
    render(<Shell />)
    await open()
    // a selection in another overlay is not the sidebar's to clear (read before the next tab's focus moves the caret, a frame later)
    const elsewhere = document.body.appendChild(document.createElement('p'))
    elsewhere.textContent = 'another overlay'
    // whether A's activation frame has run yet is timing; in jsdom blurring the focused box would move the selection by itself
    ;(document.activeElement as HTMLElement).blur()
    document.getSelection()!.selectAllChildren(elsewhere)
    act(() => useTabStore.getState().setActiveTab(B.id))
    expect(document.getSelection()!.toString()).toBe('another overlay')
    elsewhere.remove()
    await show(A.id)
    const row = within(slot()).getByTestId('prompt-row').querySelector('button')!
    document.getSelection()!.selectAllChildren(row)
    row.focus()
    await show(B.id)
    expect(document.activeElement!.isConnected).toBe(true)
    expect(slot().contains(document.activeElement)).toBe(false)
    // not left in the slot, where what was selected stood (the next tab's own focus may place a caret elsewhere)
    expect(document.getSelection()!.toString()).toBe('')
    expect(slot().contains(document.getSelection()!.anchorNode)).toBe(false)
    await vi.waitFor(() => expect(frameOf(document.activeElement!).textContent).toContain('said in s2'))
    await show(A.id)
    await vi.waitFor(() => {
      const el = document.activeElement as HTMLElement
      expect(frameOf(el).textContent).toContain('said in s1')
      if (input) expect(inputs()).toContain(el)
      else expect(el.dataset.testid).toBe('session-view-deck')
    })
    // ⌘F and Esc from inside the slot still reach the pane.
    const again = within(slot()).getByTestId('prompt-row').querySelector('button')!
    again.focus()
    fireEvent.keyDown(again, { key: 'f', metaKey: IS_MAC, ctrlKey: !IS_MAC })
    expect(readFind(findKey(paneA, 's1')).open).toBe(true)
    fireEvent.keyDown(inSlot('session-sidebar-content')!, { key: 'Escape' })
    expect(inSlot('session-sidebar-content')).toBeNull()
    expect(readSidebar(paneA, `${H}\0s1`).tab).toBeNull()
  })

  it.each([['chat', 0], ['deck', 1]] as const)('a search hit on a peer message, opened from the slot of the %s: the units are that view\'s own', async (view, seeks) => {
    useView.setState({ view })
    const peer = { type: 'user', id: 'p', at: 1, index: 0, text: 'said by a peer', source: 'peer' } as ConversationItem
    const jumpTo = useConversationStore.getState().jumpTo
    useConversationStore.setState({ jumpTo: async () => 'ok', byKey: { [`${H}\0s1`]: { ...entries.s1, doc: { ...entries.s1.doc, turns: [{ ...turn('s1'), items: [peer] }] } } } })
    searchConversation.mockImplementation(async () => ({ results: [{ item_id: 'p', turn_index: 9, item_index: 0, at: 1, kind: 'user', source: 'peer', snippet: 'said by a peer' }] }))
    render(<Shell />)
    await open('room.search.placeholder')
    act(() => patchFind(findKey(paneA, 's1'), { query: 'said' }))
    await vi.waitFor(() => expect(inSlot('search-row')).not.toBeNull())
    fireEvent.click(within(inSlot('search-row')!).getByRole('button'))
    await flush()
    // the chat draws no unit for it, so the click jumps to the turn instead of moving the bar
    expect(readFind(findKey(paneA, 's1')).seek).toBe(seeks)
    useConversationStore.setState({ jumpTo })
  })

  it('a press in the slot records this pane, and a right click there opens its menu', async () => {
    render(<Shell />)
    await open()
    usePaneFocusStore.setState({ recent: {} })
    fireEvent.pointerDown(within(slot()).getByTestId('prompt-row'))
    expect(usePaneFocusStore.getState().recent[A.id]).toEqual([paneA])
    fireEvent.contextMenu(within(slot()).getByTestId('prompt-row'))
    expect(screen.getByRole('button', { name: t()('pane.split_horizontal') })).toBeTruthy()
  })
})
