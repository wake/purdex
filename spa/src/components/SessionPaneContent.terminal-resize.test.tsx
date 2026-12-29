// #4118 (lead point 1): opening or closing the panel changes the tmux size ONCE. Real TerminalView + useTerminal + useTerminalWs;
// xterm, its fit addon, the WebSocket, ResizeObserver and rAF are stand-ins the test drives, so `conn.resize` can be counted.
// (kept from the sibling test:) the terminal view draws the right panel a deck or chat button opened.
// The terminal layer stays mounted under every view (D2), so its panel must be shut while another view is shown, and closing a
// panel hands the keyboard back to the terminal.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react'
import { TabContent } from './TabContent'
import { SessionPaneContent } from './SessionPaneContent'
import { registerModule, clearModuleRegistry } from '../lib/module-registry'
import { clearAllDrafts } from '../lib/conversations/draft-memory'
import { clearAllSendQueues } from '../lib/conversations/send-queue'
import { clearAllPanels, conversationBinding, openPanel, panelWidth } from '../lib/conversations/panel-memory'
import { emptyDoc } from '../lib/conversations/model'
import { useHostStore } from '../stores/useHostStore'
import { useTabStore } from '../stores/useTabStore'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { useSessionViewStore } from '../stores/useSessionViewStore'
import { useShownHostsStore } from '../stores/useShownHostsStore'
import { useNexHostStore } from '../stores/useNexHostStore'
import { createTab } from '../types/tab'
import type { Tab } from '../types/tab'
import type { PaneConversation } from '../hooks/useConversationOfPane'

const conv = vi.hoisted(() => ({ value: { state: 'off' } as unknown }))
const rig = vi.hoisted(() => ({
  width: 1000,
  resize: vi.fn(),
  fits: 0,
  rafs: new Map<number, () => void>(),
  ros: [] as Array<(e: unknown[]) => void>,
}))
vi.mock('../hooks/useConversationOfPane', () => ({ useConversationOfPane: () => conv.value }))
vi.mock('../hooks/useConversationViewGate', () => ({ useConversationViewGate: () => ({ ok: true, reason: null }) }))
// xterm: cols / rows change only through resize(), and onResize fires only when they really changed (as xterm does).
vi.mock('@xterm/xterm', () => ({
  Terminal: vi.fn(function (this: Record<string, unknown>) {
    const subs: Array<(d: { cols: number; rows: number }) => void> = []
    Object.assign(this, {
      cols: 80, rows: 24, options: {}, unicode: { activeVersion: '6' },
      loadAddon(a: { term?: unknown }) { a.term = this },
      open: vi.fn(), write: vi.fn(), focus: vi.fn(), dispose: vi.fn(),
      onData: () => ({ dispose: vi.fn() }), onTitleChange: () => ({ dispose: vi.fn() }),
      registerLinkProvider: () => ({ dispose: vi.fn() }),
      onResize(fn: (d: { cols: number; rows: number }) => void) { subs.push(fn); return { dispose: vi.fn() } },
      resize(cols: number, rows: number) {
        if (cols === this.cols && rows === this.rows) return
        this.cols = cols; this.rows = rows
        subs.forEach((fn) => fn({ cols, rows }))
      },
    })
  }),
}))
// fit: the terminal box is as wide as the pane, minus the docked panel (an overlay takes nothing), 10 px a column.
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn(function (this: { term?: { resize: (c: number, r: number) => void } }) {
    Object.assign(this, {
      dispose: vi.fn(),
      fit(this: { term?: { resize: (c: number, r: number) => void } }) {
        rig.fits++
        const docked = document.querySelector('[data-testid="session-split"][data-mode="docked"]') && document.querySelector('[data-testid="session-right-panel"]')
        this.term?.resize(Math.floor((rig.width - (docked ? panelWidth(rig.width, 'files') : 0)) / 10), 24)
      },
    })
  }),
}))
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: vi.fn(function () { return { dispose: vi.fn(), onContextLoss: vi.fn() } }) }))
vi.mock('@xterm/addon-unicode11', () => ({ Unicode11Addon: vi.fn(function () { return { dispose: vi.fn() } }) }))
vi.mock('../lib/ws', () => ({ connectTerminal: vi.fn(() => ({ send: vi.fn(), resize: rig.resize, close: vi.fn() })) }))
vi.mock('./file-tree/FileTreePane', () => ({ FileTreePane: () => <div /> }))
vi.mock('../lib/host-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-api')>()), fetchWsTicket: vi.fn(async () => 't'), fetchInfo: () => Promise.reject(new Error('no network')) }))
vi.mock('../lib/rebuild/cwd-probe', () => ({ probeSessionCwd: vi.fn() }))
vi.mock('../lib/rebuild/provenance-probe', () => ({ probeSessionProvenance: vi.fn() }))
vi.mock('./deck/SessionInput', () => ({ SessionInput: () => <div /> }))

const H = 'host-1'
const CODE = 'dev001'
const sessionTab: Tab = {
  ...createTab({ kind: 'tmux-session', hostId: H, sessionCode: CODE, mode: 'terminal', cachedName: CODE, tmuxInstance: 'i' }),
  id: 't-session',
}
const dashTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
const all = [sessionTab, dashTab]
const PANE = (sessionTab.layout as { pane: { id: string } }).pane.id

const ready: PaneConversation = {
  state: 'ready', hostId: H, sessionId: 's1',
  entry: { doc: { ...emptyDoc() }, status: 'live', reason: '', paging: false, subagents: {} },
}

let nextRaf = 1
/** One frame: run every callback that was queued (and those they queue), as the browser would before the next paint. */
const frame = () => act(() => {
  while (rig.rafs.size) {
    const [id, cb] = rig.rafs.entries().next().value as [number, () => void]
    rig.rafs.delete(id)
    cb()
  }
})
/** The observers fire three times in one frame (the browser may report a layout change more than once). */
const fireObservers = () => act(() => {
  for (let i = 0; i < 3; i++) rig.ros.forEach((cb) => cb([{ contentRect: { width: rig.width, height: 600 } }]))
})
// what the deck's files button does: the terminal view has no button of its own
const openFiles = () => act(() => openPanel(PANE, conversationBinding(H, 's1'), { kind: 'files', hostId: H, sessionCode: CODE, tmuxInstance: 'i' }, { keepBack: true }))

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })
beforeEach(() => {
  rig.width = 1000; rig.fits = 0; rig.resize.mockClear(); rig.rafs.clear(); rig.ros = []; nextRaf = 1
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { const id = nextRaf++; rig.rafs.set(id, cb); return id })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { rig.rafs.delete(id) })
  vi.stubGlobal('ResizeObserver', class { constructor(cb: (e: unknown[]) => void) { rig.ros.push(cb) } observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: rig.width, height: 600, top: 0, left: 0, right: rig.width, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }))
  clearAllPanels()
  cleanup()
  clearAllDrafts(); clearAllSendQueues()
  conv.value = ready
  clearModuleRegistry()
  registerModule({ id: 'terminal', name: 'Terminal', panes: [{ kind: 'tmux-session', component: SessionPaneContent }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div /> }] })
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

/** Mount, settle the first fit, and return the counts to compare against. */
function settle() {
  render(<TabContent activeTab={sessionTab} allTabs={all} />)
  frame()
  rig.resize.mockClear()
  rig.fits = 0
}

describe('the panel changes the tmux size once', () => {
  it('docked: opening adds one conn.resize (one fit for three observer callbacks), closing adds one more', () => {
    settle()
    openFiles()
    fireObservers()
    frame()
    expect(rig.fits).toBe(1)
    expect(rig.resize).toHaveBeenCalledTimes(1)
    expect(rig.resize).toHaveBeenLastCalledWith(Math.floor((1000 - panelWidth(1000, 'files')) / 10), 24)
    fireEvent.click(screen.getByTestId('panel-close'))
    fireObservers()
    frame()
    expect(rig.resize).toHaveBeenCalledTimes(2)
    expect(rig.resize).toHaveBeenLastCalledWith(100, 24)
  })

  it('overlay: the terminal keeps its width, so neither opening nor closing resizes it', () => {
    rig.width = 600
    settle()
    openFiles()
    fireObservers()
    frame()
    fireEvent.click(screen.getByTestId('panel-close'))
    fireObservers()
    frame()
    expect(rig.resize).not.toHaveBeenCalled()
  })
})

describe('switching away and back (the real TabContent unmounts the pane)', () => {
  it('the files panel is still open, and the remounted terminal refits to the docked width and tells tmux', () => {
    const view = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    frame()
    openFiles()
    view.rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('session-terminal-layer')).toBeNull()
    rig.fits = 0
    rig.resize.mockClear()
    view.rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    frame()
    expect(screen.getByTestId('session-right-panel')).toBeInTheDocument()
    expect(rig.fits).toBeGreaterThanOrEqual(1)
    expect(rig.resize).toHaveBeenLastCalledWith(Math.floor((1000 - panelWidth(1000, 'files')) / 10), 24)
  })
})
