// Regression (CLAUDE.md tab-hosted checklist): the files panel — what is expanded, the selected row and the scroll — survives
// switching to another tab and back. The pane really unmounts (keepAliveCount 0), so this mounts the real TabContent and draws the
// tree through the real SessionRightPanel; the panel's own state lives in panel-memory, the tree's in file-tree-memory.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { TabContent } from '../TabContent'
import { SessionRightPanel } from '../deck/SessionRightPanel'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../../lib/module-registry'
import { clearAllPanels, conversationBinding, openPanel, usePanel } from '../../lib/conversations/panel-memory'
import { clearAllTreeMemory, getTreeMemory } from '../../lib/file-tree-memory'
import { releasePane } from '../../lib/conversations/pane-release'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { useFileTreePrefsStore } from '../../stores/useFileTreePrefsStore'
import { createTab } from '../../types/tab'
import type { Tab } from '../../types/tab'
import type { TreeEntry, TreeListResult } from '../../lib/fs-tree-api'

const { treeList } = vi.hoisted(() => ({ treeList: vi.fn() }))
vi.mock('../../lib/fs-tree-api', async (orig) => ({ ...(await orig<typeof import('../../lib/fs-tree-api')>()), treeList }))
vi.mock('../../lib/register-modules/file-open-bootstrap', () => ({ openFileAsBufferDirect: vi.fn() }))

const H = 'h1', CODE = 's1', SID = 'sid'
const BIND = conversationBinding(H, SID)
const e = (name: string, isDir = false): TreeEntry => ({ name, isDir, isSymlink: false, size: 3, mtime: 0 })
const listing = (entries: TreeEntry[]): TreeListResult => ({ root: '/proj', entries, truncated: false })

function SessionPane({ pane }: PaneRendererProps) {
  const open = usePanel(pane.id, BIND) !== undefined
  return open ? <SessionRightPanel paneKey={pane.id} binding={BIND} turns={[]} active visible status="idle" capabilities={undefined} /> : <div data-testid="panel-closed" />
}
const Other = () => <div data-testid="other-tab" />
const sessionTab: Tab = { ...createTab({ kind: 'execution', executionId: 'e1', host: H, mode: 'deck' }), id: 't-session' }
const otherTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-other' }
const all = [sessionTab, otherTab]
const paneId = (sessionTab.layout as { pane: { id: string } }).pane.id
const names = () => screen.queryAllByTestId('file-tree-row').map((r) => r.getAttribute('data-path'))

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 400 })
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 300 })
})
afterAll(() => {
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth
})

beforeEach(() => {
  cleanup(); clearAllPanels(); clearAllTreeMemory(); clearModuleRegistry()
  registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: SessionPane }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: Other }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  useFileTreePrefsStore.setState({ showHidden: false })
  treeList.mockReset().mockImplementation(async (_h, _s, path) =>
    path === '' ? listing([e('src', true)]) : path === 'src' ? listing([e('lib', true)]) : listing([e('a.ts')]))
  openPanel(paneId, BIND, { kind: 'files', hostId: H, sessionCode: CODE, tmuxInstance: 'i' })
})

describe('the files panel across tab switches', () => {
  it('keeps the expanded folders, the selection and the scroll, and lists nothing again, when the reader switches away and back', async () => {
    const { rerender } = render(<TabContent activeTab={sessionTab} allTabs={all} />)
    await waitFor(() => expect(names()).toEqual(['src']))
    fireEvent.click(screen.getAllByTestId('file-tree-row')[0])
    await waitFor(() => expect(names()).toEqual(['src', 'src/lib']))
    fireEvent.click(screen.getAllByTestId('file-tree-row')[1])
    await waitFor(() => expect(names()).toEqual(['src', 'src/lib', 'src/lib/a.ts']))
    const sc = screen.getByTestId('file-tree-scroll')
    sc.scrollTop = 77
    fireEvent.scroll(sc)
    expect(treeList).toHaveBeenCalledTimes(3)

    rerender(<TabContent activeTab={otherTab} allTabs={all} />)
    expect(screen.queryByTestId('file-tree-scroll')).toBeNull() // really unmounted, not hidden
    expect(screen.getByTestId('other-tab')).toBeInTheDocument()

    rerender(<TabContent activeTab={sessionTab} allTabs={all} />)
    expect(screen.getByTestId('session-right-panel')).toBeInTheDocument()
    expect(names()).toEqual(['src', 'src/lib', 'src/lib/a.ts']) // drawn at once, no await
    expect(getTreeMemory(paneId)?.selected).toBe('src/lib')
    expect((screen.getByTestId('file-tree-scroll') as HTMLElement).scrollTop).toBe(77)
    expect(treeList).toHaveBeenCalledTimes(3) // the remembered levels were not listed again
  })

  it('releasePane forgets the tree', async () => {
    render(<TabContent activeTab={sessionTab} allTabs={all} />)
    await waitFor(() => expect(names()).toEqual(['src']))
    expect(getTreeMemory(paneId)).toBeDefined()
    releasePane(paneId)
    expect(getTreeMemory(paneId)).toBeUndefined()
  })
})
