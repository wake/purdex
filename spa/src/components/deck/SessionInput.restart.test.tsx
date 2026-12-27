// An App restart keeps the deck input's text and attachments (localStorage shadow). The three memories are real; a restart is simulated
// by emptying their in-memory side and putting the stored items back (a second module graph would bring a second React).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, act, within } from '@testing-library/react'
import { TabContent } from '../TabContent'
import { SessionInput } from './SessionInput'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../../lib/module-registry'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { useHostConfigStore } from '../../stores/useHostConfigStore'
import { createTab } from '../../types/tab'
import type { Tab } from '../../types/tab'
import { clearAllDrafts, draftKey, readDraft } from '../../lib/conversations/draft-memory'
import { clearAllAttachments, readAttachments } from '../../lib/conversations/attachment-memory'
import { clearAllUploads } from '../../lib/conversations/attachment-upload'
import { clearAllAdapters } from '../../lib/conversations/deck-adapter'
import { clearAllSendQueues } from '../../lib/conversations/send-queue'

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), upload: vi.fn(), fsImage: vi.fn() }))
vi.mock('../../lib/conversations/fs-image', () => ({ useFsImage: mocks.fsImage }))
vi.mock('../../lib/host-api', () => ({ pinnedHostFetch: mocks.fetch, agentUploadToPath: mocks.upload }))

const H = 'h', SID = '11111111-2222-4333-8444-555555555555'

function SessionRenderer({ pane }: PaneRendererProps) {
  return <SessionInput paneKey={pane.id} hostId={H} sessionId={SID} sessionCode="dev001" capabilities={{ send: 'prompt' }} onSwitchToTerminal={() => {}} />
}
const Other = () => <div data-testid="other-tab" />

const sessionTab: Tab = { ...createTab({ kind: 'execution', executionId: 'exc_1', host: H }), id: 't-session' }
const dashTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
const all = [sessionTab, dashTab]
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement
const paneId = (sessionTab.layout as { pane: { id: string } }).pane.id
const key = draftKey(paneId, H, SID)

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:test/x'); URL.revokeObjectURL = vi.fn()
  cleanup()
  mocks.fsImage.mockReset().mockReturnValue({ status: 'ready', url: 'blob:from-host' })
  mocks.upload.mockReset().mockImplementation((_h: string, f: File) => Promise.resolve({ filename: f.name, path: `/up/dev001/${f.name}` }))
  clearModuleRegistry()
  registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: SessionRenderer }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: Other }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  useHostConfigStore.setState({ byHost: {}, ensureLoaded: async () => {} })
})
afterEach(() => { cleanup(); clearAllUploads(); clearAllDrafts(); clearAllAttachments(); clearAllSendQueues() })


/** What an App restart does to the memories: the in-memory side is gone, the stored items are not. */
function restart() {
  cleanup()
  const stored = Object.entries(localStorage)
  clearAllDrafts(); clearAllAttachments(); clearAllAdapters(); clearAllSendQueues()
  localStorage.clear()
  for (const [k, v] of stored) localStorage.setItem(k, v)
}
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

describe('session input across an App restart', () => {
  it('the typed text, the image marker and the chip are back, and the thumbnail is read from the host', async () => {
    const { unmount } = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    fireEvent.change(box(), { target: { value: 'look' } })
    fireEvent.paste(box(), { clipboardData: { files: [new File(['x'], 'shot.png', { type: 'image/png' })], getData: () => '', types: ['Files'] } })
    await flush()
    expect(box().value).toBe('look [Image #1] ')
    unmount()

    restart()
    expect(readDraft(key)).toBe('look [Image #1] ')
    render(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(box().value).toBe('look [Image #1] ')
    expect(within(screen.getByTestId('attachment-chip')).getByRole('img', { name: 'shot.png' })).toHaveAttribute('src', 'blob:from-host')
    expect(mocks.fsImage).toHaveBeenCalledWith(H, '/up/dev001/shot.png', true)
  })

  it('after a send, a restart finds an empty box and no attachment', async () => {
    const { unmount } = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    fireEvent.paste(box(), { clipboardData: { files: [new File(['x'], 'shot.png', { type: 'image/png' })], getData: () => '', types: ['Files'] } })
    await flush()
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(screen.getByTestId('queued-message')).toBeInTheDocument()
    unmount()

    restart()
    expect(readDraft(key)).toBeUndefined()
    expect(readAttachments(key)).toEqual([])
    render(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(box().value).toBe('')
    expect(screen.queryByTestId('attachment-chip')).toBeNull()
  })
})
