// N1: what the user types while a save is in flight is not covered by that save and must stay dirty.
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createPane,
  createUntitledPane,
  getBufferKey,
  pressCmdS,
  renderEditorPane,
  renderLoaded,
  resetEditorPaneStores,
  registerTabPane,
  createBackend,
  statMissingUntilWritten,
} from './editor-pane-harness'
import { getFsBackendMock, monacoPropsSpy } from './editor-pane-mocks'
import { useEditorStore } from '../../../stores/useEditorStore'

vi.mock('../../../lib/fs-backend', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/fs-backend')>()
  const mocks = await import('./editor-pane-mocks')
  return { ...actual, getFsBackend: mocks.getFsBackendMock }
})
vi.mock('../MonacoWrapper', async () => ({ MonacoWrapper: (await import('./editor-pane-mocks')).MonacoWrapperStub }))
vi.mock('../DiffView', async () => ({ DiffView: (await import('./editor-pane-mocks')).DiffViewStub }))
vi.mock('../EditorStatusBar', async () => ({ EditorStatusBar: (await import('./editor-pane-mocks')).EditorStatusBarStub }))

const enc = (s: string) => new TextEncoder().encode(s)

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

describe('typing during a save', () => {
  beforeEach(resetEditorPaneStores)

  it('keeps the buffer dirty with the newer text, and a second save writes it', async () => {
    const path = '/notes/inflight.txt'
    const backend = await renderLoaded(createPane(path, 'pane-inflight'), 'old')
    const key = getBufferKey(path)
    act(() => useEditorStore.getState().updateContent(key, 'first'))
    const gate = deferred()
    backend.write.mockImplementationOnce(() => gate.promise)

    const saving = pressCmdS()
    await waitFor(() => expect(backend.write).toHaveBeenCalledWith(path, enc('first')))
    act(() => useEditorStore.getState().updateContent(key, 'first and more'))
    gate.resolve()
    await saving

    expect(useEditorStore.getState().buffers[key]).toMatchObject({ content: 'first and more', savedContent: 'first', isDirty: true })

    await pressCmdS()
    expect(backend.write).toHaveBeenLastCalledWith(path, enc('first and more'))
    expect(useEditorStore.getState().buffers[key]).toMatchObject({ savedContent: 'first and more', isDirty: false })
  })

  it('a second save waits for the first, so the older text can never land last', async () => {
    const path = '/notes/overlap.txt'
    const backend = await renderLoaded(createPane(path, 'pane-overlap'), 'old')
    const key = getBufferKey(path)
    act(() => useEditorStore.getState().updateContent(key, 'first'))
    const gate = deferred()
    backend.write.mockImplementationOnce(() => gate.promise)

    const press = () => (monacoPropsSpy.mock.calls.at(-1)?.[0] as { onSave: () => Promise<void> }).onSave() // two overlapping act() calls would break the later tests
    const first = press()
    await waitFor(() => expect(backend.write).toHaveBeenCalledTimes(1))
    act(() => useEditorStore.getState().updateContent(key, 'second'))
    const second = press()
    await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
    expect(backend.write).toHaveBeenCalledTimes(1)

    await act(async () => { gate.resolve(); await Promise.all([first, second]) })
    await waitFor(() => expect(useEditorStore.getState().buffers[key]).toMatchObject({ savedContent: 'second', isDirty: false }))
    expect(backend.write).toHaveBeenCalledTimes(2)
    expect(backend.write).toHaveBeenLastCalledWith(path, enc('second'))
  })

  it('an edit that lands after the write returned but before the stat did is kept', async () => {
    const path = '/notes/inflight-stat.txt'
    const backend = await renderLoaded(createPane(path, 'pane-inflight-stat'), 'old')
    const key = getBufferKey(path)
    act(() => useEditorStore.getState().updateContent(key, 'first'))
    const gate = deferred()
    backend.stat.mockResolvedValueOnce({ isFile: true, isDirectory: false, size: 3, mtime: 1 }) // the check before the conditional write
    backend.stat.mockImplementationOnce(async () => { await gate.promise; return { isFile: true, isDirectory: false, size: 5, mtime: 2 } })

    const saving = pressCmdS()
    await waitFor(() => expect(backend.write).toHaveBeenCalled())
    act(() => useEditorStore.getState().updateContent(key, 'first!'))
    gate.resolve()
    await saving

    expect(useEditorStore.getState().buffers[key]).toMatchObject({ content: 'first!', savedContent: 'first', isDirty: true })
  })

  it('first save of an untitled file: input during the write survives the key change', async () => {
    const pane = createUntitledPane('Untitled', '.txt', 'pane-inflight-untitled')
    const backend = createBackend()
    statMissingUntilWritten(backend, { size: 5, mtime: 7 })
    const gate = deferred()
    backend.write.mockImplementationOnce(() => gate.promise)
    getFsBackendMock.mockReturnValue(backend)
    registerTabPane(pane)
    renderEditorPane(pane)
    const oldKey = getBufferKey('untitled:Untitled')
    await waitFor(() => expect(useEditorStore.getState().buffers[oldKey]).toBeDefined())
    act(() => useEditorStore.getState().updateContent(oldKey, 'first'))

    fireEvent.click(screen.getByTitle('Save (⌘S)'))
    fireEvent.keyDown(screen.getByDisplayValue('Untitled.txt'), { key: 'Enter' })
    await waitFor(() => expect(backend.write).toHaveBeenCalledWith('/buffer/Untitled.txt', enc('first')))
    act(() => useEditorStore.getState().updateContent(oldKey, 'first, then more'))
    gate.resolve()

    const newKey = getBufferKey('/buffer/Untitled.txt')
    await waitFor(() => expect(useEditorStore.getState().buffers[newKey]).toBeDefined())
    expect(useEditorStore.getState().buffers[newKey]).toMatchObject({ content: 'first, then more', savedContent: 'first', isDirty: true })
  })
})
