import { BrowserWindow, app, ipcMain, type Dialog } from 'electron'
import { join } from 'path'
import { guardAppWindow } from './app-window-guard'
import { ERR_ABORTED } from './ready-windows'

const BUNDLED_URL = 'app://./index.html'
/** A page that crashes this soon after a load crashed "in a row"; one that lasted longer starts the count over. */
const CRASH_LOOP_MS = 10_000
/** This many in a row, and the App asks instead of reloading. */
const MAX_CRASHES = 3

interface WindowInfo {
  id: string
  title: string
}

export class WindowManager {
  private windows = new Map<string, BrowserWindow>()
  // What this manager loaded into each window, and a load still in flight: the guard trusts these, never the live getURL().
  // A load only becomes the trusted one once it lands, so a failed switch leaves the trust on the page still showing.
  private loadedUrls = new WeakMap<BrowserWindow, string>()
  private pendingUrls = new WeakMap<BrowserWindow, string>()
  private onWindowClosed?: (win: BrowserWindow) => void
  private onPageGone?: (win: BrowserWindow) => void

  constructor(private readonly dialog: Pick<Dialog, 'showMessageBox'>) {}

  /** The App page of `win` crashed, or the next one (a reload) has taken over. */
  setOnPageGone(cb: (win: BrowserWindow) => void): void {
    this.onPageGone = cb
  }

  setOnWindowClosed(cb: (win: BrowserWindow) => void): void {
    this.onWindowClosed = cb
  }

  createWindow(opts?: { tabJson?: string; workspaceJson?: string; replace?: boolean }): BrowserWindow {
    const id = globalThis.crypto.randomUUID().slice(0, 8)
    const win = new BrowserWindow({
      width: 1200,
      height: 800,
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 12, y: 12 },
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        preload: join(__dirname, '../preload/index.js'),
      },
    })

    guardAppWindow(win.webContents, () => [this.loadedUrls.get(win), this.pendingUrls.get(win)].filter((u): u is string => !!u))

    this.windows.set(id, win)

    // Load bundled SPA (dev server can be activated via Settings > Development)
    this.loadSPA(win)

    // If tab data provided, send after SPA signals ready
    const pendingHandlers: Array<(event: Electron.IpcMainEvent) => void> = []

    if (opts?.tabJson) {
      const replace = opts.replace ?? false
      const handler = (event: Electron.IpcMainEvent) => {
        if (event.sender === win.webContents) {
          win.webContents.send('tab:received', opts.tabJson, replace)
          ipcMain.removeListener('spa:ready', handler)
        }
      }
      pendingHandlers.push(handler)
      ipcMain.on('spa:ready', handler)
    }

    if (opts?.workspaceJson) {
      const replace = opts.replace ?? false
      const handler = (event: Electron.IpcMainEvent) => {
        if (event.sender === win.webContents) {
          win.webContents.send('workspace:received', opts.workspaceJson, replace)
          ipcMain.removeListener('spa:ready', handler)
        }
      }
      pendingHandlers.push(handler)
      ipcMain.on('spa:ready', handler)
    }

    let crashes = 0
    let asking = false
    let upSince: number | undefined // of the page there is; none from a crash until the next one has taken over
    const lasted = () => upSince !== undefined && performance.now() - upSince >= CRASH_LOOP_MS
    win.webContents.on('render-process-gone', (_event, details) => {
      console.error(`[WindowManager] renderer crashed: ${details.reason}`)
      crashes = lasted() ? 0 : crashes + 1
      upSince = undefined
      // Not inside the event: loading a page there takes the whole App down (Electron 41).
      setImmediate(() => {
        if (win.isDestroyed()) return
        this.onPageGone?.(win)
        if (asking) return
        if (crashes < MAX_CRASHES) return this.loadSPA(win)
        asking = true
        void this.askAfterCrashes(win).catch((err) => {
          console.error('[WindowManager] could not ask after the crashes:', err)
          return false
        }).then((again) => {
          asking = false
          if (!again) return
          crashes = 0
          this.loadSPA(win)
        })
      })
    })
    // Every way to reload, once the next document has taken over. An error page does too, and says so in its own event (as ReadyWindows).
    win.webContents.on('did-navigate', () => {
      if (lasted()) crashes = 0
      upSince = performance.now()
      this.onPageGone?.(win)
    })
    win.webContents.on('did-fail-provisional-load', (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== ERR_ABORTED) this.onPageGone?.(win)
    })

    win.on('closed', () => {
      for (const h of pendingHandlers) ipcMain.removeListener('spa:ready', h)
      this.onWindowClosed?.(win)
      this.windows.delete(id)
    })

    return win
  }

  /** True: load the page again. The page, and the language chosen in it, is gone: the system's language it is. */
  private async askAfterCrashes(win: BrowserWindow): Promise<boolean> {
    // Not getLocale(): that one said en-US on a Mac set to Chinese.
    const zh = app.getPreferredSystemLanguages()[0]?.startsWith('zh')
    const { response } = await this.dialog.showMessageBox(win, {
      type: 'error',
      message: zh ? '畫面停止運作' : 'Page crashed',
      buttons: zh ? ['重新載入', '結束 Purdex'] : ['Reload', 'Quit Purdex'],
      defaultId: 0,
      cancelId: 0, // also what a window closed meanwhile may answer: never Quit
    })
    if (win.isDestroyed()) return false
    if (response === 1) app.quit()
    return response === 0
  }

  private static readonly DEV_SERVER = 'http://100.64.0.2:5174'

  loadSPA(win: BrowserWindow): void {
    this.load(win, BUNDLED_URL)
  }

  private async load(win: BrowserWindow, url: string): Promise<void> {
    this.pendingUrls.set(win, url)
    try {
      await win.loadURL(url)
      this.loadedUrls.set(win, url)
    } finally {
      if (this.pendingUrls.get(win) === url) this.pendingUrls.delete(win)
    }
  }

  reloadSPA(webContents: Electron.WebContents): void {
    const win = BrowserWindow.fromWebContents(webContents)
    if (win && !win.isDestroyed()) this.loadSPA(win)
  }

  async forceLoadSPA(webContents: Electron.WebContents, mode: 'dev' | 'bundled'): Promise<void> {
    const win = BrowserWindow.fromWebContents(webContents)
    if (!win || win.isDestroyed()) return
    if (mode === 'dev') {
      // Verify dev server is reachable before navigating — loadURL navigates
      // immediately, so a failure would strand the user on an error page.
      const res = await fetch(WindowManager.DEV_SERVER, { signal: AbortSignal.timeout(2000) })
      if (!res.ok) throw new Error(`Dev server responded with ${res.status}`)
      await this.load(win, WindowManager.DEV_SERVER)
    } else if (mode === 'bundled') {
      await this.load(win, BUNDLED_URL)
    }
  }

  closeWindow(windowId: string): void {
    const win = this.windows.get(windowId)
    if (win && !win.isDestroyed()) {
      win.close()
    }
  }

  getAll(excludeWebContents?: Electron.WebContents): WindowInfo[] {
    const excludeWin = excludeWebContents ? BrowserWindow.fromWebContents(excludeWebContents) : null
    return Array.from(this.windows.entries())
      .filter(([, win]) => !win.isDestroyed() && !win.webContents.isCrashed() && win !== excludeWin)
      .map(([id, win]) => ({ id, title: win.getTitle() || 'Purdex' }))
  }

  getAllWindows(): BrowserWindow[] {
    return Array.from(this.windows.values()).filter((w) => !w.isDestroyed())
  }

  showOrCreate(): void {
    const wins = this.getAllWindows()
    if (wins.length > 0) {
      const win = wins[0]
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    } else {
      this.createWindow()
    }
  }

  handleTearOff(tabJson: string): void {
    this.createWindow({ tabJson, replace: true })
  }

  handleMerge(tabJson: string, targetWindowId: string): void {
    const target = this.windows.get(targetWindowId)
    if (target && !target.isDestroyed()) {
      target.webContents.send('tab:received', tabJson)
      target.show()
      target.focus()
    }
  }

  handleTearOffWorkspace(payload: string): void {
    this.createWindow({ workspaceJson: payload, replace: true })
  }

  handleMergeWorkspace(payload: string, targetWindowId: string): boolean {
    const target = this.windows.get(targetWindowId)
    if (!target || target.isDestroyed() || target.webContents.isCrashed()) return false // the caller keeps it
    target.webContents.send('workspace:received', payload)
    target.show()
    target.focus()
    return true
  }
}
