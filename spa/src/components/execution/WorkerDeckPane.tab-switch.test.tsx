// Regression (CLAUDE.md tab-hosted checklist): a worker pane in its deck view — what the reader typed in the worker's reply box, and the deck itself —
// survives switching to another tab and back. The pane really unmounts (keepAliveCount 0, an execution pane is not a "light" kind), so this mounts the
// real TabContent, not WorkerDeckPane alone.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, render, screen, fireEvent, cleanup, within, waitFor } from '@testing-library/react'
import { TabContent } from '../TabContent'
import WorkerDeckPane from './WorkerDeckPane'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../../lib/module-registry'
import { emptyDoc } from '../../lib/conversations/model'
import { insertIntoPane } from '../../lib/conversations/pane-composer'
import { clearAllPanels } from '../../lib/conversations/panel-memory'
import type { ConversationItem, Turn } from '../../lib/conversations/types'
import { useConversationStore, type ConversationEntry } from '../../stores/useConversationStore'
import { useExecutionStore } from '../../stores/useExecutionStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { useTabStore } from '../../stores/useTabStore'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { useHostConfigStore } from '../../stores/useHostConfigStore'
import { createTab } from '../../types/tab'
import type { Tab } from '../../types/tab'
import { clearAllWorkerDrafts, forgetWorkerDraft, readWorkerDraft } from '../../lib/nex/worker-draft-memory'
import { clearAllPermissionCards, permissionCardCount } from '../../lib/nex/permission-card-memory'
import { UNDO_MS, clearAllSendQueues } from '../../lib/conversations/send-queue'
import { clearAllAdapters } from '../../lib/conversations/deck-adapter'
import { clearAllWorkerLeases } from '../../lib/conversations/worker-adapter'
import { clearAllDrafts } from '../../lib/conversations/draft-memory'
import { clearAllChanges } from '../../lib/git-review/changes-memory'
import { useReviewCommentsStore } from '../../stores/useReviewCommentsStore'
import { useI18nStore } from '../../stores/useI18nStore'
import * as api from '../../lib/nex/nex-api'
import * as lease from '../../hooks/useExecutionLease'
import * as hostApi from '../../lib/host-api'
import { useHostStore } from '../../stores/useHostStore'
import { clearHostQuotaState } from '../../hooks/useHostQuota'

vi.mock('../../lib/nex/nex-api', () => ({ sendMessage: vi.fn(), interruptExecution: vi.fn(), terminateExecution: vi.fn(), releaseLease: vi.fn(), uploadWorkerFile: vi.fn(), fetchExecutionPrelude: vi.fn(), listExecutions: vi.fn(), answerPermission: vi.fn() }))
vi.mock('../../lib/host-api', async (orig) => ({ ...(await orig<typeof import('../../lib/host-api')>()), hostFetch: vi.fn() }))
const gitStatus = vi.hoisted(() => vi.fn())
const gitFile = vi.hoisted(() => vi.fn())
vi.mock('../../lib/git-review/api', () => ({ fetchGitStatus: gitStatus, fetchGitFile: gitFile }))
vi.mock('../editor/monaco-lazy', () => ({ DiffEditor: (p: { modified: string }) => <div data-testid="monaco-diff">{p.modified}</div> }))
vi.mock('../../hooks/useExecutionSubscription', () => ({ useExecutionSubscription: vi.fn(() => ({ problem: null, paused: false })) }))
vi.mock('../../hooks/useExecutionLease', () => ({ useExecutionLease: vi.fn() }))

const H = 'h', E = 'exc_1', SID = '7f3e9c1a-2b4d-4e6f-8a0b-1c2d3e4f5a6b'
const summary = { id: E, state: 'idle', provider: 'claude', principal_id: 'p', cwd: '/w', mount_kind: 'dev', brief: 'b', labels: {}, created_at: 0, updated_at: 0, duration_ms: null, event_count: 0, observers: 1, archived: false, effective_profile: 'standard', turn_count: 1, session_id: SID }
const item = { type: 'user', id: 'u1', at: 1, index: 0, text: 'hello worker', source: 'user' } as ConversationItem
const turn: Turn = { id: 't0', index: 0, started_at: 1, outcome: 'done', items: [item] }
const entry: ConversationEntry = { doc: { ...emptyDoc(), turns: [turn] }, status: 'live', reason: '', paging: false, subagents: {} }

// The real wrapper keeps the mode on the pane content (it persists with the tab); here the renderer is fixed on the deck.
function DeckRenderer({ pane, isActive, isFocusTarget = false }: PaneRendererProps) {
  if (pane.content.kind !== 'execution') return null
  return <WorkerDeckPane hostId={H} executionId={pane.content.executionId} isActive={isActive} isFocusTarget={isFocusTarget}
    tabId="t-exec" paneId={pane.id} onModeChange={() => {}} />
}
const Other = () => <div data-testid="other-tab" />
const execTab: Tab = { ...createTab({ kind: 'execution', executionId: E, host: H, mode: 'deck' }), id: 't-exec' }
const dashTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
const all = [execTab, dashTab]
const paneId = (execTab.layout as { pane: { id: string } }).pane.id
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement
const realEnsure = useNexHostStore.getState().ensure

beforeEach(() => {
  clearHostQuotaState()
  cleanup(); clearAllChanges(); localStorage.removeItem('purdex-review-comments'); useReviewCommentsStore.setState({ byConversation: {} }); gitStatus.mockReset().mockReturnValue(new Promise(() => {})); clearModuleRegistry(); clearAllPanels(); clearAllSendQueues(); clearAllAdapters(); clearAllWorkerLeases(); clearAllDrafts(); clearAllWorkerDrafts(); clearAllPermissionCards()
  vi.mocked(api.sendMessage).mockReset().mockResolvedValue({} as never)
  registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: DeckRenderer }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: Other }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  useHostConfigStore.setState({ byHost: {}, ensureLoaded: async () => {} })
  useNexHostStore.setState({ ensure: async () => {}, byHost: { [H]: { phase: 'ready', capabilities: {} } } } as never)
  useExecutionStore.setState({ executions: {} })
  useExecutionStore.getState().setSummary(H, E, summary as never)
  useExecutionStore.getState().setHistoryLoaded(H, E, true)
  useConversationStore.setState({ byKey: { [`${H}\0${SID}`]: entry }, acquire: () => () => {} } as never)
  vi.mocked(lease.useExecutionLease).mockReturnValue({ ensureLease: vi.fn(async () => 'lease-1'), release: vi.fn(), forget: vi.fn(), touch: vi.fn() } as never)
})
afterEach(() => { forgetWorkerDraft(`${H}:${E}`); vi.useRealTimers(); useNexHostStore.setState({ byHost: {}, ensure: realEnsure }) })

describe('a link in the worker deck', () => {
  afterEach(() => { delete (window as unknown as Record<string, unknown>).electronAPI })

  it('opens a loopback page on the worker\'s host', () => {
    ;(window as unknown as Record<string, unknown>).electronAPI = { openHostBrowserView: vi.fn() }
    const link = { type: 'agent_text', id: 'a1', at: 2, index: 1, markdown: '[site](http://localhost:3005/)' } as ConversationItem
    useConversationStore.setState({ byKey: { [`${H}\0${SID}`]: { ...entry, doc: { ...emptyDoc(), turns: [{ ...turn, items: [item, link] }] } } } } as never)
    render(<TabContent activeTab={execTab} allTabs={all} />)
    fireEvent.click(screen.getByRole('link', { name: 'site' }))
    const contents = Object.values(useTabStore.getState().tabs).map((tab) => (tab.layout.type === 'leaf' ? tab.layout.pane.content : null))
    expect(contents).toContainEqual({ kind: 'browser', url: 'http://localhost:3005/', hostId: H })
  })
})

describe('the worker deck across tab switches', () => {
  it('an exited worker\'s deck (stream, system row, ended footer) is drawn again after a switch away and back', () => {
    useExecutionStore.getState().setSummary(H, E, { ...summary, state: 'terminated', terminal_reason: 'idle timeout' } as never)
    const { rerender } = render(<TabContent activeTab={execTab} allTabs={all} />)
    expect(screen.getByTestId('worker-lifecycle')).toHaveTextContent('This worker has exited · Reason: idle timeout')
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('worker-ended-footer')).toBeNull()
    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    expect(screen.getByTestId('deck-scroll')).toBeInTheDocument()
    expect(screen.getByTestId('worker-lifecycle')).toHaveTextContent('This worker has exited')
    expect(screen.getByTestId('worker-ended-footer')).toBeInTheDocument()
  })

  it('takes text from outside while it is away, before what was typed, with the caret at the end, and keeps it', () => {
    const { rerender } = render(<TabContent activeTab={execTab} allTabs={all} />)
    fireEvent.change(box(), { target: { value: 'make it blue' } })
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    insertIntoPane(paneId, '> picked\n\n')
    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    expect(box().value).toBe('> picked\n\nmake it blue')

    box().setSelectionRange(3, 3)
    act(() => insertIntoPane(paneId, '> second\n\n'))
    const both = '> second\n\n> picked\n\nmake it blue'
    expect([box().value, box().selectionStart]).toEqual([both, both.length])
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    expect(box().value).toBe(both)
  })

  it('keeps the typed reply, and draws the deck again, when the reader switches to another tab and back', () => {
    const { rerender } = render(<TabContent activeTab={execTab} allTabs={all} />)
    expect(screen.getByTestId('deck-scroll')).toBeInTheDocument()
    fireEvent.change(box(), { target: { value: 'half a thought' } })

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('deck-scroll')).toBeNull() // really unmounted, not hidden
    expect(screen.getByTestId('other-tab')).toBeInTheDocument()

    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    expect(screen.getByTestId('deck-scroll')).toBeInTheDocument()
    expect(box().value).toBe('half a thought')
    expect(readWorkerDraft(`${H}:${E}`)).toBe('half a thought') // the worker's own memory (the room view reads the same)
  })

  // The undo window ends after the pane is gone: the lease belongs to the mounted view, so the message is refused, said so, and can be sent again.
  it('a message whose undo window ends while another tab is shown is not lost: it comes back as failed, and a resend after returning goes through', async () => {
    vi.useFakeTimers()
    const { rerender } = render(<TabContent activeTab={execTab} allTabs={all} />)
    fireEvent.change(box(), { target: { value: 'send me' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(screen.getByTestId('queued-message')).toHaveAttribute('data-state', 'undo')

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('deck-scroll')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS + 10) })
    expect(api.sendMessage).not.toHaveBeenCalled() // nothing went out under a lease nobody holds

    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    const msg = screen.getByTestId('queued-message')
    expect(msg).toHaveAttribute('data-state', 'failed')
    expect(msg).toHaveTextContent('send me')
    expect(msg).toHaveTextContent('Left this view')

    fireEvent.click(within(msg).getByRole('button', { name: 'Try again' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    expect(vi.mocked(api.sendMessage).mock.calls[0].slice(0, 4)).toEqual([H, E, 'lease-1', 'send me'])
  })

  // The pane's own mount can send: the echo found on it settles the message before, and the next one, its window over but its timer not run yet
  // (a throttled background window), goes out right there. The lease must already be offered by then.
  it('a send the queue makes while the pane is mounting again finds the lease', async () => {
    vi.useFakeTimers()
    const { rerender } = render(<TabContent activeTab={execTab} allTabs={all} />)
    const send = async (text: string) => {
      fireEvent.change(box(), { target: { value: text } })
      fireEvent.keyDown(box(), { key: 'Enter' })
    }
    await send('first')
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS + 10) })
    expect(api.sendMessage).toHaveBeenCalledTimes(1)
    await send('second')

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    const echo = { ...item, id: 'u2', at: Date.now(), text: 'first' } as ConversationItem
    act(() => useConversationStore.setState({ byKey: { [`${H}\0${SID}`]: { ...entry, doc: { ...emptyDoc(), turns: [{ ...turn, items: [item, echo] }] } } } } as never))
    vi.setSystemTime(Date.now() + UNDO_MS + 10) // past the window, the timer not run
    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(vi.mocked(api.sendMessage).mock.calls.map((c) => c[3])).toEqual(['first', 'second'])
  })
})

// U4-3: the permission request's card in the worker deck. Its note, open note field and expanded preview, and the mark of an answer sent just before the
// switch (its resolution may not have arrived yet), live outside the card (permission-card-memory), so the switch that unmounts the pane brings them back.
describe('the worker deck\'s permission card across tab switches', () => {
  const LONG = `python3 -c "print(1)" ${'x'.repeat(500)} THE-TAIL`
  let seq = 0
  const apply = (kind: string, payload: Record<string, unknown>) => act(() => {
    seq += 1
    useExecutionStore.getState().applyEvents(H, E, [{ seq, execution_id: E, kind, payload, created_at: Date.now() }])
  })
  const ask = (requestId = 'req_a') => apply('permission.requested', { request_id: requestId, turn_id: 'trn_1', tool_name: 'Bash', input: { command: LONG } })
  const note = () => screen.getByTestId('permission-deny-note') as HTMLInputElement

  beforeEach(() => {
    seq = 0
    useExecutionStore.getState().setSummary(H, E, { ...summary, state: 'running' } as never)
  })

  it('keeps the typed note, the open note field and the expanded input when the reader switches away and back', () => {
    const { rerender } = render(<TabContent activeTab={execTab} allTabs={all} />)
    ask()
    fireEvent.click(screen.getByTestId('permission-expand'))
    fireEvent.click(screen.getByTestId('permission-deny'))
    fireEvent.change(note(), { target: { value: 'not in prod' } })

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('permission-card')).toBeNull() // really unmounted, not hidden

    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    expect(within(screen.getByTestId('permission-dock')).getByTestId('permission-card')).toBeInTheDocument()
    expect(note().value).toBe('not in prod')
    expect(screen.getByTestId('permission-input')).toHaveTextContent('THE-TAIL')
    expect(screen.getByTestId('permission-expand')).toHaveTextContent('Show less')
  })

  it('an answer sent just before the switch stays answered on return (its resolution may not have come yet): no card again', async () => {
    vi.mocked(api.answerPermission).mockReset().mockResolvedValue({ request_id: 'req_a', outcome: 'allowed' } as never)
    const { rerender } = render(<TabContent activeTab={execTab} allTabs={all} />)
    ask()
    fireEvent.click(screen.getByTestId('permission-allow'))
    await vi.waitFor(() => expect(api.answerPermission).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(screen.queryByTestId('permission-card')).toBeNull())

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    expect(screen.queryByTestId('permission-card')).toBeNull() // the store still reads pending; the mark keeps it closed
    expect(api.answerPermission).toHaveBeenCalledTimes(1)
  })

  it('a request another client answered while the reader was away is not drawn on return, and its memory goes', () => {
    const { rerender } = render(<TabContent activeTab={execTab} allTabs={all} />)
    ask()
    fireEvent.click(screen.getByTestId('permission-deny'))
    fireEvent.change(note(), { target: { value: 'for req_a' } })
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    apply('permission.resolved', { request_id: 'req_a', turn_id: 'trn_1', outcome: 'allowed' })
    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    expect(screen.queryByTestId('permission-card')).toBeNull()
    expect(permissionCardCount()).toBe(0)
  })
  it('the quota tag is there the moment the pane comes back, and coming back inside 10 minutes sends no request', async () => {
    const claude = { provider: 'claude', account_id: 'a', state: 'ok', windows: [{ kind: '5h', minutes: 300, percent_used: 41, at: 1 }] }
    vi.mocked(hostApi.hostFetch).mockReset().mockImplementation(async () => new Response(JSON.stringify({ readings: [claude] })))
    useHostStore.setState({ hosts: { [H]: { id: H, name: 'h', ip: '1.2.3.4', port: 7860, order: 0 } }, runtime: { [H]: { status: 'connected' } } } as never)
    useNexHostStore.setState({ byHost: { [H]: { phase: 'ready', capabilities: {}, daemonCapabilities: ['quota.v1'] } } } as never)
    const { rerender } = render(<TabContent activeTab={execTab} allTabs={all} />)
    expect(await screen.findByTestId('status-seg-usage-five-hour')).toHaveTextContent('59%')
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('status-seg-usage-five-hour')).toBeNull()
    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    expect(screen.getByTestId('status-seg-usage-five-hour')).toHaveTextContent('59%') // no await: the numbers were kept
    expect(hostApi.hostFetch).toHaveBeenCalledTimes(1)
  })
})



describe('the changes panel of a worker', () => {
  const label = () => useI18nStore.getState().t('panel.changes')
  const status = { root: '/r', branch: 'feat', scope: 'uncommitted', rev: 'r1', base: 'origin/main', truncated: false, files: [{ path: 'a.go', status: 'modified', added: 1, removed: 0 }] }
  beforeEach(() => {
    useNexHostStore.setState({ byHost: { [H]: { phase: 'ready', capabilities: {}, daemonCapabilities: ['git.file.v1'] } } } as never)
    // the split lays the panel out only once it has measured a width
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: 1000, height: 600, top: 0, left: 0, right: 1000, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }))
  })
  afterEach(() => { vi.restoreAllMocks() })

  it('the worker footer carries the button', () => {
    render(<TabContent activeTab={execTab} allTabs={all} />)
    expect(within(screen.getByTestId('worker-deck-footer')).getByRole('button', { name: label() })).toBeInTheDocument()
  })

  it('stays open on the same range, with its list and scroll, when the reader switches away and back (the pane really unmounts)', async () => {
    gitStatus.mockResolvedValue(status)
    const { rerender } = render(<TabContent activeTab={execTab} allTabs={all} />)
    fireEvent.click(screen.getByRole('button', { name: label() }))
    await screen.findByText('a.go')
    gitStatus.mockResolvedValue({ ...status, scope: 'base' })
    fireEvent.click(screen.getByRole('button', { name: 'origin/main' }))
    await waitFor(() => expect(gitStatus).toHaveBeenCalledTimes(2))
    await screen.findByText('a.go')
    const sc = screen.getByTestId('panel-scroll')
    sc.scrollTop = 77
    fireEvent.scroll(sc)

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('changes-panel')).toBeNull()
    gitStatus.mockReturnValue(new Promise(() => {}))
    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    expect(screen.getByTestId('changes-panel')).toBeInTheDocument()
    expect(screen.getByText('a.go')).toBeInTheDocument() // the old list before the new answer
    expect(screen.getByRole('button', { name: 'origin/main' })).toHaveAttribute('aria-pressed', 'true')
    expect(gitStatus.mock.calls[gitStatus.mock.calls.length - 1][2]).toBe('base')
    expect((screen.getByTestId('panel-scroll') as HTMLElement).scrollTop).toBe(77)
  })

  it('an open diff is back at once, before any new answer, when the reader switches away and back', async () => {
    gitStatus.mockResolvedValue(status)
    gitFile.mockResolvedValue({ path: 'a.go', kind: 'text', original: '', modified: 'new line' })
    const { rerender } = render(<TabContent activeTab={execTab} allTabs={all} />)
    fireEvent.click(screen.getByRole('button', { name: label() }))
    fireEvent.click(await screen.findByText('a.go'))
    expect(await screen.findByTestId('monaco-diff')).toHaveTextContent('new line')

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('monaco-diff')).toBeNull()
    gitStatus.mockReturnValue(new Promise(() => {}))
    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    expect(screen.getByTestId('monaco-diff')).toHaveTextContent('new line')
  })

  it('a comment typed half way (its card open) is still typed, and the card still open, after the reader switches away and back', async () => {
    gitStatus.mockResolvedValue(status)
    const store = useReviewCommentsStore.getState()
    // a file that is not in the list: its card is drawn by the panel itself, so this needs no editor
    const id = store.open(SID, 'elsewhere.go', 4, 'x := 1')
    const { rerender } = render(<TabContent activeTab={execTab} allTabs={all} />)
    fireEvent.click(screen.getByRole('button', { name: label() }))
    const card = await screen.findByRole('textbox', { name: useI18nStore.getState().t('changes.comment.placeholder') })
    fireEvent.change(card, { target: { value: 'half typed' } })

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('changes-panel')).toBeNull()
    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    const back = await screen.findByRole('textbox', { name: useI18nStore.getState().t('changes.comment.placeholder') })
    expect((back as HTMLTextAreaElement).value).toBe('half typed')
    expect(useReviewCommentsStore.getState().byConversation[SID].comments.find((c) => c.id === id)?.draft).toBe('half typed')
  })

  it('a tab kept mounted in the background asks nothing and drops its request; coming back asks once', () => {
    useUISettingsStore.setState({ keepAliveCount: 1 })
    const signals: AbortSignal[] = []
    gitStatus.mockImplementation((_h, _s, _sc, signal) => { signals.push(signal); return new Promise(() => {}) })
    const { rerender } = render(<TabContent activeTab={execTab} allTabs={all} />)
    fireEvent.click(screen.getByRole('button', { name: label() }))
    expect(gitStatus).toHaveBeenCalledTimes(1)
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.getByTestId('changes-panel')).toBeInTheDocument() // still mounted, hidden
    expect(signals[0].aborted).toBe(true)
    expect(gitStatus).toHaveBeenCalledTimes(1)
    rerender(<TabContent activeTab={execTab} allTabs={all} />)
    expect(gitStatus).toHaveBeenCalledTimes(2)
  })
})
