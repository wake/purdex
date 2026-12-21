import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { RestoreResult, RestoreSnapshotDeps } from './restore'

const restoreSnapshot = vi.fn<(deps: RestoreSnapshotDeps) => Promise<RestoreResult>>()
vi.mock('./restore', () => ({ restoreSnapshot: (deps: RestoreSnapshotDeps) => restoreSnapshot(deps) }))

const applyReconciliation = vi.fn()
vi.mock('./reconcile-panes', () => ({ applyReconciliation: (...a: unknown[]) => applyReconciliation(...a) }))

const fakeBackend = {
  read: vi.fn(async () => new TextEncoder().encode('hi')),
  stat: vi.fn(async () => ({ mtime: 5, size: 2, isDirectory: false, isFile: true })),
  replaceTree: vi.fn(),
  getRevision: vi.fn(),
}
vi.mock('../fs-backend', () => ({ getFsBackend: () => fakeBackend }))

import { runRestore } from './restore-wiring'
import { useBackupStore } from '../../stores/useBackupStore'
import { useTabStore } from '../../stores/useTabStore'
import { useEditorStore } from '../../stores/useEditorStore'
import { usePlaceholderFilesStore } from '../../stores/usePlaceholderFilesStore'
import { bufferKey } from '../editor-buffer-key'

beforeEach(() => {
  restoreSnapshot.mockReset()
  applyReconciliation.mockReset()
  applyReconciliation.mockResolvedValue({ failed: [] }) // best-effort default
  useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null })
  useEditorStore.setState({ buffers: {}, paneStates: {} })
  usePlaceholderFilesStore.setState({ paths: [] })
})

describe('runRestore', () => {
  it('runs pane reconciliation with the changed diff on a done result', async () => {
    const changed = { added: [], removed: ['x'], modified: ['y'] }
    const restoredFiles = ['y']
    restoreSnapshot.mockResolvedValue({ status: 'done', restorePointId: 7, changed, restoredFiles })
    const result = await runRestore('host-A', 42)
    expect(result).toEqual({ status: 'done', restorePointId: 7, changed, restoredFiles })
    expect(applyReconciliation).toHaveBeenCalledTimes(1)
    expect(applyReconciliation.mock.calls[0][0]).toEqual(changed)
  })

  // T5.1 — restore invalidation. `replaceTree` swaps the WHOLE tree with no
  // per-path event, so a placeholder entry minted before the restore would
  // otherwise outlive it and mark a restored REAL file at that path as an
  // untouched placeholder — which the T5.2 sweep would then delete.
  it('clears the placeholder registry once a restore commits', async () => {
    usePlaceholderFilesStore.setState({ paths: ['/buffer/Untitled.md'] })
    restoreSnapshot.mockResolvedValue({
      status: 'done',
      restorePointId: 7,
      changed: { added: [], removed: [], modified: [] },
      restoredFiles: [],
    })
    await runRestore('host-A', 42)
    expect(usePlaceholderFilesStore.getState().paths).toEqual([])
  })

  it('keeps the placeholder registry when the restore was blocked (the tree is untouched)', async () => {
    usePlaceholderFilesStore.setState({ paths: ['/buffer/Untitled.md'] })
    restoreSnapshot.mockResolvedValue({ status: 'blocked', conflicts: [] })
    await runRestore('host-A', 42)
    expect(usePlaceholderFilesStore.getState().paths).toEqual(['/buffer/Untitled.md'])
  })

  it('does NOT reconcile (or otherwise mutate) on a blocked result', async () => {
    const conflicts = [{ type: 'dirty' as const, tabId: 't1', filePath: '/buffer/a.md' }]
    restoreSnapshot.mockResolvedValue({ status: 'blocked', conflicts })
    const result = await runRestore('host-A', 42)
    expect(result).toEqual({ status: 'blocked', conflicts })
    expect(applyReconciliation).not.toHaveBeenCalled()
  })

  it('wires preRestore to backupNow(pre-restore, forcePost) and findConflicts to the live stores', async () => {
    restoreSnapshot.mockResolvedValue({ status: 'blocked', conflicts: [] })
    const backupNow = vi.fn().mockResolvedValue(9)
    useBackupStore.setState({ backupNow })
    // A dirty inapp buffer that findConflicts must observe.
    const tab = {
      id: 't1', pinned: false, locked: false, createdAt: 0,
      layout: { type: 'leaf' as const, pane: { id: 'p1', content: { kind: 'editor' as const, source: { type: 'inapp' as const }, filePath: '/buffer/a.md' } } },
    }
    useTabStore.setState({ tabs: { t1: tab }, tabOrder: ['t1'], activeTabId: 't1' })
    useEditorStore.setState({ buffers: { [bufferKey({ type: 'inapp' }, '/buffer/a.md')]: { isDirty: true } as never } })

    await runRestore('host-A', 42)
    const deps = restoreSnapshot.mock.calls[0][0]

    await deps.preRestore()
    expect(backupNow).toHaveBeenCalledWith('host-A', { trigger: 'pre-restore', forcePost: true })

    const conflicts = deps.findConflicts()
    expect(conflicts).toContainEqual({ type: 'dirty', tabId: 't1', filePath: '/buffer/a.md' })
  })
})

describe('runRestore — restored file encoding', () => {
  const KEY = bufferKey({ type: 'inapp' }, '/buffer/a.md')
  type Deps = {
    readFile: (p: string) => Promise<{ content: string; encoding: string; stat: { mtime: number; size: number } }>
    reloadBuffer: (k: string, c: string, s: { mtime: number; size: number }, e?: string) => void
  }
  async function wiredDeps(): Promise<Deps> {
    restoreSnapshot.mockResolvedValue({ status: 'done', restorePointId: 1, changed: { added: [], removed: [], modified: [] }, restoredFiles: [] })
    await runRestore('host-A', 1)
    return applyReconciliation.mock.calls[0][2] as Deps
  }
  const reload = async (bytes: number[], from: 'utf8' | 'utf8-bom') => {
    fakeBackend.read.mockResolvedValueOnce(new Uint8Array(bytes))
    useEditorStore.getState().openBuffer(KEY, 'old', { language: 'markdown', encoding: from })
    const deps = await wiredDeps()
    const { content, encoding, stat } = await deps.readFile('/buffer/a.md')
    deps.reloadBuffer(KEY, content, stat, encoding)
    return useEditorStore.getState().buffers[KEY]
  }

  it('restores a file that now has a BOM', async () => {
    expect(await reload([0xef, 0xbb, 0xbf, 0x61], 'utf8')).toMatchObject({ content: 'a', encoding: 'utf8-bom' })
  })
  it('restores a file that no longer has a BOM', async () => {
    expect(await reload([0x61], 'utf8-bom')).toMatchObject({ content: 'a', encoding: 'utf8' })
  })
  it('rejects invalid UTF-8 and leaves the buffer alone', async () => {
    fakeBackend.read.mockResolvedValueOnce(new Uint8Array([0x63, 0xe9]))
    useEditorStore.getState().openBuffer(KEY, 'old', { language: 'markdown' })
    const deps = await wiredDeps()
    await expect(deps.readFile('/buffer/a.md')).rejects.toThrow()
    expect(useEditorStore.getState().buffers[KEY].content).toBe('old')
  })
})
