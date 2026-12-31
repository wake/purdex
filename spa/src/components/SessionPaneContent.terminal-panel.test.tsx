// The terminal view draws the right panel a deck or chat button opened, and no status row of its own (the terminal already shows
// Claude Code's status line, and the App's bar the usage).
// The terminal layer stays mounted under every view (D2), so its panel must be shut while another view is shown, and closing a
// panel hands the keyboard back to the terminal.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useEffect, useRef } from 'react'
import { render, screen, cleanup, act, fireEvent, within } from '@testing-library/react'
import { TabContent } from './TabContent'
import { SessionPaneContent } from './SessionPaneContent'
import { registerModule, clearModuleRegistry } from '../lib/module-registry'
import { clearAllDrafts } from '../lib/conversations/draft-memory'
import { clearAllSendQueues } from '../lib/conversations/send-queue'
import { clearAllPanels, conversationBinding, openPanel, readPanel } from '../lib/conversations/panel-memory'
import { emptyDoc } from '../lib/conversations/model'
import { useHostStore } from '../stores/useHostStore'
import { useTabStore } from '../stores/useTabStore'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { useSessionViewStore, sessionBinding } from '../stores/useSessionViewStore'
import { useShownHostsStore } from '../stores/useShownHostsStore'
import { useNexHostStore } from '../stores/useNexHostStore'
import { useSidebarTabIds } from '../lib/conversations/sidebar-tabs'
import { createTab } from '../types/tab'
import type { Tab } from '../types/tab'
import type { PaneConversation } from '../hooks/useConversationOfPane'

const conv = vi.hoisted(() => ({ value: { state: 'off' } as unknown }))
vi.mock('../lib/conversations/sidebar-tabs', () => ({ useSidebarTabIds: vi.fn(() => []) }))
const term = vi.hoisted(() => ({ mounts: 0, focus: vi.fn() }))
vi.mock('../hooks/useConversationOfPane', () => ({ useConversationOfPane: () => conv.value }))
vi.mock('../hooks/useConversationViewGate', () => ({ useConversationViewGate: () => ({ ok: true, reason: null }) }))
// The real TerminalView takes focus when `refocus` changes while visible (TerminalView.test.tsx); here a textarea stands in.
vi.mock('./TerminalView', () => ({
  default: function FakeTerminalView({ refocus = 0, visible }: { refocus?: number; visible?: boolean }) {
    const ref = useRef<HTMLTextAreaElement>(null)
    const first = useRef(true)
    useEffect(() => { term.mounts++ }, [])
    useEffect(() => {
      if (first.current) { first.current = false; return }
      if (visible) { term.focus(); ref.current?.focus() }
    }, [refocus, visible])
    return <div data-testid="terminal-view"><textarea ref={ref} data-testid="term-input" /></div>
  },
}))
vi.mock('./file-tree/FileTreePane', () => ({ FileTreePane: () => <div data-testid="file-tree-stub" /> }))
vi.mock('../lib/host-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-api')>()), fetchWsTicket: vi.fn(async () => 't'), fetchInfo: () => Promise.reject(new Error('no network')) }))
vi.mock('../lib/host-config-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-config-api')>()), fetchHostConfig: () => Promise.reject(new Error('no network')) }))
vi.mock('../lib/rebuild/cwd-probe', () => ({ probeSessionCwd: vi.fn() }))
vi.mock('../lib/rebuild/provenance-probe', () => ({ probeSessionProvenance: vi.fn() }))
vi.mock('./deck/SessionInput', () => ({ SessionInput: () => <div data-testid="input-footer" /> }))

const H = 'host-1'
const CODE = 'dev001'
const sessionTab: Tab = {
  ...createTab({ kind: 'tmux-session', hostId: H, sessionCode: CODE, mode: 'terminal', cachedName: CODE, tmuxInstance: 'i' }),
  id: 't-session',
}
const dashTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
const paneId = (tab: Tab) => (tab.layout as { pane: { id: string } }).pane.id
const all = [sessionTab, dashTab]
const PANE = paneId(sessionTab)

const ready: PaneConversation = {
  state: 'ready', hostId: H, sessionId: 's1',
  entry: { doc: { ...emptyDoc() }, status: 'live', reason: '', paging: false, subagents: {} },
}

let width = 1000
const setView = (v: 'terminal' | 'deck' | 'chat') =>
  act(() => useSessionViewStore.getState().setView(sessionTab.id, PANE, sessionBinding(H, CODE), v))
const mount = () => render(<TabContent activeTab={sessionTab} allTabs={all} />)
const layer = () => screen.getByTestId('session-terminal-layer')
// what the deck's files button does: the terminal view has no button of its own
const openFiles = (sessionId = 's1') => act(() => openPanel(PANE, conversationBinding(H, sessionId), { kind: 'files', hostId: H, sessionCode: CODE, tmuxInstance: 'i' }, { keepBack: true }))

afterEach(() => { vi.restoreAllMocks() })
beforeEach(() => {
  vi.mocked(useSidebarTabIds).mockReturnValue([])
  width = 1000
  term.mounts = 0
  term.focus.mockClear()
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width, height: 600, top: 0, left: 0, right: width, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }))
  clearAllPanels()
  cleanup()
  clearAllDrafts(); clearAllSendQueues()
  conv.value = ready
  clearModuleRegistry()
  registerModule({ id: 'terminal', name: 'Terminal', panes: [{ kind: 'tmux-session', component: SessionPaneContent }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div data-testid="other-tab" /> }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  useNexHostStore.setState({ byHost: { [H]: { daemonCapabilities: ['fs.tree.v1', 'git.file.v1'] } } } as never)
  useHostStore.setState({
    hosts: { [H]: { id: H, name: 'mlab', ip: '100.64.0.2', port: 7860, order: 0 } },
    hostOrder: [H], activeHostId: H, runtime: { [H]: { status: 'connected' as const, attachReady: true } },
  })
  useTabStore.setState({ tabs: { [sessionTab.id]: sessionTab, [dashTab.id]: dashTab }, tabOrder: [sessionTab.id, dashTab.id], activeTabId: sessionTab.id, visitHistory: [] })
  useSessionViewStore.setState({ byPane: {} })
})

describe('the terminal view', () => {
  it('draws no status row, with or without a conversation', () => {
    for (const value of [ready, { state: 'off' }]) {
      conv.value = value
      mount()
      expect(within(layer()).queryByTestId('status-row')).toBeNull()
      expect(within(layer()).queryByTestId('files-button')).toBeNull()
      cleanup()
    }
  })

  it('the terminal stays mounted once when the panel opens and the view swaps', () => {
    mount()
    openFiles()
    setView('deck')
    setView('terminal')
    expect(term.mounts).toBe(1)
  })
})

describe('the panel and the view swap', () => {
  it('a panel opened in the terminal view is shut in the deck (the deck has its own), and one again when back', () => {
    mount()
    openFiles()
    expect(within(layer()).getAllByTestId('session-right-panel')).toHaveLength(1)
    setView('deck')
    expect(within(layer()).queryByTestId('session-right-panel')).toBeNull()
    expect(screen.getAllByTestId('session-right-panel')).toHaveLength(1)
    setView('terminal')
    expect(screen.getAllByTestId('session-right-panel')).toHaveLength(1)
    expect(within(layer()).getAllByTestId('session-right-panel')).toHaveLength(1)
  })

  it('Esc closes it once and clears the memory', () => {
    mount()
    openFiles()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('session-right-panel')).toBeNull()
    expect(readPanel(PANE)).toBeUndefined()
  })

  // the pane closes it, in every view: the deck's files button only opens and closes its own
  it.each(['terminal', 'deck'] as const)('a files panel left open for another tmux session (a rebuild) is shut in the %s view', (v) => {
    setView(v)
    act(() => openPanel(PANE, conversationBinding(H, 's1'), { kind: 'files', hostId: H, sessionCode: 'old001', tmuxInstance: 'i' }, { keepBack: true }))
    mount()
    expect(readPanel(PANE)).toBeUndefined()
    expect(screen.queryByTestId('session-right-panel')).toBeNull()
  })

  it('a files panel opened in a bare shell is still there when the conversation appears', () => {
    conv.value = { state: 'off' }
    const view = mount()
    openFiles('')
    conv.value = ready
    view.rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(readPanel(PANE)?.binding).toBe(conversationBinding(H, 's1'))
    expect(screen.getByTestId('session-right-panel')).toBeInTheDocument()
  })
})

describe('focus returns to the terminal when the panel closes', () => {
  it('docked: the ✕ and Esc each ask the terminal for focus once', () => {
    mount()
    for (const close of [
      () => fireEvent.click(screen.getByTestId('panel-close')),
      () => fireEvent.keyDown(document, { key: 'Escape' }),
    ]) {
      openFiles()
      term.focus.mockClear()
      act(() => close())
      expect(term.focus).toHaveBeenCalledTimes(1)
    }
  })

  it('overlay: the ✕, the scrim and Esc each end with the terminal focused', () => {
    width = 600
    mount()
    for (const close of [
      () => fireEvent.click(screen.getByTestId('panel-close')),
      () => fireEvent.click(screen.getByTestId('split-scrim')),
      () => fireEvent.keyDown(document, { key: 'Escape' }),
    ]) {
      openFiles()
      expect(screen.getByTestId('split-overlay')).toBeInTheDocument()
      act(() => close())
      expect(document.activeElement).toBe(screen.getByTestId('term-input'))
    }
  })

  it('in the deck, opening and closing a panel does not touch the terminal', () => {
    mount()
    setView('deck')
    term.focus.mockClear()
    fireEvent.click(screen.getByTestId('files-button'))
    fireEvent.click(screen.getByTestId('panel-close'))
    expect(term.focus).not.toHaveBeenCalled()
  })
})

describe('a link in the terminal view\'s panel', () => {
  afterEach(() => { delete (window as unknown as Record<string, unknown>).electronAPI })

  it('opens a loopback page on the session\'s host', () => {
    ;(window as unknown as Record<string, unknown>).electronAPI = { openHostBrowserView: vi.fn() }
    const task = { type: 'step', id: 'k1', at: 1, index: 0, kind: 'task', tool: 'Task', status: 'done', summary: 'look', started_at: 1, input: null, subagent: { agent_id: 'ag1', description: 'look', type: 'Explore' }, children: [{ type: 'agent_text', id: 'a1', at: 2, index: 1, markdown: '[site](http://localhost:3004/)' }] }
    conv.value = { ...ready, entry: { ...ready.entry!, doc: { ...emptyDoc(), turns: [{ id: 't0', index: 0, started_at: 1, outcome: 'done', items: [task] }] } } } as never
    mount()
    act(() => openPanel(PANE, conversationBinding(H, 's1'), { kind: 'subagent', turnId: 't0', stepId: 'k1' }))
    fireEvent.click(within(screen.getByTestId('session-right-panel')).getByRole('link', { name: 'site' }))
    const contents = Object.values(useTabStore.getState().tabs).map((tab) => (tab.layout.type === 'leaf' ? tab.layout.pane.content : null))
    expect(contents).toContainEqual({ kind: 'browser', url: 'http://localhost:3004/', hostId: H })
  })
})
