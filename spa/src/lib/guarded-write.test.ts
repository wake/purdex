import { describe, expect, it } from 'vitest'
import { guardedWrite, sameDisk } from './guarded-write'
import { createFakeDisk } from './__tests__/editor-fake-disk'

const P = '/w/a.txt'
const bytes = (s: string) => new TextEncoder().encode(s)
const signal = new AbortController().signal

describe('guardedWrite', () => {
  it('sends the baseline hash as the condition when the host can enforce it', async () => {
    const disk = createFakeDisk('new')
    disk.set(P, 'one')
    const meta = await guardedWrite(disk.backend, P, bytes('two'), disk.meta(P), signal)
    expect(disk.writes[0].expect).toEqual({ sha256: 'sha:one' })
    expect(disk.count('stat')).toBe(0)
    expect(meta?.sha256).toBe('sha:two')
  })

  it('rejects with changed, and writes nothing, when the hash no longer matches', async () => {
    const disk = createFakeDisk('new')
    disk.set(P, 'one')
    const seen = disk.meta(P)
    disk.set(P, 'other')
    await expect(guardedWrite(disk.backend, P, bytes('two'), seen, signal)).rejects.toMatchObject({ fsCode: 'changed' })
    expect(disk.text(P)).toBe('other')
  })

  it('rejects with missing when the file is gone', async () => {
    const disk = createFakeDisk('new')
    disk.set(P, 'one')
    const seen = disk.meta(P)
    disk.remove(P)
    await expect(guardedWrite(disk.backend, P, bytes('two'), seen, signal)).rejects.toMatchObject({ fsCode: 'missing' })
  })

  it('an older daemon (methods present, no hash, expect ignored) is checked by stat first', async () => {
    const disk = createFakeDisk('old')
    disk.set(P, 'one')
    const seen = disk.meta(P)
    disk.set(P, 'other')
    await expect(guardedWrite(disk.backend, P, bytes('two'), seen, signal)).rejects.toMatchObject({ fsCode: 'changed' })
    expect(disk.writes).toEqual([])
    const fresh = disk.meta(P)
    await guardedWrite(disk.backend, P, bytes('two'), fresh, signal)
    expect(disk.text(P)).toBe('two')
  })

  it('a backend without the capability is checked by mtime and size', async () => {
    const disk = createFakeDisk('plain')
    disk.set(P, 'one')
    const seen = disk.meta(P)
    disk.set(P, 'one')
    await expect(guardedWrite(disk.backend, P, bytes('two'), seen, signal)).rejects.toMatchObject({ fsCode: 'changed' })
    await guardedWrite(disk.backend, P, bytes('two'), disk.meta(P), signal)
    expect(disk.text(P)).toBe('two')
    expect(disk.count('write')).toBe(1)
  })

  it('a deleted file is reported as missing by the stat check', async () => {
    const disk = createFakeDisk('plain')
    disk.set(P, 'one')
    const seen = disk.meta(P)
    disk.remove(P)
    await expect(guardedWrite(disk.backend, P, bytes('two'), seen, signal)).rejects.toMatchObject({ fsCode: 'missing' })
  })

  it.each(['new', 'old', 'plain'] as const)("'missing' on %s: refuses when the file is there, writes when it is not", async (mode) => {
    const disk = createFakeDisk(mode)
    disk.set(P, 'someone else')
    await expect(guardedWrite(disk.backend, P, bytes('mine'), 'missing', signal)).rejects.toMatchObject({ fsCode: 'changed' })
    expect(disk.text(P)).toBe('someone else')
    disk.remove(P)
    await guardedWrite(disk.backend, P, bytes('mine'), 'missing', signal)
    expect(disk.text(P)).toBe('mine')
  })

  it("'missing' also goes to a capable host as the condition", async () => {
    const disk = createFakeDisk('new')
    await guardedWrite(disk.backend, P, bytes('mine'), 'missing', signal)
    expect(disk.writes[0].expect).toEqual({ missing: true })
  })

  it('a stat failure other than not found stops the write', async () => {
    const disk = createFakeDisk('plain')
    disk.set(P, 'one')
    const seen = disk.meta(P)
    disk.failures.stat = Object.assign(new Error('boom'), { status: 500 })
    await expect(guardedWrite(disk.backend, P, bytes('two'), seen, signal)).rejects.toThrow('boom')
    expect(disk.writes).toEqual([])
  })
})

describe('sameDisk', () => {
  it('compares stamps when either side has one, else mtime and size', () => {
    expect(sameDisk({ mtime: 1, size: 1, stamp: 'a' }, { mtime: 2, size: 2, stamp: 'a' })).toBe(true)
    expect(sameDisk({ mtime: 1, size: 1, stamp: 'a' }, { mtime: 1, size: 1, stamp: 'b' })).toBe(false)
    // a stamp on one side only: the same time and size do not prove the same version
    expect(sameDisk({ mtime: 1, size: 1 }, { mtime: 1, size: 1, stamp: 'b' })).toBe(false)
    expect(sameDisk({ mtime: 1, size: 1, stamp: 'b' }, { mtime: 1, size: 1 })).toBe(false)
    expect(sameDisk({ mtime: 1, size: 1 }, { mtime: 1, size: 1 })).toBe(true)
    expect(sameDisk({ mtime: 1, size: 1 }, { mtime: 2, size: 1 })).toBe(false)
    expect(sameDisk({ mtime: 1, size: 1 }, { mtime: 1, size: 2 })).toBe(false)
  })
})
