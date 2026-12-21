// A1/A4: the baseline of a buffer comes from the same request as its content, and a save never keeps a hash it no longer knows.
import { act, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createBackend,
  createPane,
  getBufferKey,
  pressCmdS,
  registerTabPane,
  renderEditorPane,
  resetEditorPaneStores,
} from './editor-pane-harness'
import { getFsBackendMock } from './editor-pane-mocks'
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
const path = '/notes/base.txt'
const key = () => getBufferKey(path)
const statOf = (mtime: number, size: number) => ({ isFile: true, isDirectory: false, size, mtime })

function safeBackend() {
  return Object.assign(createBackend(), { readWithMeta: vi.fn(), writeWithMeta: vi.fn() })
}
async function mount(backend: ReturnType<typeof createBackend>) {
  getFsBackendMock.mockReturnValue(backend)
  const pane = createPane(path, 'pane-base')
  registerTabPane(pane)
  renderEditorPane(pane)
  await waitFor(() => expect(useEditorStore.getState().buffers[key()]).toBeDefined())
}

describe('buffer baseline', () => {
  beforeEach(resetEditorPaneStores)

  it('takes content and baseline from one readWithMeta, without a separate stat', async () => {
    const backend = safeBackend()
    backend.readWithMeta.mockResolvedValue({ bytes: enc('abc'), meta: { size: 3, mtime: 9, stamp: 's9', sha256: 'h9' } })
    await mount(backend)
    expect(useEditorStore.getState().buffers[key()]).toMatchObject({ content: 'abc', lastStat: { size: 3, mtime: 9, stamp: 's9', sha256: 'h9' } })
    expect(backend.stat).not.toHaveBeenCalled()
  })

  it('an older daemon (no meta) loads as before and the baseline has no hash', async () => {
    const backend = safeBackend()
    backend.readWithMeta.mockResolvedValue({ bytes: enc('abc'), meta: null })
    backend.stat.mockResolvedValue(statOf(4, 3))
    await mount(backend)
    const last = useEditorStore.getState().buffers[key()].lastStat
    expect(last).toEqual({ mtime: 4, size: 3 })
    expect(last).not.toHaveProperty('sha256')
  })

  it('without the capability it stats BEFORE it reads, so a change in between is detected later', async () => {
    const backend = createBackend()
    const order: string[] = []
    backend.stat.mockImplementation(async () => { order.push('stat'); return statOf(1, 3) })
    backend.read.mockImplementation(async () => { order.push('read'); return enc('new') })
    await mount(backend)
    expect(order).toEqual(['stat', 'read'])
    expect(useEditorStore.getState().buffers[key()].lastStat).toEqual({ mtime: 1, size: 3 })
  })

  it('a save takes the new baseline from the write response', async () => {
    const backend = safeBackend()
    backend.readWithMeta.mockResolvedValue({ bytes: enc('abc'), meta: { size: 3, mtime: 9, stamp: 's9', sha256: 'h9' } })
    backend.writeWithMeta.mockResolvedValue({ size: 4, mtime: 10, stamp: 's10', sha256: 'h10' })
    await mount(backend)
    act(() => useEditorStore.getState().updateContent(key(), 'abcd'))
    await pressCmdS()
    expect(backend.writeWithMeta.mock.calls[0].slice(0, 2)).toEqual([path, enc('abcd')])
    expect(backend.stat).not.toHaveBeenCalled()
    expect(useEditorStore.getState().buffers[key()]).toMatchObject({ isDirty: false, lastStat: { size: 4, mtime: 10, stamp: 's10', sha256: 'h10' } })
  })

  it('an older daemon answers the write with null: stat refreshes mtime and size, no hash survives', async () => {
    const backend = safeBackend()
    backend.readWithMeta.mockResolvedValue({ bytes: enc('abc'), meta: { size: 3, mtime: 9, stamp: 's9', sha256: 'h9' } })
    backend.writeWithMeta.mockResolvedValue(null)
    backend.stat.mockResolvedValue(statOf(11, 4))
    await mount(backend)
    act(() => useEditorStore.getState().updateContent(key(), 'abcd'))
    await pressCmdS()
    expect(useEditorStore.getState().buffers[key()].lastStat).toEqual({ mtime: 11, size: 4 })
  })

  it('when even the stat fails, the old hash and stamp are gone but the save still counts', async () => {
    const backend = safeBackend()
    backend.readWithMeta.mockResolvedValue({ bytes: enc('abc'), meta: { size: 3, mtime: 9, stamp: 's9', sha256: 'h9' } })
    backend.writeWithMeta.mockResolvedValue(null)
    backend.stat.mockRejectedValue(new Error('down'))
    await mount(backend)
    act(() => useEditorStore.getState().updateContent(key(), 'abcd'))
    await pressCmdS()
    const buf = useEditorStore.getState().buffers[key()]
    expect(buf.isDirty).toBe(false)
    expect(buf.lastStat).toEqual({ mtime: 9, size: 3 })
  })
})
