import { useCallback } from 'react'
import { clearTabMoving, markTabsMoving } from '../lib/team/moving-tabs'
import { useTabStore } from '../stores/useTabStore'
import { useWorkspaceStore } from '../stores/useWorkspaceStore'
import { WATCH_WORKSPACE_ID } from '../lib/watch/ids'
import { collectLeaves } from '../lib/pane-tree'
import { backInPlace, dirtyKeysLostBy, discardUnreferenced } from '../lib/tab-lifecycle'
import { handOverEditorDrafts, takeBackEditorDrafts } from '../lib/editor-draft-sync'

// Workspaces being sent right now, shared by every hook instance (#4091).
const moving = new Set<string>()
/** Test only. */
export function resetMovingWorkspaces() { moving.clear() }

/**
 * Workspace tear-off / merge handlers for Electron multi-window.
 * Returns no-op-safe handlers — callers don't need to check electronAPI.
 */
export function useWorkspaceWindowActions() {
  const prepareWorkspacePayload = useCallback((wsId: string) => {
    // Fresh state, not the render-time closure: a second call before the next render must not see a stale workspace.
    const ws = useWorkspaceStore.getState().workspaces.find(w => w.id === wsId)
    // The watcher area stays in this window.
    if (!ws || wsId === WATCH_WORKSPACE_ID || ws.tabs.length === 0) return null
    const tabs = useTabStore.getState().tabs
    const tabData = ws.tabs.map(id => tabs[id]).filter(Boolean)
    if (tabData.length === 0) return null
    return { ws, tabData, payload: JSON.stringify({ workspace: ws, tabData }) }
  }, [])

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

  const moveWorkspace = useCallback(async (wsId: string, send: (payload: string) => Promise<unknown>) => {
    if (moving.has(wsId)) return
    moving.add(wsId)
    try {
      const prepared = prepareWorkspacePayload(wsId)
      if (!prepared) return
      const leaving = dirtyKeysLostBy(new Set(prepared.tabData.flatMap((tab) => collectLeaves(tab.layout).map((p) => p.id))))
      const handed = leaving.length > 0 ? handOverEditorDrafts(leaving) : undefined
      if (!handed) {
        try {
          await send(prepared.payload)
          removeWorkspaceFromStore(prepared.ws.tabs, wsId)
        } catch { /* IPC failed — keep data intact */ }
        return
      }
      // With unsaved text the workspace leaves this window first: nothing more can be typed into what was handed over, and the drafts are there before a window already open takes the workspace in.
      const order = { tabs: useTabStore.getState().tabOrder, workspaces: useWorkspaceStore.getState().workspaces.map((w) => w.id) }
      removeWorkspaceFromStore(prepared.ws.tabs, wsId)
      try {
        await handed
        await send(prepared.payload)
        discardUnreferenced(leaving) // only now: until the other window has it, the text is still here
      } catch {
        takeBackEditorDrafts(leaving)
        // Back as a window receiving it would take it in, then to where it stood, and shown again.
        for (const tab of prepared.tabData) useTabStore.getState().addTab(tab)
        useTabStore.getState().reorderTabs(backInPlace(order.tabs, useTabStore.getState().tabOrder, prepared.ws.tabs))
        useWorkspaceStore.getState().importWorkspace(prepared.ws)
        useWorkspaceStore.getState().reorderWorkspaces(backInPlace(order.workspaces, useWorkspaceStore.getState().workspaces.map((w) => w.id), [wsId]))
        useWorkspaceStore.getState().setActiveWorkspace(wsId)
        const shown = prepared.ws.activeTabId ?? prepared.ws.tabs[0]
        if (shown) useTabStore.getState().setActiveTab(shown)
        prepared.ws.tabs.forEach(clearTabMoving) // it did not move after all
      }
    } finally {
      moving.delete(wsId)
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
