// Saves and renames of one file take turns; a rename never leaves the old path behind or loses what was typed.
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createBackend,
  createPane,
  getBufferKey,
  registerTabPane,
  renderEditorPane,
  resetEditorPaneStores,
} from './editor-pane-harness'
import { getFsBackendMock, monacoPropsSpy } from './editor-pane-mocks'
import { enqueueFileJob } from '../../../lib/editor-file-queue'
import { useEditorStore } from '../../../stores/useEditorStore'

vi.mock('../../../lib/fs-backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/fs-backend')>()
  const mocks = await import('./editor-pane-mocks')
  return { ...actual, getFsBackend: mocks.getFsBackendMock }
})
vi.mock('../MonacoWrapper', async () => ({ MonacoWrapper: (await import('./editor-pane-mocks')).MonacoWrapperStub }))
vi.mock('../DiffView', async () => ({ DiffView: (await import('./editor-pane-mocks')).DiffViewStub }))
vi.mock('../EditorStatusBar', async () => ({ EditorStatusBar: (await import('./editor-pane-mocks')).EditorStatusBarStub }))

const dec = (b: Uint8Array) => new TextDecoder().decode(b)
const notFound = () => Object.assign(new Error('not found'), { status: 404 })
const OLD = '/notes/a.txt'
const NEW = '/notes/b.txt'

function gate() {
  let open!: () => void
  const promise = new Promise<void>((r) => { open = r })
  return { promise, open }
}

/** A disk in memory; `holdWrite` / `holdRename` park the next request until opened. */
function fakeDisk(initial: Record<string, string>) {
  const files = new Map(Object.entries(initial))
  const hold = { write: undefined as ReturnType<typeof gate> | undefined, rename: undefined as ReturnType<typeof gate> | undefined }
  const backend = createBackend()
  const statOf = (p: string) => ({ isFile: true, isDirectory: false, size: files.get(p)!.length, mtime: 1 })
  backend.read.mockImplementation(async (p: string) => new TextEncoder().encode(files.get(p)))
  backend.stat.mockImplementation(async (p: string) => { if (!files.has(p)) throw notFound(); return statOf(p) })
  backend.write.mockImplementation(async (p: string, c: Uint8Array) => {
    const g = hold.write; hold.write = undefined
    if (g) await g.promise
    files.set(p, dec(c))
  })
  backend.rename.mockImplementation(async (from: string, to: string) => {
    const g = hold.rename; hold.rename = undefined
    if (g) await g.promise
    if (files.has(to)) throw Object.assign(new Error('exists'), { fsCode: 'exists' })
    files.set(to, files.get(from)!); files.delete(from)
  })
  return { files, hold, backend }
}

async function mount(disk: ReturnType<typeof fakeDisk>) {
  getFsBackendMock.mockReturnValue(disk.backend)
  const pane = createPane(OLD, 'pane-queue')
  registerTabPane(pane)
  renderEditorPane(pane)
  await waitFor(() => expect(useEditorStore.getState().buffers[getBufferKey(OLD)]).toBeDefined())
}
// Called straight, not through act(): overlapping act() calls would break the later steps.
const pressCmdS = () => (monacoPropsSpy.mock.calls.at(-1)?.[0] as { onSave: () => Promise<void> }).onSave()
const type = (path: string, text: string) => act(() => useEditorStore.getState().updateContent(getBufferKey(path), text))
function submitRename(name: string) {
  fireEvent.doubleClick(screen.getByText('a.txt'))
  fireEvent.change(screen.getByDisplayValue('a.txt'), { target: { value: name } })
  fireEvent.keyDown(screen.getByDisplayValue(name), { key: 'Enter' })
}

describe('save and rename take turns', () => {
  beforeEach(resetEditorPaneStores)

  it('a rename sent while the write is in flight waits for it: the old path does not come back, the new one has the text', async () => {
    const disk = fakeDisk({ [OLD]: 'old' })
    await mount(disk)
    type(OLD, 'first')
    disk.hold.write = gate()
    const holdWrite = disk.hold.write
    const saving = pressCmdS()
    await waitFor(() => expect(disk.backend.write).toHaveBeenCalled())
    submitRename('b.txt')
    await new Promise((r) => setTimeout(r, 0))
    expect(disk.backend.rename).not.toHaveBeenCalled()

    holdWrite.open()
    await saving
    await waitFor(() => expect(useEditorStore.getState().buffers[getBufferKey(NEW)]).toBeDefined())

    expect([...disk.files.keys()]).toEqual([NEW])
    expect(disk.files.get(NEW)).toBe('first')
    expect(useEditorStore.getState().buffers[getBufferKey(NEW)]).toMatchObject({ content: 'first', isDirty: false })
    expect(useEditorStore.getState().buffers[getBufferKey(OLD)]).toBeUndefined()
  })

  it('a save pressed while the rename is in flight is written to the NEW path', async () => {
    const disk = fakeDisk({ [OLD]: 'old' })
    await mount(disk)
    disk.hold.rename = gate()
    const holdRename = disk.hold.rename
    submitRename('b.txt')
    await waitFor(() => expect(disk.backend.rename).toHaveBeenCalled())
    type(OLD, 'typed meanwhile')
    const saving = pressCmdS()
    await new Promise((r) => setTimeout(r, 0))
    expect(disk.backend.write).not.toHaveBeenCalled()

    holdRename.open()
    await saving

    expect([...disk.files.keys()]).toEqual([NEW])
    expect(disk.files.get(NEW)).toBe('typed meanwhile')
    expect(useEditorStore.getState().buffers[getBufferKey(NEW)]).toMatchObject({ content: 'typed meanwhile', isDirty: false })
  })

  it('a write still running under the new name is waited for BEFORE asking whether that name is free', async () => {
    const disk = fakeDisk({ [OLD]: 'old' })
    // A backend whose rename overwrites, so only the check protects the other file.
    disk.backend.rename.mockImplementation(async (from: string, to: string) => {
      disk.files.set(to, disk.files.get(from)!); disk.files.delete(from)
    })
    await mount(disk)
    const other = gate()
    const writing = enqueueFileJob(getBufferKey(NEW), NEW, async () => { await other.promise; disk.files.set(NEW, 'other text') })
    submitRename('b.txt')
    await new Promise((r) => setTimeout(r, 0))
    other.open()
    await writing

    await waitFor(() => expect(screen.getByText('File already exists')).toBeInTheDocument())
    expect(Object.fromEntries(disk.files)).toEqual({ [OLD]: 'old', [NEW]: 'other text' })
  })

  it('the checks of a queued rename use the state when its turn comes', async () => {
    const disk = fakeDisk({ [OLD]: 'old' })
    await mount(disk)
    type(OLD, 'first')
    disk.hold.write = gate()
    const holdWrite = disk.hold.write
    const saving = pressCmdS()
    await waitFor(() => expect(disk.backend.write).toHaveBeenCalled())
    submitRename('b.txt')
    // Someone opens b.txt while the rename waits: the check at its turn must see it.
    useEditorStore.getState().openBuffer(getBufferKey(NEW), 'other', { language: 'plaintext' })
    holdWrite.open()
    await saving

    await waitFor(() => expect(screen.getByText('File already exists')).toBeInTheDocument())
    expect(disk.backend.rename).not.toHaveBeenCalled()
    expect([...disk.files.keys()]).toEqual([OLD])
  })
})
