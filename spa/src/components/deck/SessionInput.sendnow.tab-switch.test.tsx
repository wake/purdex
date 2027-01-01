// Regression (CLAUDE.md tab-hosted rule, deck-send-lingering P3): a remembered 「強制送出」 outlives a tab switch. Real TabContent (the pane really
// unmounts: keepAliveCount 0) with the real driver; the intent lives in the send queue and waits for the pane to watch again.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { TabContent } from '../TabContent'
import { SessionInput } from './SessionInput'
import { useSendQueueDriver } from '../../hooks/useSendQueueDriver'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../../lib/module-registry'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { useHostConfigStore } from '../../stores/useHostConfigStore'
import { useUnattendedStore } from '../../stores/useUnattendedStore'
import { createTab } from '../../types/tab'
import type { Tab } from '../../types/tab'
import { clearAllDrafts, draftKey } from '../../lib/conversations/draft-memory'
import { UNDO_MS, clearAllSendQueues, sendQueueFor } from '../../lib/conversations/send-queue'
import { bindAdapter, clearAllAdapters } from '../../lib/conversations/deck-adapter'
import { terminalAdapter } from '../../lib/conversations/terminal-adapter'
import { unboundSendPort } from '../../lib/conversations/send'
import type { Stage } from '../../lib/conversations/types'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/host-api', () => ({ pinnedHostFetch: fetchMock }))

const H = 'h', SID = '11111111-2222-4333-8444-555555555555'
const lost = { rawRows: undefined, queueCut: false, coveredFrom: Infinity, live: true, linked: true }
const NONE = {} as Record<string, Stage>
let stages = NONE

function SessionRenderer({ pane }: PaneRendererProps) {
  bindAdapter(draftKey(pane.id, H, SID), terminalAdapter(H, SID, undefined, () => ({ code: 'dev001', instance: 'g1' })))
  useSendQueueDriver(pane.id, H, SID, [], [], stages, lost)
  return <SessionInput paneKey={pane.id} hostId={H} sessionId={SID} capabilities={{ send: 'keys', send_now: 'keys' }} pendingInStream />
}
const Other = () => <div data-testid="other-tab" />

const sessionTab: Tab = { ...createTab({ kind: 'execution', executionId: 'exc_1', host: H }), id: 't-session' }
const dashTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
const all = [sessionTab, dashTab]
const paneId = (sessionTab.layout as { pane: { id: string } }).pane.id
const sendNows = () => fetchMock.mock.calls.filter((c) => String(c[1]).endsWith('/send-now'))

beforeEach(() => {
  cleanup()
  vi.useFakeTimers()
  stages = NONE
  useUnattendedStore.getState().reset()
  useUnattendedStore.getState().setStagesSupport(H, 'yes')
  fetchMock.mockReset().mockImplementation((_h: string, path: string) => Promise.resolve(new Response(JSON.stringify(path.endsWith('/send-now') ? { outcome: 'sent_now' } : { outcome: 'handed', mode: 'fill' }))))
  clearModuleRegistry()
  registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: SessionRenderer }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: Other }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  useHostConfigStore.setState({ byHost: {}, ensureLoaded: async () => {} })
})
afterEach(() => { cleanup(); clearAllDrafts(); clearAllSendQueues(); clearAllAdapters(); useUnattendedStore.getState().reset(); vi.useRealTimers() })

describe('a remembered send now across a tab switch', () => {
  it.each([['queued', 1], ['read', 0]] as const)('gone for over 10 s, and the message is %s on return: run %i times', async (stage, runs) => {
    const { rerender } = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    const box = () => screen.getByRole('textbox')
    fireEvent.change(box(), { target: { value: 'hello' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await act(() => vi.advanceTimersByTimeAsync(UNDO_MS))
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true }); await vi.advanceTimersByTimeAsync(0) })
    expect(sendNows()).toHaveLength(0) // on its way still

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('session-input')).toBeNull() // really unmounted
    await act(() => vi.advanceTimersByTimeAsync(11_000))
    const queue = sendQueueFor(draftKey(paneId, H, SID), () => unboundSendPort(H, SID))
    expect(queue.entries()[0].state).toBe('maybe')
    const id = queue.entries()[0].id
    stages = { [id]: { client_msg_id: id, stage, at: 1 } }
    expect(sendNows()).toHaveLength(0)

    rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(sendNows()).toHaveLength(runs)
  })
})
