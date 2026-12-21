import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reconcileWithDisk } from './editor-reconcile'
import { useEditorStore } from '../stores/useEditorStore'
import { usePlaceholderFilesStore } from '../stores/usePlaceholderFilesStore'
import { createFakeDisk, type DiskMode } from './__tests__/editor-fake-disk'
import type { FileSource } from '../types/fs'

const backendMock = vi.hoisted(() => ({ current: undefined as unknown }))
vi.mock('./fs-backend', async (importOriginal) => ({ ...(await importOriginal<typeof import('./fs-backend')>()), getFsBackend: () => backendMock.current }))

const SRC: FileSource = { type: 'daemon', hostId: 'h1' }
const P = '/w/a.txt'
const K = 'daemon:h1:/w/a.txt'
const buf = () => useEditorStore.getState().buffers[K]
const store = () => useEditorStore.getState()
const run = () => reconcileWithDisk(K, SRC, P)

/** A buffer loaded from `text` as it is on the fake disk. */
function open(mode: DiskMode, text = 'base') {
  const disk = createFakeDisk(mode)
  disk.set(P, text)
  backendMock.current = disk.backend
  store().openBuffer(K, text, { language: 'plaintext' }, disk.meta(P))
  return disk
}
const type = (text: string) => store().updateContent(K, text)
const never = () => new Promise<void>(() => {})

beforeEach(() => { store().clearAllBuffers(); usePlaceholderFilesStore.setState({ ...usePlaceholderFilesStore.getState() }) })
afterEach(() => { backendMock.current = undefined; vi.useRealTimers() })

describe.each(['new', 'old', 'plain'] as const)('reconcileWithDisk (%s host)', (mode) => {
  it('step 1: the disk is the baseline version, so nothing is read or changed', async () => {
    const disk = open(mode)
    const before = buf()
    await run()
    expect(disk.calls).toEqual(['stat'])
    expect(buf()).toBe(before)
  })

  it('step 3: only the time changed, so the baseline moves and the next activation reads nothing', async () => {
    const disk = open(mode)
    type('mine')
    disk.set(P, 'base')
    await run()
    expect(buf()).toMatchObject({ content: 'mine', savedContent: 'base', isDirty: true, lastStat: disk.meta(P) })
    expect(buf().conflict).toBeUndefined()
    const reads = disk.calls.filter((c) => c !== 'stat').length
    await run()
    expect(disk.calls.filter((c) => c !== 'stat').length).toBe(reads)
  })

  it('step 4: the disk already holds what the buffer holds, so it counts as saved', async () => {
    const disk = open(mode)
    type('same')
    disk.set(P, 'same')
    await run()
    expect(buf()).toMatchObject({ savedContent: 'same', isDirty: false, lastStat: disk.meta(P) })
  })

  it('step 5: a clean buffer is reloaded without asking', async () => {
    const disk = open(mode)
    disk.set(P, 'new text')
    await run()
    expect(buf()).toMatchObject({ content: 'new text', savedContent: 'new text', isDirty: false, lastStat: disk.meta(P) })
  })

  it('step 6: a dirty buffer gets a conflict, keeps its text, and keeps the old baseline', async () => {
    const disk = open(mode)
    const baseline = buf().lastStat
    type('mine')
    disk.set(P, 'theirs')
    await run()
    expect(buf()).toMatchObject({
      content: 'mine', isDirty: true, lastStat: baseline,
      conflict: { kind: 'changed', disk: { text: 'theirs', encoding: 'utf8' }, meta: { size: 6 }, dismissed: false, comparing: false },
    })
    disk.set(P, 'theirs again')
    await run()
    expect(buf().lastStat).toBe(baseline)
    expect(buf().conflict).toMatchObject({ disk: { text: 'theirs again' } })
  })

  it('a dismissed conflict stays dismissed for the same disk version and comes back when the disk changes again', async () => {
    const disk = open(mode)
    type('mine')
    disk.set(P, 'theirs')
    await run()
    const c = buf().conflict!
    store().setConflict(K, { ...c, dismissed: true, comparing: true } as typeof c)
    const reads = disk.calls.filter((x) => x !== 'stat').length
    await run()
    expect(buf().conflict).toMatchObject({ dismissed: true, comparing: true })
    expect(disk.calls.filter((x) => x !== 'stat').length, 'the version the banner shows is not read again').toBe(reads)
    disk.set(P, 'theirs')
    await run()
    expect(buf().conflict, 'written again with the same content').toMatchObject({ dismissed: true, meta: disk.meta(P) })
    disk.set(P, 'theirs 2')
    await run()
    expect(buf().conflict).toMatchObject({ dismissed: false, comparing: true, disk: { text: 'theirs 2' } })
    disk.setBytes(P, new Uint8Array([0, 1, 2]))
    await run()
    expect(buf().conflict, 'nothing left to compare with').toMatchObject({ disk: null, comparing: false })
  })

  it('the same text with a byte-order mark added is a change: a clean buffer takes the new encoding', async () => {
    const disk = open(mode)
    disk.setBytes(P, new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('base')]))
    await run()
    expect(buf()).toMatchObject({ content: 'base', isDirty: false, encoding: 'utf8-bom', lastStat: disk.meta(P) })
  })

  it('a disk that is no longer text gives a conflict without a copy, clean or dirty, and leaves the content alone', async () => {
    for (const edit of [false, true]) {
      store().clearAllBuffers()
      const disk = open(mode)
      if (edit) type('mine')
      disk.setBytes(P, new Uint8Array([0, 1, 2, 3]))
      await run()
      expect(buf()).toMatchObject({ content: edit ? 'mine' : 'base', conflict: { kind: 'changed', disk: null, dismissed: false } })
    }
  })

  it('a disk file over the read limit also gives a conflict without a copy', async () => {
    const disk = open(mode)
    disk.set(P, 'grown')
    disk.failures.read = Object.assign(new Error('big'), { status: 413, fsCode: 'too_large' })
    await run()
    expect(buf()).toMatchObject({ content: 'base', conflict: { kind: 'changed', disk: null, meta: { size: 5 } } })
    // that version is known by the stat alone: keep mine holds for it, and it is not asked for again
    const c = buf().conflict!
    store().setConflict(K, { ...c, dismissed: true } as typeof c)
    const reads = disk.calls.filter((x) => x !== 'stat').length
    await run()
    expect(buf().conflict).toMatchObject({ dismissed: true })
    expect(disk.calls.filter((x) => x !== 'stat').length).toBe(reads)
  })

  it('step 2: only a not-found answer means deleted, and the text stays', async () => {
    const disk = open(mode)
    type('mine')
    disk.failures.stat = Object.assign(new Error('boom'), { status: 500, fsCode: 'io_error' })
    await run()
    expect(buf().conflict).toBeUndefined()
    delete disk.failures.stat
    disk.remove(P)
    await run()
    expect(buf()).toMatchObject({ content: 'mine', conflict: { kind: 'deleted', dismissed: false } })
  })

  it('a file that vanishes between the stat and the read is deleted; another read error changes nothing', async () => {
    const disk = open(mode)
    disk.set(P, 'x')
    disk.failures.read = Object.assign(new Error('boom'), { status: 500 })
    await run()
    expect(buf()).toMatchObject({ content: 'base', isDirty: false })
    expect(buf().conflict).toBeUndefined()
    disk.failures.read = Object.assign(new Error('gone'), { status: 404, fsCode: 'not_found' })
    await run()
    expect(buf().conflict).toMatchObject({ kind: 'deleted' })
  })

  it('a deleted file that comes back with the same content clears the banner', async () => {
    const disk = open(mode)
    type('mine')
    disk.remove(P)
    await run()
    expect(buf().conflict).toMatchObject({ kind: 'deleted' })
    disk.set(P, 'base')
    await run()
    expect(buf()).toMatchObject({ content: 'mine', isDirty: true, lastStat: disk.meta(P) })
    expect(buf().conflict).toBeUndefined()
  })

  it('a conflict is dropped once the disk is the baseline version again', async () => {
    const disk = open(mode)
    type('mine')
    store().setConflict(K, { kind: 'deleted', dismissed: false })
    await run()
    expect(disk.calls).toEqual(['stat'])
    expect(buf()).toMatchObject({ content: 'mine', isDirty: true })
    expect(buf().conflict).toBeUndefined()
  })

  it('a dismissed deleted conflict stays dismissed on the next look', async () => {
    const disk = open(mode)
    disk.remove(P)
    await run()
    store().setConflict(K, { kind: 'deleted', dismissed: true })
    await run()
    expect(buf().conflict).toEqual({ kind: 'deleted', dismissed: true })
  })

  it('typing while the read is in flight turns a reload into a conflict', async () => {
    const disk = open(mode)
    disk.set(P, 'theirs')
    disk.hooks.read = () => { type('typed meanwhile') }
    await run()
    expect(buf()).toMatchObject({ content: 'typed meanwhile', conflict: { kind: 'changed' } })
  })

  it('typing the very text the disk now holds while the read is in flight counts as saved', async () => {
    const disk = open(mode)
    disk.set(P, 'theirs')
    disk.hooks.read = () => { type('theirs') }
    await run()
    expect(buf()).toMatchObject({ savedContent: 'theirs', isDirty: false })
    expect(buf().conflict).toBeUndefined()
  })

  it('closing the buffer during the stat or the read changes nothing and recreates nothing', async () => {
    for (const hook of ['stat', 'read'] as const) {
      const disk = open(mode)
      disk.set(P, 'theirs')
      disk.hooks[hook] = () => { store().closeBuffer(K) }
      await expect(run()).resolves.toBeUndefined()
      expect(store().buffers).toEqual({})
      store().clearAllBuffers()
    }
  })

  it('a buffer closed and opened again under the same key meanwhile is not the one that was asked about', async () => {
    for (const hook of ['stat', 'read'] as const) {
      const disk = open(mode)
      disk.set(P, 'theirs')
      disk.hooks[hook] = () => {
        store().closeBuffer(K)
        store().openBuffer(K, 'fresh', { language: 'plaintext' }, { mtime: 99, size: 5 })
      }
      await run()
      expect(buf()).toMatchObject({ content: 'fresh', savedContent: 'fresh', isDirty: false, lastStat: { mtime: 99, size: 5 } })
      expect(buf().conflict).toBeUndefined()
      store().clearAllBuffers()
    }
  })

  it('renaming the buffer during the read leaves the renamed buffer alone', async () => {
    const disk = open(mode)
    type('mine')
    disk.set(P, 'theirs')
    disk.hooks.read = () => { store().renameBuffer(K, 'daemon:h1:/w/b.txt') }
    await run()
    expect(store().buffers['daemon:h1:/w/b.txt']).toMatchObject({ content: 'mine' })
    expect(store().buffers['daemon:h1:/w/b.txt'].conflict).toBeUndefined()
  })

  it('does nothing for a read-only buffer, an untitled one, or one without a baseline', async () => {
    const disk = open(mode)
    disk.set(P, 'theirs')
    store().clearAllBuffers()
    store().openBuffer(K, 'x', { language: 'plaintext', readOnly: true }, disk.meta(P))
    await run()
    store().clearAllBuffers()
    store().openBuffer(K, 'x', { language: 'plaintext', untitled: { name: 'Untitled', suggestedExtension: '.md', hasBeenRenamed: false } }, disk.meta(P))
    await run()
    store().clearAllBuffers()
    store().openBuffer(K, 'x', { language: 'plaintext' })
    await run()
    expect(disk.calls).toEqual([])
  })

  it('a disk change drops the placeholder registration, as before', async () => {
    const disk = open(mode)
    const spy = vi.spyOn(usePlaceholderFilesStore.getState(), 'unregister')
    disk.set(P, 'theirs')
    await run()
    expect(spy).toHaveBeenCalledWith(SRC, P)
    spy.mockRestore()
  })
})

describe('reconcileWithDisk queueing and timeout', () => {
  it('a baseline without a stamp proves nothing against a stat that has one: the file is read', async () => {
    const disk = createFakeDisk('new')
    disk.set(P, 'bbbb')
    backendMock.current = disk.backend
    const { mtime, size } = disk.meta(P)
    store().openBuffer(K, 'aaaa', { language: 'plaintext' }, { mtime, size })
    await run()
    expect(buf()).toMatchObject({ content: 'bbbb', savedContent: 'bbbb', lastStat: disk.meta(P) })
  })

  it('a look that has not started yet is not queued twice; a running one does not count', async () => {
    const disk = open('new')
    let release!: () => void
    disk.hooks.stat = () => new Promise<void>((r) => { release = r })
    const first = run()
    const second = run()
    const third = run()
    expect(second).toBe(third)
    disk.hooks.stat = undefined
    release()
    await Promise.all([first, second])
    expect(disk.count('stat')).toBe(2)
    await run()
    expect(disk.count('stat'), 'a look that ran no longer stands in for the next one').toBe(3)
  })

  it('an answer that comes after the 30 seconds changes nothing and asks nothing more', async () => {
    vi.useFakeTimers()
    const disk = open('new')
    type('mine')
    disk.set(P, 'theirs')
    disk.hooks.stat = () => new Promise<void>((r) => { setTimeout(r, 31_000) })
    const done = run()
    await vi.advanceTimersByTimeAsync(30_500)
    await done
    await vi.advanceTimersByTimeAsync(5_000)
    expect(disk.calls).toEqual(['stat'])
    expect(buf().conflict).toBeUndefined()
  })

  it('gives up on a host that never answers after 30 seconds and changes nothing', async () => {
    vi.useFakeTimers()
    const disk = open('new')
    type('mine')
    disk.hooks.stat = never
    const done = run()
    await vi.advanceTimersByTimeAsync(29_000)
    expect(disk.count('stat')).toBe(1)
    await vi.advanceTimersByTimeAsync(2_000)
    await done
    expect(buf().conflict).toBeUndefined()
    expect(buf().content).toBe('mine')
  })
})
