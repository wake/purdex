// spa/src/lib/file-tree-memory.ts — what a file tree pane remembers (expanded folders, listed levels, selection,
// scroll), kept outside the component and keyed by the pane content's `treeId`. A tab switch unmounts the pane
// (default keepAliveCount 0) and `detachPane` gives the moved pane a new pane id, so neither the component's state nor
// the pane id can hold it; `treeId` rides along inside the content. Memory only: a reload starts at the root.
import type { TreeEntry } from './fs-tree-api'
import { bindingMatchesLegacy, type SessionBinding } from './rebuild/binding'
import { isPathUnder, remapPathUnder } from './path-remap'
import { join } from './storage-paths'

export interface TreeLevel {
  entries: TreeEntry[]
  truncated: boolean
  error?: string
  /** The host's daemon has no tree/list. */
  unsupported?: boolean
}

export interface TreeMemory {
  /** The host, session and tmux generation the remembered levels came from; a tree bound to another one starts over. */
  binding: string
  /** Absolute path of the root, known after the first successful list. */
  rootAbs: string | null
  /** Relative paths of expanded folders; the root (`""`) is always open. */
  expanded: Set<string>
  /** When each expanded folder was expanded (a counter shared by all trees): the watch list takes the newest first. */
  openedAt: Map<string, number>
  /** Listed levels by relative path. */
  children: Map<string, TreeLevel>
  scrollTop: number
  selected: string | null
  /** The hidden-files setting the remembered levels were listed with; another tree may flip it while this one is unmounted. */
  listedHidden: boolean
  /** The newest listing request per level: an older one that comes back later is dropped. */
  loads: Map<string, number>
  /** A new-file / new-folder row being typed; kept here so it survives a tab switch. */
  /** The entry whose name is being edited in place. */
  renaming: { path: string; name: string; error?: string } | null
  draft: { parent: string; kind: 'file' | 'dir'; name: string; error?: string } | null
}

/** host + tmux session code + tmux generation: after a tmux restart the same code can name another session. */
export const treeBinding = (hostId: string, sessionCode: string, tmuxInstance: string): string => `${hostId}\0${sessionCode}\0${tmuxInstance}`

const parseBinding = (binding: string): SessionBinding => {
  const [hostId, sessionCode, tmuxInstance] = binding.split('\0')
  return { hostId, sessionCode, tmuxInstance }
}
/** Do two `treeBinding`s name the same session? An empty generation in `recorded` stands for any. */
export const sameTree = (recorded: string, now: string): boolean => bindingMatchesLegacy(parseBinding(recorded), parseBinding(now))

/** Does this memory belong to the tree's current session? A memory of another one (or none) must not be drawn. One made before the generation was known does. */
export function treeMemoryBelongs(mem: TreeMemory | undefined, hostId: string, sessionCode: string, tmuxInstance: string): boolean {
  return !!mem?.binding && sameTree(mem.binding, treeBinding(hostId, sessionCode, tmuxInstance))
}

const memories = new Map<string, TreeMemory>()
const listeners = new Set<() => void>()
let version = 0

export function getTreeMemory(treeId: string): TreeMemory | undefined {
  return memories.get(treeId)
}

/** Change a tree's memory (created on first use) and tell subscribers. */
export function updateTreeMemory(treeId: string, change: (m: TreeMemory) => void, notify = true): TreeMemory {
  let m = memories.get(treeId)
  if (!m) {
    m = { binding: '', rootAbs: null, expanded: new Set(), openedAt: new Map(), children: new Map(), scrollTop: 0, selected: null, listedHidden: false, loads: new Map(), draft: null, renaming: null }
    memories.set(treeId, m)
  }
  change(m)
  if (notify) emit()
  return m
}

export function forgetTreeMemory(treeId: string): void {
  if (memories.delete(treeId)) emit()
}

/** The tree's session is `binding` now: a memory of another one is dropped, and one made before the generation was known takes this one, or it would match every later one too. */
export function settleTreeMemory(treeId: string, binding: string): void {
  const m = memories.get(treeId)
  if (!m?.binding) return
  if (!sameTree(m.binding, binding)) forgetTreeMemory(treeId)
  else m.binding = binding
}

function emit() {
  version++
  listeners.forEach((l) => l())
}

/** For `useSyncExternalStore`: the snapshot is a counter bumped by every change. */
export function subscribeTreeMemory(l: () => void): () => void {
  listeners.add(l)
  return () => { listeners.delete(l) }
}
export const getTreeMemoryVersion = () => version

/** Tests only: module state outlives a test. */
export function clearAllTreeMemory(): void {
  memories.clear()
  emit()
}

/** After a rename on disk: what the tree remembers about `from` and everything under it moves to `to`. */
export function renamePathUnder(m: TreeMemory, from: string, to: string): void {
  const swap = (p: string) => (isPathUnder(p, from) ? remapPathUnder(p, from, to) : p)
  m.expanded = new Set([...m.expanded].map(swap))
  m.openedAt = new Map([...m.openedAt].map(([p, n]) => [swap(p), n]))
  m.children = new Map([...m.children].map(([p, lv]) => [swap(p), lv]))
  if (m.selected !== null) m.selected = swap(m.selected)
  // a listing on its way for the old path must not be written back after the rename
  for (const p of [...m.loads.keys()]) if (isPathUnder(p, from)) m.loads.delete(p)
}

let openSeq = 0
/** Expand a folder of the tree, remembering when (for the watch list's order). */
export function expandLevel(m: TreeMemory, path: string): void {
  m.expanded.add(path)
  m.openedAt.set(path, ++openSeq)
}

/** After a delete on disk: everything the tree remembers about `path` and under it is dropped. */
export function removePathUnder(m: TreeMemory, path: string): void {
  for (const p of [...m.expanded]) if (isPathUnder(p, path)) { m.expanded.delete(p); m.openedAt.delete(p) }
  for (const p of [...m.children.keys()]) if (isPathUnder(p, path)) m.children.delete(p)
  for (const p of [...m.loads.keys()]) if (isPathUnder(p, path)) m.loads.delete(p)
  if (m.selected !== null && isPathUnder(m.selected, path)) m.selected = null
  // a name box for something that is gone would come back if the path were made again
  if (m.draft && isPathUnder(m.draft.parent, path)) m.draft = null
  if (m.renaming && isPathUnder(m.renaming.path, path)) m.renaming = null
}

const hostOf = (m: TreeMemory) => m.binding.split('\0')[0]

/** Host id -> absolute paths of the folders its trees show open: each tree's root, then its expanded folders, newest first. */
export function watchedDirsByHost(): Map<string, string[]> {
  const roots = new Map<string, string[]>()
  const open = new Map<string, { abs: string; at: number }[]>()
  for (const m of memories.values()) {
    if (!m.rootAbs || !m.binding) continue
    const host = hostOf(m)
    roots.set(host, [...(roots.get(host) ?? []), m.rootAbs])
    const list = open.get(host) ?? []
    for (const p of [...m.expanded].reverse()) list.push({ abs: join(m.rootAbs, p), at: m.openedAt.get(p) ?? 0 })
    open.set(host, list)
  }
  // every tree's root first, then the expanded folders of all the host's trees, most recently expanded first
  return new Map([...roots].map(([h, r]) => [h, [...new Set([...r, ...(open.get(h) ?? []).sort((x, y) => y.at - x.at).map((o) => o.abs)])]]))
}

// A mounted pane registers how to list one of its levels again.
const reloaders = new Map<string, (path: string) => void>()
export function registerTreeReloader(treeId: string, reload: (path: string) => void): () => void {
  reloaders.set(treeId, reload)
  return () => { if (reloaders.get(treeId) === reload) reloaders.delete(treeId) }
}

/** The daemon says these folders changed on disk: every tree of that host lists its open levels at those paths again. */
export function notifyTreeDirsChanged(hostId: string, absPaths: string[]): void {
  const changed = new Set(absPaths)
  for (const [id, m] of memories) {
    if (!m.rootAbs || !m.binding || hostOf(m) !== hostId) continue
    const reload = reloaders.get(id)
    for (const p of ['', ...m.expanded]) {
      if (!changed.has(join(m.rootAbs, p))) continue
      // a tree that is not mounted forgets the level, and lists it again when it mounts
      if (reload) reload(p)
      else { m.children.delete(p); m.loads.delete(p) } // a listing on its way would write the old contents back
    }
  }
}
