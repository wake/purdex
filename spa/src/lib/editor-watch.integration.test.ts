// The watch path end to end: an `fs.changed` event, the real reconcile, a fake host disk.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleFsEvent, forgetHost } from './editor-watch'
import { useEditorStore } from '../stores/useEditorStore'
import { createFakeDisk } from './__tests__/editor-fake-disk'
import type { HostEvent } from './host-events'

const backendMock = vi.hoisted(() => ({ current: undefined as unknown }))
vi.mock('./fs-backend', async (importOriginal) => ({ ...(await importOriginal<typeof import('./fs-backend')>()), getFsBackend: () => backendMock.current }))

const H = 'h1'
const P = '/w/a.txt'
const K = `daemon:${H}:${P}`
const store = () => useEditorStore.getState()

/** What the daemon would send once the file at P has settled. */
async function changed(disk: ReturnType<typeof createFakeDisk>): Promise<void> {
  const stat = await disk.backend.stat(P) as { size: number; mtime: number; stamp?: string }
  const value = JSON.stringify({ files: [{ path: P, state: 'ok', size: stat.size, mtime: stat.mtime, stamp: stat.stamp }] })
  handleFsEvent(H, { type: 'fs.changed', session: '', value } as unknown as HostEvent)
}

beforeEach(() => { store().clearAllBuffers(); forgetHost(H) })
afterEach(() => { backendMock.current = undefined; store().clearAllBuffers() })

function open() {
  const disk = createFakeDisk('new')
  disk.set(P, 'base')
  backendMock.current = disk.backend
  store().openBuffer(K, 'base', { language: 'plaintext' }, disk.meta(P))
  return disk
}

describe('fs.changed with the real reconcile', () => {
  it('a clean buffer takes the new content', async () => {
    const disk = open()
    disk.set(P, 'by the agent')
    await changed(disk)
    await vi.waitFor(() => expect(store().buffers[K].content).toBe('by the agent'))
    expect(store().buffers[K].conflict).toBeUndefined()
  })

  it('a buffer with edits gets the banner and keeps the edits', async () => {
    const disk = open()
    store().updateContent(K, 'mine')
    disk.set(P, 'by the agent')
    await changed(disk)
    await vi.waitFor(() => expect(store().buffers[K].conflict?.kind).toBe('changed'))
    expect(store().buffers[K].content).toBe('mine')
  })
})
