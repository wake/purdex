/* eslint-disable react-refresh/only-export-components */
import { useState } from 'react'
import { getModules, registerModule } from '../module-registry'
import { registerNewTabProvider, registerNewTabProviderSource } from '../new-tab-registry'
import { registerSettingsSection } from '../settings-section-registry'
import {
  dispatchSettingsContributions,
  resetSettingsContributionsForHmr,
} from '../dispatch-settings-contributions'
import { findPane } from '../pane-tree'
import { getPlatformCapabilities } from '../platform'
import { SessionPaneContent } from '../../components/SessionPaneContent'
import { NewTabPage } from '../../components/NewTabPage'
import { DashboardPage } from '../../components/DashboardPage'
import { HistoryPage } from '../../components/HistoryPage'
import { SettingsPage } from '../../components/SettingsPage'
import { createHostSessionProviderSource } from '../session-new-tab-providers'
import { createHeadlessProviderSource } from '../headless-new-tab-providers'
import { BrowserPane } from '../../components/BrowserPane'
import { BrowserNewTabSection } from '../../components/BrowserNewTabSection'
import { MemoryMonitorPage } from '../../components/MemoryMonitorPage'
import { HostPage } from '../../components/HostPage'
import { WatchHostPane } from '../../components/watch/WatchHostPane'
import { WatchEventsPane } from '../../components/watch/WatchEventsPane'
import { JobsPane } from '../../components/watch/jobs/JobsPane'
import { WatchGuardianPane } from '../../components/watch/WatchGuardianPane'
import WorkerDeckPane from '../../components/execution/WorkerDeckPane'
import { resolveExecutionHostId } from '../nex/resolve-host'
import { setExecutionPaneMode, viewModeOf } from '../nex/view-mode'
import { AppearanceSection } from '../../components/settings/AppearanceSection'
import { TerminalSection } from '../../components/settings/TerminalSection'
import { ElectronSection } from '../../components/settings/ElectronSection'
import { DevEnvironmentSection } from '../../components/settings/DevEnvironmentSection'
import { ModulesSwitchboardSection } from '../../components/settings/ModulesSwitchboardSection'
import { ProfileSection } from '../../components/settings/profile/ProfileSection'
import { PersonasSectionHost } from '../../components/settings/personas/PersonasSectionHost'
import { WorkerSettingsSection } from '../../components/settings/WorkerSettingsSection'
import { WorkerSettingsPage } from '../../components/settings/WorkerSettingsPage'
import { WorkerLiveTab } from '../../components/settings/WorkerLiveTab'
import { WorkerExitedTab } from '../../components/settings/WorkerExitedTab'
import { WorkerGoneTab } from '../../components/settings/WorkerGoneTab'
import { WorkerTestTab } from '../../components/settings/WorkerTestTab'
import { registerWorkerSettingsTab } from '../worker-settings-tabs'
import { useTabStore } from '../../stores/useTabStore'
import type { ExecutionViewMode, PaneContent } from '../../types/tab'
import type { PaneRendererProps } from '../module-registry'
import {
  registerInterfaceSubsection,
  getInterfaceSubsections,
} from '../interface-subsection-registry'
import { InterfaceSection } from '../../components/settings/InterfaceSection'
import { NewTabSubsection } from '../../components/settings/new-tab/NewTabSubsection'
import { registerBuiltinTerminalLinks, __resetBuiltinTerminalLinks } from '../terminal-link'
import { fetchSessionCwd, fetchSessionHome } from '../host-api'
import { useWorkspaceStore } from '../../stores/useWorkspaceStore'
import { appLinkDeps } from '../link-open'
import { setHostBuiltinSections } from '../host-builtin-sections'
import { useModuleEnabledStore } from '../../stores/useModuleEnabledStore'
import { OverviewSection } from '../../components/hosts/OverviewSection'
import { SessionsSection } from '../../components/hosts/SessionsSection'
import { HooksSection } from '../../components/hosts/HooksSection'
import { AgentsSection } from '../../components/hosts/AgentsSection'
import { UploadSection } from '../../components/hosts/UploadSection'
import { LogsSection } from '../../components/hosts/LogsSection'
import { NexHostSection } from '../../components/hosts/nex/NexHostSection'
import { ProjectsSection } from '../../components/hosts/ProjectsSection'
import { CommandsSection } from '../../components/hosts/CommandsSection'
import { SnapshotsSection } from '../../components/hosts/SnapshotsSection'
import { PeersSection } from '../../components/hosts/PeersSection'
import { RelaySection } from '../../components/hosts/RelaySection'
import { CompactionSection } from '../../components/hosts/CompactionSection'
import { editorModuleDefinition, registerEditorNewTabProviders } from './editor-module'
import { registerBuiltinFsBackends } from './fs-backends'
import {
  tryOpenFileForTerminalLink,
  openFileAsBufferDirect,
  resolveOpenContextCwdFromSessions,
} from './file-open-bootstrap'
import { applyModuleFileOpeners } from './module-file-openers'
import { clearAllForHmr as clearFileOpenerRegistryForHmr } from '../file-opener-registry'
import { PlaceholderSettingsSection } from '../../components/settings/PlaceholderSettingsSection'
import { SETTINGS_ORDER } from '../settings-order'

function NewTabPaneWrapper({ pane }: PaneRendererProps) {
  // Reverse-lookup the owning tab from the pane id. Subscribing to `tabs` keeps
  // `currentTabId` correct if the layout changes under us, and lets the
  // "Bring in an open tab" section (rendered inside NewTabPage) target this pane.
  const tabs = useTabStore((s) => s.tabs)
  const currentTabId = Object.keys(tabs).find((id) =>
    findPane(tabs[id].layout, pane.id) !== undefined,
  )
  const handleSelect = (content: PaneContent) => {
    if (!currentTabId) return
    useTabStore.getState().setPaneContent(currentTabId, pane.id, content)
    useTabStore.getState().setActiveTab(currentTabId)
  }
  return (
    <NewTabPage onSelect={handleSelect} currentTabId={currentTabId} currentPaneId={pane.id} />
  )
}

function BrowserPaneWrapper({ pane, isActive, isFocusTarget }: PaneRendererProps) {
  const content = pane.content
  // A tab that is kept alive is only hidden, but its page is a native layer over the App, which hiding does not reach: unmounted, it is put away.
  if (content.kind !== 'browser' || !isActive) return null
  // Keyed on the host: the same pane on another host starts over instead of carrying the old one's page along.
  return <BrowserPane key={content.hostId} paneId={pane.id} url={content.url} hostId={content.hostId} isFocusTarget={isFocusTarget} />
}

function MemoryMonitorPaneWrapper() {
  return <MemoryMonitorPage />
}

function ExecutionPaneWrapper({ pane, isActive, isFocusTarget = false }: PaneRendererProps) {
  // PaneRendererProps carries no tab id; reverse-lookup the owning tab from
  // the pane id (same as NewTabPaneWrapper). The selector returns the id
  // itself, so layout churn elsewhere does not re-render this pane.
  const tabId = useTabStore((s) => Object.keys(s.tabs).find((id) => findPane(s.tabs[id].layout, pane.id) !== undefined))
  const content = pane.content
  if (content.kind !== 'execution') return null
  // Fallback only when there is no hint at all (legacy route / deeplink, or
  // an empty-string hint — `resolveExecutionHostId` treats '' the same as
  // absent); a stored host that no longer exists must surface as "Host
  // removed", never as another daemon (spec §4.3.2 step 5).
  const hostId = resolveExecutionHostId(content.host)
  // The view (room / chat / deck, R2 plan T1.1, U4-1b) lives on the pane content, so it is
  // persisted and travels with the tab (D1). `setExecutionPaneMode` (shared
  // with the status bar's mode buttons) reads the content the store holds
  // *now*, so a `from` rewrite that landed since is kept, and leaves a pane
  // that no longer shows this execution — this id on this host, the view's
  // own key (P6 review A2) — alone. The mode stays out of the `key`:
  // switching room ⇄ chat must not remount the view (no resubscribe, no
  // refetch). The deck (指揮台) is a different component on the same worker
  // (`useWorkerSession`): going to or from it remounts and subscribes again —
  // one worker view is mounted at a time, so there is never a second lease or
  // a second SSE.
  const executionId = content.executionId
  const onModeChange = (mode: ExecutionViewMode) => {
    if (!tabId) return
    setExecutionPaneMode(tabId, pane.id, { executionId, host: hostId }, mode)
  }
  // No owning tab (should not happen for a rendered pane) → nothing to swap
  // back into, so no take-back is offered.
  // The deck and the chat are the one component on the one worker (U4-5a): a switch between them re-draws, it does not resubscribe.
  const mode = viewModeOf(content)
  return (
    <WorkerDeckPane key={`deck:${hostId}:${executionId}`} hostId={hostId} executionId={executionId} isActive={isActive}
      isFocusTarget={isFocusTarget} tabId={tabId ?? ''} paneId={pane.id} from={tabId ? content.from : undefined}
      view={mode === 'chat' ? 'chat' : 'deck'} onModeChange={onModeChange} />
  )
}

function PerformanceMonitorSettingsSection() {
  return <MemoryMonitorPage />
}

function InterfaceSectionHost() {
  const subs = getInterfaceSubsections()
  const [active, setActive] = useState<string>(() => subs[0]?.id ?? '')
  if (subs.length === 0) {
    // Defensive: registry not populated yet (e.g. HMR ordering race).
    // Avoid blank-area silent failure; next render should succeed.
    return <div className="flex-1 p-6 text-sm text-text-muted">Loading...</div>
  }
  return <InterfaceSection activeSubsection={active} onSelectSubsection={setActive} />
}

export { dispatchSettingsContributions } from '../dispatch-settings-contributions'

/**
 * Clear every entry in the file-opener registry. Wired into HMR dispose so
 * editing this module (or any module that owns openers) doesn't leave stale
 * duplicates after re-import. Re-registration runs through
 * `applyModuleFileOpeners()` at the next bootstrap.
 */
export function resetFileOpenerRegistryForHmr(): void {
  clearFileOpenerRegistryForHmr()
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    // F2 + F4: the HMR dispose hook must clear BOTH the committed
    // contribution registry AND the legacy adapter's pending buffers, so
    // no stale reserved / active entries leak across HMR re-runs.
    // `resetSettingsContributionsForHmr()` is the canonical single entry
    // point that keeps the write-side registry APIs off this module's
    // import surface (lint-enforced by F4).
    resetSettingsContributionsForHmr()
    resetFileOpenerRegistryForHmr()
    // P3: terminal-link registry must also reset so the next HMR re-run
    // re-evaluates fileMatchersEnabled (which snapshots Editor module
    // enabled state). Without this, toggling Editor in dev mode would
    // leave stale matcher registration until full reload.
    __resetBuiltinTerminalLinks()
  })
}

export function registerBuiltinModules(): void {
  const caps = getPlatformCapabilities()

  // Modules with pane renderers
  registerModule({
    id: 'new-tab',
    name: 'New Tab',
    panes: [{ kind: 'new-tab', component: NewTabPaneWrapper }],
  })
  registerModule({
    id: 'session',
    name: 'Session',
    panes: [{ kind: 'tmux-session', component: SessionPaneContent }],
  })
  registerModule({
    id: 'dashboard',
    name: 'Dashboard',
    panes: [{ kind: 'dashboard', component: DashboardPage }],
  })
  registerModule({
    id: 'history',
    name: 'History',
    panes: [{ kind: 'history', component: HistoryPage }],
  })
  registerModule({
    id: 'settings',
    name: 'Settings',
    panes: [{ kind: 'settings', component: SettingsPage }],
  })
  registerModule({
    id: 'browser',
    name: 'Browser',
    disableable: true,
    descriptionKey: 'modules.browser.description',
    panes: [{ kind: 'browser', component: BrowserPaneWrapper }],
    // Spec §I1 — every disableable module must declare at least one
    // purdex-scope settings entry so the Settings sidebar mirrors the
    // Modules Switchboard. Browser has no global config to expose; the
    // shared placeholder renders a neutral "no global settings" message.
    settings: [
      {
        localId: 'browser',
        scope: 'purdex',
        order: SETTINGS_ORDER.MODULE_BROWSER,
        labelKey: 'settings.section.browser',
        component: PlaceholderSettingsSection,
      },
    ],
  })
  registerModule({
    id: 'memory-monitor',
    name: 'Performance Monitor',
    disableable: true,
    descriptionKey: 'modules.memory_monitor.description',
    panes: [{ kind: 'memory-monitor', component: MemoryMonitorPaneWrapper }],
    settings: [{
      localId: 'performance-monitor',
      scope: 'purdex',
      order: SETTINGS_ORDER.MODULE_PERFORMANCE_MONITOR,
      // Sidebar short label switched to settings.section.monitor (spec §4.5);
      // the inner page heading + pane label still use performance_monitor.title.
      labelKey: 'settings.section.monitor',
      component: PerformanceMonitorSettingsSection,
    }],
  })
  // The watcher area (守門員專區): four pane kinds, one module, never disableable. The guardian pane is the watcher's
  // launch panel (W5a3); the events pane is a stub until W5e, and the reconcile creates no tab for it yet.
  registerModule({
    id: 'watch-area',
    name: 'Watcher Area',
    panes: [
      { kind: 'watch-guardian', component: WatchGuardianPane },
      { kind: 'watch-events', component: WatchEventsPane },
      { kind: 'watch-jobs', component: JobsPane },
      { kind: 'watch-host', component: WatchHostPane },
    ],
  })
  registerModule({
    id: 'hosts',
    name: 'Hosts',
    panes: [{ kind: 'hosts', component: HostPage }],
  })
  registerModule({
    id: 'execution',
    name: 'Execution',
    panes: [{ kind: 'execution', component: ExecutionPaneWrapper }],
    // Worker pane theme spec §4.2: "Worker → Appearance" — one purdex-scope
    // global setting (T1), not per pane.
    settings: [{
      localId: 'worker',
      scope: 'purdex',
      order: SETTINGS_ORDER.MODULE_WORKER,
      labelKey: 'settings.section.worker',
      component: WorkerSettingsPage,
    }],
  })
  // Settings → Worker tabs, one per conversation state (spec §13.3); later tabs (Aigora) plug in the same way.
  registerWorkerSettingsTab({ id: 'appearance', labelKey: 'settings.worker.tabs.appearance', order: 0, hostScoped: false, component: WorkerSettingsSection })
  registerWorkerSettingsTab({ id: 'workers', labelKey: 'settings.worker.tabs.workers', order: 10, hostScoped: true, component: WorkerLiveTab })
  registerWorkerSettingsTab({ id: 'exited', labelKey: 'settings.worker.tabs.exited', order: 20, hostScoped: true, component: WorkerExitedTab })
  registerWorkerSettingsTab({ id: 'gone', labelKey: 'settings.worker.tabs.gone', order: 30, hostScoped: true, component: WorkerGoneTab })
  registerWorkerSettingsTab({ id: 'test', labelKey: 'settings.worker.tabs.test', order: 40, hostScoped: true, component: WorkerTestTab })

  // Editor module
  registerModule(editorModuleDefinition)

  // FS backends
  registerBuiltinFsBackends(caps)

  // Settings sections
  registerSettingsSection({ id: 'appearance', label: 'settings.section.appearance', order: SETTINGS_ORDER.APPEARANCE, component: AppearanceSection })
  registerSettingsSection({ id: 'terminal', label: 'settings.section.terminal', order: SETTINGS_ORDER.TERMINAL, component: TerminalSection })
  registerSettingsSection({
    id: 'interface',
    label: 'settings.section.interface',
    order: SETTINGS_ORDER.INTERFACE,
    component: InterfaceSectionHost,
  })
  registerSettingsSection({ id: 'profile', label: 'settings.section.profile', order: SETTINGS_ORDER.PROFILE, component: ProfileSection })
  registerSettingsSection({ id: 'personas', label: 'settings.section.personas', order: SETTINGS_ORDER.PERSONAS, component: PersonasSectionHost })
  // Modules Switchboard — replaces the long-dormant `globalConfig` UI with a
  // module enable/disable panel. Keeps the id `module-config` for URL
  // stability (`/settings/module-config`).
  registerSettingsSection({
    id: 'module-config',
    label: 'settings.section.modules',
    order: SETTINGS_ORDER.MODULE_CONFIG,
    component: ModulesSwitchboardSection,
  })

  // Interface subsections
  registerInterfaceSubsection({
    id: 'new-tab',
    label: 'settings.interface.new_tab',
    order: 0,
    component: NewTabSubsection,
  })

  // New-tab providers
  // One sessions block per host (`sessions:<hostId>`), derived live from the host store.
  registerNewTabProviderSource(createHostSessionProviderSource())
  // One Headless launcher block per host (`headless:<hostId>`), owned by the
  // execution module: `unregisterNewTabProvidersByModule('execution')` tears
  // it down (spec §4.2). Same-id re-registration replaces, so HMR is idempotent.
  registerNewTabProviderSource(createHeadlessProviderSource())

  registerEditorNewTabProviders()

  registerNewTabProvider({
    id: 'browser',
    label: 'browser.provider_label',
    icon: 'Globe',
    order: -10,
    component: BrowserNewTabSection,
  })

  // Always registered: the App is the only shell. ElectronSection reads
  // `window.electronAPI?.tray` and disables its row when the preload lacks it.
  registerSettingsSection({
    id: 'electron',
    label: 'settings.section.electron',
    order: SETTINGS_ORDER.ELECTRON,
    component: ElectronSection,
  })

  if (caps.devUpdateEnabled) {
    registerSettingsSection({
      id: 'dev-environment',
      label: 'settings.section.dev_environment',
      order: SETTINGS_ORDER.DEV_ENVIRONMENT,
      component: DevEnvironmentSection,
    })
  }

  registerBuiltinTerminalLinks({
    urlOpener: appLinkDeps,
    filePathOpener: {
      // P5: file-path opener now drives the openFile pipeline (stat → cache
      // → popup) rather than calling tab APIs directly. The pipeline's
      // tabOpener still does getDefaultOpener + openSingletonTab + insertTab.
      tryOpenFile: (file, source, ctx) => tryOpenFileForTerminalLink(file, source, ctx),
      openAsBuffer: (file, source, ctx) => openFileAsBufferDirect(file, source, ctx),
      getActiveWorkspaceId: () => useWorkspaceStore.getState().activeWorkspaceId,
      // The terminal-link opener resolves a relative path at click time and
      // does not persist the answer against a pane binding, so it takes the
      // cwd alone; the generation stamp is the cwd probe's business (§4.6.2).
      fetchPaneCwd: (hostId, sessionCode, signal) =>
        fetchSessionCwd(hostId, sessionCode, signal).then((r) => r.cwd),
      fetchPaneHome: (hostId, sessionCode, signal) => fetchSessionHome(hostId, sessionCode, signal),
      resolveOpenContextCwd: (hostId, sessionCode) =>
        resolveOpenContextCwdFromSessions(hostId, sessionCode),
    },
    // P3: file-path matchers register together with the Editor module's
    // file-opening capability. When Editor is disabled, no file opener
    // can act on a click, so detecting the path would only produce a
    // clickable-looking but silently no-op link. Reload-required,
    // snapshotted at bootstrap like P1 file openers.
    fileMatchersEnabled: useModuleEnabledStore.getState().isEnabled('editor'),
  })

  // Built-in host sub-page contributions (PR-4 + #586).
  // Atomically replace the full set of built-in host sources; any localId
  // not in this list would be dropped.  Re-materialized by every
  // dispatchSettingsContributions() call (idempotent).  Wrapper identity is
  // stable per localId across HMR reloads.
  setHostBuiltinSections([
    { localId: 'overview',  labelKey: 'hosts.overview',  order: 0, component: OverviewSection },
    { localId: 'sessions',  labelKey: 'hosts.sessions',  order: 1, component: SessionsSection },
    { localId: 'hooks',     labelKey: 'hosts.hooks',     order: 2, component: HooksSection },
    { localId: 'agents',    labelKey: 'hosts.agents',    order: 3, component: AgentsSection },
    { localId: 'uploads',   labelKey: 'hosts.uploads',   order: 4, component: UploadSection },
    { localId: 'logs',      labelKey: 'hosts.logs',      order: 5, component: LogsSection },
    { localId: 'nex',       labelKey: 'hosts.nex.label', order: 6, component: NexHostSection },
    { localId: 'projects',  labelKey: 'hosts.projects',  order: 7, component: ProjectsSection },
    { localId: 'commands',  labelKey: 'hosts.commands',  order: 8, component: CommandsSection },
    { localId: 'snapshots', labelKey: 'hosts.snapshots', order: 9, component: SnapshotsSection },
    { localId: 'peers',     labelKey: 'hosts.peers',     order: 10, component: PeersSection },
    { localId: 'relay',     labelKey: 'hosts.relay',     order: 11, component: RelaySection },
    { localId: 'compaction', labelKey: 'hosts.compaction', order: 12, component: CompactionSection },
  ])

  // Reconcile module-declared file openers with the file-opener registry.
  // Must run after every registerModule(...) call so getModules() returns the
  // fully populated set; iterating earlier would miss late-registered modules.
  // No-op until Task 1.3 promotes Editor's inline file openers into
  // editorModuleDefinition.fileOpeners — at which point this becomes the
  // authoritative wire-up and registerEditorFileOpeners() goes away.
  applyModuleFileOpeners()

  // Capture the module-enabled baseline for the Modules Switchboard. Runs
  // after all registerModule(...) calls so `getModules()` returns the fully
  // populated set with their `disableable` flags resolved. `captureBaseline`
  // is a first-call-wins no-op, so HMR re-runs of this function don't
  // overwrite the session baseline (spec I7).
  const baselineSnapshot: Record<string, boolean> = {}
  for (const m of getModules()) {
    if (m.disableable === true) {
      baselineSnapshot[m.id] = useModuleEnabledStore.getState().isEnabled(m.id)
    }
  }
  useModuleEnabledStore.getState().captureBaseline(baselineSnapshot)

  // Dispatch module-declared settings contributions into the contribution registry.
  // Must run AFTER all registerModule(...) calls so every module is visible.
  dispatchSettingsContributions()
}
