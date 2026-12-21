// A host that never answers must not hold the editor: the buffer keeps its text and the next save can go.
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createBackend,
  createPane,
  getBufferKey,
  registerTabPane,
  renderEditorPane,
  resetEditorPaneStores,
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
const PATH = '/notes/a.txt'
const never = () => new Promise<never>(() => {})
const press = () => (monacoPropsSpy.mock.calls.at(-1)?.[0] as { onSave: () => Promise<void> }).onSave()
const type = (text: string) => act(() => useEditorStore.getState().updateContent(getBufferKey(PATH), text))
const buf = () => useEditorStore.getState().buffers[getBufferKey(PATH)]

async function mount(backend: ReturnType<typeof createBackend>) {
  backend.read.mockResolvedValue(enc('old'))
  backend.stat.mockResolvedValue({ isFile: true, isDirectory: false, size: 3, mtime: 1 })
  getFsBackendMock.mockReturnValue(backend)
  const pane = createPane(PATH, 'pane-timeout')
  registerTabPane(pane)
  renderEditorPane(pane)
  await waitFor(() => expect(buf()).toBeDefined())
}

describe('timeouts', () => {
  beforeEach(resetEditorPaneStores)
  afterEach(() => vi.useRealTimers())

  it('a save that never answers ends after 60 s: still dirty, typing kept, the next save goes through', async () => {
    const backend = createBackend()
    await mount(backend)
    type('first')
    backend.write.mockImplementationOnce(never)
    vi.useFakeTimers()
    const saving = press()
    await vi.advanceTimersByTimeAsync(0) // the look at the disk that comes before the write
    expect(backend.write).toHaveBeenCalledTimes(1)
    type('first and more')
    await vi.advanceTimersByTimeAsync(60_000)
    await saving

    expect(buf()).toMatchObject({ content: 'first and more', savedContent: 'old', isDirty: true })
    await press()
    expect(backend.write).toHaveBeenLastCalledWith(PATH, enc('first and more'))
    expect(buf()).toMatchObject({ savedContent: 'first and more', isDirty: false })
  })

  it('a rename that never answers ends after 60 s with the popover still open, and a later save is not held back', async () => {
    const backend = createBackend()
    await mount(backend)
    backend.rename.mockImplementationOnce(never)
    fireEvent.doubleClick(screen.getByText('a.txt'))
    fireEvent.change(screen.getByDisplayValue('a.txt'), { target: { value: 'b.txt' } })
    backend.stat.mockRejectedValueOnce(Object.assign(new Error('nf'), { status: 404 }))
    vi.useFakeTimers()
    fireEvent.keyDown(screen.getByDisplayValue('b.txt'), { key: 'Enter' })
    await vi.advanceTimersByTimeAsync(0)
    expect(backend.rename).toHaveBeenCalledTimes(1)
    type('typed')
    const saving = press()
    await vi.advanceTimersByTimeAsync(59_000)
    expect(backend.write).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    await saving

    expect(screen.getByDisplayValue('b.txt')).toBeInTheDocument()
    expect(backend.write).toHaveBeenCalledWith(PATH, enc('typed'))
    expect(buf()).toMatchObject({ isDirty: false })
  })

  it.each([
    ['timeout', async () => { await vi.advanceTimersByTimeAsync(60_000) }, never],
    ['dropped connection', async () => { await vi.advanceTimersByTimeAsync(0) }, () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('a rename that went through but whose answer was lost (%s) is finished: the next save goes to the new path', async (_name, wait, answer) => {
    const backend = createBackend()
    await mount(backend)
    const nf = () => Object.assign(new Error('nf'), { status: 404 })
    let at = PATH
    backend.stat.mockImplementation(async (p: string) => { if (p !== at) throw nf(); return { isFile: true, isDirectory: false, size: 3, mtime: 1 } })
    let signal: AbortSignal | undefined
    backend.rename.mockImplementationOnce((_from: string, to: string, s?: AbortSignal) => { at = to; signal = s; return answer() })
    fireEvent.doubleClick(screen.getByText('a.txt'))
    fireEvent.change(screen.getByDisplayValue('a.txt'), { target: { value: 'b.txt' } })
    vi.useFakeTimers()
    fireEvent.keyDown(screen.getByDisplayValue('b.txt'), { key: 'Enter' })
    await vi.advanceTimersByTimeAsync(0)
    if (_name === 'timeout') type('typed')
    const saving = _name === 'timeout' ? press() : undefined
    await act(wait)
    await saving
    if (_name === 'timeout') {
      expect(signal?.aborted).toBe(true)
      expect(backend.write).toHaveBeenCalledExactlyOnceWith('/notes/b.txt', enc('typed'))
    }
    expect(buf()).toBeUndefined()
    expect(useEditorStore.getState().buffers[getBufferKey('/notes/b.txt')]).toMatchObject({ isDirty: false })
    expect(screen.queryByDisplayValue('b.txt')).toBeNull()
  })

  it('another file at the new name is not taken for the renamed one, so the next save does not overwrite it', async () => {
    const backend = createBackend()
    await mount(backend)
    // The rename never happened; meanwhile someone deleted the old file and created an unrelated one under the new name.
    let swapped = false
    backend.stat.mockImplementation(async (p: string) => {
      if (swapped !== (p !== PATH)) throw Object.assign(new Error('nf'), { status: 404 })
      return { isFile: true, isDirectory: false, size: swapped ? 9 : 3, mtime: swapped ? 7 : 1 }
    })
    backend.rename.mockImplementationOnce(() => { swapped = true; return Promise.reject(new TypeError('Failed to fetch')) })
    fireEvent.doubleClick(screen.getByText('a.txt'))
    fireEvent.change(screen.getByDisplayValue('a.txt'), { target: { value: 'b.txt' } })
    fireEvent.keyDown(screen.getByDisplayValue('b.txt'), { key: 'Enter' })
    await waitFor(() => expect(screen.getByText('Cannot reach the host.')).toBeInTheDocument())
    expect(buf()).toBeDefined()
    type('typed')
    await press()
    // The old file is gone as well: a save no longer puts it back, the banner asks.
    expect(backend.write).not.toHaveBeenCalled()
    expect(buf()).toMatchObject({ isDirty: true, conflict: { kind: 'deleted' } })
  })

  it('a stat that never answers ends the rename after 60 s without renaming', async () => {
    const backend = createBackend()
    await mount(backend)
    fireEvent.doubleClick(screen.getByText('a.txt'))
    fireEvent.change(screen.getByDisplayValue('a.txt'), { target: { value: 'b.txt' } })
    backend.stat.mockImplementationOnce(never)
    vi.useFakeTimers()
    fireEvent.keyDown(screen.getByDisplayValue('b.txt'), { key: 'Enter' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(backend.rename).not.toHaveBeenCalled()
    expect(screen.getByDisplayValue('b.txt')).toBeInTheDocument()
    type('typed')
    await press()
    expect(backend.write).toHaveBeenCalledWith(PATH, enc('typed'))
  })

  it('a load that never answers ends after 30 s, with the signal aborted', async () => {
    const backend = createBackend()
    let signal: AbortSignal | undefined
    backend.read.mockImplementation((_p: string, s?: AbortSignal) => { signal = s; return never() })
    getFsBackendMock.mockReturnValue(backend)
    const pane = createPane(PATH, 'pane-timeout-load')
    registerTabPane(pane)
    vi.useFakeTimers()
    renderEditorPane(pane)
    await vi.advanceTimersByTimeAsync(29_000)
    expect(buf()).toBeUndefined()
    expect(screen.queryByText(/retry/i)).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(signal?.aborted).toBe(true)
    expect(buf()).toBeUndefined()
    expect(screen.getByText('Cannot reach the host.')).toBeInTheDocument()
    expect(screen.getByText(/retry/i)).toBeInTheDocument()
  })
})
