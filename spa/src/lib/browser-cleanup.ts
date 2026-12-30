import { useTabStore } from '../stores/useTabStore'
import { collectLeaves } from './pane-tree'
import { closeFind, findKey } from './conversations/find-memory'
import type { Tab } from '../types/tab'

const browserPaneIds = (tabs: Record<string, Tab>): Set<string> =>
  new Set(Object.values(tabs).flatMap((tab) => collectLeaves(tab.layout))
    .filter((pane) => pane.content.kind === 'browser').map((pane) => pane.id))

let uninstallCleanup: (() => void) | null = null

/**
 * Destroy the native view of every browser pane that left the tab world, or stopped being a browser. A subscription,
 * not a call in each close path: panes go through closeTab, closePane, detach, layouts, content swaps and rehydrate.
 * Main ignores the request for a view another window owns.
 */
export function installBrowserViewCleanup(): () => void {
  uninstallCleanup?.()
  const unsubscribe = useTabStore.subscribe((next, prev) => {
    // A profile switch swaps the whole world: switching back should find the page where it was left.
    if (next.tabs === prev.tabs || next.worldId !== prev.worldId) return
    const kept = browserPaneIds(next.tabs)
    for (const paneId of browserPaneIds(prev.tabs)) {
      if (kept.has(paneId)) continue
      window.electronAPI?.destroyBrowserView?.(paneId)
      // Only the page's search: the pane may live on with other content, whose searches are not ours.
      closeFind(findKey(paneId, 'browser'))
    }
  })
  const uninstall = () => {
    unsubscribe()
    if (uninstallCleanup === uninstall) uninstallCleanup = null
  }
  uninstallCleanup = uninstall
  return uninstall
}

installBrowserViewCleanup()

// HMR: a hot reload of this module must not leave the old subscription running.
if (import.meta.hot) {
  import.meta.hot.dispose(() => uninstallCleanup?.())
}
