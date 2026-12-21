import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useEditorConflictFlow } from './useEditorConflictFlow'
import { useEditorStore, type EditorConflict } from '../../../stores/useEditorStore'
import { usePlaceholderFilesStore } from '../../../stores/usePlaceholderFilesStore'
import { useRecentFilesStore } from '../../../stores/useRecentFilesStore'
import { useUndoToast } from '../../../stores/useUndoToast'
import { reconcileWithDisk } from '../../../lib/editor-reconcile'
import { enqueueFileJob } from '../../../lib/editor-file-queue'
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
const changed = () => conflict() as Extract<EditorConflict, { kind: 'changed' }>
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
  useRecentFilesStore.getState().clear()
})

describe('useEditorConflictFlow', () => {
  it('reload takes the version the banner showed and does not read the disk again', async () => {
    const { disk, hook } = await setup()
    const reads = disk.count('readWithMeta')
    const seen = changed().meta
    await act(async () => hook.result.current.reload())
    expect(buf()).toMatchObject({ content: 'theirs', isDirty: false, conflict: undefined })
    expect(buf()?.lastStat, 'the baseline is the version that was loaded').toEqual(seen)
    expect(disk.count('readWithMeta')).toBe(reads)
  })

  it('with no copy of the disk version, reload and compare do nothing', async () => {
    const { hook } = await setup()
    act(() => useEditorStore.getState().setConflict(key, { ...changed(), disk: null }))
    act(() => { hook.result.current.reload(); hook.result.current.toggleCompare() })
    expect(buf()).toMatchObject({ content: 'mine', isDirty: true, conflict: { kind: 'changed', disk: null, comparing: false } })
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

  it('overwrite refused because the file is gone meanwhile: no write, no failure toast, the banner turns to deleted', async () => {
    const { disk, hook } = await setup()
    disk.remove(P)
    await act(async () => hook.result.current.overwrite())
    expect(disk.text(P), 'not recreated').toBeUndefined()
    expect(conflict()).toMatchObject({ kind: 'deleted' })
    expect(useUndoToast.getState().toast).toBeNull()
  })

  it('a conflict settled while the overwrite waited its turn is not written over', async () => {
    const { disk, hook } = await setup()
    let release!: () => void
    const ahead = enqueueFileJob(key, P, () => new Promise<void>((r) => { release = r }))
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    let asked!: Promise<unknown>
    act(() => { asked = hook.result.current.overwrite() })
    // what a look ahead in the line does when the disk turns out to be back at the baseline
    act(() => useEditorStore.getState().setConflict(key, null))
    await act(async () => { release(); await ahead; await asked })
    expect(disk.writes).toEqual([])
    expect(disk.text(P)).toBe('theirs')
  })

  it('a successful overwrite ends like a save: the file is no placeholder any more and is on the recent list', async () => {
    const { hook } = await setup()
    // the registry only keeps in-app paths, so what is checked is that it was told (as the reconcile test does)
    const unregister = vi.spyOn(usePlaceholderFilesStore.getState(), 'unregister')
    try {
      await act(async () => hook.result.current.overwrite())
      expect(unregister).toHaveBeenCalledWith(SRC, P)
    } finally {
      unregister.mockRestore()
    }
    expect(useRecentFilesStore.getState().files).toContainEqual(expect.objectContaining({ path: P, kind: 'editor' }))
  })

  it('with no backend the overwrite says so and the banner answers again', async () => {
    const { hook } = await setup()
    backendRef.current = undefined
    await act(async () => hook.result.current.overwrite())
    expect(useUndoToast.getState().toast?.message).toBe('editor.save.failed')
    expect(conflict()).toMatchObject({ kind: 'changed' })
    expect(conflict()?.writing).toBeFalsy()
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

  it('saving back a deleted file with nothing unsaved, when someone created it first: the banner asks about theirs and mine is not replaced unasked', async () => {
    const disk = createFakeDisk('new')
    backendRef.current = disk.backend
    disk.set(P, 'base')
    useEditorStore.getState().openBuffer(key, 'base', { language: 'plaintext' }, disk.meta(P))
    disk.remove(P)
    await reconcileWithDisk(key, SRC, P)
    const hook = renderHook(() => useEditorConflictFlow({ key, source: SRC, filePath: P, paneId: 'p1', t }))
    disk.set(P, 'theirs')
    await act(async () => hook.result.current.overwrite())
    expect(disk.text(P)).toBe('theirs')
    expect(buf().content, 'the only copy of it').toBe('base')
    expect(conflict()).toMatchObject({ kind: 'changed', disk: { text: 'theirs' } })
  })

  it('any other failure toasts and keeps the conflict', async () => {
    const { disk, hook } = await setup()
    disk.hooks.write = () => { throw Object.assign(new Error('disk full'), { fsCode: 'no_space' }) }
    await act(async () => hook.result.current.overwrite())
    expect(useUndoToast.getState().toast?.message).toBe('editor.save.failed')
    expect(conflict()).toMatchObject({ kind: 'changed' })
  })

  it('overwrite refused because the disk went back to what the buffer was based on: said so, the conflict is over, and it is not sent again', async () => {
    const { disk, hook } = await setup()
    disk.set(P, 'base')
    await act(async () => hook.result.current.overwrite())
    expect(disk.text(P)).toBe('base')
    expect(disk.writes).toHaveLength(1)
    expect(useUndoToast.getState().toast?.message).toBe('editor.save.failed')
    expect(buf()).toMatchObject({ isDirty: true, conflict: undefined })
  })

  it('an overwrite whose answer was lost but which landed is recognised at the next look: what was typed since is unsaved, not a conflict', async () => {
    const { disk, hook } = await setup()
    disk.hooks.write = () => { disk.hooks.write = undefined; disk.set(P, 'mine'); throw Object.assign(new Error('no answer'), { fsCode: 'timeout' }) }
    await act(async () => hook.result.current.overwrite())
    expect(useUndoToast.getState().toast?.message).toBe('editor.save.failed')
    act(() => useEditorStore.getState().updateContent(key, 'mine and more'))
    await act(async () => { await reconcileWithDisk(key, SRC, P) })
    expect(conflict()).toBeUndefined()
    expect(buf()).toMatchObject({ savedContent: 'mine', content: 'mine and more', isDirty: true })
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

  it.each([
    ['untouched: it takes what is on disk now', false],
    ['edited: it gets the banner', true],
  ] as const)('an overwrite that lands after the buffer was closed and opened again is not that buffer\'s save (%s)', async (_name, edited) => {
    const { disk, hook } = await setup()
    let release!: () => void
    disk.hooks.write = () => new Promise<void>((r) => { release = r })
    let first!: Promise<unknown>
    act(() => { first = hook.result.current.overwrite() })
    act(() => {
      useEditorStore.getState().closeBuffer(key)
      useEditorStore.getState().openBuffer(key, 'theirs', { language: 'plaintext' }, disk.meta(P)) // loaded before the write landed
      if (edited) useEditorStore.getState().updateContent(key, 'typed since')
    })
    await act(async () => { release(); await first })
    expect(disk.text(P), 'the write was asked for and is on disk').toBe('mine')
    expect(useUndoToast.getState().toast, 'not said to be saved').toBeNull()
    if (edited) {
      expect(buf()).toMatchObject({ content: 'typed since', savedContent: 'theirs', isDirty: true, conflict: { kind: 'changed', disk: { text: 'mine' } } })
    } else {
      expect(buf()).toMatchObject({ content: 'mine', savedContent: 'mine', isDirty: false })
      expect(conflict()).toBeUndefined()
    }
  })

  it('with no conflict any more, overwrite does nothing', async () => {
    const { disk, hook } = await setup()
    act(() => useEditorStore.getState().setConflict(key, null))
    await act(async () => hook.result.current.overwrite())
    expect(disk.text(P)).toBe('theirs')
  })
})
