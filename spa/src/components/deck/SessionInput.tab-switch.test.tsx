// Regression (CLAUDE.md tab-hosted rule): the draft in the session input, and the messages still waiting in the send queue,
// survive switching to another tab and back. The alive pool keeps no execution-kind tab by default (keepAliveCount 0), so the
// pane really unmounts: this mounts the real TabContent, not SessionInput alone.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { TabContent } from '../TabContent'
import { SessionInput } from './SessionInput'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../../lib/module-registry'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { useHostConfigStore } from '../../stores/useHostConfigStore'
import { createTab } from '../../types/tab'
import type { Tab } from '../../types/tab'
import { clearAllDrafts, draftKey, readDraft } from '../../lib/conversations/draft-memory'
import { UNDO_MS, clearAllSendQueues } from '../../lib/conversations/send-queue'
import { insertIntoPane } from '../../lib/conversations/pane-composer'
import { bindAdapter, clearAllAdapters } from '../../lib/conversations/deck-adapter'
import { terminalAdapter } from '../../lib/conversations/terminal-adapter'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/host-api', () => ({ pinnedHostFetch: fetchMock }))

const H = 'h', SID = '11111111-2222-4333-8444-555555555555'

let send: 'prompt' | 'not_wired' | undefined = 'prompt'
function SessionRenderer({ pane }: PaneRendererProps) {
  // the pane binds its terminal adapter (with a live target) before the input touches the queue, as SessionPaneContent does
  bindAdapter(draftKey(pane.id, H, SID), terminalAdapter(H, SID, undefined, () => ({ code: 'dev001', instance: 'g1' })))
  return <SessionInput paneKey={pane.id} hostId={H} sessionId={SID} capabilities={send && { send }} onSwitchToTerminal={() => {}} />
}
const Other = () => <div data-testid="other-tab" />

const sessionTab: Tab = { ...createTab({ kind: 'execution', executionId: 'exc_1', host: H }), id: 't-session' }
const dashTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
const all = [sessionTab, dashTab]
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement
const paneId = (sessionTab.layout as { pane: { id: string } }).pane.id

beforeEach(() => {
  cleanup()
  vi.useFakeTimers()
  send = 'prompt'
  fetchMock.mockReset().mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ outcome: 'handed', mode: 'fill' }))))
  clearModuleRegistry()
  registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: SessionRenderer }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: Other }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  useHostConfigStore.setState({ byHost: {}, ensureLoaded: async () => {} })
})
afterEach(() => { cleanup(); clearAllDrafts(); clearAllSendQueues(); clearAllAdapters(); vi.useRealTimers() })

describe('session input across tab switches', () => {
  it('keeps the typed draft when the reader switches to another tab and back', () => {
    const { rerender } = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    fireEvent.change(box(), { target: { value: 'half a thought' } })

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('session-input')).toBeNull() // really unmounted
    expect(screen.getByTestId('other-tab')).toBeInTheDocument()
    expect(readDraft(draftKey(paneId, H, SID))).toBe('half a thought')

    rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(box().value).toBe('half a thought')
  })

  it('takes text from outside while it is away, before what was typed, with the caret at the end, and keeps it', () => {
    const { rerender } = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    fireEvent.change(box(), { target: { value: 'make it blue' } })
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    insertIntoPane(paneId, '> picked\n\n')
    rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(box().value).toBe('> picked\n\nmake it blue')

    box().setSelectionRange(3, 3)
    act(() => insertIntoPane(paneId, '> second\n\n'))
    const both = '> second\n\n> picked\n\nmake it blue'
    expect([box().value, box().selectionStart]).toEqual([both, both.length])
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(box().value).toBe(both)
  })

  it('says at the switch that text for a background pane with no input is lost, without waiting out the 30 seconds', () => {
    send = 'not_wired'
    const { rerender } = render(<TabContent activeTab={dashTab} allTabs={all} />)
    const lost = vi.fn()
    insertIntoPane(paneId, '> picked\n\n', undefined, lost)
    expect(lost).not.toHaveBeenCalled()
    rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(lost).toHaveBeenCalledOnce()
    expect(readDraft(draftKey(paneId, H, SID))).toBeUndefined()
  })

  it('takes nothing before the first page is read, which may leave the pane without an input', () => {
    send = undefined
    const { rerender } = render(<TabContent activeTab={dashTab} allTabs={all} />)
    const lost = vi.fn()
    insertIntoPane(paneId, '> picked\n\n', undefined, lost)
    rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect([box().value, lost.mock.calls.length]).toEqual(['', 0])
    send = 'not_wired'
    rerender(<TabContent activeTab={{ ...sessionTab }} allTabs={all} />)
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(lost).toHaveBeenCalledOnce()
    expect(readDraft(draftKey(paneId, H, SID))).toBeUndefined()
  })

  it('keeps it across a full unmount and remount', () => {
    const first = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    fireEvent.change(box(), { target: { value: 'keep me' } })
    first.unmount()
    render(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(box().value).toBe('keep me')
  })

  it('a message in its undo window is still queued (and still goes out) after the switch', async () => {
    const { rerender } = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    fireEvent.change(box(), { target: { value: 'ship it' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(box().value).toBe('')
    expect(screen.getByTestId('queued-message')).toHaveTextContent('ship it')
    await act(() => vi.advanceTimersByTimeAsync(UNDO_MS))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
