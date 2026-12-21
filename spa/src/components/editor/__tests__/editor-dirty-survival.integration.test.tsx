// Unsaved edits survive every way a pane can leave the screen (spec 4.3, paths A8 A9 N2 N3 N4 N5 N6).
// Real TabContent / PaneLayoutRenderer / tab, editor and workspace stores; only Monaco and the daemon FS are replaced.
import { act, render, waitFor, cleanup, screen, fireEvent } from '@testing-library/react'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { TabContent } from '../../TabContent'
import { EditorPane } from '../EditorPane'
import { registerModule, clearModuleRegistry } from '../../../lib/module-registry'
import { useEditorStore } from '../../../stores/useEditorStore'
import { useTabStore } from '../../../stores/useTabStore'
import { useUISettingsStore } from '../../../stores/useUISettingsStore'
import { useWorkspaceStore } from '../../../features/workspace/store'
import { createTab } from '../../../types/tab'
import type { Tab, PaneContent } from '../../../types/tab'
import { bufferKey } from '../../../lib/editor-buffer-key'
import { closeTab, closePane, applyLayoutWithConfirm, removePanesWithConfirm } from '../../../lib/tab-lifecycle'
import { swapPaneContent, collectLeaves } from '../../../lib/pane-tree'
import { getFsBackendMock, monacoPropsSpy } from './editor-pane-mocks'

vi.mock('../../../lib/fs-backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/fs-backend')>()
  const mocks = await import('./editor-pane-mocks')
  return { ...actual, getFsBackend: mocks.getFsBackendMock }
})
vi.mock('../MonacoWrapper', async () => ({ MonacoWrapper: (await import('./editor-pane-mocks')).MonacoWrapperStub }))
vi.mock('../EditorStatusBar', async () => ({ EditorStatusBar: (await import('./editor-pane-mocks')).EditorStatusBarStub }))
vi.mock('../DiffView', async () => ({ DiffView: (await import('./editor-pane-mocks')).DiffViewStub }))

const SRC = { type: 'daemon' as const, hostId: 'h1' }
const A = '/w/a.txt'
const B = '/w/b.txt'
const keyA = bufferKey(SRC, A)
const keyB = bufferKey(SRC, B)
const editor = (filePath: string): PaneContent => ({ kind: 'editor', source: SRC, filePath })
const DISK = 'on disk'
const DIRTY = 'typed but never saved'

const confirmSpy = vi.fn(() => true)

function Host() {
  const tabs = useTabStore((s) => s.tabs)
  const activeTabId = useTabStore((s) => s.activeTabId)
  return <TabContent activeTab={activeTabId ? tabs[activeTabId] ?? null : null} allTabs={Object.values(tabs)} />
}

function setTabs(tabs: Tab[], activeTabId: string) {
  useTabStore.setState({ tabs: Object.fromEntries(tabs.map((t) => [t.id, t])), tabOrder: tabs.map((t) => t.id), activeTabId, visitHistory: [] })
  useWorkspaceStore.getState().reset()
  for (const t of tabs) useWorkspaceStore.getState().insertTab(t.id, useWorkspaceStore.getState().activeWorkspaceId ?? '')
}

function leafIds(tabId: string): string[] {
  return collectLeaves(useTabStore.getState().tabs[tabId].layout).map((p) => p.id)
}

async function waitLoaded(key: string) {
  await waitFor(() => expect(useEditorStore.getState().buffers[key]).toBeDefined())
}

function dirty(key: string) {
  act(() => useEditorStore.getState().updateContent(key, DIRTY))
}

/** What a user sees when they open the same file again in a fresh tab. */
async function reopenShows(filePath: string): Promise<string> {
  const tab = { ...createTab(editor(filePath)), id: `reopen-${Math.random()}` }
  monacoPropsSpy.mockClear()
  act(() => {
    useTabStore.getState().addTab(tab)
    useTabStore.getState().setActiveTab(tab.id)
  })
  await waitFor(() => expect(monacoPropsSpy).toHaveBeenCalled())
  return (monacoPropsSpy.mock.calls.at(-1)?.[0] as { content: string }).content
}

beforeEach(() => {
  cleanup(); clearModuleRegistry(); vi.clearAllMocks()
  confirmSpy.mockReset(); confirmSpy.mockReturnValue(true)
  vi.spyOn(window, 'confirm').mockImplementation(confirmSpy)
  useEditorStore.getState().clearAllBuffers()
  registerModule({ id: 'editor', name: 'Editor', panes: [{ kind: 'editor', component: EditorPane }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div data-testid="other-tab" /> }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  const files = new Map([[A, DISK], [B, DISK]])
  getFsBackendMock.mockReturnValue({
    id: 'fake', label: 'fake', available: () => true,
    read: vi.fn(async (p: string) => new TextEncoder().encode(files.get(p) ?? '')),
    write: vi.fn(async (p: string, bytes: Uint8Array) => { files.set(p, new TextDecoder().decode(bytes)) }),
    stat: vi.fn(async () => ({ isFile: true, isDirectory: false, size: 1, mtime: 1 })),
    delete: vi.fn(async () => {}),
  })
})

afterEach(() => { vi.restoreAllMocks() })

function splitTab(): Tab {
  const tab = { ...createTab(editor(A)), id: 't-split' }
  const paneA = collectLeaves(tab.layout)[0]
  setTabs([tab], tab.id)
  useTabStore.getState().splitPane(tab.id, paneA.id, 'h', editor(B))
  return useTabStore.getState().tabs[tab.id]
}

describe('a dirty buffer is not lost when its pane leaves', () => {
  it('switching to another tab and back (regression: green before the change)', async () => {
    const tab = { ...createTab(editor(A)), id: 't-editor' }
    const dashTabs: Tab[] = Array.from({ length: 9 }, (_, i) => ({ ...createTab({ kind: 'dashboard' }), id: `t-dash-${i}` }))
    const all = [tab, ...dashTabs]
    setTabs(all, tab.id)
    render(<Host />)
    await waitLoaded(keyA)
    dirty(keyA)
    for (const d of dashTabs) act(() => useTabStore.getState().setActiveTab(d.id))
    expect(screen.queryByTestId('monaco-wrapper')).toBeNull()
    expect(await (async () => { act(() => useTabStore.getState().setActiveTab(tab.id)); await waitFor(() => expect(screen.getByTestId('monaco-wrapper')).toBeTruthy()); return useEditorStore.getState().buffers[keyA] })()).toMatchObject({ content: DIRTY, isDirty: true })
  })

  it('N2: detaching a pane to its own tab', async () => {
    const tab = splitTab()
    render(<Host />)
    await waitLoaded(keyA)
    dirty(keyA)
    const [paneA] = leafIds(tab.id)
    let newId: string | null = null
    act(() => { newId = useTabStore.getState().detachPane(tab.id, paneA, tab.id) })
    act(() => useTabStore.getState().setActiveTab(newId!))
    await waitFor(() => expect(useEditorStore.getState().buffers[keyA]).toMatchObject({ content: DIRTY, isDirty: true }))
  })

  it('N3: swapping two panes', async () => {
    const tab = splitTab()
    render(<Host />)
    await waitLoaded(keyA); await waitLoaded(keyB)
    dirty(keyA)
    const [p1, p2] = leafIds(tab.id)
    act(() => useTabStore.getState().setTabLayout(tab.id, swapPaneContent(useTabStore.getState().tabs[tab.id].layout, p1, p2)))
    await waitFor(() => expect(useEditorStore.getState().buffers[keyA]).toMatchObject({ content: DIRTY, isDirty: true }))
  })

  it('N4: merging a tab into another tab that already shows the file asks nothing and keeps the edit', async () => {
    const t1 = { ...createTab(editor(A)), id: 't1' }
    const t2 = { ...createTab(editor(B)), id: 't2' }
    setTabs([t1, t2], t1.id)
    render(<Host />)
    await waitLoaded(keyA)
    dirty(keyA)
    const target = collectLeaves(t2.layout)[0]
    act(() => {
      useTabStore.getState().splitPane('t2', target.id, 'h', editor(A))
      closeTab('t1')
      useTabStore.getState().setActiveTab('t2')
    })
    expect(confirmSpy).not.toHaveBeenCalled()
    await waitFor(() => expect(useEditorStore.getState().buffers[keyA]).toMatchObject({ content: DIRTY, isDirty: true }))
  })

  it('A8: replacing the pane content with another file', async () => {
    const tab = { ...createTab(editor(A)), id: 't-a8' }
    setTabs([tab], tab.id)
    render(<Host />)
    await waitLoaded(keyA)
    dirty(keyA)
    act(() => useTabStore.getState().setPaneContent(tab.id, collectLeaves(tab.layout)[0].id, editor(B)))
    await waitLoaded(keyB)
    expect(useEditorStore.getState().buffers[keyA]).toMatchObject({ content: DIRTY, isDirty: true })
    act(() => useTabStore.getState().setPaneContent(tab.id, collectLeaves(useTabStore.getState().tabs[tab.id].layout)[0].id, editor(A)))
    await waitFor(() => expect((monacoPropsSpy.mock.calls.at(-1)?.[0] as { content: string }).content).toBe(DIRTY))
  })

  it('A9: a pane removed without any confirmation (tab store closePane)', async () => {
    const tab = splitTab()
    render(<Host />)
    await waitLoaded(keyA)
    dirty(keyA)
    const [paneA] = leafIds(tab.id)
    act(() => useTabStore.getState().closePane(tab.id, paneA))
    await waitFor(() => expect(useEditorStore.getState().buffers[keyA]).toMatchObject({ content: DIRTY, isDirty: true }))
    expect(await reopenShows(A)).toBe(DIRTY)
  })

  it('a clean buffer is still removed with its pane and reloads from disk', async () => {
    const tab = splitTab()
    render(<Host />)
    await waitLoaded(keyA)
    const [paneA] = leafIds(tab.id)
    act(() => useTabStore.getState().closePane(tab.id, paneA))
    await waitFor(() => expect(useEditorStore.getState().buffers[keyA]).toBeUndefined())
    expect(await reopenShows(A)).toBe(DISK)
  })

  it('a read-only buffer is treated as clean', async () => {
    const tab = splitTab()
    useEditorStore.getState().openBuffer(keyA, 'lossy', { language: 'plaintext', readOnly: true })
    render(<Host />)
    const [paneA] = leafIds(tab.id)
    act(() => useTabStore.getState().closePane(tab.id, paneA))
    await waitFor(() => expect(useEditorStore.getState().buffers[keyA]).toBeUndefined())
  })
})

describe('asking before unsaved edits are dropped', () => {
  it('closing a tab whose file is open in another tab asks nothing and keeps the buffer', async () => {
    const t1 = { ...createTab(editor(A)), id: 't1' }
    const t2 = { ...createTab(editor(A)), id: 't2' }
    setTabs([t1, t2], t1.id)
    render(<Host />)
    await waitLoaded(keyA)
    dirty(keyA)
    act(() => closeTab('t1'))
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(useTabStore.getState().tabs.t1).toBeUndefined()
    expect(useEditorStore.getState().buffers[keyA]).toMatchObject({ content: DIRTY, isDirty: true })
  })

  it('closing the last pane that shows a dirty file asks; declining changes nothing', async () => {
    const tab = splitTab()
    render(<Host />)
    await waitLoaded(keyA)
    dirty(keyA)
    confirmSpy.mockReturnValue(false)
    const before = useTabStore.getState().tabs[tab.id].layout
    const [paneA] = leafIds(tab.id)
    act(() => closePane(tab.id, paneA))
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(useTabStore.getState().tabs[tab.id].layout).toBe(before)
    expect(useEditorStore.getState().buffers[keyA]).toMatchObject({ content: DIRTY, isDirty: true })
  })

  it('agreeing removes the pane and drops the edits on purpose; reopening shows the disk', async () => {
    const tab = splitTab()
    render(<Host />)
    await waitLoaded(keyA)
    dirty(keyA)
    const [paneA] = leafIds(tab.id)
    act(() => closePane(tab.id, paneA))
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(leafIds(tab.id)).not.toContain(paneA)
    await waitFor(() => expect(useEditorStore.getState().buffers[keyA]).toBeUndefined())
    expect(await reopenShows(A)).toBe(DISK)
  })

  it('the pane header X goes through the same question', async () => {
    const tab = splitTab()
    render(<Host />)
    await waitLoaded(keyA)
    dirty(keyA)
    confirmSpy.mockReturnValue(false)
    fireEvent.click(screen.getAllByTitle('Close pane')[0])
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(leafIds(tab.id)).toHaveLength(2)
  })

  it('two panes on the same file: removing one asks nothing', async () => {
    const tab = { ...createTab(editor(A)), id: 't-same' }
    setTabs([tab], tab.id)
    useTabStore.getState().splitPane(tab.id, collectLeaves(tab.layout)[0].id, 'h', editor(A))
    render(<Host />)
    await waitLoaded(keyA)
    dirty(keyA)
    act(() => closePane(tab.id, leafIds(tab.id)[0]))
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(useEditorStore.getState().buffers[keyA]).toMatchObject({ content: DIRTY, isDirty: true })
  })

  it('a layout change that drops a dirty pane asks first; declining keeps the layout', async () => {
    const tab = splitTab()
    render(<Host />)
    await waitLoaded(keyA)
    dirty(keyA)
    const [paneA, paneB] = leafIds(tab.id)
    confirmSpy.mockReturnValue(false)
    const before = useTabStore.getState().tabs[tab.id].layout
    act(() => { applyLayoutWithConfirm(tab.id, 'single', [paneB]) })
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(useTabStore.getState().tabs[tab.id].layout).toBe(before)

    confirmSpy.mockReturnValue(true)
    act(() => { applyLayoutWithConfirm(tab.id, 'single', [paneB]) })
    expect(leafIds(tab.id)).toEqual([paneB])
    expect(leafIds(tab.id)).not.toContain(paneA)
    await waitFor(() => expect(useEditorStore.getState().buffers[keyA]).toBeUndefined())
  })

  it('a layout change that keeps the dirty pane does not ask', async () => {
    const tab = splitTab()
    render(<Host />)
    await waitLoaded(keyA)
    dirty(keyA)
    const [paneA] = leafIds(tab.id)
    act(() => { applyLayoutWithConfirm(tab.id, 'single', [paneA]) })
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(useEditorStore.getState().buffers[keyA]).toMatchObject({ content: DIRTY, isDirty: true })
  })

  it('a locked tab is not closed and nothing is asked or dropped', async () => {
    const tab = { ...createTab(editor(A)), id: 't-locked', locked: true }
    setTabs([tab], tab.id)
    render(<Host />)
    await waitLoaded(keyA)
    dirty(keyA)
    act(() => closeTab(tab.id))
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(useEditorStore.getState().buffers[keyA]).toMatchObject({ content: DIRTY, isDirty: true })
  })

  it('when the removal does not happen the agreed buffers are not dropped', async () => {
    const tab = splitTab()
    render(<Host />)
    await waitLoaded(keyA)
    dirty(keyA)
    const [paneA] = leafIds(tab.id)
    act(() => { removePanesWithConfirm(new Set([paneA]), () => {}) })
    expect(useEditorStore.getState().buffers[keyA]).toMatchObject({ content: DIRTY, isDirty: true })
  })
})
