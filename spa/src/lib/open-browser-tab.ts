import { useTabStore } from '../stores/useTabStore'
import { useWorkspaceStore } from '../stores/useWorkspaceStore'
import { createTab } from '../types/tab'
import { findInsertTarget } from './tab-insert/find-insert-target'
import { findPane } from './pane-tree'

/**
 * Open a new browser tab with the given URL.
 * Inserts after the nearest browser tab to the right of the active tab.
 * Falls back to inserting after the active tab if no browser tab is found.
 */
export function openBrowserTab(url: string, hostId?: string): void {
  const tab = createTab(hostId === undefined ? { kind: 'browser', url } : { kind: 'browser', url, hostId })
  const tabState = useTabStore.getState()
  const wsState = useWorkspaceStore.getState()
  const activeTabId = tabState.activeTabId

  const wsId = wsState.activeWorkspaceId
  const ws = wsId ? wsState.workspaces.find((w) => w.id === wsId) : null
  const visibleOrder = ws ? ws.tabs.filter((id) => !!tabState.tabs[id]) : tabState.tabOrder

  const afterTabId = activeTabId
    ? findInsertTarget(visibleOrder, activeTabId, tabState.tabs, (c) => c.kind === 'browser')
    : undefined

  useTabStore.getState().addTab(tab, afterTabId)
  useTabStore.getState().setActiveTab(tab.id)

  if (wsId) {
    wsState.insertTab(tab.id, wsId, afterTabId)
  }
}

/**
 * Leaves a browser pane the way a New Tab pick enters one: only the pane's content is replaced, so the tab and
 * any split around it stay. With `from`, only while the pane still shows the browser at that url.
 */
export function backToNewTab(paneId: string, from?: string): void {
  const { tabs, setPaneContent } = useTabStore.getState()
  for (const [tabId, tab] of Object.entries(tabs)) {
    const content = findPane(tab.layout, paneId)?.content
    if (!content) continue
    if (from === undefined || (content.kind === 'browser' && content.url === from)) {
      setPaneContent(tabId, paneId, { kind: 'new-tab' })
    }
    return
  }
}
