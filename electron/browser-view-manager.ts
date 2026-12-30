import { WebContentsView, BrowserWindow, app, type WebContents } from 'electron'
import { join } from 'node:path'
import { BROWSER_PARTITION, ensureBrowserSession } from './browser-session'
import { attachPageWindows, type PageWindows } from './browser-popups'
import { attachFind, requestFind, type PageFind } from './browser-find'
import { BrowserDownloads, downloadPane } from './browser-downloads'
import { isAllowedUrl, logUrlError } from './browser-url'

function load(wc: WebContents, url: string): void {
  wc.loadURL(url).catch((err) => logUrlError('[browser-view] loadURL failed:', url, err))
}

interface Bounds {
  x: number
  y: number
  width: number
  height: number
}

interface ViewEntry {
  view: WebContentsView
  paneId: string
  url: string
  window: BrowserWindow
  /** Where the page's new tabs go: a mini window has no tab strip, so its parent. */
  tabWindow: BrowserWindow
  pageWindows: PageWindows
  find: PageFind
  state: 'active' | 'background'
  lastActiveAt: number
  cleanupListeners?: () => void
  /** Set while the last main-frame load is a failed one; the view is hidden meanwhile. */
  error: { code: number; url: string } | null
  /** The pane content's url this view is showing pages for; the page itself may have moved on from it. */
  from: string
  /** The last main-frame page that committed; null until one has. A 204, a stop or a failure leaves it. */
  loaded: { url: string; from: string } | null
  /** `from`, once that turned out to be a download and not a page: the SPA then puts New Tab in the pane. */
  downloadOnly?: string
}

interface Snapshot {
  url: string
  paneId: string
  error: ViewEntry['error']
  from: string
  window: BrowserWindow
}

interface TabMetrics {
  paneId: string
  kind: string
  memoryKB: number
  cpuPercent: number
  state: 'active' | 'background' | 'discarded'
}

const DEFAULTS = {
  idleTimeoutMs: 5 * 60 * 1000,   // 5 minutes
  memoryLimitMB: 512,
  maxBackground: 3,
}

export class BrowserViewManager {
  private views = new Map<string, ViewEntry>()
  private snapshots = new Map<string, Snapshot>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private checkInterval: ReturnType<typeof setInterval> | null = null
  readonly downloads = new BrowserDownloads({ paneOf: (wc) => downloadPane(this.views.values(), wc), changed: (paneId) => this.pushStateNow(paneId) })

  constructor() {
    // Periodic memory check
    this.checkInterval = setInterval(() => this.checkMemoryLimit(), 30_000)
  }

  /** `from`: the pane content's url, when `url` may be a later page of it. An older SPA sends none: what is kept is then shown as it is. */
  open(win: BrowserWindow, url: string, paneId: string, tabWindow = win, from?: string): void {
    // If already exists, just activate
    const existing = this.views.get(paneId)
    if (existing) {
      this.activate(paneId)
      // The content was given another url while its pane was not mounted.
      if (from !== undefined && existing.from !== from) this.navigate(paneId, url, from)
      return
    }

    // Check for snapshot (discarded view) — use saved URL instead of prop
    const saved = this.snapshots.get(paneId)
    const snapshot = from === undefined || saved?.from === from ? saved : undefined
    const loadUrl = snapshot ? snapshot.url : url
    this.snapshots.delete(paneId)

    if (!isAllowedUrl(loadUrl)) return

    ensureBrowserSession(BROWSER_PARTITION, (event, item, wc) => this.downloads.onWillDownload(event, item, wc))
    const view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false, // Active — no throttling
        preload: join(__dirname, '../preload/browserViewPreload.js'),
        partition: BROWSER_PARTITION,
      },
    })

    // Security: restrict new windows and navigation to http/https
    const pageWindows = attachPageWindows(view.webContents, (to) => this.openTab(entry, to))
    view.webContents.on('will-navigate', (event, navUrl) => {
      if (!isAllowedUrl(navUrl)) event.preventDefault()
    })

    win.contentView.addChildView(view)
    load(view.webContents, loadUrl)

    const entry: ViewEntry = {
      view,
      paneId,
      url: loadUrl,
      window: win,
      tabWindow,
      pageWindows,
      find: attachFind(view.webContents, { changed: () => this.pushStateNow(paneId), requested: tabWindow === win ? () => requestFind(win, paneId) : undefined }),
      state: 'active',
      lastActiveAt: Date.now(),
      error: snapshot?.error ?? null,
      from: from ?? snapshot?.from ?? url,
      loaded: null,
    }
    if (entry.error) view.setVisible(false)
    this.views.set(paneId, entry)

    // Push state updates to the SPA in the owning window
    const wc = view.webContents
    const pushState = () => this.pushStateNow(paneId)
    // -3 (ERR_ABORTED): the user stopped the load or a newer navigation replaced it.
    const onFailLoad = (_e: unknown, code: number, _desc: string, failedUrl: string, isMainFrame: boolean) => {
      if (!isMainFrame || code === -3) return
      entry.error = { code, url: failedUrl }
      view.setVisible(false)
      pushState()
    }
    // Cleared only here: a load that starts and is stopped leaves Chromium's blank error page in the view.
    const onNavigate = () => {
      entry.error = null
      entry.loaded = { url: wc.getURL(), from: entry.from }
      view.setVisible(true)
      pushState()
    }
    const onNavigateInPage = (_e: unknown, pageUrl: string, isMainFrame: boolean) => {
      // Still the same document, so still the same content's, whatever url it takes: a swap that answers 204 leaves it
      // in place.
      if (isMainFrame) entry.loaded = { url: pageUrl, from: entry.loaded?.from ?? entry.from }
      pushState()
    }
    wc.on('did-fail-load', onFailLoad)
    wc.on('did-navigate', onNavigate)
    wc.on('did-navigate-in-page', onNavigateInPage)
    wc.on('did-start-loading', pushState)
    wc.on('did-stop-loading', pushState)
    wc.on('page-title-updated', pushState)

    entry.cleanupListeners = () => {
      wc.off('did-fail-load', onFailLoad)
      wc.off('did-navigate', onNavigate)
      wc.off('did-navigate-in-page', onNavigateInPage)
      wc.off('did-start-loading', pushState)
      wc.off('did-stop-loading', pushState)
      wc.off('page-title-updated', pushState)
    }

    this.clearTimer(paneId)
  }

  /** Move view to background (not destroyed — idle timer will discard later). */
  background(paneId: string): void {
    this.deactivate(paneId)
  }

  /** `from`: set when the pane's content changed, not when the user typed an address. */
  navigate(paneId: string, url: string, from?: string): void {
    const entry = this.views.get(paneId)
    if (entry && isAllowedUrl(url)) {
      if (from !== undefined) {
        entry.from = from
        // Only the fragment differs: the document stays and just moves, so did-navigate never says it is the new content's.
        const { loaded } = entry
        if (loaded && !entry.error && url.includes('#') && new URL(url).href.split('#')[0] === loaded.url.split('#')[0]) {
          entry.loaded = { url: new URL(url).href, from }
        }
      }
      entry.url = url
      entry.downloadOnly = undefined
      load(entry.view.webContents, url)
    }
  }

  resize(paneId: string, bounds: Bounds): void {
    const entry = this.views.get(paneId)
    if (entry) {
      entry.view.setBounds(bounds)
    }
  }

  goBack(paneId: string): void {
    const entry = this.views.get(paneId)
    if (entry?.view.webContents.canGoBack()) {
      entry.view.webContents.goBack()
    }
  }

  goForward(paneId: string): void {
    const entry = this.views.get(paneId)
    if (entry?.view.webContents.canGoForward()) {
      entry.view.webContents.goForward()
    }
  }

  reload(paneId: string): void {
    const entry = this.views.get(paneId)
    if (!entry) return
    // Nothing has committed in this view (a restored one that got a 204): reload() would do nothing.
    if (!entry.view.webContents.getURL()) load(entry.view.webContents, entry.url)
    else entry.view.webContents.reload()
  }

  stop(paneId: string): void {
    const entry = this.views.get(paneId)
    entry?.view.webContents.stop()
  }

  print(paneId: string): void {
    const entry = this.views.get(paneId)
    entry?.view.webContents.print()
  }

  /** Only what belongs to `win`: a pane moved to another window keeps its id, and the old window lets go of it last. */
  destroy(paneId: string, win: BrowserWindow): void {
    if (this.snapshots.get(paneId)?.window === win && this.snapshots.delete(paneId)) this.downloads.forget(paneId)
    const entry = this.views.get(paneId)
    if (!entry || entry.window !== win) return
    this.downloads.forget(paneId)
    this.clearTimer(paneId)
    entry.cleanupListeners?.()
    try {
      entry.window.contentView.removeChildView(entry.view)
    } catch { /* already removed */ }
    try {
      entry.view.webContents.close()
    } catch { /* already closed */ }
    this.views.delete(paneId)
  }

  openTab(entry: ViewEntry, url: string): void {
    try {
      if (!entry.tabWindow.isDestroyed()) entry.tabWindow.webContents.send('browser-view:open-in-tab', url)
      // A mini window outlives its parent; the link then opens in place instead of doing nothing.
      else this.navigate(entry.paneId, url)
    } catch { /* window may be closed */ }
  }

  getEntry(paneId: string): ViewEntry | undefined {
    return this.views.get(paneId)
  }

  getEntryByWebContents(wc: WebContents): ViewEntry | undefined {
    for (const entry of this.views.values()) {
      if (entry.view.webContents === wc) return entry
    }
    return undefined
  }

  /** Force-push current state to the SPA (used when SPA loads after view was created). */
  pushStateNow(paneId: string): void {
    const entry = this.views.get(paneId)
    if (!entry) return
    try {
      if (entry.view.webContents.isDestroyed() || entry.window.isDestroyed()) return
      const wc = entry.view.webContents
      entry.window.webContents.send('browser-view:state-update', paneId, {
        url: wc.getURL(),
        title: wc.getTitle(),
        canGoBack: wc.canGoBack(),
        canGoForward: wc.canGoForward(),
        isLoading: wc.isLoading(),
        error: entry.error,
        loaded: entry.loaded,
        find: entry.find.result,
        downloads: this.downloads.rows(paneId),
        downloadOnly: entry.downloadOnly,
      })
    } catch { /* window or webContents may be closed */ }
  }

  getCurrentState(paneId: string): { url: string; title: string } | undefined {
    const entry = this.views.get(paneId)
    if (!entry || entry.view.webContents.isDestroyed()) return undefined
    return {
      url: entry.view.webContents.getURL() || entry.url,
      title: entry.view.webContents.getTitle(),
    }
  }

  private activate(paneId: string): void {
    const entry = this.views.get(paneId)
    if (!entry) return

    entry.state = 'active'
    entry.lastActiveAt = Date.now()
    entry.view.webContents.backgroundThrottling = false
    this.clearTimer(paneId)
    // Bounds will be set by SPA ResizeObserver via resize()
  }

  private deactivate(paneId: string): void {
    const entry = this.views.get(paneId)
    if (!entry) return

    entry.state = 'background'
    entry.view.webContents.backgroundThrottling = true
    // Move off-screen
    entry.view.setBounds({ x: -10000, y: -10000, width: 1, height: 1 })

    // Return keyboard focus to the host window's renderer. Without this, if
    // the user clicked into the BrowserView, OS-level focus stays with that
    // WebContents even after it's moved off-screen, so the SPA's focus() calls
    // (e.g. TerminalView auto-focus on re-show) have no effect until the user
    // clicks the main window. Guarded on window.isFocused() so we never steal
    // focus from another window — only return it within an already-active one.
    if (
      !entry.window.isDestroyed() &&
      !entry.window.webContents.isDestroyed() &&
      entry.window.isFocused()
    ) {
      entry.window.webContents.focus()
    }

    // Start idle timer
    this.startIdleTimer(paneId)

    // Check max background count
    this.enforceMaxBackground()
  }

  private startIdleTimer(paneId: string): void {
    this.clearTimer(paneId)
    this.timers.set(paneId, setTimeout(() => {
      // Discarding a view closes its popups, so one with a popup open (OAuth, say) waits another round.
      if (this.views.get(paneId)?.pageWindows.hasPopup()) this.startIdleTimer(paneId)
      else this.discard(paneId)
    }, DEFAULTS.idleTimeoutMs))
  }

  private clearTimer(paneId: string): void {
    const timer = this.timers.get(paneId)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(paneId)
    }
  }

  private discard(paneId: string): void {
    const entry = this.views.get(paneId)
    if (!entry) return

    entry.cleanupListeners?.()

    if (entry.window.isDestroyed()) {
      // Window already closed — just clean up our references
      entry.view.webContents.close()
      this.views.delete(paneId)
      this.clearTimer(paneId)
      return
    }

    // Save snapshot
    this.snapshots.set(paneId, {
      // The page on show may still be the previous content's; then the one asked for.
      url: (entry.loaded?.from === entry.from && entry.view.webContents.getURL()) || entry.url,
      paneId,
      error: entry.error,
      from: entry.from,
      window: entry.window,
    })

    // Destroy
    entry.window.contentView.removeChildView(entry.view)
    entry.view.webContents.close()
    this.views.delete(paneId)
    this.clearTimer(paneId)
  }

  private backgroundOldestFirst(): ViewEntry[] {
    return Array.from(this.views.values())
      .filter((e) => e.state === 'background')
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt)
  }

  private enforceMaxBackground(): void {
    const bgEntries = this.backgroundOldestFirst()
    const excess = Math.max(0, bgEntries.length - DEFAULTS.maxBackground)

    for (const oldest of bgEntries.filter((e) => !e.pageWindows.hasPopup()).slice(0, excess)) {
      try {
        this.discard(oldest.paneId)
      } catch { /* view or window may have been destroyed concurrently */ }
    }
  }

  private checkMemoryLimit(): void {
    const metrics = app.getAppMetrics()
    let totalViewMemoryKB = 0

    for (const entry of this.views.values()) {
      if (entry.view.webContents.isDestroyed()) continue
      const pid = entry.view.webContents.getOSProcessId()
      const metric = metrics.find((m) => m.pid === pid)
      if (metric?.memory) {
        totalViewMemoryKB += metric.memory.workingSetSize ?? 0
      }
    }

    const totalMB = totalViewMemoryKB / 1024
    if (totalMB > DEFAULTS.memoryLimitMB) {
      // Discard oldest background view
      const oldest = this.backgroundOldestFirst().find((e) => !e.pageWindows.hasPopup())
      if (oldest) this.discard(oldest.paneId)
    }
  }

  getMetrics(): TabMetrics[] {
    const appMetrics = app.getAppMetrics()
    const result: TabMetrics[] = []

    for (const entry of this.views.values()) {
      if (entry.view.webContents.isDestroyed()) continue
      const pid = entry.view.webContents.getOSProcessId()
      const metric = appMetrics.find((m) => m.pid === pid)
      result.push({
        paneId: entry.paneId,
        kind: 'browser',
        memoryKB: metric?.memory?.workingSetSize ?? 0,
        cpuPercent: metric?.cpu?.percentCPUUsage ?? 0,
        state: entry.state,
      })
    }

    // Add discarded snapshots
    for (const snapshot of this.snapshots.values()) {
      result.push({
        paneId: snapshot.paneId,
        kind: 'browser',
        memoryKB: 0,
        cpuPercent: 0,
        state: 'discarded',
      })
    }

    return result
  }

  cleanupForWindow(win: BrowserWindow): void {
    for (const [paneId, snapshot] of this.snapshots) if (snapshot.window === win && this.snapshots.delete(paneId)) this.downloads.forget(paneId)
    for (const [paneId, entry] of this.views) {
      if (entry.window === win) {
        this.downloads.forget(paneId)
        this.clearTimer(paneId)
        if (!entry.view.webContents.isDestroyed()) {
          entry.view.webContents.close()
        }
        this.views.delete(paneId)
      }
    }
  }

  destroyAll(): void {
    if (this.checkInterval) {
      clearInterval(this.checkInterval)
      this.checkInterval = null
    }
    for (const paneId of [...this.views.keys()]) {
      const entry = this.views.get(paneId)!
      entry.window.contentView.removeChildView(entry.view)
      entry.view.webContents.close()
    }
    this.views.clear()
    this.snapshots.clear()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }
}
