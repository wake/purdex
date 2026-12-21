// The conflict banner end to end: real TabContent / EditorPane / stores / reconcile; only Monaco, the status bar, DiffView and the FS are replaced.
import { act, render, waitFor, cleanup, screen, fireEvent } from '@testing-library/react'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { TabContent } from '../../TabContent'
import { EditorPane } from '../EditorPane'
import { registerModule, clearModuleRegistry } from '../../../lib/module-registry'
import { useEditorStore } from '../../../stores/useEditorStore'
import { useTabStore } from '../../../stores/useTabStore'
import { useUISettingsStore } from '../../../stores/useUISettingsStore'
import { useUndoToast } from '../../../stores/useUndoToast'
import { useWorkspaceStore } from '../../../features/workspace/store'
import { createTab } from '../../../types/tab'
import { bufferKey } from '../../../lib/editor-buffer-key'
import { createFakeDisk, type DiskMode } from '../../../lib/__tests__/editor-fake-disk'
import { reconcileWithDisk } from '../../../lib/editor-reconcile'
import { getFsBackendMock, monacoPropsSpy } from './editor-pane-mocks'

const diffSpy = vi.hoisted(() => vi.fn())
vi.mock('../../../lib/fs-backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/fs-backend')>()
  const mocks = await import('./editor-pane-mocks')
  return { ...actual, getFsBackend: mocks.getFsBackendMock }
})
vi.mock('../MonacoWrapper', async () => ({ MonacoWrapper: (await import('./editor-pane-mocks')).MonacoWrapperStub }))
vi.mock('../EditorStatusBar', async () => ({ EditorStatusBar: (await import('./editor-pane-mocks')).EditorStatusBarStub }))
vi.mock('../DiffView', () => ({ DiffView: (p: unknown) => { diffSpy(p); return <div data-testid="diff-view" /> } }))

const SRC = { type: 'daemon' as const, hostId: 'h1' }
const P = '/w/a.txt'
const key = bufferKey(SRC, P)
const BASE = 'on disk'
const MINE = 'typed but never saved'
const THEIRS = 'someone else wrote this'
const editorTab = { ...createTab({ kind: 'editor', source: SRC, filePath: P }), id: 't-editor' }
const dashTab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }

function Host() {
  const tabs = useTabStore((s) => s.tabs)
  const activeTabId = useTabStore((s) => s.activeTabId)
  return <TabContent activeTab={activeTabId ? tabs[activeTabId] ?? null : null} allTabs={Object.values(tabs)} />
}

const banner = () => screen.queryByTestId('editor-conflict-banner')
const buf = () => useEditorStore.getState().buffers[key]
const click = (id: string) => act(() => { fireEvent.click(screen.getByTestId(`conflict-${id}`)) })
const buttonIds = () => ['reload', 'keep', 'compare', 'overwrite'].filter((id) => screen.queryByTestId(`conflict-${id}`))

/** Away to another tab and back: the pane remounts and asks the disk again. Over only when that look is: one more takes its turn behind it. */
async function leaveAndReturn() {
  act(() => useTabStore.getState().setActiveTab(dashTab.id))
  act(() => useTabStore.getState().setActiveTab(editorTab.id))
  await waitFor(() => expect(screen.queryByTestId('monaco-wrapper') ?? screen.queryByTestId('diff-view')).toBeTruthy())
  await act(async () => { await reconcileWithDisk(key, SRC, P) })
}
const save = () => act(async () => { await (monacoPropsSpy.mock.calls.at(-1)?.[0] as { onSave: () => Promise<void> }).onSave() })

async function open(mode: DiskMode = 'new') {
  const disk = createFakeDisk(mode)
  disk.set(P, BASE)
  getFsBackendMock.mockReturnValue(disk.backend)
  render(<Host />)
  await waitFor(() => expect(buf()).toBeDefined())
  act(() => useEditorStore.getState().updateContent(key, MINE))
  return disk
}

async function openConflicted(mode: DiskMode = 'new') {
  const disk = await open(mode)
  disk.set(P, THEIRS)
  await leaveAndReturn()
  await waitFor(() => expect(banner()).toBeTruthy())
  return disk
}

beforeEach(() => {
  cleanup(); clearModuleRegistry(); vi.clearAllMocks()
  useEditorStore.getState().clearAllBuffers()
  useUndoToast.setState({ toast: null, notice: null })
  registerModule({ id: 'editor', name: 'Editor', panes: [{ kind: 'editor', component: EditorPane }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div /> }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useTabStore.setState({ tabs: { [editorTab.id]: editorTab, [dashTab.id]: dashTab }, tabOrder: [editorTab.id, dashTab.id], activeTabId: editorTab.id, visitHistory: [] })
  useWorkspaceStore.getState().reset()
  for (const t of [editorTab, dashTab]) useWorkspaceStore.getState().insertTab(t.id, useWorkspaceStore.getState().activeWorkspaceId ?? '')
})

afterEach(() => { vi.restoreAllMocks() })

describe('the conflict banner', () => {
  it('appears when the disk changed while the tab was away, and the buffer stays mine', async () => {
    await openConflicted()
    expect(banner()?.dataset.conflict).toBe('changed')
    expect(buf()).toMatchObject({ content: MINE, isDirty: true })
  })

  it('survives leaving and returning, comparing included', async () => {
    await openConflicted()
    await leaveAndReturn()
    expect(banner()).toBeTruthy()
    click('compare')
    expect(screen.getByTestId('diff-view')).toBeTruthy()
    await leaveAndReturn()
    expect(screen.getByTestId('diff-view')).toBeTruthy()
    expect(screen.getByTestId('conflict-compare').getAttribute('aria-pressed')).toBe('true')
  })

  it('reload: the disk version, clean, and not asked again', async () => {
    await openConflicted()
    click('reload')
    expect(buf()).toMatchObject({ content: THEIRS, isDirty: false })
    expect(banner()).toBeNull()
    await leaveAndReturn()
    expect(banner()).toBeNull()
    expect(buf().conflict).toBeUndefined()
  })

  it('keep mine: no write, quiet for this disk version, asks again when the disk changes once more', async () => {
    const disk = await openConflicted()
    click('keep')
    expect(banner()).toBeNull()
    expect(disk.writes).toEqual([])
    await leaveAndReturn()
    expect(banner()).toBeNull()
    disk.set(P, 'a third version')
    await leaveAndReturn()
    await waitFor(() => expect(banner()).toBeTruthy())
  })

  it('saving after keep mine does not write; the banner comes back', async () => {
    const disk = await openConflicted()
    click('keep')
    await save()
    expect(disk.writes).toEqual([])
    expect(banner()).toBeTruthy()
    expect(useUndoToast.getState().toast).toBeNull()
  })

  it('saving a clean buffer whose file was deleted asks again too, instead of saying there is nothing to save', async () => {
    const disk = await open()
    act(() => useEditorStore.getState().updateContent(key, BASE))
    disk.remove(P)
    await leaveAndReturn()
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('deleted'))
    click('keep')
    expect(banner()).toBeNull()
    await save()
    expect(banner()?.dataset.conflict).toBe('deleted')
    expect(useUndoToast.getState().toast).toBeNull()
    expect(disk.text(P)).toBeUndefined()
  })

  it('overwrite closes the saved-against-mine diff, as a save does', async () => {
    await openConflicted()
    const paneId = Object.keys(useEditorStore.getState().paneStates)[0]
    act(() => useEditorStore.getState().setShowDiff(paneId, true))
    await act(async () => { click('overwrite') })
    await waitFor(() => expect(banner()).toBeNull())
    expect(useEditorStore.getState().paneStates[paneId].showDiff).toBe(false)
  })

  it('compare shows the disk on the left and mine on the right; again goes back to the editor', async () => {
    await openConflicted()
    click('compare')
    expect(diffSpy.mock.calls.at(-1)?.[0]).toMatchObject({ original: THEIRS, modified: MINE })
    click('compare')
    expect(screen.queryByTestId('diff-view')).toBeNull()
    expect(screen.getByTestId('monaco-wrapper')).toBeTruthy()
  })

  it('overwrite: the disk becomes mine, clean, no banner', async () => {
    const disk = await openConflicted()
    await act(async () => { click('overwrite') })
    await waitFor(() => expect(banner()).toBeNull())
    expect(disk.text(P)).toBe(MINE)
    expect(buf()).toMatchObject({ isDirty: false })
  })

  it('while the overwrite is on its way the other answers are off, so a second thought cannot race the write', async () => {
    const disk = await openConflicted()
    let release!: () => void
    disk.hooks.write = () => new Promise<void>((r) => { release = r })
    click('overwrite')
    await waitFor(() => expect(release).toBeTypeOf('function'))
    for (const id of buttonIds()) expect((screen.getByTestId(`conflict-${id}`) as HTMLButtonElement).disabled, id).toBe(true)
    click('reload')
    expect(buf()).toMatchObject({ content: MINE, conflict: { kind: 'changed' } })
    // the write is the buffer's business, not this pane's: a pane mounted meanwhile waits for it as well
    act(() => useTabStore.getState().setActiveTab(dashTab.id))
    act(() => useTabStore.getState().setActiveTab(editorTab.id))
    await waitFor(() => expect(banner()).toBeTruthy())
    for (const id of buttonIds()) expect((screen.getByTestId(`conflict-${id}`) as HTMLButtonElement).disabled, `${id} after coming back`).toBe(true)
    await act(async () => { release() })
    await waitFor(() => expect(banner()).toBeNull())
    expect(disk.text(P)).toBe(MINE)
    expect(buf()).toMatchObject({ content: MINE, isDirty: false })
  })

  it.each<DiskMode>(['new', 'plain'])('overwrite while the disk moves on (%s): nothing is written, the banner shows the newer version, no failure toast', async (mode) => {
    const disk = await openConflicted(mode)
    let moved = false
    const move = () => { if (!moved) { moved = true; disk.set(P, 'newer than the banner') } }
    if (mode === 'new') disk.hooks.write = move
    else disk.hooks.stat = move
    await act(async () => { click('overwrite') })
    await waitFor(() => expect(buf().conflict).toMatchObject({ kind: 'changed', disk: { text: 'newer than the banner' } }))
    expect(disk.text(P)).toBe('newer than the banner')
    if (mode === 'plain') expect(disk.writes).toEqual([])
    expect(banner()).toBeTruthy()
    expect(useUndoToast.getState().toast).toBeNull()
  })

  it('deleted: its own banner with two buttons; save to disk recreates the file', async () => {
    const disk = await open()
    disk.remove(P)
    await leaveAndReturn()
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('deleted'))
    expect(buttonIds()).toEqual(['keep', 'overwrite'])
    await act(async () => { click('overwrite') })
    await waitFor(() => expect(banner()).toBeNull())
    expect(disk.text(P)).toBe(MINE)
  })

  it('deleted, then someone creates the file first: nothing is written and the banner becomes changed', async () => {
    const disk = await open()
    disk.remove(P)
    await leaveAndReturn()
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('deleted'))
    disk.set(P, THEIRS)
    await act(async () => { click('overwrite') })
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('changed'))
    expect(disk.text(P)).toBe(THEIRS)
  })

  it('a disk file that is not text offers only keep and overwrite', async () => {
    const disk = await open()
    disk.setBytes(P, new Uint8Array([0, 1, 2]))
    await leaveAndReturn()
    await waitFor(() => expect(banner()).toBeTruthy())
    expect(buttonIds()).toEqual(['keep', 'overwrite'])
  })
})
