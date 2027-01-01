import { contextBridge, ipcRenderer } from 'electron'
import type { LinkPreview } from './link-preview-meta'
import type { PickedElement } from './browser-pick-result'

const BADGE_DOC_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`

// A mini window that moved its page here closes on the answer (#4490), so it is yes only once the SPA's callback has returned:
// that opens the tab before it returns, and what it throws arrives here. Nobody listening yet is a no. The id stays out of the page.
type OpenInTab = (url: string, hostId?: string) => void
const openInTab = new Set<OpenInTab>()
ipcRenderer.on('browser-view:open-in-tab', (_event, url: string, hostId?: string, moveId?: string) => {
  let opened = false
  try {
    openInTab.forEach((callback) => callback(url, hostId))
    opened = openInTab.size > 0
  } finally {
    if (moveId) ipcRenderer.send('browser-view:moved-to-tab', moveId, opened)
  }
})

contextBridge.exposeInMainWorld('electronAPI', {
  // Window Management
  tearOffTab: (tabJson: string) => ipcRenderer.invoke('window:tear-off', tabJson),
  mergeTab: (tabJson: string, targetWindowId: string) =>
    ipcRenderer.invoke('window:merge', tabJson, targetWindowId),
  getWindows: () => ipcRenderer.invoke('window:get-all'),
  onTabReceived: (callback: (tabJson: string, replace: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, tabJson: string, replace?: boolean) =>
      callback(tabJson, replace ?? false)
    ipcRenderer.on('tab:received', handler)
    return () => ipcRenderer.removeListener('tab:received', handler)
  },

  // Workspace Management
  tearOffWorkspace: (payload: string) => ipcRenderer.invoke('window:tear-off-workspace', payload),
  mergeWorkspace: (payload: string, targetWindowId: string) =>
    ipcRenderer.invoke('window:merge-workspace', payload, targetWindowId),
  onWorkspaceReceived: (callback: (payload: string, replace: boolean) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: string, replace?: boolean) =>
      callback(payload, replace ?? false)
    ipcRenderer.on('workspace:received', handler)
    return () => ipcRenderer.removeListener('workspace:received', handler)
  },

  // Browser View — existing
  openBrowserView: (url: string, paneId: string, from?: string) =>
    ipcRenderer.invoke('browser-view:open', url, paneId, from),
  // A pane bound to a host: its localhost is that host's.
  openHostBrowserView: (url: string, paneId: string, from: string | undefined, hostId: string) =>
    ipcRenderer.invoke('browser-view:open', url, paneId, from, hostId),
  closeBrowserView: (paneId: string) =>
    ipcRenderer.invoke('browser-view:close', paneId),
  navigateBrowserView: (paneId: string, url: string, from?: string) =>
    ipcRenderer.invoke('browser-view:navigate', paneId, url, from),
  resizeBrowserView: (paneId: string, bounds: { x: number; y: number; width: number; height: number }) =>
    ipcRenderer.invoke('browser-view:resize', paneId, JSON.stringify(bounds)),

  // Browser View — navigation
  browserViewGoBack: (paneId: string) =>
    ipcRenderer.invoke('browser-view:go-back', paneId),
  browserViewGoForward: (paneId: string) =>
    ipcRenderer.invoke('browser-view:go-forward', paneId),
  browserViewReload: (paneId: string) =>
    ipcRenderer.invoke('browser-view:reload', paneId),
  browserViewStop: (paneId: string) =>
    ipcRenderer.invoke('browser-view:stop', paneId),
  browserViewPrint: (paneId: string) =>
    ipcRenderer.invoke('browser-view:print', paneId),

  // Browser View — lifecycle
  destroyBrowserView: (paneId: string) =>
    ipcRenderer.invoke('browser-view:destroy', paneId),

  // Browser View — mini window
  browserViewOpenMiniWindow: (url: string) =>
    ipcRenderer.invoke('browser-view:open-mini-window', url),
  // Open a URL in the OS default browser (main-process shell.openExternal).
  openExternalUrl: (url: string) =>
    ipcRenderer.invoke('shell:open-external', url),
  browserViewMoveToTab: (paneId: string) =>
    ipcRenderer.invoke('browser-view:move-to-tab', paneId),
  browserViewMenu: (
    paneId: string,
    at: { x: number; y: number },
    labels: { openExternal?: string; copyUrl?: string; popOut?: string; moveToTab?: string; devTools?: string },
  ) => ipcRenderer.invoke('browser-view:menu', paneId, at, labels),

  // Browser View — keyboard: to the pane's page (true) or back to the App page (false).
  browserViewFocus: (paneId: string, page: boolean) =>
    ipcRenderer.invoke('browser-view:focus', paneId, page),
  onBrowserViewFocused: (callback: (paneId: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, paneId: string) => callback(paneId)
    ipcRenderer.on('browser-view:focused', handler)
    return () => ipcRenderer.removeListener('browser-view:focused', handler)
  },

  // Browser View — find in page. `find-requested`: Cmd-F was pressed inside the page.
  browserViewFind: (paneId: string, text: string, forward: boolean) =>
    ipcRenderer.invoke('browser-view:find', paneId, text, forward),
  browserViewFindClose: (paneId: string) =>
    ipcRenderer.invoke('browser-view:find-close', paneId),
  onBrowserViewFindRequested: (callback: (paneId: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, paneId: string) => callback(paneId)
    ipcRenderer.on('browser-view:find-requested', handler)
    return () => ipcRenderer.removeListener('browser-view:find-requested', handler)
  },

  // Browser View — pick an element of the page. A result comes only for a pick started here.
  browserViewPick: (paneId: string, on: boolean) =>
    ipcRenderer.invoke('browser-view:pick', paneId, on),
  onBrowserViewPicked: (callback: (paneId: string, picked: { page: string; hostId?: string; element: PickedElement }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, paneId: string, picked: { page: string; hostId?: string; element: PickedElement }) =>
      callback(paneId, picked)
    ipcRenderer.on('browser-view:picked', handler)
    return () => ipcRenderer.removeListener('browser-view:picked', handler)
  },
  /** The chosen id; null when the menu was closed or "copy" was chosen (main copies the text itself). */
  browserViewPickTarget: (paneId: string, targets: { id: string; label: string }[], copy: { label: string; text: string }): Promise<string | null> =>
    ipcRenderer.invoke('browser-view:pick-target', paneId, targets, copy),

  // Browser View — downloads. `id`: a row of the state's `downloads`.
  browserViewDownloadShow: (paneId: string, id: number) =>
    ipcRenderer.invoke('browser-view:download-show', paneId, id),
  browserViewDownloadDismiss: (paneId: string, id: number) =>
    ipcRenderer.invoke('browser-view:download-dismiss', paneId, id),

  // Browser View — request state (SPA catches up after late mount)
  requestBrowserViewState: (paneId: string) =>
    ipcRenderer.invoke('browser-view:request-state', paneId),

  // Browser View — state subscription (Electron → SPA)
  onBrowserViewStateUpdate: (callback: (paneId: string, state: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, paneId: string, state: unknown) =>
      callback(paneId, state)
    ipcRenderer.on('browser-view:state-update', handler)
    return () => ipcRenderer.removeListener('browser-view:state-update', handler)
  },

  // Browser View — open in tab (from mini browser or WebContentsView link click)
  onBrowserViewOpenInTab: (callback: OpenInTab) => {
    openInTab.add(callback)
    return () => openInTab.delete(callback)
  },

  // SPA ready signal
  signalReady: () => ipcRenderer.send('spa:ready'),

  // SPA reload (re-detect dev server via main process)
  reloadSPA: () => ipcRenderer.invoke('spa:reload'),

  // Keyboard Shortcuts
  onShortcut: (callback: (payload: { action: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { action: string }) =>
      callback(payload)
    ipcRenderer.on('shortcut:execute', handler)
    return () => ipcRenderer.removeListener('shortcut:execute', handler)
  },

  // Memory Monitor
  getProcessMetrics: () => ipcRenderer.invoke('metrics:get'),
  onMetricsUpdate: (callback: (metrics: unknown[]) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, metrics: unknown[]) => callback(metrics)
    ipcRenderer.on('metrics:update', handler)
    return () => ipcRenderer.removeListener('metrics:update', handler)
  },

  // Notifications
  showNotification: (opts: { title: string; body: string; sessionCode: string; eventName: string; broadcastTs: number; action?: { kind: string; hostId: string; sessionCode?: string } }) =>
    ipcRenderer.invoke('notification:show', JSON.stringify(opts)),
  onNotificationClicked: (callback: (payload: { sessionCode: string; action?: { kind: string; hostId: string; sessionCode?: string } }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { sessionCode: string; action?: { kind: string; hostId: string; sessionCode?: string } }) =>
      callback(payload)
    ipcRenderer.on('notification:clicked', handler)
    return () => ipcRenderer.removeListener('notification:clicked', handler)
  },
  focusMyWindow: () => ipcRenderer.send('notification:focus-window'),

  // Dock badge (app-badge spec §3.2): this window's resolved session keys and open cards; main takes the union.
  // `BADGE_DOC_ID` is minted once per document (this preload runs again on every navigation) so main can tell a late
  // report of a document that is going away from the next document's.
  badge: {
    set: (report: { sessions: string[]; cards: { id: string; session?: string; fallback: string }[] }) =>
      ipcRenderer.send('badge:set', report, BADGE_DOC_ID),
  },

  // Persona photo (name pool v2 plan P2): the main process fetches a PlaceCats/PlaceDog URL, which send no CORS headers,
  // and answers a data URL. It refuses anything off its allowlist; the page calls it only after its own check.
  fetchAvatar: (url: string): Promise<string> => ipcRenderer.invoke('avatar:fetch', url),

  // Link hover card: the main process fetches the page's head and answers its title / description / site name as plain
  // text, or null for anything it will not or could not read.
  fetchLinkPreview: (url: string): Promise<LinkPreview | null> =>
    ipcRenderer.invoke('link-preview:fetch', url),

  // Messages sent with no outcome known, kept in the main process across reloads and closed windows.
  takeUnresolvedSends: (page: string, conversation: string) => ipcRenderer.invoke('unresolved-sends:take', page, conversation),
  putUnresolvedSends: (page: string, conversation: string, held: unknown, adopted: string[]) =>
    ipcRenderer.invoke('unresolved-sends:put', page, conversation, held, adopted),

  // Deeplink (purdex://execution/<id>[?host=<hint>]) — main parses the OS
  // protocol URL and broadcasts here; the SPA resolver (P.12) navigates.
  onDeeplinkNavigate: (callback: (payload: { executionId: string; host?: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: { executionId: string; host?: string }) =>
      callback(payload)
    ipcRenderer.on('deeplink:navigate', handler)
    return () => ipcRenderer.removeListener('deeplink:navigate', handler)
  },

  // Filesystem (LocalBackend)
  fs: {
    read: (path: string) => ipcRenderer.invoke('fs:read', path),
    write: (path: string, content: Uint8Array) => ipcRenderer.invoke('fs:write', path, content),
    stat: (path: string) => ipcRenderer.invoke('fs:stat', path),
    list: (path: string) => ipcRenderer.invoke('fs:list', path),
    mkdir: (path: string, recursive: boolean) => ipcRenderer.invoke('fs:mkdir', path, recursive),
    delete: (path: string, recursive: boolean) => ipcRenderer.invoke('fs:delete', path, recursive),
    rename: (from: string, to: string) => ipcRenderer.invoke('fs:rename', from, to),
  },

  // Menu bar tray (main-process preference, persisted in app-prefs.json)
  tray: {
    getVisible: () => ipcRenderer.invoke('tray:get-visible'),
    setVisible: (visible: boolean) => ipcRenderer.invoke('tray:set-visible', visible),
    onVisibilityChanged: (callback: (visible: boolean) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, visible: boolean) => callback(visible)
      ipcRenderer.on('tray:visibility-changed', handler)
      return () => ipcRenderer.removeListener('tray:visibility-changed', handler)
    },
  },

  // Push presence (main-process reporter; PA-2). Host tokens go in, never come back out.
  presence: {
    setHosts: (payload: unknown) => ipcRenderer.invoke('presence:set-hosts', payload),
    getAwayMinutes: () => ipcRenderer.invoke('presence:get-away-minutes'),
    setAwayMinutes: (minutes: number) => ipcRenderer.invoke('presence:set-away-minutes', minutes),
    getOwned: () => ipcRenderer.invoke('presence:get-owned'),
    onOwnedChanged: (callback: (hostIds: string[]) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, hostIds: string[]) => callback(hostIds)
      ipcRenderer.on('presence:owned-changed', handler)
      return () => ipcRenderer.removeListener('presence:owned-changed', handler)
    },
  },

  // Dev Update (exposed unless PDX_DEV_MODE=0)
  ...(process.env.PDX_DEV_MODE !== '0' ? {
    getAppInfo: () => ipcRenderer.invoke('dev:app-info'),
    checkUpdate: (daemonUrl: string, token?: string) => ipcRenderer.invoke('dev:check-update', daemonUrl, token),
    applyUpdate: (daemonUrl: string, token?: string) => ipcRenderer.invoke('dev:apply-update', daemonUrl, token),
    forceLoadSPA: (mode: 'dev' | 'bundled') => ipcRenderer.invoke('spa:force-load', mode),
    onUpdateProgress: (callback: (step: string) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, step: string) => callback(step)
      ipcRenderer.on('dev:update-progress', handler)
      return () => ipcRenderer.removeListener('dev:update-progress', handler)
    },
    streamCheck: (
      daemonUrl: string,
      token: string | undefined,
      onEvent: (ev: unknown) => void,
    ) => {
      // Each call gets its own reply channel so stale events from a previous
      // in-flight stream can never leak into a freshly registered listener.
      const channel = `dev:stream-check-event:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`
      const handler = (_event: Electron.IpcRendererEvent, ev: unknown) => onEvent(ev)
      ipcRenderer.on(channel, handler)
      ipcRenderer.invoke('dev:stream-check', daemonUrl, token, channel).catch(() => {
        // Errors arrive as { type: 'error' } on the channel — ignore the
        // rejection here.
      })
      return () => {
        ipcRenderer.send('dev:stream-check-stop')
        ipcRenderer.removeListener(channel, handler)
      }
    },
    localDaemonStatus: () => ipcRenderer.invoke('dev:local-daemon-status'),
    localDaemonInstall: (daemonUrl: string, token?: string) => ipcRenderer.invoke('dev:local-daemon-install', daemonUrl, token),
    localDaemonStart: () => ipcRenderer.invoke('dev:local-daemon-start'),
    localDaemonRestart: () => ipcRenderer.invoke('dev:local-daemon-restart'),
    localDaemonPathLink: (force?: boolean) => ipcRenderer.invoke('dev:local-daemon-path-link', force),
    localDaemonPathAddToShell: () => ipcRenderer.invoke('dev:local-daemon-path-add-to-shell'),
    onLocalDaemonProgress: (callback: (step: string) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, step: string) => callback(step)
      ipcRenderer.on('dev:local-daemon-progress', handler)
      return () => ipcRenderer.removeListener('dev:local-daemon-progress', handler)
    },
  } : {}),
})
