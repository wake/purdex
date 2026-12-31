import { app, BrowserWindow, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { BrowserViewManager } from './browser-view-manager'
import { guardAppWindow } from './app-window-guard'

const MINI_URL = 'app://./mini-browser.html'

interface MiniWindowEntry {
  window: BrowserWindow
  paneId: string
  parentWindow: BrowserWindow
  hostId?: string
  /** `url` was sent to `target`, whose page `page` has not answered yet. */
  move?: { id: string; url: string; target: BrowserWindow; page: number | undefined }
}

export class MiniWindowManager {
  private entries = new Map<string, MiniWindowEntry>()
  private nextId = 0
  /** Every kind of window, the last focused first. */
  private focused: BrowserWindow[] = []

  constructor(
    private viewManager: BrowserViewManager,
    /** The open main windows whose SPA is ready to receive. */
    private mainWindows: () => BrowserWindow[],
    /** Which page a window shows: another number once it was replaced. */
    private pageOf: (win: BrowserWindow) => number | undefined,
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

  /** Asks a main window to open the page as a tab. The mini window stays until that window says it did (`moved`, #4490). */
  moveToTab(paneId: string): void {
    const entry = this.entries.get(paneId)
    if (!entry) return
    // Asked already, and whoever has the question will still answer: asking a slow window twice would open the page twice.
    // No time limit for the same reason; a window that hangs for good is closed, and then another one can be asked.
    const { move } = entry
    if (move && !move.target.isDestroyed() && this.pageOf(move.target) === move.page) return

    const state = this.viewManager.getCurrentState(paneId)
    const url = state?.url
    if (!url) return  // View not yet loaded — nothing to move

    // Notify the parent window's SPA to open a new tab; once that window is gone, the main window used last
    try {
      const parent = entry.parentWindow
      const target = parent.isDestroyed() ? this.lastMainWindow() : this.mainWindows().find((win) => win === parent)
      if (!target) return // none, or not ready: keep the page here (#4490)
      const id = randomUUID()
      target.webContents.send('browser-view:open-in-tab', url, entry.hostId, id)
      entry.move = { id, url, target, page: this.pageOf(target) }
    } catch { /* no window took the page: keep it here (#4405) */ }
  }

  /** `sender` answers the request `id`: whether the page is open there. Each request takes one answer, from the window it went to. */
  moved(sender: WebContents, id: string, opened: boolean): void {
    for (const entry of this.entries.values()) {
      const { move } = entry
      if (move?.id !== id || move.target.isDestroyed() || move.target.webContents !== sender) continue
      entry.move = undefined
      // Browsed on while the answer was under way: that page is nowhere else.
      if (!opened || this.viewManager.getCurrentState(entry.paneId)?.url !== move.url) continue
      if (!entry.window.isDestroyed()) entry.window.close() // triggers 'closed' → cleanup
    }
  }

  private lastMainWindow(): BrowserWindow | undefined {
    const open = this.mainWindows()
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
