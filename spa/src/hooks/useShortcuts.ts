import { useEffect } from 'react'
import { useTabStore } from '../stores/useTabStore'
import { useWorkspaceStore } from '../stores/useWorkspaceStore'
import { getReturnWorkspaceId, visibleWorkspaces, WATCH_WORKSPACE_ID } from '../features/workspace/store'
import { leaveWatchArea } from '../features/workspace/lib/open-watch-area'
import { useHistoryStore } from '../stores/useHistoryStore'
import { createTab } from '../types/tab'
import { getVisibleTabIds as getVisibleTabIdsShared } from '../features/workspace'
import { activateTab } from '../lib/open-session-tab'
import { visibleTabIds } from '../lib/team/team-actions'
import { currentTeamState } from '../lib/team/team-state'
import { useTeamUiStore } from '../stores/useTeamUiStore'
import { closeTab } from '../lib/tab-lifecycle'
import { selectedGroupRange } from '../lib/task-groups/range'
import { getTabShortcutHandler } from '../lib/tab-shortcut-registry'
import { collectLeaves, findPane, getPrimaryPane } from '../lib/pane-tree'
import { focusTargetOf } from '../lib/pane-focus'
import { usePaneFocusStore } from '../stores/usePaneFocusStore'
import { useHostStore } from '../stores/useHostStore'
import { hostRefOf, landOnHostsPageIfHidden } from '../lib/shown-hosts'
import { hasLocalSlaves, useProfileSwitcherStore } from '../stores/useProfileSwitcherStore'

export function useShortcuts(): void {
  useEffect(() => {
    if (!window.electronAPI?.onShortcut) return

    const cleanup = window.electronAPI.onShortcut(({ action }) => {
      const tabState = useTabStore.getState()

      // In the task-group view the range is the selected group's tabs (spec §6.2); the watcher area keeps priority and uses the workspace rules
      const groupRange = useWorkspaceStore.getState().activeWorkspaceId === WATCH_WORKSPACE_ID ? null : selectedGroupRange()
      const inBar = getVisibleTabIdsShared({
        tabs: tabState.tabs,
        tabOrder: tabState.tabOrder,
        activeTabId: tabState.activeTabId,
        workspaces: useWorkspaceStore.getState().workspaces,
        activeWorkspaceId: useWorkspaceStore.getState().activeWorkspaceId,
        groupRange,
      })
      // The tabs stepping and ⌘1–8 / ⌘9 act on: the bar's, minus the member tabs of collapsed teams (spec R8). `inBar` is
      // what close-tab and its guard look at (a hidden member is still a tab of this workspace).
      const { index } = currentTeamState()
      // A group's bar lists every tab (no member collapse there, spec §6.2)
      const visibleIds = groupRange !== null ? inBar : visibleTabIds(inBar, useTeamUiStore.getState().collapsed, (id) => index.byTabId.get(id))

      if (action.startsWith('switch-tab-')) {
        if (action === 'switch-tab-last') {
          const lastId = visibleIds[visibleIds.length - 1]
          if (lastId) activateTab(lastId)
        } else {
          const index = parseInt(action.replace('switch-tab-', ''), 10) - 1
          const targetId = visibleIds[index]
          if (targetId) activateTab(targetId)
        }
        return
      }

      if (action === 'prev-tab' || action === 'next-tab') {
        if (visibleIds.length === 0) return
        const currentIdx = tabState.activeTabId
          ? visibleIds.indexOf(tabState.activeTabId)
          : -1
        if (currentIdx === -1) {
          activateTab(visibleIds[0])
          return
        }
        const delta = action === 'next-tab' ? 1 : -1
        const nextIdx = (currentIdx + delta + visibleIds.length) % visibleIds.length
        activateTab(visibleIds[nextIdx])
        return
      }

      if (action === 'close-tab') {
        // In the watcher area ⌘W is its back button (journal v5 §3.7): it leaves the area; the area's tabs never close.
        if (useWorkspaceStore.getState().activeWorkspaceId === WATCH_WORKSPACE_ID) {
          leaveWatchArea()
          return
        }
        const { activeTabId } = tabState
        if (!activeTabId || !tabState.tabs[activeTabId]) return
        // In the bar — or in NO bar: a tab nobody has adopted yet (adopt-standalone.ts waits 500 ms) has no
        // close button anywhere, so this shortcut is the only way out. A stale pointer at a tab of ANOTHER
        // workspace is still left alone. `closeTab` refuses a locked tab.
        const ownedElsewhere = !inBar.includes(activeTabId)
          && useWorkspaceStore.getState().findWorkspaceByTab(activeTabId) !== null
        if (ownedElsewhere) return
        closeTab(activeTabId)
        return
      }

      if (action === 'new-tab') {
        const tab = createTab({ kind: 'new-tab' })
        tabState.addTab(tab)
        tabState.setActiveTab(tab.id)
        useWorkspaceStore.getState().insertTab(tab.id)
        return
      }

      if (action === 'open-settings') {
        const tabId = tabState.openSingletonTab({ kind: 'settings', scope: 'global' })
        useWorkspaceStore.getState().insertTab(tabId)
        return
      }

      if (action === 'open-hosts') {
        const tabId = tabState.openSingletonTab({ kind: 'hosts' })
        useWorkspaceStore.getState().insertTab(tabId)
        return
      }

      if (action === 'open-history') {
        const tabId = tabState.openSingletonTab({ kind: 'history' })
        useWorkspaceStore.getState().insertTab(tabId)
        return
      }

      if (action === 'reopen-closed-tab') {
        // Host ownership H2d-3: reopening opens the closed tab's hosts. Peek at the record `reopenLast` would take
        // (the latest not yet reopened) WITHOUT consuming it: a host-bearing pane on a host hidden in this workbench →
        // the Hosts page on that host, nothing reopened or focused, and the record stays for when the host is shown.
        const { closedTabs } = useHistoryStore.getState()
        const next = closedTabs.findLast((r) => r.reopenedAt === undefined)
        if (next) {
          const { hostOrder } = useHostStore.getState()
          for (const pane of collectLeaves(next.tab.layout)) {
            const ref = hostRefOf(pane.content, hostOrder)
            if (ref !== null && landOnHostsPageIfHidden(ref)) return
          }
        }
        const tab = useHistoryStore.getState().reopenLast()
        if (tab) {
          tabState.addTab(tab)
          tabState.setActiveTab(tab.id)
          useWorkspaceStore.getState().insertTab(tab.id)
        }
        return
      }

      // Home is the profile switcher on a device that has a local profile (a slave): the shortcut opens the
      // Home button's menu, which takes focus. Otherwise Home = the first workspace, as ever — there is no
      // "no workspace" view: every tab belongs to a workspace (Profile Sync spec §4.3).
      if (action === 'switch-workspace-home') {
        if (hasLocalSlaves()) {
          useProfileSwitcherStore.getState().setOpen(true)
          return
        }
        const first = visibleWorkspaces(useWorkspaceStore.getState().workspaces)[0]
        if (!first) return
        useWorkspaceStore.getState().setActiveWorkspace(first.id)
        const nextTab = first.activeTabId && tabState.tabs[first.activeTabId] ? first.activeTabId : first.tabs[0]
        if (nextTab) activateTab(nextTab)
        else tabState.setActiveTab(null)
        return
      }

      if (action.startsWith('switch-workspace-')) {
        // The watcher area is not in the list the user counts: ⌘N indexes the sidebar's workspaces.
        const workspaces = visibleWorkspaces(useWorkspaceStore.getState().workspaces)
        if (workspaces.length === 0) return
        const index = parseInt(action.replace('switch-workspace-', ''), 10) - 1
        const targetWs = workspaces[index]
        if (!targetWs) return
        useWorkspaceStore.getState().setActiveWorkspace(targetWs.id)
        const activeTab = targetWs.activeTabId ?? targetWs.tabs[0]
        if (activeTab) activateTab(activeTab)
        return
      }

      if (action === 'prev-workspace' || action === 'next-workspace') {
        const wsStore = useWorkspaceStore.getState()
        const workspaces = visibleWorkspaces(wsStore.workspaces)
        if (workspaces.length === 0) return
        // Block navigation when in Home mode
        if (wsStore.activeWorkspaceId === null) return
        // From inside the watcher area, prev / next step from the workspace the user came from.
        const from = wsStore.activeWorkspaceId === WATCH_WORKSPACE_ID ? getReturnWorkspaceId() : wsStore.activeWorkspaceId
        const currentIdx = workspaces.findIndex((w) => w.id === from)
        const delta = action === 'next-workspace' ? 1 : -1
        const nextIdx = (currentIdx + delta + workspaces.length) % workspaces.length
        const targetWs = workspaces[nextIdx]
        useWorkspaceStore.getState().setActiveWorkspace(targetWs.id)
        const activeTab = targetWs.activeTabId ?? targetWs.tabs[0]
        if (activeTab) activateTab(activeTab)
        return
      }

      // Tab-level shortcut dispatch via registry
      const { activeTabId, tabs } = tabState
      if (activeTabId) {
        const tab = tabs[activeTabId]
        if (tab) {
          // The pane the user last focused, so a split tab's shortcut goes to that pane's kind.
          const focusId = focusTargetOf(tab, usePaneFocusStore.getState().recent[tab.id])
          const pane = findPane(tab.layout, focusId) ?? getPrimaryPane(tab.layout)
          const handler = getTabShortcutHandler(pane.content.kind, action)
          if (handler) {
            handler(tab, pane)
            return
          }
        }
      }

      if (import.meta.env.DEV) {
        console.warn(`[useShortcuts] unknown action: ${action}`)
      }
    })

    return cleanup
  }, [])
}
