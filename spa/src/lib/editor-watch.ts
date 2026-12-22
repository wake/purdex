// Editor file watching (spec 6.2): tell each daemon which files the open editor panes show, and reconcile when one changes on disk.
import { collectLeaves } from './pane-tree'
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
