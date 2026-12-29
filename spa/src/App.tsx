// spa/src/App.tsx — v2 重構：wouter Router + Tab/Pane model
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Router } from 'wouter'
import { prefetchWeight } from './features/workspace/lib/icon-path-cache'
import { ActivityBar } from './components/ActivityBar'
import { TabBar } from './components/TabBar'
import { TabContent } from './components/TabContent'
import { TabArea } from './components/TabArea'
import { StatusBar } from './components/StatusBar'
import { TitleBar } from './components/TitleBar'
import { useConfigStore } from './stores/useConfigStore'
import { useTabStore } from './stores/useTabStore'
import { useWorkspaceStore } from './stores/useWorkspaceStore'
import { visibleWorkspaces, WATCH_WORKSPACE_ID } from './features/workspace/store'
import { useSelectedGroupRange } from './lib/task-groups/range'
import { useGroupBarDrag } from './hooks/useGroupBarDrag'
import { leaveWatchArea } from './features/workspace/lib/open-watch-area'
import { useI18nStore } from './stores/useI18nStore'
import { useHostStore } from './stores/useHostStore'
import { useLayoutStore } from './stores/useLayoutStore'
import { useMultiHostEventWs } from './hooks/useMultiHostEventWs'
import { useRouteSync } from './hooks/useRouteSync'
import { useShortcuts } from './hooks/useShortcuts'
import { TeamDisplayProvider } from './components/team/TeamDisplayProvider'
import { TeamPanelArea } from './components/team/TeamPanelArea'
import { startTeamTabLifecycle } from './lib/team/team-tab-lifecycle'
import './lib/browser-shortcuts'
import './lib/quick-open/quick-open-shortcuts'
import { QuickOpenDialog } from './components/quick-open/QuickOpenDialog'
import { useNotificationDispatcher } from './hooks/useNotificationDispatcher'
import { useWorkerAgentProjection } from './hooks/useWorkerAgentProjection'
import { usePushPresence } from './hooks/usePushPresence'
import { useBadgeReporter } from './hooks/useBadgeReporter'
import { usePresenceHostsHandover } from './hooks/usePresenceHostsHandover'
import { useElectronIpc } from './hooks/useElectronIpc'
import { useDeeplinkResolver } from './hooks/useDeeplinkResolver'
import { useNewTabBootstrap } from './hooks/useNewTabBootstrap'
import { useTabWorkspaceActions } from './features/workspace/hooks'
import { useWorkspaceWindowActions } from './hooks/useWorkspaceWindowActions'
import {
  getVisibleTabIds,
  nextWorkspaceName,
  WorkspaceContextMenu,
  WorkspaceEmptyState,
} from './features/workspace'
import { TabContextMenu } from './components/TabContextMenu'
import { RenamePopover } from './components/RenamePopover'
import { HandoffDialogHost } from './components/HandoffDialogHost'
import { ApprovalDialogHost } from './components/ApprovalDialogHost'
import { ThemeInjector } from './components/ThemeInjector'
import { ErrorBoundary } from './components/ErrorBoundary'
import type { Tab } from './types/tab'
import { GlobalUndoToast } from './components/GlobalUndoToast'
import { LinkHoverCard } from './components/LinkHoverCard'

// Prefetch default icon weight so WorkspaceIcon renders instantly
prefetchWeight('bold').catch(() => {})

export default function App() {
  // Host store
  const hostOrder = useHostStore((s) => s.hostOrder)
  const firstHostId = hostOrder[0] ?? ''

  // Existing stores
  const fetchConfig = useConfigStore((s) => s.fetch)

  // Tab store
  const tabs = useTabStore((s) => s.tabs)
  const tabOrder = useTabStore((s) => s.tabOrder)
  const activeTabId = useTabStore((s) => s.activeTabId)

  // Layout store
  const tabPosition = useLayoutStore((s) => s.tabPosition)

  // Workspace store
  const workspaces = useWorkspaceStore((s) => s.workspaces)
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId)

  // --- Extracted hooks ---
  useMultiHostEventWs()
  useRouteSync()
  useShortcuts()
  useNotificationDispatcher()
  // Worker (execution) panes → useAgentStore, so their light / unread /
  // notifications ride the same pipeline as terminal agent tabs (spec §8.1).
  useWorkerAgentProjection()
  usePushPresence()
  // Tells Electron main what this window counts toward the Dock badge (app-badge spec §3.2); no-op outside Electron.
  useBadgeReporter()
  usePresenceHostsHandover()
  // Must precede useElectronIpc: the deeplink resolver has to subscribe before
  // `spa:ready` is sent, or a buffered cold-start deeplink flush is missed.
  useDeeplinkResolver()
  useElectronIpc()
  useNewTabBootstrap()
  // Keeps each team's tabs one run in team order and closes the group with its lead's tab (TI-1c); once per window.
  useEffect(() => startTeamTabLifecycle(), [])

  // Reconcile workspaceExpanded only when the id set actually changes
  // (workspace rename / tab reorder replace the `workspaces` ref but preserve ids).
  // The watcher area is a workspace the UI never lists: the bars, Home, the title and the new-workspace name see the rest.
  const listedWorkspaces = useMemo(() => visibleWorkspaces(workspaces), [workspaces])
  const t = useI18nStore((s) => s.t)
  const wsIdsKey = useMemo(() => workspaces.map((w) => w.id).join(','), [workspaces])
  useEffect(() => {
    useLayoutStore.getState().reconcileWorkspaceExpanded(wsIdsKey ? wsIdsKey.split(',') : [])
  }, [wsIdsKey])

  const { handleWsTearOff, handleWsMergeTo } = useWorkspaceWindowActions()

  // --- Derived state ---
  const activeTab = activeTabId ? tabs[activeTabId] : undefined
  const titleText = activeWorkspaceId === WATCH_WORKSPACE_ID
    ? t('watch.area.name')
    : activeWorkspaceId ? (workspaces.find(w => w.id === activeWorkspaceId)?.name ?? 'Purdex') : 'Purdex'

  // --- Bootstrap: fetch config (sessions fetched by multi-host WS onOpen) ---
  useEffect(() => {
    if (firstHostId) fetchConfig(firstHostId)
  }, [fetchConfig, firstHostId])

  // --- Derive visible tabs for display ---
  const selectedRange = useSelectedGroupRange() // the task-group view's range (null = the workspace rules); the watcher area keeps priority
  const groupRange = activeWorkspaceId === WATCH_WORKSPACE_ID ? null : selectedRange
  const groupDrag = useGroupBarDrag(groupRange)
  const visibleTabIds = getVisibleTabIds({
    tabs,
    tabOrder,
    activeTabId,
    workspaces,
    activeWorkspaceId,
    groupRange,
  })
  const displayTabs: Tab[] = visibleTabIds.map((id) => tabs[id]).filter(Boolean)

  // --- Tab/Workspace action handlers ---
  const {
    contextMenu,
    setContextMenu,
    contextMenuHasRightUnlocked,
    handleSelectWorkspace,
    handleSelectTab,
    handleCloseTab,
    handleAddTab,
    handleAddTabToWorkspace,
    handleReorderWorkspaceTabs,
    handleReorderTabs,
    handleContextMenu,
    handleMiddleClick,
    handleContextAction,
    renameTarget,
    renameError,
    handleRenameConfirm,
    handleRenamePane,
    handleEditRebuildField,
    handleRenameCancel,
    handleClearRenameError,
    openRenameForTab,
    openSingletonAndSelect,
  } = useTabWorkspaceActions(displayTabs)

  const openWsSettings = useCallback((wsId: string) => {
    openSingletonAndSelect({ kind: 'settings', scope: { workspaceId: wsId } }, wsId)
  }, [openSingletonAndSelect])

  // --- Workspace UI state ---
  const [wsContextMenu, setWsContextMenu] = useState<{ wsId: string; position: { x: number; y: number } } | null>(null)

  const handleWsContextMenu = useCallback((e: React.MouseEvent, wsId: string) => {
    setWsContextMenu({ wsId, position: { x: e.clientX, y: e.clientY } })
  }, [])

  const handleReorderWorkspaces = useCallback((ids: string[]) => {
    useWorkspaceStore.getState().reorderWorkspaces(ids)
  }, [])

  const handleCloseTabContextMenu = useCallback(() => {
    setContextMenu(null)
  }, [setContextMenu])

  const handleCloseWsContextMenu = useCallback(() => {
    setWsContextMenu(null)
  }, [])

  // Home = the first workspace: there is no "no workspace" view any more — every tab belongs to a workspace
  // (Profile Sync spec §4.3). On a device with a local profile the Home button never calls this: it opens the
  // profile switcher instead (`useProfileSwitcherTrigger`).
  const handleSelectHome = useCallback(() => {
    const first = visibleWorkspaces(useWorkspaceStore.getState().workspaces)[0]
    if (first) handleSelectWorkspace(first.id)
  }, [handleSelectWorkspace])

  const handleAddWorkspace = useCallback(() => {
    const names = listedWorkspaces.map(w => w.name)
    const ws = useWorkspaceStore.getState().addWorkspace(nextWorkspaceName(names))
    openWsSettings(ws.id)
  }, [listedWorkspaces, openWsSettings])

  const handleOpenHosts = useCallback(() => {
    openSingletonAndSelect({ kind: 'hosts' })
  }, [openSingletonAndSelect])

  const handleOpenSettings = useCallback(() => {
    openSingletonAndSelect({ kind: 'settings', scope: 'global' })
  }, [openSingletonAndSelect])

  const handleNavigateToHost = useCallback((hostId: string) => {
    openSingletonAndSelect({ kind: 'hosts' })
    useHostStore.getState().setActiveHost(hostId)
  }, [openSingletonAndSelect])

  const handleRenameTab = useCallback((tabId: string) => {
    const tab = tabs[tabId]
    if (tab) openRenameForTab(tab)
  }, [tabs, openRenameForTab])

  return (
    <ErrorBoundary>
    <Router>
      <TeamDisplayProvider>
      <ThemeInjector />
      <div className="h-screen flex flex-col bg-surface-primary text-text-primary">
        <TitleBar title={titleText} />
        <div className="flex-1 flex min-h-0">
          <ActivityBar
            workspaces={listedWorkspaces}
            activeWorkspaceId={activeWorkspaceId}
            onSelectWorkspace={handleSelectWorkspace}
            onSelectHome={handleSelectHome}
            onAddWorkspace={handleAddWorkspace}
            onReorderWorkspaces={handleReorderWorkspaces}
            onContextMenuWorkspace={handleWsContextMenu}
            onOpenHosts={handleOpenHosts}
            onOpenSettings={handleOpenSettings}
            // Phase 2
            tabsById={tabs}
            activeTabId={activeTabId}
            onSelectTab={handleSelectTab}
            onCloseTab={handleCloseTab}
            onMiddleClickTab={handleMiddleClick}
            onContextMenuTab={handleContextMenu}
            onRenameTab={handleRenameTab}
            onReorderWorkspaceTabs={handleReorderWorkspaceTabs}
            onAddTabToWorkspace={handleAddTabToWorkspace}
          />
          <div className="flex-1 flex flex-col min-w-0">
            <TabArea
              // The watcher area is not in the sidebar, so its tabs always get the top row, whatever `tabPosition` says.
              bar={(tabPosition !== 'left' || activeWorkspaceId === WATCH_WORKSPACE_ID) && (
                <TabBar
                  fixed={activeWorkspaceId === WATCH_WORKSPACE_ID}
                  flat={groupRange !== null}
                  groupDrag={groupDrag}
                  onLeave={activeWorkspaceId === WATCH_WORKSPACE_ID ? leaveWatchArea : undefined}
                  tabs={displayTabs}
                  activeTabId={activeTabId}
                  onSelectTab={handleSelectTab}
                  onCloseTab={handleCloseTab}
                  onAddTab={handleAddTab}
                  onReorderTabs={handleReorderTabs}
                  onMiddleClick={handleMiddleClick}
                  onContextMenu={handleContextMenu}
                  onRenameTab={handleRenameTab}
                />
              )}
            >
              {visibleTabIds.length === 0 && (activeWorkspaceId !== null || groupRange !== null) ? (
                <WorkspaceEmptyState />
              ) : (
                <TabContent
                  activeTab={activeTab ?? null}
                  allTabs={tabOrder.map((id) => tabs[id]).filter(Boolean)}
                />
              )}
              <TeamPanelArea />
            </TabArea>
            <StatusBar
              activeTab={activeTab ?? null}
              onNavigateToHost={handleNavigateToHost}
              onStartRename={openRenameForTab}
            />
          </div>
        {contextMenu && (
          <TabContextMenu
            tab={contextMenu.tab}
            position={contextMenu.position}
            onClose={handleCloseTabContextMenu}
            onAction={handleContextAction}
            hasOtherUnlocked={displayTabs.some((t) => t.id !== contextMenu.tab.id && !t.locked)}
            hasRightUnlocked={contextMenuHasRightUnlocked}
            targetTabs={displayTabs.filter((t) =>
              t.id !== contextMenu.tab.id && t.layout.type === 'split' && !t.locked
            )}
          />
        )}
        {renameTarget && (
          <RenamePopover
            anchorRect={renameTarget.anchorRect}
            currentName={renameTarget.currentName}
            onConfirm={handleRenameConfirm}
            onCancel={handleRenameCancel}
            error={renameError}
            onClearError={handleClearRenameError}
            tab={tabs[renameTarget.tabId]}
            onRenamePane={handleRenamePane}
            onEditRebuildField={handleEditRebuildField}
          />
        )}
        {wsContextMenu && workspaces.some((w) => w.id === wsContextMenu.wsId) && (
          <WorkspaceContextMenu
            position={wsContextMenu.position}
            onSettings={() => openWsSettings(wsContextMenu.wsId)}
            onTearOff={window.electronAPI ? () => handleWsTearOff(wsContextMenu.wsId) : undefined}
            onMergeTo={window.electronAPI ? (targetWindowId) => handleWsMergeTo(wsContextMenu.wsId, targetWindowId) : undefined}
            onClose={handleCloseWsContextMenu}
          />
        )}
        {/* The one "Hand to nex" dialog: the pane context menu and the status bar open it through its store. */}
        <HandoffDialogHost />
        {/* The one approval dialog (lead-team spec §6.3): fed by the approval.request WS branch and the daemon's snapshot. */}
        <ApprovalDialogHost />
        <QuickOpenDialog />
        </div>
      </div>
      <GlobalUndoToast />
      <LinkHoverCard />
      </TeamDisplayProvider>
    </Router>
    </ErrorBoundary>
  )
}
