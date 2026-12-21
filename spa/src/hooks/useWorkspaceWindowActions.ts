import { useCallback } from 'react'
import { markTabsMoving } from '../lib/team/moving-tabs'
import { useTabStore } from '../stores/useTabStore'
import { useWorkspaceStore } from '../stores/useWorkspaceStore'
import { WATCH_WORKSPACE_ID } from '../lib/watch/ids'
import { collectLeaves } from '../lib/pane-tree'
import { dirtyKeysLostBy, discardUnreferenced } from '../lib/tab-lifecycle'
import { handOverEditorDrafts, takeBackEditorDrafts } from '../lib/editor-draft-sync'

/**
 * Workspace tear-off / merge handlers for Electron multi-window.
 * Returns no-op-safe handlers — callers don't need to check electronAPI.
 */
export function useWorkspaceWindowActions() {
  const workspaces = useWorkspaceStore((s) => s.workspaces)
  const tabs = useTabStore((s) => s.tabs)

  const prepareWorkspacePayload = useCallback((wsId: string) => {
    const ws = workspaces.find(w => w.id === wsId)
    // The watcher area stays in this window.
    if (!ws || wsId === WATCH_WORKSPACE_ID || ws.tabs.length === 0) return null
    const tabData = ws.tabs.map(id => tabs[id]).filter(Boolean)
    if (tabData.length === 0) return null
    return { ws, payload: JSON.stringify({ workspace: ws, tabData }) }
  }, [workspaces, tabs])

  const removeWorkspaceFromStore = useCallback((tabIds: string[], wsId: string) => {
    // Read fresh state via getState() to avoid stale closure after async IPC.
    // The IPC await in handleWsTearOff/handleWsMergeTo may take long enough for
    // store state to change; using closure values would cause lost updates.
    markTabsMoving(tabIds) // a move, not a close: the team lifecycle must not close the group or leave a ghost (#2140)
    const { tabs: currentTabs, tabOrder: currentTabOrder } = useTabStore.getState()
    const newTabs = { ...currentTabs }
    const newTabOrder = currentTabOrder.filter(id => !tabIds.includes(id))
    for (const id of tabIds) delete newTabs[id]
    useTabStore.setState({ tabs: newTabs, tabOrder: newTabOrder, activeTabId: null })
    // tearOff / merge reuse the same workspace.id on the receiving window —
    // preserve workspace-scoped settings so they follow the move.
    useWorkspaceStore.getState().removeWorkspace(wsId, { keepSettings: true })
    const wsState = useWorkspaceStore.getState()
    const newActiveWs = wsState.activeWorkspaceId
      ? wsState.workspaces.find(w => w.id === wsState.activeWorkspaceId)
      : null
    const syncedTabId = newActiveWs?.activeTabId ?? newActiveWs?.tabs[0] ?? newTabOrder[0] ?? null
    if (syncedTabId) useTabStore.getState().setActiveTab(syncedTabId)
  }, [])

  // Unsaved text goes first, as drafts, so a window that is already open finds them when the workspace arrives.
  // shortcut: text typed between the hand-over and the tabs leaving (one IndexedDB write plus an IPC round trip) is not carried; acceptable for now.
  const moveWorkspace = useCallback(async (wsId: string, send: (payload: string) => Promise<unknown>) => {
    const prepared = prepareWorkspacePayload(wsId)
    if (!prepared) return
    const paneIds = new Set(prepared.ws.tabs.flatMap((id) => {
      const tab = useTabStore.getState().tabs[id]
      return tab ? collectLeaves(tab.layout).map((p) => p.id) : []
    }))
    const leaving = dirtyKeysLostBy(paneIds)
    const handed = leaving.length > 0 ? handOverEditorDrafts(leaving) : undefined
    try {
      if (handed) await handed // not awaited when undefined: the timing stays as it was
      await send(prepared.payload)
      removeWorkspaceFromStore(prepared.ws.tabs, wsId)
      if (handed) discardUnreferenced(leaving)
    } catch {
      /* IPC failed — keep data intact */
      if (handed) takeBackEditorDrafts(leaving)
    }
  }, [prepareWorkspacePayload, removeWorkspaceFromStore])

  const handleWsTearOff = useCallback(async (wsId: string) => {
    if (!window.electronAPI) return
    await moveWorkspace(wsId, (payload) => window.electronAPI!.tearOffWorkspace(payload))
  }, [moveWorkspace])

  const handleWsMergeTo = useCallback(async (wsId: string, targetWindowId: string) => {
    if (!window.electronAPI) return
    await moveWorkspace(wsId, (payload) => window.electronAPI!.mergeWorkspace(payload, targetWindowId))
  }, [moveWorkspace])

  return { handleWsTearOff, handleWsMergeTo }
}
