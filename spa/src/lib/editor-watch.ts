// Editor file watching (spec 6.2): tell each daemon which files the open editor panes show, and reconcile when one changes on disk.
import { collectLeaves } from './pane-tree'
import { bufferKey } from './editor-buffer-key'
import { reconcileWithDisk } from './editor-reconcile'
import { sameDisk } from './guarded-write'
import type { FileMeta, WatchedFile } from './fs-backend'
import { useEditorStore } from '../stores/useEditorStore'
import type { Tab } from '../types/tab'

export const MAX_WATCH_PATHS = 200

/** The daemon refuses the WHOLE list for one path that is not `filepath.Clean`-ed and absolute, so such paths never go in. */
export function isCleanAbsolute(p: string): boolean {
  if (!p.startsWith('/')) return false
  if (p === '/') return true
  return !p.endsWith('/') && !p.slice(1).split('/').some((s) => s === '' || s === '.' || s === '..')
}

interface TabState { tabs: Record<string, Tab>; tabOrder: string[]; activeTabId: string | null }

/** Host id -> paths of the daemon files open in an editor pane: the active tab first, the rest in tab order, at most 200. */
export function watchLists({ tabs, tabOrder, activeTabId }: TabState): Map<string, string[]> {
  const ids = activeTabId ? [activeTabId, ...tabOrder.filter((id) => id !== activeTabId)] : tabOrder
  const lists = new Map<string, Set<string>>()
  for (const id of ids) {
    const tab = tabs[id]
    if (!tab) continue
    for (const { content } of collectLeaves(tab.layout)) {
      if (content.kind !== 'editor' || content.source.type !== 'daemon' || !isCleanAbsolute(content.filePath)) continue
      const set = lists.get(content.source.hostId) ?? new Set<string>()
      if (set.size < MAX_WATCH_PATHS) set.add(content.filePath)
      lists.set(content.source.hostId, set)
    }
  }
  return new Map([...lists].map(([host, set]) => [host, [...set]]))
}

// host -> path -> the disk version (stamp, or 'missing') `reconcileWithDisk` was last called for. A look does not always
// move the baseline (unreadable, too large, a baseline with no stamp), so without this every renewal would read again.
const asked = new Map<string, Map<string, string>>()

/** The connection to `hostId` opened again: it is worth one more look at everything. */
export function forgetHost(hostId: string): void {
  asked.delete(hostId)
}

/** Paths that left the host's list are forgotten. */
export function forgetGone(hostId: string, paths: string[]): void {
  const mine = asked.get(hostId)
  if (!mine) return
  const keep = new Set(paths)
  for (const p of [...mine.keys()]) if (!keep.has(p)) mine.delete(p)
}

/** What the buffer already knows of the disk: null = gone, undefined = nothing yet. */
function known(buf: { lastStat: FileMeta | null; conflict?: { kind: string; meta?: FileMeta } }): FileMeta | null | undefined {
  if (buf.conflict?.kind === 'deleted') return null
  return buf.conflict?.kind === 'changed' ? buf.conflict.meta : buf.lastStat ?? undefined
}

/** Compares each file of a watch reply or `fs.changed` event with its buffer and reconciles the ones that differ, once per disk version. */
export function reconcileFiles(hostId: string, files: WatchedFile[]): void {
  for (const f of files) {
    if (f.state !== 'ok' && f.state !== 'missing') continue
    const source = { type: 'daemon', hostId } as const
    const key = bufferKey(source, f.path)
    const buf = useEditorStore.getState().buffers[key]
    if (!buf || buf.readOnly) continue
    const base = known(buf)
    const same = f.state === 'missing'
      ? base == null
      : !!base && typeof f.size === 'number' && typeof f.mtime === 'number' && sameDisk(base, { size: f.size, mtime: f.mtime, stamp: f.stamp })
    if (same) continue
    const version = f.state === 'missing' ? 'missing' : (f.stamp ?? `${f.mtime}:${f.size}`)
    const mine = asked.get(hostId) ?? new Map<string, string>()
    asked.set(hostId, mine)
    if (mine.get(f.path) === version) continue
    mine.set(f.path, version)
    void reconcileWithDisk(key, source, f.path)
  }
}
