// The ordinary save is conditional too: it writes only over the version it was based on (spec 5.2, step 4 and "already known limits").
// Real TabContent / EditorPane / stores / reconcile; only Monaco, the status bar, DiffView and the FS are replaced.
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

vi.mock('../../../lib/fs-backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/fs-backend')>()
  const mocks = await import('./editor-pane-mocks')
  return { ...actual, getFsBackend: mocks.getFsBackendMock }
})
vi.mock('../MonacoWrapper', async () => ({ MonacoWrapper: (await import('./editor-pane-mocks')).MonacoWrapperStub }))
vi.mock('../EditorStatusBar', async () => ({ EditorStatusBar: (await import('./editor-pane-mocks')).EditorStatusBarStub }))
vi.mock('../DiffView', () => ({ DiffView: () => <div data-testid="diff-view" /> }))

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
const type = (text: string) => act(() => useEditorStore.getState().updateContent(key, text))
const save = () => act(async () => { await (monacoPropsSpy.mock.calls.at(-1)?.[0] as { onSave: () => Promise<void> }).onSave() })
/** Away to another tab and back: the pane remounts and asks the disk again. */
async function leaveAndReturn() {
  act(() => useTabStore.getState().setActiveTab(dashTab.id))
  act(() => useTabStore.getState().setActiveTab(editorTab.id))
  await waitFor(() => expect(screen.queryByTestId('monaco-wrapper')).toBeTruthy())
  await act(async () => { await reconcileWithDisk(key, SRC, P) })
}
const toast = () => useUndoToast.getState().toast

async function open(mode: DiskMode) {
  const disk = createFakeDisk(mode)
  disk.set(P, BASE)
  getFsBackendMock.mockReturnValue(disk.backend)
  render(<Host />)
  await waitFor(() => expect(buf()).toBeDefined())
  type(MINE)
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

describe.each<DiskMode>(['new', 'plain'])('save over a disk that moved on (%s)', (mode) => {
  it('someone else changed the file and no look has seen it yet: nothing is written, the banner carries their version', async () => {
    const disk = await open(mode)
    disk.set(P, THEIRS)
    await save()
    expect(disk.text(P)).toBe(THEIRS)
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('changed'))
    expect(buf().conflict).toMatchObject({ kind: 'changed', disk: { text: THEIRS } })
    expect(buf()).toMatchObject({ content: MINE, isDirty: true })
    expect(toast()).toBeNull()
  })

  it('the disk already has my text: the buffer is clean and there is no banner', async () => {
    const disk = await open(mode)
    disk.set(P, MINE)
    await save()
    expect(buf()).toMatchObject({ isDirty: false, savedContent: MINE })
    expect(banner()).toBeNull()
    if (mode === 'plain') expect(disk.writes, 'nothing left to send').toEqual([])
  })

  it('the file is gone: it is not created again, the banner says deleted', async () => {
    const disk = await open(mode)
    disk.remove(P)
    await save()
    expect(disk.text(P)).toBeUndefined()
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('deleted'))
    expect(toast()).toBeNull()
  })

  it('an untouched disk: the save lands', async () => {
    const disk = await open(mode)
    const base = disk.meta(P)
    await save()
    expect(disk.text(P)).toBe(MINE)
    if (mode === 'new') expect(disk.writes[0].expect).toEqual({ sha256: base.sha256 })
    expect(buf()).toMatchObject({ isDirty: false })
    expect(toast()?.message).toBeTruthy()
  })
})

describe('a host that keeps refusing while the disk shows no change', () => {
  it('is told after one more try, and there is no third', async () => {
    const disk = await open('new')
    disk.hooks.write = () => { throw Object.assign(new Error('changed'), { status: 409, fsCode: 'changed' }) }
    await save()
    expect(toast()?.message).toMatch(/just changed/)
    expect(disk.count('writeWithMeta')).toBe(2)
    expect(buf()).toMatchObject({ isDirty: true })
    expect(banner()).toBeNull()
  })
})

describe('a buffer with no baseline', () => {
  it('is saved without a condition, as before', async () => {
    const disk = await open('new')
    disk.set(P, THEIRS)
    act(() => useEditorStore.setState((s) => ({ buffers: { ...s.buffers, [key]: { ...s.buffers[key], lastStat: null } } })))
    await save()
    expect(disk.writes[0].expect).toBeUndefined()
    expect(disk.text(P)).toBe(MINE)
  })
})

describe('save to a host that ignores the condition (old)', () => {
  it('a changed disk is still not written over', async () => {
    const disk = await open('old')
    disk.set(P, THEIRS)
    await save()
    expect(disk.text(P)).toBe(THEIRS)
    expect(disk.writes).toEqual([])
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('changed'))
  })
})

describe('a save that lands after the buffer was closed and opened again', () => {
  it.each([
    ['untouched: it takes the disk', false],
    ['edited: it gets the banner', true],
  ] as const)('is not that buffer\'s save (%s)', async (_name, edited) => {
    const disk = await open('new')
    let release!: () => void
    disk.hooks.write = () => new Promise<void>((r) => { release = r })
    let saving!: Promise<unknown>
    act(() => { saving = (monacoPropsSpy.mock.calls.at(-1)?.[0] as { onSave: () => Promise<void> }).onSave() })
    await waitFor(() => expect(release).toBeTypeOf('function'))
    act(() => {
      useEditorStore.getState().closeBuffer(key)
      useEditorStore.getState().openBuffer(key, BASE, { language: 'plaintext' }, disk.meta(P))
      if (edited) useEditorStore.getState().updateContent(key, 'typed since')
    })
    await act(async () => { release(); await saving })
    expect(disk.text(P)).toBe(MINE)
    expect(toast(), 'not said to be saved').toBeNull()
    if (edited) {
      expect(buf()).toMatchObject({ content: 'typed since', savedContent: BASE, isDirty: true, conflict: { kind: 'changed', disk: { text: MINE } } })
    } else {
      expect(buf()).toMatchObject({ content: MINE, savedContent: MINE, isDirty: false })
      expect(buf().conflict).toBeUndefined()
    }
  })
})


const timedOut = () => Object.assign(new Error('no answer'), { fsCode: 'timeout' })
/** The next write is not answered; `landed` says whether it reached the disk anyway. */
function loseNextAnswer(disk: ReturnType<typeof createFakeDisk>, landed: boolean, error: () => unknown = timedOut) {
  disk.hooks.write = () => {
    disk.hooks.write = undefined
    if (landed) disk.set(P, buf().content)
    throw error()
  }
}

describe.each<DiskMode>(['new', 'plain'])('a save whose answer was lost (%s)', (mode) => {
  it('it did land, and typing went on: the next save recognises its own text and sends again', async () => {
    const disk = await open(mode)
    loseNextAnswer(disk, true)
    await save()
    expect(toast()?.message).toMatch(/did not respond/)
    expect(buf().isDirty).toBe(true)
    type('more')
    await save()
    expect(disk.text(P)).toBe('more')
    expect(buf()).toMatchObject({ isDirty: false })
    expect(banner()).toBeNull()
    expect(toast()?.message).not.toMatch(/failed/i)
  })

  it('it did not land and someone else wrote meanwhile: the banner, and the disk is left alone', async () => {
    const disk = await open(mode)
    loseNextAnswer(disk, false)
    await save()
    disk.set(P, THEIRS)
    await save()
    expect(disk.text(P)).toBe(THEIRS)
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('changed'))
  })

  it('it did land: coming back to the tab is no conflict, and what was typed since stays unsaved', async () => {
    const disk = await open(mode)
    loseNextAnswer(disk, true)
    await save()
    type('more')
    await leaveAndReturn()
    expect(banner()).toBeNull()
    expect(buf()).toMatchObject({ savedContent: MINE, content: 'more', isDirty: true })
    expect(disk.text(P)).toBe(MINE)
  })

  it('a dropped connection is a lost answer as well', async () => {
    const disk = await open(mode)
    loseNextAnswer(disk, true, () => new TypeError('Failed to fetch'))
    await save()
    type('more')
    await leaveAndReturn()
    expect(banner()).toBeNull()
    expect(buf()).toMatchObject({ savedContent: MINE, content: 'more', isDirty: true })
  })

  it('a host that said no is not a lost answer: the same text from someone else afterwards is a conflict', async () => {
    const disk = await open(mode)
    loseNextAnswer(disk, false, () => Object.assign(new Error('read-only volume'), { status: 500 }))
    await save()
    disk.set(P, MINE)
    type('more')
    await leaveAndReturn()
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('changed'))
  })

  it('a later successful save makes it forget: the same text from someone else is a conflict', async () => {
    const disk = await open(mode)
    loseNextAnswer(disk, false)
    await save()
    type('second')
    await save()
    disk.set(P, MINE)
    type('third')
    await leaveAndReturn()
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('changed'))
  })
})

describe('a lost answer for a buffer closed and opened again meanwhile', () => {
  it('is not remembered for the new one: untouched, it takes the disk when the write turns out to have landed', async () => {
    const disk = await open('new')
    let lose!: () => void
    disk.hooks.write = () => new Promise<void>((_, reject) => { lose = () => { disk.hooks.write = undefined; disk.set(P, MINE); reject(timedOut()) } })
    let saving!: Promise<unknown>
    act(() => { saving = (monacoPropsSpy.mock.calls.at(-1)?.[0] as { onSave: () => Promise<void> }).onSave() })
    await waitFor(() => expect(lose).toBeTypeOf('function'))
    const base = disk.meta(P)
    act(() => {
      useEditorStore.getState().closeBuffer(key)
      useEditorStore.getState().openBuffer(key, BASE, { language: 'plaintext' }, base)
    })
    await act(async () => { lose(); await saving })
    expect(buf().lastSent).toBeUndefined()
    await leaveAndReturn()
    expect(buf()).toMatchObject({ content: MINE, isDirty: false })
  })
})

const NEW = '/w/b.txt'
const newKey = bufferKey(SRC, NEW)
const lost = () => Object.assign(new TypeError('Failed to fetch'))

/** Renames a.txt to b.txt in the popover; `rename` is what the host does with it. */
async function renameWith(disk: ReturnType<typeof createFakeDisk>, rename: () => void) {
  disk.backend.rename = async () => { rename(); throw lost() }
  fireEvent.doubleClick(screen.getByText('a.txt'))
  fireEvent.change(screen.getByDisplayValue('a.txt'), { target: { value: 'b.txt' } })
  await act(async () => { fireEvent.keyDown(screen.getByDisplayValue('b.txt'), { key: 'Enter' }) })
  await waitFor(() => expect(disk.backend.rename).toBeDefined())
  await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
}

describe.each<DiskMode>(['new', 'plain'])('a rename whose answer was lost and which lands late (%s)', (mode) => {
  it('a save at the old path does not put the file back: the banner says deleted', async () => {
    const disk = await open(mode)
    await renameWith(disk, () => {}) // not done yet when the answer is looked for
    expect(buf()).toBeDefined()
    disk.move(P, NEW)
    await save()
    expect(disk.text(P)).toBeUndefined()
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('deleted'))
  })

  it('saved first and renamed after: coming back says deleted, the old path stays empty and the new one has the save', async () => {
    const disk = await open(mode)
    await renameWith(disk, () => {})
    await save()
    expect(disk.text(P)).toBe(MINE)
    disk.move(P, NEW)
    await leaveAndReturn()
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('deleted'))
    expect(disk.text(P)).toBeUndefined()
    expect(disk.text(NEW)).toBe(MINE)
  })
})

describe('a rename taken for done on a stamp that proves nothing', () => {
  it('another file at the new name with the baseline time and size: the buffer moves, and the save does not overwrite it', async () => {
    const disk = await open('new')
    const base = disk.meta(P)
    await renameWith(disk, () => { disk.remove(P); disk.set(NEW, 'other!!', base.mtime) })
    await waitFor(() => expect(useEditorStore.getState().buffers[newKey]).toBeDefined())
    await save()
    expect(disk.text(NEW)).toBe('other!!')
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('changed'))
  })
})

describe('a write whose stat failed afterwards (old host)', () => {
  /** Saved once and the look at the result failed: the baseline is the stale time and size. Then more typing. */
  async function staleBaseline() {
    const disk = await open('old')
    let stats = 0
    disk.hooks.stat = () => { if (++stats === 2) { disk.hooks.stat = undefined; throw Object.assign(new Error('boom'), { status: 500 }) } }
    await save()
    expect(disk.text(P)).toBe(MINE)
    type('more')
    return disk
  }

  it('the next save is not taken for a conflict: it settles the baseline and sends again', async () => {
    const disk = await staleBaseline()
    await save()
    expect(disk.text(P)).toBe('more')
    expect(banner()).toBeNull()
    expect(buf()).toMatchObject({ isDirty: false })
  })

  it('and a rename that landed unseen does not let the save put the old path back', async () => {
    const disk = await staleBaseline()
    await renameWith(disk, () => disk.move(P, NEW))
    await save()
    expect(disk.text(P)).toBeUndefined()
    await waitFor(() => expect(banner()?.dataset.conflict).toBe('deleted'))
  })
})
