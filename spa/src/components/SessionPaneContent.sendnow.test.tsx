// deck-send-lingering P3 in the real session pane, KEPT ALIVE (keepAliveCount > 0): a tab switch only hides it. A hidden pane runs no send-now,
// holds nothing back, and takes no result off the queue.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react'
import { useReducer } from 'react'
import { TabContent } from './TabContent'
import { SessionPaneContent } from './SessionPaneContent'
import { registerModule, clearModuleRegistry } from '../lib/module-registry'
import { clearAllDrafts } from '../lib/conversations/draft-memory'
import { UNDO_MS, clearAllSendQueues } from '../lib/conversations/send-queue'
import { clearAllAdapters } from '../lib/conversations/deck-adapter'
import { emptyDoc } from '../lib/conversations/model'
import { useHostStore } from '../stores/useHostStore'
import { useTabStore } from '../stores/useTabStore'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { useUnattendedStore } from '../stores/useUnattendedStore'
import { useSessionViewStore, sessionBinding } from '../stores/useSessionViewStore'
import { useShownHostsStore } from '../stores/useShownHostsStore'
import { createTab } from '../types/tab'
import type { Tab } from '../types/tab'
import type { Stage } from '../lib/conversations/types'

const conv = vi.hoisted(() => ({ stages: {} as Record<string, unknown>, redraw: () => {} }))
vi.mock('../hooks/useConversationOfPane', () => ({
  useConversationOfPane: () => {
    const [, redraw] = useReducer((n: number) => n + 1, 0)
    conv.redraw = redraw
    return {
      state: 'ready', hostId: 'host-1', sessionId: 's1',
      entry: { doc: { ...emptyDoc(), capabilities: { send: 'keys', send_now: 'keys' }, stages: conv.stages, stagesKnown: true }, status: 'live', reason: '', paging: false, subagents: {} },
    }
  },
}))
vi.mock('../hooks/useConversationViewGate', () => ({ useConversationViewGate: () => ({ ok: true, reason: null }) }))
vi.mock('./TerminalView', () => ({ default: () => <div data-testid="terminal-view" /> }))
const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../lib/host-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-api')>()), pinnedHostFetch: fetchMock, hostFetch: () => Promise.reject(new Error('no network')), fetchWsTicket: vi.fn(async () => 't'), fetchInfo: () => Promise.reject(new Error('no network')) }))
vi.mock('../lib/host-config-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-config-api')>()), fetchHostConfig: () => Promise.reject(new Error('no network')) }))
vi.mock('../lib/rebuild/cwd-probe', () => ({ probeSessionCwd: vi.fn() }))
vi.mock('../lib/rebuild/provenance-probe', () => ({ probeSessionProvenance: vi.fn() }))

const H = 'host-1', CODE = 'dev001'
const sessionTab: Tab = { ...createTab({ kind: 'tmux-session', hostId: H, sessionCode: CODE, mode: 'terminal', cachedName: CODE, tmuxInstance: 'i' }), id: 't-session' }
const dashTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
const all = [sessionTab, dashTab]
const paneId = (sessionTab.layout as { pane: { id: string } }).pane.id
const calls = (verb: string) => fetchMock.mock.calls.filter((c) => String(c[1]).endsWith(`/${verb}`))
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement
const hint = () => screen.queryByTestId('session-input-hint')?.textContent ?? null
let answerSendNow: (body: object, status?: number) => void = () => {}

beforeEach(() => {
  cleanup()
  vi.useFakeTimers()
  clearAllDrafts(); clearAllSendQueues(); clearAllAdapters()
  conv.stages = {}
  useUnattendedStore.getState().reset()
  useUnattendedStore.getState().setStagesSupport(H, 'yes')
  fetchMock.mockReset().mockImplementation((_h: string, path: string) => {
    if (path.endsWith('/send-now')) return new Promise<Response>((resolve) => { answerSendNow = (body, status = 200) => resolve(new Response(JSON.stringify(body), { status })) })
    return Promise.resolve(new Response(JSON.stringify({ outcome: 'handed', mode: 'fill' })))
  })
  clearModuleRegistry()
  registerModule({ id: 'terminal', name: 'Terminal', panes: [{ kind: 'tmux-session', component: SessionPaneContent }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div data-testid="other-tab" /> }] })
  useUISettingsStore.setState({ keepAliveCount: 2 })
  useShownHostsStore.setState({ ids: [H] })
  useHostStore.setState({ hosts: { [H]: { id: H, name: 'mlab', ip: '100.64.0.2', port: 7860, order: 0 } }, hostOrder: [H], activeHostId: H, runtime: { [H]: { status: 'connected' as const, attachReady: true } } })
  useTabStore.setState({ tabs: { [sessionTab.id]: sessionTab, [dashTab.id]: dashTab }, tabOrder: [sessionTab.id, dashTab.id], activeTabId: sessionTab.id, visitHistory: [] })
  useSessionViewStore.setState({ byPane: {} })
})
afterEach(() => { cleanup(); clearAllDrafts(); clearAllSendQueues(); clearAllAdapters(); useUnattendedStore.getState().reset(); vi.useRealTimers() })

const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const submit = async (text: string) => {
  fireEvent.change(box(), { target: { value: text } })
  fireEvent.keyDown(box(), { key: 'Enter' })
  await tick(UNDO_MS)
}
const pressSendNow = async () => { fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true }); await tick() }
const stage = async (s: string) => {
  const id = JSON.parse(calls('submit')[0][2].body).client_msg_id as string
  conv.stages = { [id]: { client_msg_id: id, stage: s, at: 1 } satisfies Stage }
  await act(async () => { conv.redraw(); await vi.advanceTimersByTimeAsync(0) })
}
async function open() {
  const view = render(<TabContent activeTab={sessionTab} allTabs={all} />)
  act(() => useSessionViewStore.getState().setView(sessionTab.id, paneId, sessionBinding(H, CODE), 'deck'))
  await tick()
  const show = async (tab: Tab) => { view.rerender(<TabContent activeTab={tab} allTabs={all} />); await tick() }
  return { view, show }
}

describe('a send now in a kept-alive pane that is hidden', () => {
  it('runs nothing and holds nothing back until the pane is shown again', async () => {
    const { show } = await open()
    await submit('hello')
    await pressSendNow()
    await submit('later')
    expect(calls('submit')).toHaveLength(1) // held

    await show(dashTab)
    expect(screen.getByTestId('session-footer')).toBeInTheDocument() // hidden, not unmounted
    expect(calls('submit')).toHaveLength(2)
    await stage('queued')
    expect(calls('send-now')).toHaveLength(0)

    await show(sessionTab)
    expect(calls('send-now')).toHaveLength(1)
  })

  it.each(['still kept', 'evicted meanwhile'])('leaves a result that came in the background for the return, %s: shown once', async (how) => {
    const { show } = await open()
    await submit('hello')
    await stage('queued')
    await pressSendNow()
    expect(calls('send-now')).toHaveLength(1)

    await show(dashTab)
    await act(async () => { answerSendNow({ outcome: 'refused', reason: 'no_owner' }, 409); await vi.advanceTimersByTimeAsync(0) })
    if (how === 'evicted meanwhile') {
      await act(async () => { useUISettingsStore.setState({ keepAliveCount: 0 }) })
      expect(screen.queryByTestId('session-footer')).toBeNull()
    }
    await show(sessionTab)
    expect(hint() ?? '').toMatch(/not ready/)

    await act(async () => { useUISettingsStore.setState({ keepAliveCount: 0 }) })
    await show(dashTab)
    await show(sessionTab)
    expect(hint()).toBeNull()
  })

  it('says the host was busy when the retry finds the pane hidden, with nothing marked', async () => {
    const { show } = await open()
    await pressSendNow()
    await act(async () => { answerSendNow({ outcome: 'refused', reason: 'busy' }, 429); await vi.advanceTimersByTimeAsync(0) })
    await show(dashTab)
    await tick(10_000)
    expect(calls('send-now')).toHaveLength(1)
    await show(sessionTab)
    expect(screen.queryAllByTestId('session-input-hint').map((e) => e.textContent)).toEqual([expect.stringMatching(/busy/)])
    expect(calls('send-now')).toHaveLength(1)
  })
})
