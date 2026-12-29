// Regression (CLAUDE.md tab-hosted checklist): the sidebar's "my messages" and search tabs — open, loaded, scrolled — survive switching
// to another tab and back. The pane really unmounts (keepAliveCount 0), so this mounts the real TabContent.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { TabContent } from '../TabContent'
import { DeckPane } from './DeckPane'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../../lib/module-registry'
import { getPrimaryPane } from '../../lib/pane-tree'
import { emptyDoc } from '../../lib/conversations/model'
import { forgetSidebar, readSidebar } from '../../lib/conversations/sidebar-memory'
import { clearAllFinds, findKey, patchFind } from '../../lib/conversations/find-memory'
import type { ConversationItem, Turn } from '../../lib/conversations/types'
import { useConversationStore, type ConversationEntry } from '../../stores/useConversationStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { useLayoutStore } from '../../stores/useLayoutStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { createTab } from '../../types/tab'
import type { Tab } from '../../types/tab'

const fetchPrompts = vi.hoisted(() => vi.fn())
const searchConversation = vi.hoisted(() => vi.fn())
vi.mock('../../lib/conversations/api', async (orig) => ({ ...(await orig<typeof import('../../lib/conversations/api')>()), fetchPrompts, searchConversation }))

const H = 'h', SID = 's1', PANE_TAB = 't-exec'
const turn: Turn = { id: 't0', index: 9, started_at: 1, outcome: 'done', items: [{ type: 'user', id: 'u9', at: 1, index: 0, text: 'first batch', source: 'user' } as ConversationItem] }
const entry: ConversationEntry = { doc: { ...emptyDoc(), turns: [turn] }, status: 'live', reason: '', paging: false, subagents: {} }
const row = (id: string, turn_index: number, text: string) => ({ id, turn_index, item_index: 0, at: 1, source: 'user', text })

function DeckRenderer({ pane, isActive, isFocusTarget = false }: PaneRendererProps) {
  return <DeckPane paneId={pane.id} conversation={{ state: 'ready', hostId: H, sessionId: SID, entry } as never} isActive={isActive} isFocusTarget={isFocusTarget} />
}
const Other = () => <div data-testid="other-tab" />
const execTab: Tab = { ...createTab({ kind: 'execution', executionId: 'e', host: H, mode: 'deck' }), id: PANE_TAB }
const dashTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
const all = [execTab, dashTab]

beforeEach(() => {
  clearModuleRegistry()
  registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: DeckRenderer }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: Other }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  useLayoutStore.setState({ sessionSidebarHidden: false })
  forgetSidebar(getPrimaryPane(execTab.layout).id)
  useNexHostStore.setState({ byHost: { [H]: { daemonCapabilities: ['conversations.prompts.v1', 'conversations.search.v1'] } } } as never)
  useConversationStore.setState({ byKey: { [`${H}\0${SID}`]: entry }, loadBefore: vi.fn(async () => {}) })
  fetchPrompts.mockReset().mockImplementation(async (_h: string, _s: string, o: { cursor?: string }) =>
    o.cursor ? { prompts: [row('u1', 1, 'second batch')], cursor: 'c2' } : { prompts: [row('u9', 9, 'first batch')], cursor: 'c1' })
  // a list taller than its box, so that only the reader's scrolling asks for more
  // (the height grows with the rows, or a list at its bottom would ask forever)
  const isList = (el: Element) => el.getAttribute('data-testid') === 'session-sidebar-scroll'
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) { return isList(this) ? 500 * (1 + this.querySelectorAll('li').length) : 0 })
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) { return isList(this) ? 200 : 0 })
  HTMLElement.prototype.scrollTo = function () {} as never
  // rows 500 px apart, so that a batch put in above moves the place as a layout would
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const box = this.closest('[data-testid="session-sidebar-scroll"]')
    const i = box ? [...box.querySelectorAll('li')].indexOf(this as HTMLLIElement) : -1
    const top = i < 0 ? 0 : 500 * i - box!.scrollTop
    return { top, bottom: i < 0 ? 0 : top + 500, width: 0, height: 0 } as DOMRect
  })
})
afterEach(() => { cleanup(); useNexHostStore.setState({ byHost: {} }); vi.restoreAllMocks() })

const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
const sidebar = () => screen.getByTestId('session-sidebar-scroll')
const scrollTo = async (top: number) => { sidebar().scrollTop = top; fireEvent.scroll(sidebar()); await flush() }
const texts = () => screen.getAllByTestId('prompt-row').map((r) => r.textContent?.replace(/^[\d: -]+/, ''))
const cursors = () => fetchPrompts.mock.calls.map((c) => c[2].cursor)
const list = () => readSidebar(getPrimaryPane(execTab.layout).id, `${H}\0${SID}`).lists.prompts

describe('the my-messages tab across tab switches', { timeout: 30_000 }, () => {
  const open = async () => {
    const view = render(<TabContent activeTab={execTab} allTabs={all} />)
    fireEvent.click(screen.getByRole('button', { name: useI18nStore.getState().t('sidebar.prompts') }))
    await flush()
    return view
  }
  const away = async (rerender: ReturnType<typeof render>['rerender'], meanwhile = () => {}) => {
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('session-sidebar-content')).toBeNull() // really unmounted
    meanwhile()
    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    await flush()
  }

  it('stopped mid-list: the same place, both batches, only a reconcile is asked', async () => {
    const { rerender } = await open()
    await scrollTo(100) // near the top: the older batch
    expect(texts()).toEqual(['second batch', 'first batch'])
    expect(sidebar().scrollTop).toBe(600) // the row that was on screen stayed there
    await scrollTo(400)
    expect(cursors()).toEqual([undefined, 'c1'])
    const before = list()
    expect(before).toMatchObject({ cursor: 'c2', done: false })

    await away(rerender)

    expect(texts()).toEqual(['second batch', 'first batch'])
    // Coming back asks once, without a cursor: the check against the daemon's newest (spec §4.3). No batch is asked again, and with
    // nothing new the list is not written.
    expect(cursors().slice(2)).toEqual([undefined])
    expect(list()).toBe(before)
    expect(sidebar().scrollTop).toBe(400)
  })

  it('left at the bottom: a message sent meanwhile is there, at the bottom, on the way back', async () => {
    const { rerender } = await open()
    expect(sidebar().scrollTop).toBe(1000)
    const sent: Turn = { ...turn, id: 't1', index: 10, items: [{ type: 'user', id: 'u10', at: 1, index: 0, text: 'sent meanwhile', source: 'user' } as ConversationItem] }
    await away(rerender, () => act(() => useConversationStore.setState({ byKey: { [`${H}\0${SID}`]: { ...entry, doc: { ...entry.doc, turns: [turn, sent] } } } })))

    expect(texts()).toEqual(['first batch', 'sent meanwhile'])
    expect(sidebar().scrollTop).toBe(1500) // the new height
    expect(cursors()).toEqual([undefined, undefined])
  })
})

describe('the search tab across tab switches', { timeout: 30_000 }, () => {
  it('stays open with its results, asks nothing again and keeps its scroll position', async () => {
    clearAllFinds()
    searchConversation.mockReset().mockResolvedValue({ results: [{ item_id: 'u9', turn_index: 9, item_index: 0, at: 1, kind: 'user', source: 'user', snippet: 'first batch' }] })
    const { rerender } = render(<TabContent activeTab={execTab} allTabs={all} />)
    fireEvent.click(screen.getByRole('button', { name: useI18nStore.getState().t('room.search.placeholder') }))
    await flush()
    act(() => patchFind(findKey(getPrimaryPane(execTab.layout).id, SID), { query: 'first' }))
    await vi.waitFor(() => expect(screen.getAllByTestId('search-row')).toHaveLength(1))
    await scrollTo(40)

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('session-sidebar-content')).toBeNull() // really unmounted
    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    await act(() => new Promise<void>((r) => setTimeout(r, 300))) // past the typing pause

    expect(screen.getAllByTestId('search-row')).toHaveLength(1)
    expect(searchConversation).toHaveBeenCalledTimes(1)
    expect(sidebar().scrollTop).toBe(40)
  })
})
