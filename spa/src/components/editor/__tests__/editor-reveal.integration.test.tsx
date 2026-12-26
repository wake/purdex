// Opening a file at a line (content search, git review, terminal link) through the REAL TabContent, the REAL opener and
// the REAL EditorPane; only Monaco and the network are faked. The line must reach the editor that shows the file in the
// tab that was opened or switched to, and never be taken by an already-mounted editor of the same file elsewhere.
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TabContent } from '../../TabContent'
import { EditorPane } from '../EditorPane'
import { registerModule, clearModuleRegistry } from '../../../lib/module-registry'
import { clearAllForHmr, registerFileOpener } from '../../../lib/file-opener-registry'
import { openFileAsBufferDirect } from '../../../lib/register-modules/file-open-bootstrap'
import { clearAllReveals } from '../../../lib/editor-reveal'
import { useTabStore } from '../../../stores/useTabStore'
import { useEditorStore } from '../../../stores/useEditorStore'
import { useUISettingsStore } from '../../../stores/useUISettingsStore'
import { useWorkspaceStore } from '../../../features/workspace/store'
import { bufferKey } from '../../../lib/editor-buffer-key'
import { createBackend } from './editor-pane-harness'
import { getFsBackendMock } from './editor-pane-mocks'
import type { Tab } from '../../../types/tab'

// One fake editor per mounted Monaco, so a test can say WHICH editor was told to scroll.
const editors = vi.hoisted(() => [] as { path: string; revealLineInCenter: ReturnType<typeof vi.fn> }[])

vi.mock('../monaco-lazy', async () => {
  const { useEffect } = await import('react')
  return {
    DiffEditor: () => null,
    Editor: function FakeMonaco(props: { path: string; onMount: (ed: unknown, monaco: unknown) => void }) {
      useEffect(() => {
        const ed = {
          path: props.path, addAction: vi.fn(), onDidChangeCursorPosition: vi.fn(), restoreViewState: vi.fn(),
          saveViewState: vi.fn(() => null), focus: vi.fn(), setPosition: vi.fn(), revealLineInCenter: vi.fn(),
        }
        editors.push(ed)
        props.onMount(ed, { KeyMod: { CtrlCmd: 1 }, KeyCode: { KeyS: 2 } })
        // eslint-disable-next-line react-hooks/exhaustive-deps -- once per instance
      }, [])
      return <div data-testid="fake-monaco" />
    },
  }
})
vi.mock('../TiptapEditor', () => ({ TiptapEditor: () => null }))
vi.mock('../../../lib/fs-backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/fs-backend')>()
  const mocks = await import('./editor-pane-mocks')
  return { ...actual, getFsBackend: mocks.getFsBackendMock }
})

const source = { type: 'inapp' } as const
const A = '/w/a.ts'
const editorTab = (id: string, paneId: string, filePath: string): Tab => ({
  id, pinned: false, locked: false, createdAt: 1, layout: { type: 'leaf', pane: { id: paneId, content: { kind: 'editor', source, filePath } } },
})
const file = (path: string) => ({ name: path.slice(path.lastIndexOf('/') + 1), path, extension: 'ts', size: 0, isDirectory: false, line: 40 })
const ctx = { hostId: 'h', cwd: '/w', sourceWorkspaceId: 'w1' }
const allTabs = () => useTabStore.getState().tabOrder.map((id) => useTabStore.getState().tabs[id])
const active = () => useTabStore.getState().tabs[useTabStore.getState().activeTabId!]
const view = () => <TabContent activeTab={active()} allTabs={allTabs()} />

beforeEach(() => {
  cleanup(); editors.length = 0; clearAllReveals()
  clearModuleRegistry()
  registerModule({ id: 'editor', name: 'Editor', panes: [{ kind: 'editor', component: EditorPane }] })
  clearAllForHmr()
  registerFileOpener({
    id: 'monaco-editor', label: 'Text Editor', icon: 'File', priority: 'default', ownerModuleId: 'editor',
    match: () => true, createContent: (src, f) => ({ kind: 'editor', source: src, filePath: f.path }),
  })
  const backend = createBackend()
  backend.read.mockResolvedValue(new TextEncoder().encode('x\n'.repeat(100)))
  backend.stat.mockResolvedValue({ isFile: true, isDirectory: false, size: 200, mtime: 1 })
  getFsBackendMock.mockReturnValue(backend)
  useEditorStore.getState().clearAllBuffers()
  useUISettingsStore.setState({ keepAliveCount: 5 })
  useWorkspaceStore.setState({ workspaces: [{ id: 'w1', name: 'w', tabs: [], activeTabId: null }], activeWorkspaceId: 'w1' } as never)
  useEditorStore.getState().openBuffer(bufferKey(source, A), 'x\n'.repeat(100), { language: 'typescript', languageSource: 'manual', eol: 'lf', encoding: 'utf8' })
})
afterEach(cleanup)

describe('opening a file at a line', () => {
  it('(a) a file already open in the active primary pane: no new tab, that editor scrolls', async () => {
    const tabA = editorTab('ta', 'pa', A)
    useTabStore.setState({ tabs: { ta: tabA }, tabOrder: ['ta'], activeTabId: 'ta', visitHistory: [] })
    const { rerender } = render(view())
    await act(async () => {})
    expect(editors).toHaveLength(1)
    act(() => openFileAsBufferDirect(file(A), source, ctx))
    rerender(view())
    expect(useTabStore.getState().tabOrder).toEqual(['ta'])
    expect(editors[0].revealLineInCenter).toHaveBeenCalledWith(40)
  })

  it('(b) a file open only in another tab\'s secondary pane: the new tab scrolls, the secondary editor does not', async () => {
    const tabB: Tab = {
      id: 'tb', pinned: false, locked: false, createdAt: 1,
      layout: { type: 'split', id: 's', direction: 'h', sizes: [50, 50], children: [
        { type: 'leaf', pane: { id: 'pb1', content: { kind: 'editor', source, filePath: '/w/other.ts' } } },
        { type: 'leaf', pane: { id: 'pb2', content: { kind: 'editor', source, filePath: A } } },
      ] },
    }
    useTabStore.setState({ tabs: { tb: tabB }, tabOrder: ['tb'], activeTabId: 'tb', visitHistory: [] })
    const { rerender } = render(view())
    await act(async () => {})
    expect(editors).toHaveLength(2)
    const secondary = editors[1] // pb2, the pane showing a.ts
    act(() => openFileAsBufferDirect(file(A), source, ctx))
    expect(useTabStore.getState().tabOrder).toHaveLength(2)
    rerender(view())
    await act(async () => {})
    const fresh = editors.filter((e) => e !== editors[0] && e !== editors[1])
    expect(fresh).toHaveLength(1)
    expect(fresh[0].revealLineInCenter).toHaveBeenCalledWith(40)
    expect(secondary.revealLineInCenter).not.toHaveBeenCalled()
  })
})
