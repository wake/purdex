// #2665 (CLAUDE.md tab-hosted rule): the ⌘F search of a deck / chat pane outlives the tab — the pane unmounts on a switch (the real TabContent
// here) and the word, the open bar and the match the reader stood on come back with it.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { create } from 'zustand'
import { TabContent } from '../TabContent'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../../lib/module-registry'
import { createTab } from '../../types/tab'
import type { Tab } from '../../types/tab'
import { forgetFoldsOfPane } from '../../lib/conversations/fold-memory'
import { clearAllFinds } from '../../lib/conversations/find-memory'
import { forgetScrollMemosWithPrefix } from '../../lib/nex/transcript-scroll-memory'
import { emptyDoc } from '../../lib/conversations/model'
import type { ConversationItem, Turn } from '../../lib/conversations/types'
import type { PaneConversation } from '../../hooks/useConversationOfPane'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { useHostConfigStore } from '../../stores/useHostConfigStore'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { usePaneFocusStore } from '../../stores/usePaneFocusStore'
import { DeckPane } from './DeckPane'
import { ChatPane } from './ChatPane'

const H = 'h'
const user = (id: string, text: string): ConversationItem => ({ type: 'user', id, at: 1, index: 0, text, source: 'user' })
const turns: Turn[] = Array.from({ length: 3 }, (_, i) => ({ id: `t${i}`, index: i, started_at: i, outcome: 'done' as const, items: [user(`u${i}`, `needle ${i}`)] }))
const conversation: PaneConversation = { state: 'ready', hostId: H, sessionId: 's', entry: { doc: { ...emptyDoc(), turns }, status: 'live', reason: '', paging: false, subagents: {} } }

const tab: Tab = { ...createTab({ kind: 'execution', executionId: 'x', host: H }), id: 't-find' }
const dash: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
const all = [tab, dash]
const pane = (tab.layout as { pane: { id: string } }).pane.id

/** A pane whose first page has not come yet: its view is mounted, with nothing to search. */
const useLate = create<{ pane: string | null }>(() => ({ pane: null }))
const loading: PaneConversation = { ...conversation, entry: { ...conversation.entry, doc: emptyDoc() } } as PaneConversation
const useConversation = (id: string) => (useLate((s) => s.pane) === id ? loading : conversation)

function Deck({ pane: p, isActive, isFocusTarget = false }: PaneRendererProps) {
  return <div data-testid={`pane-${p.id}`}><DeckPane paneId={p.id} conversation={useConversation(p.id)} isActive={isActive} isFocusTarget={isFocusTarget} /></div>
}
function Chat({ pane: p, isActive, isFocusTarget = false }: PaneRendererProps) {
  return <div data-testid={`pane-${p.id}`}><ChatPane paneId={p.id} title="t" conversation={useConversation(p.id)} isActive={isActive} isFocusTarget={isFocusTarget} /></div>
}

class FakeHighlight { ranges: Range[] = []; add(r: Range) { this.ranges.push(r); return this } }
const g = globalThis as unknown as { CSS?: unknown; Highlight?: unknown }
let highlights: Map<string, FakeHighlight>

class NoRO { observe() {} unobserve() {} disconnect() {} }

beforeEach(() => {
  cleanup()
  highlights = new Map()
  g.CSS = { highlights }
  g.Highlight = FakeHighlight
  vi.stubGlobal('ResizeObserver', NoRO)
  clearModuleRegistry()
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  useHostConfigStore.setState({ byHost: {}, ensureLoaded: async () => {} })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div data-testid="other-tab" /> }] })
  useLate.setState({ pane: null })
  usePaneFocusStore.setState({ recent: {}, focusRequest: null })
  clearAllFinds(); forgetFoldsOfPane(pane); forgetScrollMemosWithPrefix(pane)
})
afterEach(() => {
  g.CSS = undefined; g.Highlight = undefined
  vi.unstubAllGlobals(); forgetScrollMemosWithPrefix(pane)
})

const findKeys = () => ((navigator.platform || navigator.userAgent).match(/Mac|iPhone|iPad|iPod/) ? { key: 'f', metaKey: true } : { key: 'f', ctrlKey: true })

const leaf = (id: string) => ({ type: 'leaf' as const, pane: { id, content: { kind: 'execution' as const, executionId: 'x', host: H } } })
const split: Tab = { ...tab, id: 't-split', layout: { type: 'split', id: 's', direction: 'h', children: [leaf('left'), leaf('right')], sizes: [50, 50] } }
const both = [split, dash]
const inPane = (id: string) => within(screen.getByTestId(`pane-${id}`))
const settle = () => act(async () => { await new Promise((done) => requestAnimationFrame(() => done(null))) })

describe.each([
  ['deck', 'session-view-deck', Deck],
  ['chat', 'session-view-chat', Chat],
] as const)('%s: the search across a tab switch', (_name, viewId, Renderer) => {
  it('the bar, the word and the current match come back with the tab', () => {
    registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: Renderer }] })
    const r = render(<TabContent activeTab={tab} allTabs={all} />)
    fireEvent.keyDown(screen.getByTestId(viewId), findKeys())
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'needle' } })
    fireEvent.keyDown(screen.getByTestId('find-input'), { key: 'Enter' })
    expect(screen.getByTestId('find-count').textContent).toBe('2 / 3')

    r.rerender(<TabContent activeTab={dash} allTabs={all} />)
    expect(screen.queryByTestId(viewId)).toBeNull()
    expect(screen.queryByTestId('find-bar')).toBeNull()
    expect(highlights.get('search-current')).toBeUndefined() // nothing of the hidden tab stays marked

    r.rerender(<TabContent activeTab={tab} allTabs={all} />)
    expect((screen.getByTestId('find-input') as HTMLInputElement).value).toBe('needle')
    expect(screen.getByTestId('find-count').textContent).toBe('2 / 3')
    expect(highlights.get('search-current')?.ranges.map((x) => x.toString())).toEqual(['needle'])
    // and it goes on from there
    fireEvent.keyDown(screen.getByTestId('find-input'), { key: 'Enter' })
    expect(screen.getByTestId('find-count').textContent).toBe('3 / 3')
  })

  // #4428, shell cleanup §8.2
  it('side by side, the pane used last keeps the focus and stays the remembered one, whichever bar mounts last', async () => {
    registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: Renderer }] })
    const r = render(<TabContent activeTab={split} allTabs={both} />)
    for (const id of ['left', 'right']) {
      act(() => inPane(id).getByTestId(viewId).focus())
      fireEvent.keyDown(inPane(id).getByTestId(viewId), findKeys())
      expect(document.activeElement).toBe(inPane(id).getByTestId('find-input'))
    }
    for (const id of ['left', 'right']) {
      act(() => inPane(id).getByTestId('find-input').focus())
      r.rerender(<TabContent activeTab={dash} allTabs={both} />)
      expect(screen.queryByTestId('find-bar')).toBeNull()
      r.rerender(<TabContent activeTab={split} allTabs={both} />)
      await settle()
      expect(screen.getAllByTestId('find-bar')).toHaveLength(2)
      expect(screen.getByTestId(`pane-${id}`).contains(document.activeElement)).toBe(true)
      expect(usePaneFocusStore.getState().recent['t-split'][0]).toBe(id)
      // ⌘F in the other pane, whose bar held back, takes the focus: with the bar still open, and after closing it
      const other = id === 'left' ? 'right' : 'left'
      if (id === 'right') fireEvent.click(inPane(other).getByTestId('find-close'))
      act(() => inPane(other).getByTestId(viewId).focus())
      fireEvent.keyDown(inPane(other).getByTestId(viewId), findKeys())
      expect(document.activeElement).toBe(inPane(other).getByTestId('find-input'))
    }
  })

  it('a bar that comes back late leaves the focus where it went meanwhile, and does not take it when its pane is used again', async () => {
    registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: Renderer }] })
    const r = render(<TabContent activeTab={split} allTabs={both} />)
    act(() => inPane('left').getByTestId(viewId).focus())
    fireEvent.keyDown(inPane('left').getByTestId(viewId), findKeys())

    r.rerender(<TabContent activeTab={dash} allTabs={both} />)
    useLate.setState({ pane: 'left' })
    r.rerender(<TabContent activeTab={split} allTabs={both} />)
    await settle()
    expect(screen.queryByTestId('find-bar')).toBeNull()
    act(() => inPane('right').getByTestId(viewId).focus())
    act(() => useLate.setState({ pane: null })) // the first page arrives
    expect(inPane('left').getByTestId('find-bar')).toBeInTheDocument()
    expect(document.activeElement).toBe(inPane('right').getByTestId(viewId))
    expect(usePaneFocusStore.getState().recent['t-split'][0]).toBe('right')

    act(() => inPane('left').getByTestId(viewId).focus()) // a click in the pane: the focus stays where it was put
    expect(document.activeElement).toBe(inPane('left').getByTestId(viewId))
  })
})
