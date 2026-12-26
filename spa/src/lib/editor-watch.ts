// Editor file watching (spec 6.2): tell each daemon which files the open editor panes show, and reconcile when one changes on disk.
import { collectLeaves } from './pane-tree'
import { bufferKey } from './editor-buffer-key'
import { reconcileWithDisk } from './editor-reconcile'
import { sameDisk } from './guarded-write'
import { getFsBackend, supportsWatch, type FileMeta, type WatchedFile } from './fs-backend'
import { leaderWindowId } from './profile/leader'
import { connectionKey } from './host-connection-key'
import type { HostEvent } from './host-events'
import { useTabStore } from '../stores/useTabStore'
import { useEditorStore } from '../stores/useEditorStore'
import { watchedDirsByHost, subscribeTreeMemory, notifyTreeDirsChanged } from './file-tree-memory'
import { useHostStore } from '../stores/useHostStore'
import type { Tab } from '../types/tab'

export const MAX_WATCH_PATHS = 200

/** The daemon refuses the WHOLE list for one path that is not `filepath.Clean`-ed and absolute, so such paths never go in. */
export function isCleanAbsolute(p: string): boolean {
  if (!p.startsWith('/')) return false
  if (p === '/') return true
  return !p.slice(1).split('/').some((s) => s === '' || s === '.' || s === '..') // a trailing slash is an empty segment
}

interface TabState { tabs: Record<string, Tab>; tabOrder: string[]; activeTabId: string | null }

/** Host id -> paths to watch: the daemon files open in an editor pane (the active tab first, the rest in tab order), then the open folders of file trees; at most 200. */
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
  // Open folders of the file trees come after every editor file, so they only fill what is left.
  for (const [host, dirs] of watchedDirsByHost()) {
    const set = lists.get(host) ?? new Set<string>()
    for (const d of dirs) if (set.size < MAX_WATCH_PATHS && isCleanAbsolute(d)) set.add(d)
    if (set.size) lists.set(host, set)
  }
  return new Map([...lists].map(([host, set]) => [host, [...set]]))
}

// host -> path -> the disk version (stamp, or 'missing') `reconcileWithDisk` was last called for, with what the buffer knew
// then. A look does not always move the baseline (unreadable, too large, a baseline with no stamp), so without this every
// renewal would read again; a baseline that did move (a save, a reload) may meet an old version again, and asks again.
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
    const version = `${f.state === 'missing' ? 'missing' : (f.stamp ?? `${f.mtime}:${f.size}`)}|${base ? (base.stamp ?? `${base.mtime}:${base.size}`) : base}`
    const mine = asked.get(hostId) ?? new Map<string, string>()
    asked.set(hostId, mine)
    if (mine.get(f.path) === version) continue
    mine.set(f.path, version)
    void reconcileWithDisk(key, source, f.path)
  }
}

const RENEW_MS = 30_000

interface HostWatch {
  sent: string | null // the list last sent, to tell a change from a renewal
  subscribed: boolean // a non-empty list is out there, so an empty one must cancel it
  inFlight: boolean
  again: boolean
  unsupported: boolean // 404: an older daemon, until its connection opens again
  opens: number // times its connection opened: with `daemonOf`, which daemon an answer is from
}
const hosts = new Map<string, HostWatch>()
const hostWatch = (id: string): HostWatch => {
  let h = hosts.get(id)
  if (!h) hosts.set(id, (h = { sent: null, subscribed: false, inFlight: false, again: false, unsupported: false, opens: 0 }))
  return h
}

/** Which daemon the host points at (as `lib/watch/launch.ts`): an answer counts only for the one it was asked of. */
const daemonOf = (hostId: string): string | null => {
  const host = useHostStore.getState().hosts[hostId]
  return host ? connectionKey(host) : null
}

// The start that is running: nothing is sent outside one, and a reply that lands after its start stopped is dropped.
let live: object | null = null

/** One request per host at a time: a request replaces the whole list, so two in flight could land in the wrong order. */
async function send(hostId: string, force: boolean): Promise<void> {
  const me = live
  if (!me) return
  const h = hostWatch(hostId)
  const paths = watchLists(useTabStore.getState()).get(hostId) ?? []
  forgetGone(hostId, paths)
  if (h.unsupported) return
  const sig = JSON.stringify(paths)
  // First of all: what is in flight may still subscribe, so even an empty list waits for it and is decided when it lands.
  if (h.inFlight) { h.again ||= force || sig !== h.sent; return }
  if ((!paths.length && !h.subscribed) || (!force && sig === h.sent)) return
  const backend = getFsBackend({ type: 'daemon', hostId })
  if (!supportsWatch(backend)) return
  const from = () => `${h.opens} ${daemonOf(hostId)}`
  const at = from()
  h.inFlight = true
  h.sent = sig
  try {
    const res = await backend.watch(leaderWindowId(), paths)
    if (live !== me) return
    // The connection opened again (a restart, an upgrade) or the host points elsewhere: not the answer of the daemon there now.
    if (from() !== at) h.sent = null
    else if (res === null) h.unsupported = true
    else {
      h.subscribed = paths.length > 0
      reconcileFiles(hostId, res.files)
    }
  } catch {
    h.sent = null // refused or unreachable: the next change or renewal sends again
  } finally {
    h.inFlight = false
  }
  if (h.again) { h.again = false; await send(hostId, true) }
}

function syncAll(force: boolean): void {
  const ids = new Set([...watchLists(useTabStore.getState()).keys(), ...hosts.keys()])
  for (const id of ids) void send(id, force)
}

/** Watches the tab store, renews every 30 seconds and when the window is shown again; the returned function undoes it all. */
export function startEditorWatch(): () => void {
  live = {}
  let queued = false
  const schedule = () => {
    if (queued) return
    queued = true
    queueMicrotask(() => { queued = false; syncAll(false) })
  }
  const unsubTabs = useTabStore.subscribe(schedule)
  const unsubTrees = subscribeTreeMemory(schedule)
  const unsub = () => { unsubTabs(); unsubTrees() }
  const timer = setInterval(() => syncAll(true), RENEW_MS)
  // A hidden window's timers can be held back past the 60 s lease: renew as soon as it is shown again.
  const shown = () => { if (document.visibilityState === 'visible') syncAll(true) }
  document.addEventListener('visibilitychange', shown)
  return () => { live = null; unsub(); clearInterval(timer); document.removeEventListener('visibilitychange', shown); hosts.clear(); asked.clear() }
}

/** The event connection to `hostId` opened (again): the daemon may have been upgraded or restarted. */
export function editorWatchOpened(hostId: string): void {
  forgetHost(hostId)
  const h = hostWatch(hostId)
  h.unsupported = false
  h.opens++
  void send(hostId, true)
}

function parseFiles(value: string): WatchedFile[] {
  let body: unknown
  try { body = JSON.parse(value) } catch { return [] }
  const files = typeof body === 'object' && body !== null ? (body as { files?: unknown }).files : undefined
  if (!Array.isArray(files)) return []
  return files.filter((f): f is WatchedFile => {
    if (typeof f !== 'object' || f === null) return false
    const { path, state } = f as Record<string, unknown>
    return typeof path === 'string' && (state === 'ok' || state === 'missing' || state === 'error' || state === 'settling')
  })
}

/** Handles `fs.changed`; false for any other event. */
export function handleFsEvent(hostId: string, event: HostEvent): boolean {
  if (event.type !== 'fs.changed') return false
  const files = parseFiles(event.value)
  reconcileFiles(hostId, files)
  notifyTreeDirsChanged(hostId, files.map((f) => f.path))
  return true
}
