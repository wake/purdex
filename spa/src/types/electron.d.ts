// spa/src/types/electron.d.ts

interface ElectronWindowInfo {
  id: string
  title: string
}

interface ElectronLinkPreview {
  title?: string
  description?: string
  siteName?: string
  image?: string // data: URL (png/jpeg/gif/webp); the SPA cache drops anything else
  favicon?: string
}

// Messages sent with no outcome known, as the main process keeps them (electron/unresolved-sends.ts declares the same).
interface HeldStage { stage: string; at: number; reason?: string; mode?: 'fill' | 'keys'; entered_at?: number; queue_at?: number; item_id?: string }
interface HeldEntry { id: string; ids: string[]; text: string; state: 'sending' | 'sent' | 'maybe' | 'failed' | 'superseded'; createdAt: number; undoUntil: number; startedAt: number; settledAt?: number; handedAt?: number; mode?: 'fill' | 'keys'; matched?: boolean; claimAt?: number; claimText?: string; stage?: HeldStage; lost?: { from: number; at: number; sawQueued: boolean } }
interface HeldSends { entries: HeldEntry[]; owned: string[]; spent: { text: string; at: number }[] }
interface HeldPart { page: string; gone: boolean; held: HeldSends }

interface ElectronBounds {
  x: number
  y: number
  width: number
  height: number
}

interface ElectronTabMetrics {
  paneId: string
  kind: string
  memoryKB: number
  cpuPercent: number
  state: 'active' | 'background' | 'discarded'
}

interface ElectronAppInfo {
  version: string
  electronHash: string
  spaHash: string
  devUpdateEnabled: boolean
}

interface ElectronUpdateResult {
  success: boolean
  message: string
}

interface ElectronRemoteVersionInfo {
  version: string
  spaHash: string
  electronHash: string
  source: { spaHash: string; electronHash: string }
  building: boolean
  buildError: string
  requiresFullRebuild: boolean
  fullRebuildReason?: string
}

interface ElectronStreamCheckEvent {
  type: 'check' | 'phase' | 'stdout' | 'stderr' | 'done' | 'error'
  phase?: string
  line?: string
  error?: string
  check?: ElectronRemoteVersionInfo
}

interface ElectronLocalDaemonStatus {
  managed: 'none' | 'managed' | 'external'
  reason?: string
  binPath: string
  installed: { version: string; hash: string; goos: string; goarch: string } | null
  alive: { pid: number } | null
  running: { version: string; hash: string; url: string } | null
  config: { bind: string; port: number; token: string | null } | null
  hostname: string
  target: { goos: 'darwin' | 'linux'; goarch: 'arm64' | 'amd64' }
  tools: { tmux: string | null }
  /** How `pdx` is reachable on the daemon's launch PATH; absent when there is
   *  no installed binary able to answer (spec 2026-09-16 §4.6). */
  cli?: {
    resolved: string | null
    isManagedBinary: boolean
    pathSource: 'shell' | 'fallback'
    localBinOnPath: boolean
    link: 'ok' | 'missing' | 'conflict' | 'error'
  }
}

interface ElectronLocalDaemonPathResult {
  code: number | null
  stdout: string
  stderr: string
}

interface ElectronLocalDaemonResult {
  url: string
  token: string
  hash: string
  version: string
  hostname: string
  bindNote?: string
}

interface Window {
  electronAPI?: {
    tearOffTab: (tabJson: string) => Promise<void>
    mergeTab: (tabJson: string, targetWindowId: string) => Promise<void>
    onTabReceived: (callback: (tabJson: string, replace: boolean) => void) => () => void

    // Workspace Management
    tearOffWorkspace: (payload: string) => Promise<void>
    mergeWorkspace: (payload: string, targetWindowId: string) => Promise<void>
    onWorkspaceReceived: (callback: (payload: string, replace: boolean) => void) => () => void

    openBrowserView: (url: string, paneId: string, from?: string) => Promise<void>
    /** A pane bound to a host: its localhost is that host's. Absent from an older App. */
    openHostBrowserView?: (url: string, paneId: string, from: string | undefined, hostId: string) => Promise<void>
    closeBrowserView: (paneId: string) => Promise<void>
    navigateBrowserView: (paneId: string, url: string, from?: string) => Promise<void>
    signalReady: () => void
    reloadSPA: () => Promise<void>
    forceLoadSPA: (mode: 'dev' | 'bundled') => Promise<void>

    // Keyboard Shortcuts
    onShortcut: (callback: (payload: { action: string }) => void) => () => void

    // Window Management
    getWindows: () => Promise<ElectronWindowInfo[]>

    // Browser View
    resizeBrowserView: (paneId: string, bounds: ElectronBounds) => Promise<void>
    browserViewGoBack: (paneId: string) => Promise<void>
    browserViewGoForward: (paneId: string) => Promise<void>
    browserViewReload: (paneId: string) => Promise<void>
    browserViewStop: (paneId: string) => Promise<void>
    browserViewPrint: (paneId: string) => Promise<void>
    destroyBrowserView: (paneId: string) => Promise<void>
    browserViewOpenMiniWindow: (url: string) => Promise<void>
    openExternalUrl: (url: string) => Promise<void>
    browserViewMoveToTab: (paneId: string) => Promise<void>
    // Older Apps have no native "⋯" menu. `at`: window content coordinates.
    browserViewMenu?: (paneId: string, at: { x: number; y: number }, labels: { openExternal?: string; copyUrl?: string; popOut?: string; moveToTab?: string; devTools?: string }) => Promise<void>
    // Older Apps cannot hand the keyboard to a page or take it back.
    browserViewFocus?: (paneId: string, page: boolean) => Promise<void>
    // Older Apps do not say when a page takes the keyboard.
    onBrowserViewFocused?: (callback: (paneId: string) => void) => () => void
    // Older Apps have no find in page.
    browserViewFind?: (paneId: string, text: string, forward: boolean) => Promise<void>
    browserViewFindClose?: (paneId: string) => Promise<void>
    onBrowserViewFindRequested?: (callback: (paneId: string) => void) => () => void
    // Older Apps cannot pick an element.
    browserViewPick?: (paneId: string, on: boolean) => Promise<void>
    onBrowserViewPicked?: (callback: (paneId: string, picked: { page: string; hostId?: string; element: import('../../../electron/browser-pick-result').PickedElement }) => void) => () => void
    browserViewPickTarget?: (paneId: string, targets: { id: string; label: string }[], copy: { label: string; text: string }) => Promise<string | null>
    // Older Apps have no download rows.
    browserViewDownloadShow?: (paneId: string, id: number) => Promise<void>
    browserViewDownloadDismiss?: (paneId: string, id: number) => Promise<void>
    requestBrowserViewState: (paneId: string) => Promise<void>
    onBrowserViewStateUpdate: (callback: (paneId: string, state: { url: string; title: string; canGoBack: boolean; canGoForward: boolean; isLoading: boolean; error?: { code: number; url: string; reason?: string; next?: string } | null; loaded?: { url: string; from: string } | null; find?: { active: number; matches: number } | null; downloads?: { id: number; name: string; state: 'active' | 'done' | 'unmarked' | 'failed' }[]; downloadOnly?: string; picking?: boolean; pickable?: boolean }) => void) => () => void
    onBrowserViewOpenInTab: (callback: (url: string, hostId?: string) => void) => () => void

    // Memory Monitor
    getProcessMetrics: () => Promise<ElectronTabMetrics[]>
    onMetricsUpdate: (callback: (metrics: ElectronTabMetrics[]) => void) => () => void

    // Notifications
    // `requestId` names an approval request (open-approval); Electron main forwards `action` as the renderer sent it.
    showNotification: (opts: { title: string; body: string; sessionCode: string; eventName: string; broadcastTs: number; action?: { kind: string; hostId: string; sessionCode?: string; requestId?: string } }) => Promise<void>
    onNotificationClicked: (callback: (payload: { sessionCode: string; action?: { kind: string; hostId: string; sessionCode?: string; requestId?: string } }) => void) => () => void
    focusMyWindow: () => void

    // Dock badge (app-badge spec §3.2): this window's resolved session keys and every open card; main takes the union
    // over windows. Optional: an app build older than the SPA has no bridge, and the SPA then sends nothing.
    badge?: { set: (report: { sessions: string[]; cards: { id: string; session?: string; fallback: string }[] }) => void }

    // Persona photo (name pool v2 plan P2): the main process fetches a PlaceCats/PlaceDog URL and answers a data URL, or
    // rejects with an Error whose message starts `avatar-fetch:<code>`. Optional: an app build older than the SPA has no
    // bridge, and the persona page then asks for an uploaded file instead.
    fetchAvatar?: (url: string) => Promise<string>

    // Link hover card: the page's title / description / site name, plain text (show it as text, never as HTML), or null
    // for anything the main process will not or could not read. Optional: an app build older than the SPA has no bridge.
    fetchLinkPreview?: (url: string) => Promise<ElectronLinkPreview | null>

    // Other pages' parts of a conversation (`gone`: that page no longer exists), and this page's own. Optional: older App builds.
    takeUnresolvedSends?: (page: string, conversation: string) => Promise<HeldPart[] | null>
    putUnresolvedSends?: (page: string, conversation: string, held: HeldSends, adopted: string[]) => Promise<boolean>

    // Deeplink (purdex://execution/<id>[?host=<hint>]) — consumed by the P.12 resolver
    onDeeplinkNavigate: (callback: (payload: { executionId: string; host?: string }) => void) => () => void

    // Filesystem (LocalBackend)
    fs: {
      read: (path: string) => Promise<Uint8Array>
      write: (path: string, content: Uint8Array) => Promise<void>
      stat: (path: string) => Promise<{ size: number; mtime: number; isDirectory: boolean; isFile: boolean }>
      list: (path: string) => Promise<Array<{ name: string; isDir: boolean; size: number }>>
      mkdir: (path: string, recursive: boolean) => Promise<void>
      delete: (path: string, recursive: boolean) => Promise<void>
      rename: (from: string, to: string) => Promise<void>
    }

    // Menu bar tray (main-process preference, persisted in app-prefs.json)
    tray: {
      getVisible: () => Promise<boolean>
      setVisible: (visible: boolean) => Promise<boolean>
      /** Fired for every window whenever the main process applies a change. Returns unsubscribe. */
      onVisibilityChanged?: (callback: (visible: boolean) => void) => () => void
    }

    // Push presence (main-process reporter). Every method optional: an older shell lacks the group
    // or some methods, so callers feature-detect with optional chaining.
    presence?: {
      /** Hands the persisted host list to the main process; false when the payload is invalid. */
      setHosts?: (payload: { rev: number; hosts: Array<{ hostId: string; baseUrl: string; token: string | null }> }) => Promise<boolean>
      getAwayMinutes?: () => Promise<number>
      /** Rejects for a value outside 1/2/3/5/10/15/30/60; resolves to the saved value. */
      setAwayMinutes?: (minutes: number) => Promise<number>
      /** Host ids the main process currently reports for (v2 send succeeded within the last 45 s). */
      getOwned?: () => Promise<string[]>
      onOwnedChanged?: (callback: (hostIds: string[]) => void) => () => void
    }

    // Dev Update
    getAppInfo: () => Promise<ElectronAppInfo>
    checkUpdate: (daemonUrl: string, token?: string) => Promise<ElectronRemoteVersionInfo>
    applyUpdate: (daemonUrl: string, token?: string) => Promise<ElectronUpdateResult>
    onUpdateProgress: (callback: (step: string) => void) => () => void
    streamCheck: (
      daemonUrl: string,
      token: string | undefined,
      onEvent: (ev: ElectronStreamCheckEvent) => void,
    ) => () => void

    // Local daemon (Electron only; absent in the web build)
    localDaemonStatus?: () => Promise<ElectronLocalDaemonStatus>
    localDaemonInstall?: (daemonUrl: string, token?: string) => Promise<ElectronLocalDaemonResult>
    localDaemonStart?: () => Promise<ElectronLocalDaemonResult>
    localDaemonRestart?: () => Promise<ElectronLocalDaemonResult>
    localDaemonPathLink?: (force?: boolean) => Promise<ElectronLocalDaemonPathResult>
    localDaemonPathAddToShell?: () => Promise<ElectronLocalDaemonPathResult>
    onLocalDaemonProgress?: (callback: (step: string) => void) => () => void
  }
}
