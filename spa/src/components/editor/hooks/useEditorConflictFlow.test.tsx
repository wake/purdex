import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useEditorConflictFlow } from './useEditorConflictFlow'
import { useEditorStore } from '../../../stores/useEditorStore'
import { useUndoToast } from '../../../stores/useUndoToast'
import { reconcileWithDisk } from '../../../lib/editor-reconcile'
import { bufferKey } from '../../../lib/editor-buffer-key'
import { createFakeDisk } from '../../../lib/__tests__/editor-fake-disk'

const backendRef = vi.hoisted(() => ({ current: undefined as unknown }))
vi.mock('../../../lib/fs-backend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/fs-backend')>()),
  getFsBackend: () => backendRef.current,
}))

const SRC = { type: 'daemon' as const, hostId: 'h1' }
const P = '/w/a.txt'
const key = bufferKey(SRC, P)
const t = (k: string) => k
const conflict = () => useEditorStore.getState().buffers[key]?.conflict
const buf = () => useEditorStore.getState().buffers[key]

/** A dirty buffer whose file was then rewritten by someone else, settled by the real reconcile. */
async function setup(disk = createFakeDisk('new'), theirs = 'theirs') {
  backendRef.current = disk.backend
  disk.set(P, 'base')
  useEditorStore.getState().openBuffer(key, 'base', { language: 'plaintext' }, disk.meta(P))
  useEditorStore.getState().updateContent(key, 'mine')
  disk.set(P, theirs)
  await reconcileWithDisk(key, SRC, P)
  const hook = renderHook(() => useEditorConflictFlow({ key, source: SRC, filePath: P, paneId: 'p1', t }))
  return { disk, hook }
}

beforeEach(() => {
  useEditorStore.getState().clearAllBuffers()
  useUndoToast.setState({ toast: null, notice: null })
})

describe('useEditorConflictFlow', () => {
  it('reload takes the version the banner showed and does not read the disk again', async () => {
    const { disk, hook } = await setup()
    const reads = disk.count('readWithMeta')
    await act(async () => hook.result.current.reload())
    expect(buf()).toMatchObject({ content: 'theirs', isDirty: false, conflict: undefined })
    expect(disk.count('readWithMeta')).toBe(reads)
  })

  it('keepMine dismisses and leaves the disk alone; compare toggles', async () => {
    const { disk, hook } = await setup()
    act(() => hook.result.current.toggleCompare())
    expect(conflict()).toMatchObject({ comparing: true })
    act(() => hook.result.current.toggleCompare())
    expect(conflict()).toMatchObject({ comparing: false })
    act(() => hook.result.current.toggleCompare())
    act(() => hook.result.current.keepMine())
    expect(conflict()).toMatchObject({ dismissed: true, comparing: false })
    expect(disk.writes).toEqual([])
  })

  it('overwrite writes mine, clears the conflict and says saved', async () => {
    const { disk, hook } = await setup()
    await act(async () => hook.result.current.overwrite())
    expect(disk.text(P)).toBe('mine')
    expect(buf()).toMatchObject({ isDirty: false, conflict: undefined })
    expect(useUndoToast.getState().toast?.message).toBe('editor.save.saved')
  })

  it('overwrite refused because the disk moved on: no write, no failure toast, the banner shows the newer version', async () => {
    const { disk, hook } = await setup()
    disk.set(P, 'newer still')
    await act(async () => hook.result.current.overwrite())
    expect(disk.text(P)).toBe('newer still')
    expect(conflict()).toMatchObject({ kind: 'changed', disk: { text: 'newer still' }, dismissed: false })
    expect(useUndoToast.getState().toast).toBeNull()
  })

  it('overwrite of a deleted file recreates it; if someone created it first the banner turns to changed', async () => {
    const { disk, hook } = await setup()
    disk.remove(P)
    await act(async () => { await reconcileWithDisk(key, SRC, P) })
    expect(conflict()).toMatchObject({ kind: 'deleted' })
    disk.set(P, 'someone else')
    await act(async () => hook.result.current.overwrite())
    expect(disk.text(P)).toBe('someone else')
    expect(conflict()).toMatchObject({ kind: 'changed', disk: { text: 'someone else' } })
  })

  it('any other failure toasts and keeps the conflict', async () => {
    const { disk, hook } = await setup()
    disk.hooks.write = () => { throw Object.assign(new Error('disk full'), { fsCode: 'no_space' }) }
    await act(async () => hook.result.current.overwrite())
    expect(useUndoToast.getState().toast?.message).toBe('editor.save.failed')
    expect(conflict()).toMatchObject({ kind: 'changed' })
  })

  it('while an overwrite is on its way no other answer is taken, and it is not sent twice', async () => {
    const { disk, hook } = await setup()
    let release!: () => void
    disk.hooks.write = () => new Promise<void>((r) => { release = r })
    let first!: Promise<unknown>
    act(() => { first = hook.result.current.overwrite() })
    expect(conflict()).toMatchObject({ writing: true })
    act(() => { hook.result.current.reload(); hook.result.current.keepMine(); hook.result.current.toggleCompare(); void hook.result.current.overwrite() })
    expect(buf()).toMatchObject({ content: 'mine', conflict: { kind: 'changed', dismissed: false, comparing: false, writing: true } })
    disk.hooks.write = undefined
    await act(async () => { release(); await first })
    expect(disk.writes.map((w) => w.text)).toEqual(['mine'])
    expect(conflict()).toBeUndefined()
  })

  it('an overwrite that was refused or failed lets the banner answer again', async () => {
    const { disk, hook } = await setup()
    disk.failures.stat = Object.assign(new Error('boom'), { status: 500 })
    disk.hooks.write = () => { throw Object.assign(new Error('boom'), { status: 500 }) }
    await act(async () => { await hook.result.current.overwrite() })
    expect(conflict()).toMatchObject({ kind: 'changed' })
    expect(conflict()?.writing).toBeFalsy()
  })

  it('an overwrite that lands after the buffer was closed and opened again leaves the new buffer alone', async () => {
    const { disk, hook } = await setup()
    let release!: () => void
    disk.hooks.write = () => new Promise<void>((r) => { release = r })
    let first!: Promise<unknown>
    act(() => { first = hook.result.current.overwrite() })
    act(() => {
      useEditorStore.getState().closeBuffer(key)
      useEditorStore.getState().openBuffer(key, 'opened again', { language: 'plaintext' }, { mtime: 99, size: 12 })
    })
    await act(async () => { release(); await first })
    expect(disk.text(P), 'the write was asked for and is on disk').toBe('mine')
    expect(buf()).toMatchObject({ content: 'opened again', savedContent: 'opened again', isDirty: false, lastStat: { mtime: 99, size: 12 } })
    expect(useUndoToast.getState().toast).toBeNull()
  })

  it('with no conflict any more, overwrite does nothing', async () => {
    const { disk, hook } = await setup()
    act(() => useEditorStore.getState().setConflict(key, null))
    await act(async () => hook.result.current.overwrite())
    expect(disk.text(P)).toBe('theirs')
  })
})
