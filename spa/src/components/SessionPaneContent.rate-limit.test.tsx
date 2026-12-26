// SessionPaneContent mounts the rate-limit card on the terminal view only (accounts phase 7). Setup copied from the launch test.
// NA-1: SessionPaneContent decides when a live session with no agent shows the launch panel, and renders the SAME panel for the
// deck and the chat, before the split into DeckPane / ChatPane (so neither DeckUnreadable no_session nor an empty ChatView).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react'
import { TabContent } from './TabContent'
import { SessionPaneContent } from './SessionPaneContent'
import { registerModule, clearModuleRegistry } from '../lib/module-registry'
import { useHostStore } from '../stores/useHostStore'
import { useTabStore } from '../stores/useTabStore'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { useSessionStore } from '../stores/useSessionStore'
import { useNexHostStore } from '../stores/useNexHostStore'
import { useSessionViewStore, sessionBinding } from '../stores/useSessionViewStore'
import { useLaunchPlanStore, resetLaunchPlanFlights } from '../stores/useLaunchPlanStore'
import { useAgentStore } from '../stores/useAgentStore'
import { useShownHostsStore } from '../stores/useShownHostsStore'
import { createTab } from '../types/tab'
import type { Tab } from '../types/tab'
import type { LaunchPlan } from '../lib/launch-plan'

const conv = vi.hoisted(() => ({ value: { state: 'off' } as unknown }))
const gate = vi.hoisted(() => ({ value: { ok: false, reason: 'not_agent' } as { ok: boolean; reason: string | null } }))
const plans = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('../hooks/useConversationOfPane', () => ({ useConversationOfPane: () => conv.value }))
vi.mock('../hooks/useConversationViewGate', () => ({ useConversationViewGate: () => gate.value }))
vi.mock('../lib/launch-plan', async (orig) => ({ ...(await orig<typeof import('../lib/launch-plan')>()), fetchLaunchPlan: plans.fetch }))
vi.mock('./TerminalView', () => ({ default: () => <div data-testid="terminal-view" /> }))
vi.mock('../lib/host-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-api')>()), fetchWsTicket: vi.fn(async () => 't') }))
vi.mock('../lib/rebuild/cwd-probe', () => ({ probeSessionCwd: vi.fn() }))
vi.mock('../lib/rebuild/provenance-probe', () => ({ probeSessionProvenance: vi.fn() }))
vi.mock('./deck/SessionInput', () => ({ SessionInput: () => <div data-testid="input-footer" /> }))

const H = 'host-1'
const CODE = 'dev001'
const sessionTab: Tab = {
  ...createTab({ kind: 'tmux-session', hostId: H, sessionCode: CODE, mode: 'terminal', cachedName: CODE, tmuxInstance: 'i' }),
  id: 't-session',
}
const paneIdOf = (tab: Tab) => (tab.layout as { pane: { id: string } }).pane.id
const plan = (over: Partial<LaunchPlan> = {}): LaunchPlan => ({
  agentRunning: false, tmuxInstance: 'i', dir: { path: '/w/proj', state: 'move' },
  resume: { line: 'claude --resume x' }, fresh: { line: 'claude' }, busy: null, ...over,
})
const setCaps = (caps: string[]) =>
  useNexHostStore.setState({
    ensure: async () => {}, // the fixture entry has no phase; a real ensure would refetch it away
    byHost: { [H]: { daemonCapabilities: caps } } as unknown as ReturnType<typeof useNexHostStore.getState>['byHost'],
  })
const setView = (v: 'terminal' | 'deck' | 'chat') =>
  act(() => useSessionViewStore.getState().setView(sessionTab.id, paneIdOf(sessionTab), sessionBinding(H, CODE), v))
const mount = () => render(<TabContent activeTab={sessionTab} allTabs={[sessionTab]} />)

afterEach(() => { vi.restoreAllMocks() })
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: 1000, height: 600, top: 0, left: 0, right: 1000, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }))
  cleanup()
  conv.value = { state: 'off' }
  gate.value = { ok: false, reason: 'not_agent' }
  plans.fetch.mockReset()
  useLaunchPlanStore.setState({ entries: {} })
  resetLaunchPlanFlights()
  plans.fetch.mockResolvedValue(plan())
  clearModuleRegistry()
  registerModule({ id: 'terminal', name: 'Terminal', panes: [{ kind: 'tmux-session', component: SessionPaneContent }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  useHostStore.setState({
    hosts: { [H]: { id: H, name: 'mlab', ip: '100.64.0.2', port: 7860, order: 0 } },
    hostOrder: [H], activeHostId: H, runtime: { [H]: { status: 'connected' as const, attachReady: true } },
  })
  useTabStore.setState({ tabs: { [sessionTab.id]: sessionTab }, tabOrder: [sessionTab.id], activeTabId: sessionTab.id, visitHistory: [] })
  useSessionViewStore.setState({ byPane: {} })
  useSessionStore.setState({ sessions: { [H]: [{ code: CODE, name: CODE, cwd: '/w/proj', mode: 'terminal', branch: 'main', tmux_instance: 'i' }] } })
  setCaps(['session.launch.v1'])
})

vi.mock('./RateLimitCard', () => ({ RateLimitCard: (p: { sessionCode: string }) => <div data-testid="rate-limit-card-mock">{p.sessionCode}</div> }))

describe('the rate-limit card in the pane', () => {
  it('is mounted in the terminal view and not in the deck', () => {
    gate.value = { ok: false, reason: 'not_agent' }
    mount()
    expect(screen.getByTestId('rate-limit-card-mock').textContent).toBe(CODE)
    setView('deck')
    expect(screen.queryByTestId('rate-limit-card-mock')).toBeNull()
  })
})
