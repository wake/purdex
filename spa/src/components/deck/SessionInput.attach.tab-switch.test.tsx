// Regression (CLAUDE.md tab-hosted rule): the attachments of the session input - the inserted text and the "attached" chips -
// survive switching to another tab and back. The real TabContent unmounts the pane (keepAliveCount 0).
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
import { releasePane } from '../../lib/conversations/pane-release'
import { clearAllSendQueues, sendQueueFor } from '../../lib/conversations/send-queue'

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), upload: vi.fn() }))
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
  mocks.upload.mockReset().mockImplementation((_h: string, f: File) => Promise.resolve({ filename: f.name, path: `/up/dev001/${f.name}` }))
  clearModuleRegistry()
  registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: SessionRenderer }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: Other }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  useHostConfigStore.setState({ byHost: {}, ensureLoaded: async () => {} })
})
afterEach(() => { cleanup(); clearAllUploads(); clearAllDrafts(); clearAllAttachments(); clearAllSendQueues() })

describe('session input attachments across tab switches', () => {
  it('keeps the draft text and the chips when the reader switches to another tab and back', async () => {
    const { rerender } = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    fireEvent.change(box(), { target: { value: 'look' } })
    const file = new File(['x'], 'shot.png', { type: 'image/png' })
    fireEvent.paste(box(), { clipboardData: { files: [file], getData: () => '', types: ['Files'] } })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.getByTestId('attachment-chip')).toBeInTheDocument()

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('session-input')).toBeNull() // really unmounted
    expect(readDraft(key)).toBe('look [Image #1] ')
    expect(readAttachments(key)).toHaveLength(1)

    rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(box().value).toBe('look [Image #1] ')
    expect(within(screen.getByTestId('attachment-chip')).getByRole('img', { name: 'shot.png' })).toBeInTheDocument()
  })

  it('the thumbnail is the same picture after a tab switch, and its blob: URL is kept while the tab is away and freed by the release', async () => {
    let n = 0
    const revoked: string[] = []
    URL.createObjectURL = vi.fn(() => `blob:test/${++n}`)
    URL.revokeObjectURL = vi.fn((u: string) => { revoked.push(u) })
    const { rerender } = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    fireEvent.paste(box(), { clipboardData: { files: [new File(['x'], 'shot.png', { type: 'image/png' })], getData: () => '', types: ['Files'] } })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.getByRole('img', { name: 'shot.png' })).toHaveAttribute('src', 'blob:test/1')

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('session-input')).toBeNull()
    expect(revoked).toEqual([])
    rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(screen.getByRole('img', { name: 'shot.png' })).toHaveAttribute('src', 'blob:test/1')
    expect(revoked).toEqual([])

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    releasePane(paneId)
    expect(revoked).toEqual(['blob:test/1'])
  })

  it('the placeholder, its chip and its number are there after a tab switch, and sending still expands them', async () => {
    const { rerender } = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    fireEvent.paste(box(), { clipboardData: { files: [new File(['x'], 'a.png', { type: 'image/png' }), new File(['x'], 'b.png', { type: 'image/png' })], getData: () => '', types: ['Files'] } })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    fireEvent.change(box(), { target: { value: 'see [Image #2] and [Image #1]' } })

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('session-input')).toBeNull()
    rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(box().value).toBe('see [Image #2] and [Image #1]')
    expect(screen.getAllByTestId('attachment-chip')).toHaveLength(2)
    expect(screen.getAllByRole('img').map((i) => i.getAttribute('alt')).sort()).toEqual(['a.png', 'b.png'])
    expect(screen.getByTestId('draft-tags').querySelectorAll('mark')).toHaveLength(2)

    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(sendQueueFor(key, () => { throw new Error('no queue') }).entries()[0].text).toContain('see [Image: source: /up/dev001/b.png] and [Image: source: /up/dev001/a.png]')
    expect(within(screen.getByTestId('queued-message')).getAllByTestId('sent-image-tag')).toHaveLength(2) // and the input draws its bubble
  })

  // an upload settled by hand
  function pending() {
    let resolve!: (v: { filename: string; path: string }) => void
    let progress: ((p: number) => void) | undefined
    mocks.upload.mockImplementationOnce((_h: string, _f: File, _s: string, o: { onProgress?: (p: number) => void }) => {
      progress = o.onProgress
      return new Promise((res) => { resolve = res })
    })
    return { resolve: (path: string) => resolve({ filename: 'shot.png', path }), progress: (p: number) => progress?.(p) }
  }
  const pasteShot = () => fireEvent.paste(box(), { clipboardData: { files: [new File(['x'], 'shot.png', { type: 'image/png' })], getData: () => '', types: ['Files'] } })
  const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })

  it('an upload keeps running while the tab is away: it lands, and the chip and draft are there on return', async () => {
    const up = pending()
    const { rerender } = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    pasteShot()
    await flush()
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('session-input')).toBeNull()
    up.resolve('/up/dev001/shot.png')
    await flush()
    expect(readDraft(key)).toBe('[Image #1] ')
    rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(box().value).toBe('[Image #1] ')
    expect(within(screen.getByTestId('attachment-chip')).getByRole('img', { name: 'shot.png' })).toBeInTheDocument()
  })

  it('switching away and back while it is still uploading shows it, and Enter stays held back', async () => {
    const up = pending()
    const { rerender } = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    fireEvent.change(box(), { target: { value: 'hello' } })
    pasteShot()
    await flush()
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    act(() => up.progress(55))
    expect(screen.getByTestId('attachment-uploading')).toHaveTextContent('55%')
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(screen.queryByTestId('queued-message')).toBeNull()
    expect(screen.getByTestId('session-input-hint')).toBeInTheDocument()
    up.resolve('/up/dev001/shot.png')
    await flush()
    expect(screen.queryByTestId('attachment-uploading')).toBeNull()
    expect(box().value).toBe('hello [Image #1] ')
  })

  it('releasing the pane while the tab is away aborts the upload and writes nothing back', async () => {
    const up = pending()
    const { rerender } = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    pasteShot()
    await flush()
    const signal = (mocks.upload.mock.calls[0][3] as { signal: AbortSignal }).signal
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(signal.aborted).toBe(false) // leaving did not abort
    releasePane(paneId)
    expect(signal.aborted).toBe(true)
    up.resolve('/up/dev001/shot.png')
    await flush()
    expect(readDraft(key)).toBeUndefined()
    expect(readAttachments(key)).toEqual([])
  })
})
