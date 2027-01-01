// A question with no open card (#4634): after 3 s the dock draws it read-only and sends the person to the terminal. The real
// SessionPaneContent, SessionInput and TabContent (keepAliveCount 0); only the conversation is a value.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react'
import { TabContent } from './TabContent'
import { SessionPaneContent } from './SessionPaneContent'
import { registerModule, clearModuleRegistry } from '../lib/module-registry'
import { clearAllDrafts } from '../lib/conversations/draft-memory'
import { clearAllSendQueues } from '../lib/conversations/send-queue'
import { forgetDockDraftsOfPane } from '../lib/conversations/dock-memory'
import { emptyDoc, type ConversationDoc } from '../lib/conversations/model'
import { useHostStore } from '../stores/useHostStore'
import { useTabStore } from '../stores/useTabStore'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { useSessionViewStore, sessionBinding } from '../stores/useSessionViewStore'
import { useShownHostsStore } from '../stores/useShownHostsStore'
import { createTab, type Tab } from '../types/tab'
import type { ConversationApproval, ConversationItem } from '../lib/conversations/types'

const conv = vi.hoisted(() => ({ value: { state: 'off' } as unknown }))
vi.mock('../hooks/useConversationOfPane', () => ({ useConversationOfPane: () => conv.value }))
vi.mock('../hooks/useConversationViewGate', () => ({ useConversationViewGate: () => ({ ok: true, reason: null }) }))
vi.mock('./TerminalView', () => ({ default: () => <div data-testid="terminal-view" /> }))
vi.mock('../lib/host-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-api')>()), fetchWsTicket: vi.fn(async () => 't'), fetchInfo: () => Promise.reject(new Error('no network')) }))
vi.mock('../lib/host-config-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-config-api')>()), fetchHostConfig: () => Promise.reject(new Error('no network')) }))
vi.mock('../lib/quick-replies', async (orig) => ({ ...(await orig<typeof import('../lib/quick-replies')>()), useQuickReplies: () => [{ id: 'r', title: '好', content: '好' }] }))
vi.mock('../lib/rebuild/cwd-probe', () => ({ probeSessionCwd: vi.fn() }))
vi.mock('../lib/rebuild/provenance-probe', () => ({ probeSessionProvenance: vi.fn() }))
vi.mock('./deck/SessionStatusRow', () => ({ SessionStatusRow: () => null }))

const H = 'host-1'
const CODE = 'dev001'
const sessionTab: Tab = { ...createTab({ kind: 'tmux-session', hostId: H, sessionCode: CODE, mode: 'terminal', cachedName: CODE, tmuxInstance: 'i' }), id: 't-session' }
const dashTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
const paneId = (sessionTab.layout as { pane: { id: string } }).pane.id
const all = [sessionTab, dashTab]
const draw = (tab: Tab = sessionTab) => <TabContent activeTab={tab} allTabs={all} />

const step = (id: string, status = 'running') => ({
  type: 'step', id, at: 1, index: 0, kind: 'other', tool: 'AskUserQuestion', status, summary: 'q', started_at: 1, input: null,
  question: { questions: [{ question: '先做哪個方案？', multiple: false, options: [{ label: '甲案' }, { label: '乙案' }] }] },
}) as unknown as ConversationItem
const approval = (over: Record<string, unknown> = {}): ConversationApproval => ({
  id: 'a1', kind: 'hook_ask', state: 'open',
  payload: { tool_use_id: 's1', questions: [{ question: '先做哪個方案？', multiSelect: false, options: [{ label: '甲案' }] }], ...over },
})

interface State { status?: string; approvals?: ConversationApproval[]; known?: boolean; items?: ConversationItem[] }
const set = ({ status = 'waiting', approvals = [], known = true, items = [step('s1')] }: State = {}) => {
  const doc: ConversationDoc = {
    ...emptyDoc(), approvals, approvalsKnown: known, header: { title: 'T', status, backend: 'terminal', live: true },
    turns: [{ id: 't0', index: 0, started_at: 1, outcome: 'running', items }],
  }
  conv.value = { state: 'ready', hostId: H, sessionId: 's1', entry: { doc, status: 'live', reason: '', paging: false, subagents: {} } }
}

let view: ReturnType<typeof render>
const open = (state: State = {}) => { set(state); view = render(draw()) }
const change = (state: State = {}) => { set(state); view.rerender(draw()) }
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const card = () => screen.queryByTestId('dock-open-terminal')
const placeholder = () => document.querySelector('textarea')!.getAttribute('placeholder')
const IN_TERMINAL = 'The agent is waiting for your answer — answer in the terminal'

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: 1000, height: 600, top: 0, left: 0, right: 1000, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }))
  clearAllDrafts(); clearAllSendQueues(); forgetDockDraftsOfPane(paneId)
  clearModuleRegistry()
  registerModule({ id: 'terminal', name: 'Terminal', panes: [{ kind: 'tmux-session', component: SessionPaneContent }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div data-testid="other-tab" /> }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  useHostStore.setState({
    hosts: { [H]: { id: H, name: 'mlab', ip: '100.64.0.2', port: 7860, order: 0 } },
    hostOrder: [H], activeHostId: H, runtime: { [H]: { status: 'connected' as const, attachReady: true } },
  })
  useTabStore.setState({ tabs: { [sessionTab.id]: sessionTab, [dashTab.id]: dashTab }, tabOrder: [sessionTab.id, dashTab.id], activeTabId: sessionTab.id, visitHistory: [] })
  useSessionViewStore.setState({ byPane: {} })
  useSessionViewStore.getState().setView(sessionTab.id, paneId, sessionBinding(H, CODE), 'deck')
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })

describe('a question with no open card', () => {
  it('appears after 3 s, not before', async () => {
    open()
    await pass(2900)
    expect(card()).toBeNull()
    await pass(100)
    expect(card()).toBeEnabled()
  })

  it.each<[string, State]>([
    ['the connection is away', { known: false }],
    ['the status is not waiting', { status: 'running' }],
    ['an answerable card is open', { approvals: [approval()] }],
    ['no question step is running', { items: [step('s1', 'done')] }],
  ])('does not appear when %s', async (_, state) => {
    open(state)
    await pass(5000)
    expect(card()).toBeNull()
  })

  it('lists the question and its options, offers no answer, and opens the terminal', async () => {
    open()
    await pass(3000)
    expect(screen.getByTestId('dock-question')).toHaveTextContent('先做哪個方案？')
    expect(screen.getByTestId('dock-question')).toHaveTextContent('乙案')
    for (const id of ['dock-option', 'dock-submit', 'dock-other', 'dock-chat']) expect(screen.queryByTestId(id)).toBeNull()
    fireEvent.click(card()!)
    expect(screen.queryByTestId('session-view-deck')).toBeNull()
  })

  it('another step counts its own 3 s', async () => {
    open()
    await pass(3000)
    change({ items: [step('s2')] })
    expect(card()).toBeNull()
    await pass(2900)
    expect(card()).toBeNull()
    await pass(100)
    expect(card()).not.toBeNull()
  })

  it('a real card within the 3 s: the read-only one never shows', async () => {
    open()
    await pass(2000)
    change({ approvals: [approval()] })
    expect(card()).toBeNull()
    await pass(5000)
    expect(card()).toBeNull()
  })

  it('a real card replaces it at once, with no note', async () => {
    open()
    await pass(3000)
    change({ approvals: [approval()] })
    expect(card()).toBeNull()
    expect(screen.getByTestId('dock-option')).toBeInTheDocument()
    expect(screen.queryByTestId('dock-locked')).toBeNull()
  })

  it('goes at once, with no note, when the step ends', async () => {
    open()
    await pass(3000)
    change({ status: 'running', items: [step('s1', 'done')] })
    expect(screen.queryByTestId('question-dock')).toBeNull()
  })

  it('follows a real card that closed, after that card\'s own note', async () => {
    open({ approvals: [approval()] })
    change()
    expect(screen.getByTestId('dock-locked')).toBeInTheDocument()
    expect(screen.queryByTestId('dock-more')).toBeNull()
    await pass(1500)
    expect(screen.queryByTestId('question-dock')).toBeNull()
    await pass(1500)
    expect(card()).not.toBeNull()
  })

  it('the input and the quick replies say the same as the card', async () => {
    open()
    await pass(2900)
    expect(placeholder()).not.toBe(IN_TERMINAL)
    expect(screen.getByTestId('quick-replies')).toBeInTheDocument()
    await pass(100)
    expect(placeholder()).toBe(IN_TERMINAL)
    expect(screen.queryByTestId('quick-replies')).toBeNull()
  })

  it('the placeholder: a terminal-only card, and an answerable one', () => {
    open({ approvals: [approval({ terminal_only: true })] })
    expect(placeholder()).toBe(IN_TERMINAL)
    change({ approvals: [approval()] })
    expect(placeholder()).toBe('The agent is waiting for your answer — answer above')
  })

  it('is there again after leaving the tab and coming back', async () => {
    open()
    await pass(3000)
    view.rerender(draw(dashTab))
    expect(screen.getByTestId('other-tab')).toBeInTheDocument()
    view.rerender(draw())
    await pass(3000)
    expect(card()).not.toBeNull()
  })
})
