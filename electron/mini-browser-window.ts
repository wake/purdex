import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'
import type { BrowserViewManager } from './browser-view-manager'
import { guardAppWindow } from './app-window-guard'

const MINI_URL = 'app://./mini-browser.html'

interface MiniWindowEntry {
  window: BrowserWindow
  paneId: string
  parentWindow: BrowserWindow
  hostId?: string
}

export class MiniWindowManager {
  private entries = new Map<string, MiniWindowEntry>()
  private nextId = 0
  /** Every kind of window, the last focused first. */
  private focused: BrowserWindow[] = []

  constructor(
    private viewManager: BrowserViewManager,
    /** The open main windows whose SPA has said it is ready. */
    private mainWindows: () => BrowserWindow[],
  ) {
    app.on('browser-window-focus', (_event, win) => {
      this.focused = [win, ...this.focused.filter((w) => w !== win && !w.isDestroyed())]
    })
  }

  open(parentWindow: BrowserWindow, url: string, hostId?: string): void {
    const paneId = `mini-${++this.nextId}`

    const win = new BrowserWindow({
      width: 800,
      height: 600,
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 12, y: 12 },
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        preload: join(__dirname, '../preload/index.js'),
      },
    })
    // Same preload as the main window: it never opens a window and never leaves its own page.
    guardAppWindow(win.webContents, () => [MINI_URL])

    this.entries.set(paneId, { window: win, paneId, parentWindow, hostId })

    // Create WebContentsView immediately — start loading URL in parallel with SPA
    this.viewManager.open(win, url, paneId, parentWindow, undefined, hostId)

    // Load mini browser SPA entry (runs in parallel with URL load above)
    const query = `?paneId=${encodeURIComponent(paneId)}`
    if (!win.isDestroyed()) win.loadURL(`${MINI_URL}${query}`)

    // Cleanup on window close
    win.on('closed', () => {
      this.viewManager.destroy(paneId, win)
      this.entries.delete(paneId)
    })
  }

  moveToTab(paneId: string): void {
    const entry = this.entries.get(paneId)
    if (!entry) return

    const state = this.viewManager.getCurrentState(paneId)
    const url = state?.url
    if (!url) return  // View not yet loaded — nothing to move

    // Notify the parent window's SPA to open a new tab; once that window is gone, the main window used last
    try {
      const target = entry.parentWindow.isDestroyed() ? this.lastMainWindow() : entry.parentWindow
      if (!target) return
      target.webContents.send('browser-view:open-in-tab', url, ...(entry.hostId ? [entry.hostId] : []))
    } catch { return } // no window took the page: keep it here (#4405)

    // Close mini window (triggers 'closed' event → cleanup)
    if (!entry.window.isDestroyed()) {
      entry.window.close()
    }
  }

  private lastMainWindow(): BrowserWindow | undefined {
    // Loading again (a reload, a crash): nothing listens yet, and a tab sent there would be lost.
    const open = this.mainWindows().filter((win) => !win.webContents.isLoadingMainFrame())
    return this.focused.find((win) => open.includes(win)) ?? open.at(-1)
  }

  closeAll(): void {
    for (const entry of this.entries.values()) {
      if (!entry.window.isDestroyed()) {
        entry.window.close()
      }
    }
  }
}
