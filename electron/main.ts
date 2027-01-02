import { app, BrowserWindow, dialog, Menu, Notification, powerMonitor, protocol, net } from 'electron'
import { appIpc } from './app-ipc'
import { join, resolve } from 'path'
import { WindowManager } from './window-manager'
import { BrowserViewManager } from './browser-view-manager'
import { BrowserHostSessions } from './browser-host-session'
import { MiniWindowManager } from './mini-browser-window'
import { ReadyWindows } from './ready-windows'
import { registerBrowserViewIpc } from './browser-view-ipc'
import { registerFsIpc } from './fs-ipc'
import { createTray, isTrayVisible } from './tray'
import { registerTrayIpc } from './tray-ipc'
import { registerBadgeIpc } from './badge-ipc'
import { registerAvatarIpc } from './avatar-ipc'
import { registerLinkPreviewIpc } from './link-preview-ipc'
import { registerUnresolvedSendsIpc } from './unresolved-sends-ipc'
import { loadAppPrefs } from './app-prefs'
import { startPresence, type PresenceHandle } from './presence/start'
import { getAppInfo, checkUpdate, applyUpdate, streamCheck } from './updater'
import { getDefaultKeybindings, buildMenuTemplate } from './keybindings'
import { pickDeeplinkTarget } from './deeplink'
import { deliverNotificationClick } from './notification-router'
import { createLocalDaemon } from './local-daemon/index'
import { nodeDeps } from './local-daemon/node-deps'

// Dev features (dev update, local daemon management) are on by default —
// Purdex is single-user. Only an explicit PDX_DEV_MODE=0 turns them off
// (spec 2026-09-14 D6). Set here so preload and updater see the same value.
if (process.env.PDX_DEV_MODE === undefined) process.env.PDX_DEV_MODE = '1'

// Register custom protocol before app is ready (Electron requirement).
// 'app://' replaces 'file://' for bundled SPA, enabling standard CORS behavior.
protocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: { standard: true, secure: true, supportFetchAPI: true },
}])

const windowManager = new WindowManager(dialog)
let presence: PresenceHandle | null = null
const browserHostSessions = new BrowserHostSessions({
  access: (hostId) => presence?.hostAccess(hostId),
  onWillDownload: (event, item, wc) => browserViewManager.downloads.onWillDownload(event, item, wc),
})
const browserViewManager = new BrowserViewManager(browserHostSessions)
const miniWindowManager = new MiniWindowManager(browserViewManager, () =>
  windowManager.getAllWindows().filter((win) => readyWindows.has(win.webContents)),
  (win) => readyWindows.pageOf(win.webContents))
const localDaemon = createLocalDaemon(nodeDeps((m) => console.log(m)))
windowManager.setOnPageGone((win) => browserViewManager.backgroundForWindow(win))
windowManager.setOnWindowClosed((win) => {
  browserViewManager.cleanupForWindow(win)
  try {
    readyWindows.delete(win.webContents)
  } catch {
    // webContents already destroyed — no longer relevant, ignore.
  }
})
let metricsInterval: ReturnType<typeof setInterval> | null = null
let updateInProgress = false

// ── OS protocol handler (purdex://) ─────────────────────────────────────────
// Deeplink format: purdex://execution/<execution_id>[?host=<hint>]
// M0: observe-only navigation. main parses the URL and broadcasts to renderers
// (reusing the notification-click pipeline template); the SPA resolver (P.12)
// decides which window has the tab and focuses it, or falls back to a detail
// page. This handler never writes stdin — deeplink is navigation only.
const DEEPLINK_SCHEME = 'purdex'
const DEEPLINK_CHANNEL = 'deeplink:navigate'

interface ExecutionDeeplink {
  executionId: string
  host?: string
}

// Renderers that can receive a broadcast now. A deeplink arriving while no SPA
// is ready (cold start, a reload) is buffered and flushed to the first renderer
// that becomes ready.
const readyWindows = new ReadyWindows<Electron.WebContents>((wc) => {
  const drain = pendingDeeplinks
  pendingDeeplinks = []
  for (const dl of drain) wc.send(DEEPLINK_CHANNEL, dl)
})
app.on('browser-window-created', (_event, win) => readyWindows.watch(win.webContents))
let pendingDeeplinks: ExecutionDeeplink[] = []
// macOS `open-url` and the initial argv deeplink can arrive before the app is
// ready — BrowserWindow cannot be created yet, so raw URLs wait here.
const preReadyDeeplinkUrls: string[] = []
let appReady = false

function parseDeeplink(rawUrl: string): ExecutionDeeplink | null {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  if (url.protocol !== `${DEEPLINK_SCHEME}:`) return null
  // purdex://execution/<id> → hostname = 'execution', pathname = '/<id>'
  if (url.hostname !== 'execution') return null
  const executionId = decodeURIComponent(url.pathname.replace(/^\/+/, '').split('/')[0] ?? '')
  if (!executionId) return null
  const host = url.searchParams.get('host')
  return host ? { executionId, host } : { executionId }
}

function findDeeplinkArg(argv: readonly string[]): string | null {
  return argv.find((a) => a.startsWith(`${DEEPLINK_SCHEME}://`)) ?? null
}

// Deliver a deeplink to a SINGLE window (the focused one if ready, else the first
// ready one); buffer if none are ready. Broadcasting to every renderer made each
// one run the resolver and open its own detail page while fighting for focus —
// the deeplink names one execution, so exactly one window should react. The
// buffer is drained to a single window too, see readyWindows.
function deliverDeeplink(dl: ExecutionDeeplink): void {
  const ready = windowManager
    .getAllWindows()
    .filter((win) => !win.isDestroyed() && readyWindows.has(win.webContents))
  const target = pickDeeplinkTarget(ready, BrowserWindow.getFocusedWindow())
  if (!target) {
    pendingDeeplinks.push(dl)
    return
  }
  target.webContents.send(DEEPLINK_CHANNEL, dl)
}

// Entry point for a deeplink once the app is ready: wake/focus a window, parse,
// and deliver to a single landing window. Malformed URLs are logged and dropped.
function handleDeeplink(rawUrl: string): void {
  const dl = parseDeeplink(rawUrl)
  if (!dl) {
    console.warn('[deeplink] ignored malformed url:', rawUrl)
    return
  }
  windowManager.showOrCreate()
  deliverDeeplink(dl)
}

function registerIpcHandlers(): void {
  // Window Management
  appIpc.handle('window:tear-off', (_event, tabJson: string) => {
    windowManager.handleTearOff(tabJson)
  })
  appIpc.handle('window:merge', (_event, tabJson: string, targetWindowId: string) => {
    windowManager.handleMerge(tabJson, targetWindowId)
  })
  appIpc.handle('window:tear-off-workspace', (_event, payload: string) => {
    windowManager.handleTearOffWorkspace(payload)
  })
  appIpc.handle('window:merge-workspace', (_event, payload: string, targetWindowId: string) => {
    const ok = windowManager.handleMergeWorkspace(payload, targetWindowId)
    if (!ok) throw 'Target window not found'
  })
  appIpc.handle('window:get-all', (event) => {
    return windowManager.getAll(event.sender)
  })

  // Browser View — delegated to browser-view-ipc.ts
  registerBrowserViewIpc(browserViewManager, miniWindowManager)

  // Filesystem — delegated to fs-ipc.ts
  registerFsIpc()

  // Memory Monitor
  appIpc.handle('metrics:get', () => {
    return browserViewManager.getMetrics()
  })

  // Notifications — prevent GC from collecting Notification objects before
  // the user clicks them. Without this Set, the local `notification` variable
  // goes out of scope after show(), V8 can GC the JS wrapper, and the click
  // handler is silently lost. Electron's C++ layer does NOT use SelfKeepAlive
  // for Notification (unlike Tray), so userland must hold the reference.
  // No TTL — notification frequency is low and each object is ~hundreds of
  // bytes; a slow leak from missing close events is negligible.
  const recentBroadcasts = new Set<number>()
  const activeNotifications = new Set<Notification>()
  appIpc.handle('notification:show', (event, optsJson: string) => {
    const opts = JSON.parse(optsJson) as {
      title: string; body: string; sessionCode: string; eventName: string; broadcastTs: number
      action?: { kind: string; hostId: string; sessionCode?: string }
    }
    // Dedup: same broadcast received by multiple windows. The first caller is the window the click goes back to (#1919).
    if (recentBroadcasts.has(opts.broadcastTs)) return
    recentBroadcasts.add(opts.broadcastTs)
    setTimeout(() => recentBroadcasts.delete(opts.broadcastTs), 5000)
    const ownerId = event.sender.id

    const notification = new Notification({ title: opts.title, body: opts.body })
    activeNotifications.add(notification)
    const release = () => { activeNotifications.delete(notification) }
    notification.on('click', () => {
      release()
      // An approval click goes to the window that showed it; every other click is broadcast and the SPA of the window that
      // has the tab handles it (see notification-router.ts). The SPA will call focusMyWindow IPC when it handles the click
      const payload: { sessionCode: string; action?: { kind: string; hostId: string; sessionCode?: string } } = {
        sessionCode: opts.sessionCode,
      }
      if (opts.action) payload.action = opts.action
      deliverNotificationClick(ownerId, opts.action?.kind, windowManager.getAllWindows().map((win) => ({
        id: win.webContents.id,
        isDestroyed: () => win.isDestroyed(),
        send: (channel, p) => win.webContents.send(channel, p),
      })), payload)
    })
    notification.on('close', release)
    notification.show()
  })

  // Readiness — track which renderers can receive a broadcast (readyWindows).
  // This is an additional `spa:ready` listener alongside the per-window ones
  // in WindowManager; both fire independently.
  appIpc.on('spa:ready', (event) => readyWindows.add(event.sender))

  // SPA requests its window to be focused (after handling notification click)
  appIpc.on('notification:focus-window', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win && !win.isDestroyed()) {
      win.show()
      win.focus()
    }
  })

  // SPA Reload (re-detect dev server, not just location.reload)
  appIpc.handle('spa:reload', (event) => {
    windowManager.reloadSPA(event.sender)
  })

  // SPA Force Load (skip detection, load specific mode)
  appIpc.handle('spa:force-load', async (event, mode: 'dev' | 'bundled') => {
    try {
      return await windowManager.forceLoadSPA(event.sender, mode)
    } catch (err) {
      throw String(err instanceof Error ? err.message : err)
    }
  })

  // Dev Update — on unless PDX_DEV_MODE === '0' (spec D6), matching the daemon's devmode.Enabled() and preload.
  if (process.env.PDX_DEV_MODE !== '0') {
    appIpc.handle('dev:app-info', () => getAppInfo())
    appIpc.handle('dev:check-update', (_event, daemonUrl: string, token?: string) => checkUpdate(daemonUrl, token))

    // Only one active stream at a time — a new request aborts the previous one.
    let activeStream: AbortController | null = null
    appIpc.handle('dev:stream-check', async (event, daemonUrl: string, token: string | undefined, channel: string) => {
      activeStream?.abort()
      const controller = new AbortController()
      activeStream = controller
      const win = BrowserWindow.fromWebContents(event.sender)
      try {
        await streamCheck(daemonUrl, token, (ev) => {
          if (win && !win.isDestroyed()) {
            win.webContents.send(channel, ev)
          }
        }, controller.signal)
      } catch (err) {
        // AbortError on manual stop is expected — surface everything else.
        const msg = err instanceof Error ? err.message : String(err)
        if ((err as { name?: string })?.name !== 'AbortError' && win && !win.isDestroyed()) {
          win.webContents.send(channel, { type: 'error', error: msg })
        }
      } finally {
        if (activeStream === controller) activeStream = null
      }
    })
    appIpc.on('dev:stream-check-stop', () => {
      activeStream?.abort()
    })

    appIpc.handle('dev:apply-update', async (event, daemonUrl: string, token?: string) => {
      if (updateInProgress) throw 'Update already in progress'
      updateInProgress = true
      const win = BrowserWindow.fromWebContents(event.sender)
      try {
        // Whole update under the local-daemon lock so it cannot app.exit(0)
        // in the middle of a daemon stop → swap → start (spec §3.1).
        return await localDaemon.withLock(() => applyUpdate(daemonUrl, (step) => {
          if (win && !win.isDestroyed()) {
            win.webContents.send('dev:update-progress', step)
          }
        }, token))
      } catch (err) {
        updateInProgress = false
        // Error objects lose their message across contextBridge serialization.
        // Re-throw as a plain string so the renderer gets a useful message.
        throw String(err instanceof Error ? err.message : err)
      }
    })

    // Local daemon (spec 2026-09-14 §3.2)
    const asString = (err: unknown) => String(err instanceof Error ? err.message : err)
    appIpc.handle('dev:local-daemon-status', async () => {
      try { return await localDaemon.status() } catch (err) { throw asString(err) }
    })
    appIpc.handle('dev:local-daemon-install', async (event, daemonUrl: string, token?: string) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      try {
        return await localDaemon.install(daemonUrl, token, (step) => {
          if (win && !win.isDestroyed()) win.webContents.send('dev:local-daemon-progress', step)
        })
      } catch (err) { throw asString(err) }
    })
    appIpc.handle('dev:local-daemon-start', async () => {
      try { return await localDaemon.start() } catch (err) { throw asString(err) }
    })
    appIpc.handle('dev:local-daemon-restart', async () => {
      try { return await localDaemon.restart() } catch (err) { throw asString(err) }
    })
    // `pdx path` (spec 2026-09-16 §5.1). The command's own exit code and
    // streams go back untouched — its refusals are the useful part.
    appIpc.handle('dev:local-daemon-path-link', async (_event, force?: boolean) => {
      try { return await localDaemon.pathCommand('link', { force: force === true }) } catch (err) { throw asString(err) }
    })
    appIpc.handle('dev:local-daemon-path-add-to-shell', async () => {
      try { return await localDaemon.pathCommand('add-to-shell') } catch (err) { throw asString(err) }
    })
  }
}

function startMetricsPolling(): void {
  metricsInterval = setInterval(() => {
    const metrics = browserViewManager.getMetrics()
    for (const win of windowManager.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('metrics:update', metrics)
    }
  }, 30_000) // 30 seconds
}

// Register purdex:// as the OS default handler for this app. In a packaged app
// a bare call suffices; when run via `electron .` (dev) the launcher path and
// the app entry argv must be passed so the OS invokes the right binary.
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(DEEPLINK_SCHEME, process.execPath, [resolve(process.argv[1])])
  }
} else {
  app.setAsDefaultProtocolClient(DEEPLINK_SCHEME)
}

// Single-instance lock: a deeplink launched while the app is already running
// spawns a second process. On Windows/Linux the OS passes the URL via that
// process's argv; we forward it to the primary via `second-instance` and quit
// the secondary. Without the lock a duplicate app window would open per click.
const gotInstanceLock = app.requestSingleInstanceLock()
if (!gotInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    // Windows/Linux warm deeplink arrives in the second instance's argv.
    windowManager.showOrCreate()
    const url = findDeeplinkArg(argv)
    if (url) handleDeeplink(url)
  })

  // macOS delivers deeplinks via `open-url`, which can fire before the app is
  // ready. Buffer pre-ready URLs; process them once whenReady resolves.
  app.on('open-url', (event, url) => {
    event.preventDefault()
    if (appReady) handleDeeplink(url)
    else preReadyDeeplinkUrls.push(url)
  })

  app.whenReady().then(() => {
    // Serve bundled renderer files via app:// protocol
    const rendererRoot = join(__dirname, '../renderer')
    protocol.handle('app', (req) => {
      let pathname = new URL(req.url).pathname
      if (pathname === '/') pathname = '/index.html'
      const resolved = join(rendererRoot, pathname)
      if (!resolved.startsWith(rendererRoot)) {
        return new Response('Forbidden', { status: 403 })
      }
      return net.fetch('file://' + resolved)
    })

    const prefsPath = join(app.getPath('userData'), 'app-prefs.json')
    const prefs = loadAppPrefs(prefsPath)
    registerIpcHandlers()
    registerTrayIpc({ prefsPath, windowManager })
    registerBadgeIpc()
    registerAvatarIpc()
    registerLinkPreviewIpc(windowManager)
    registerUnresolvedSendsIpc(windowManager)
    // Push presence (PA-2): the Mac reports "at the computer" from the main process, which outlives
    // every window. Tokens handed over by the renderer stay in memory here.
    presence = startPresence({
      prefsPath,
      ipcMain: appIpc,
      powerMonitor,
      fetch: (url, init) => fetch(url, init),
      broadcastOwned: (ids) => {
        for (const w of BrowserWindow.getAllWindows()) {
          if (!w.isDestroyed()) w.webContents.send('presence:owned-changed', ids)
        }
      },
      onHostRemoved: (hostId) => browserHostSessions.hostRemoved(hostId),
      logger: { warn: (m) => console.warn(`[presence] ${m}`) },
    })
    // Spec D5: the app is the launcher on machines without booter/launchd.
    if (process.env.PDX_DEV_MODE !== '0') {
      void localDaemon.ensureRunning().then((r) => console.log(`[local-daemon] ensureRunning: ${r}`))
    }
    if (prefs.showTray) createTray(windowManager)

    const keybindings = getDefaultKeybindings()
    const menuTemplate = buildMenuTemplate(
      keybindings,
      (action) => {
        const focused = BrowserWindow.getFocusedWindow()
        if (focused && !focused.isDestroyed()) {
          focused.webContents.send('shortcut:execute', { action })
        }
      },
      { 'new-window': () => windowManager.createWindow() },
    )
    Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate))

    windowManager.createWindow()

    startMetricsPolling()

    app.on('activate', () => {
      windowManager.showOrCreate()
    })

    // Cold start: process any deeplink that launched the app.
    appReady = true
    // Windows/Linux: the initial deeplink is in the launch argv.
    const argvDeeplink = findDeeplinkArg(process.argv)
    if (argvDeeplink) handleDeeplink(argvDeeplink)
    // macOS: replay any open-url events buffered before ready.
    const buffered = preReadyDeeplinkUrls.splice(0)
    for (const url of buffered) handleDeeplink(url)
  })

  app.on('window-all-closed', () => {
    // macOS: close window ≠ quit app — the Dock icon stays and `activate`
    // brings the window back, with or without the tray.
    if (process.platform === 'darwin') return
    // Elsewhere the tray is the only way back to a window, so quit when the
    // user has turned it off; otherwise keep running in the tray.
    if (!isTrayVisible()) app.quit()
  })

  app.on('login', (...args) => browserHostSessions.onLogin(...args))

  app.on('before-quit', () => {
    void browserHostSessions.closeAll()
    presence?.stop()
    if (metricsInterval) clearInterval(metricsInterval)
    miniWindowManager.closeAll()
    browserViewManager.destroyAll()
  })
}
