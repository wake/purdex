// An App restart keeps a worker reply box's text and attachments. A restart is simulated by emptying the memories' in-memory side and putting the
// stored items back (a second module graph would bring a second React).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, render, screen, fireEvent, cleanup, within, waitFor } from '@testing-library/react'
import { TabContent } from '../TabContent'
import WorkerDeckPane from './WorkerDeckPane'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../../lib/module-registry'
import { emptyDoc } from '../../lib/conversations/model'
import { clearAllPanels } from '../../lib/conversations/panel-memory'
import type { ConversationItem, Turn } from '../../lib/conversations/types'
import { useConversationStore, type ConversationEntry } from '../../stores/useConversationStore'
import { useExecutionStore } from '../../stores/useExecutionStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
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
import { clearAllDrafts, draftKey } from '../../lib/conversations/draft-memory'
import { clearAllAttachments, readAttachments } from '../../lib/conversations/attachment-memory'
import { clearAllChanges } from '../../lib/git-review/changes-memory'
import { useReviewCommentsStore } from '../../stores/useReviewCommentsStore'
import { useI18nStore } from '../../stores/useI18nStore'
import * as api from '../../lib/nex/nex-api'
import * as lease from '../../hooks/useExecutionLease'
import * as hostApi from '../../lib/host-api'
import { useHostStore } from '../../stores/useHostStore'
import { clearHostQuotaState } from '../../hooks/useHostQuota'

vi.mock('../../lib/nex/nex-api', () => ({ sendMessage: vi.fn(), interruptExecution: vi.fn(), terminateExecution: vi.fn(), releaseLease: vi.fn(), uploadWorkerFile: vi.fn(), fetchExecutionPrelude: vi.fn(), listExecutions: vi.fn(), answerPermission: vi.fn() }))
vi.mock('../../lib/conversations/fs-image', () => ({ useFsImage: vi.fn(() => ({ status: 'ready', url: 'blob:from-host' })) }))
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
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement
const realEnsure = useNexHostStore.getState().ensure

beforeEach(() => {
  clearHostQuotaState()
  cleanup(); clearAllChanges(); localStorage.removeItem('purdex-review-comments'); useReviewCommentsStore.setState({ byConversation: {} }); gitStatus.mockReset().mockReturnValue(new Promise(() => {})); clearModuleRegistry(); clearAllPanels(); clearAllSendQueues(); clearAllAdapters(); clearAllWorkerLeases(); clearAllDrafts(); clearAllAttachments(); clearAllWorkerDrafts(); localStorage.clear(); clearAllPermissionCards()
  vi.mocked(api.uploadWorkerFile).mockReset().mockImplementation(async (_h, _e, f) => ({ filename: f.name, path: `/up/${f.name}` }) as never)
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


function restart() {
  cleanup()
  const stored = Object.entries(localStorage)
  clearAllDrafts(); clearAllAttachments(); clearAllWorkerDrafts(); clearAllAdapters(); clearAllSendQueues(); clearAllWorkerLeases()
  localStorage.clear()
  for (const [k, v] of stored) localStorage.setItem(k, v)
}

describe('the worker deck across an App restart', () => {
  it('the reply text and the attached image are back, the text read through the adapter from WORKER_DRAFTS', async () => {
    const { unmount } = render(<TabContent activeTab={execTab} allTabs={all} />)
    fireEvent.change(box(), { target: { value: 'half a thought' } })
    fireEvent.paste(box(), { clipboardData: { files: [new File(['x'], 'shot.png', { type: 'image/png' })], getData: () => '', types: ['Files'] } })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(box().value).toBe('half a thought [Image #1]')
    unmount()

    restart()
    expect(readWorkerDraft(`${H}:${E}`)).toBe('half a thought [Image #1]')
    render(<TabContent activeTab={execTab} allTabs={all} />)
    expect(box().value).toBe('half a thought [Image #1]')
    const paneId = (execTab.layout as { pane: { id: string } }).pane.id
    expect(readAttachments(draftKey(paneId, H, SID))).toHaveLength(1)
    expect(within(screen.getByTestId('attachment-chip')).getByRole('img', { name: 'shot.png' })).toBeInTheDocument()
  })
})
