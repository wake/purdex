import { ipcMain, BrowserWindow, shell } from 'electron'
import { appIpc } from './app-ipc'
import { isAllowedUrl, logUrlError } from './browser-url'
import { isHostId } from './loopback-url'
import type { BrowserViewManager } from './browser-view-manager'
import type { MiniWindowManager } from './mini-browser-window'
import { choosePickTarget } from './browser-pick-menu'
import { showBrowserMenu } from './browser-view-menu'
import { closeFind } from './browser-find'
import { focusApp, focusPage, leavePage } from './browser-focus'
import { pageAddress } from './browser-pick-result'

// Open a URL in the OS default browser, scheme-guarded and never rejecting.
// shell.openExternal can reject (no OS handler, platform failure); we catch so
// neither the fire-and-forget link-click path nor the ipcMain.handle path can
// surface an unhandled promise rejection in the main process.
export async function openAllowedExternalUrl(url: string): Promise<void> {
  if (!isAllowedUrl(url)) return
  try {
    await shell.openExternal(url)
  } catch (err) {
    logUrlError('[browser-view] shell.openExternal failed:', url, err)
  }
}

const isPaneId = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 128
const MAX_FIND_LENGTH = 1000
// Chromium's own limit, so no page that could load is refused here.
const MAX_URL_LENGTH = 2 * 1024 * 1024
const isWebUrl = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_URL_LENGTH && isAllowedUrl(v)
// The pane content's url; an older SPA sends none.
const isFrom = (v: unknown): v is string | undefined => v === undefined || isWebUrl(v)

export function registerBrowserViewIpc(
  manager: BrowserViewManager,
  miniWindowManager: MiniWindowManager,
): void {
  const handlePane = (channel: string, run: (paneId: string) => void) => {
    appIpc.handle(channel, (_event, paneId) => {
      if (isPaneId(paneId)) run(paneId)
    })
  }

  // --- Existing handlers (moved from main.ts) ---

  appIpc.handle('browser-view:open', (event, url, paneId, from, hostId) => {
    if (!isWebUrl(url) || !isPaneId(paneId) || !isFrom(from)) return
    // A bad host id is refused, never read as "no host": that would open the Mac's own localhost.
    if (hostId !== undefined && !isHostId(hostId)) return
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win) manager.open(win, url, paneId, win, from, hostId)
  })

  handlePane('browser-view:close', (paneId) => manager.background(paneId))

  appIpc.handle('browser-view:navigate', (_event, paneId, url, from) => {
    if (isPaneId(paneId) && isWebUrl(url) && isFrom(from)) manager.navigate(paneId, url, from)
  })

  appIpc.handle('browser-view:resize', (_event, paneId, boundsJson) => {
    if (!isPaneId(paneId) || typeof boundsJson !== 'string') return
    try {
      const { x, y, width, height } = JSON.parse(boundsJson)
      if (![x, y, width, height].every(Number.isFinite)) return
      manager.resize(paneId, {
        x: Math.round(x) || 0, // not -0, which setBounds cannot take as an int
        y: Math.round(y) || 0,
        width: Math.max(1, Math.round(width)),
        height: Math.max(1, Math.round(height)),
      })
    } catch { /* ignore malformed bounds JSON */ }
  })

  // --- New navigation handlers ---

  handlePane('browser-view:go-back', (paneId) => manager.goBack(paneId))
  handlePane('browser-view:go-forward', (paneId) => manager.goForward(paneId))
  handlePane('browser-view:reload', (paneId) => manager.reload(paneId))
  handlePane('browser-view:stop', (paneId) => manager.stop(paneId))
  handlePane('browser-view:print', (paneId) => manager.print(paneId))
  appIpc.handle('browser-view:destroy', (event, paneId) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || !isPaneId(paneId)) return
    const entry = manager.getEntry(paneId)
    if (entry?.window === win) leavePage(entry)
    manager.destroy(paneId, win)
  })

  // --- Mini browser window ---

  appIpc.handle('browser-view:open-mini-window', (event, url) => {
    if (!isWebUrl(url)) return
    const parentWin = BrowserWindow.fromWebContents(event.sender)
    if (parentWin) miniWindowManager.open(parentWin, url)
  })

  handlePane('browser-view:move-to-tab', (paneId) => miniWindowManager.moveToTab(paneId))
  // The answer to its `browser-view:open-in-tab`, sent by the preload. appIpc lets only an App window's top frame through.
  appIpc.on('browser-view:moved-to-tab', (event, id, opened) => {
    if (typeof id === 'string' && id.length <= 64 && typeof opened === 'boolean') miniWindowManager.moved(event.sender, id, opened)
  })

  appIpc.handle('browser-view:menu', (event, paneId, at, labels) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const entry = isPaneId(paneId) ? manager.getEntry(paneId) : undefined
    if (win && entry) showBrowserMenu(entry, win, at, labels, miniWindowManager, openAllowedExternalUrl)
  })

  // Only for a tab's pane, asked by the window showing it: a mini window has no find bar or pick button.
  const handleTabPane = (channel: string, run: (entry: NonNullable<ReturnType<BrowserViewManager['getEntry']>>, ...args: unknown[]) => unknown) => {
    appIpc.handle(channel, (event, paneId, ...args) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      const entry = isPaneId(paneId) ? manager.getEntry(paneId) : undefined
      return win && entry && entry.window === win && entry.tabWindow === entry.window ? run(entry, ...args) : null
    })
  }
  handleTabPane('browser-view:find', (entry, text, forward) => {
    if (typeof text === 'string' && text.length <= MAX_FIND_LENGTH && typeof forward === 'boolean') entry.find.find(text, forward)
  })
  handleTabPane('browser-view:find-close', closeFind)
  handleTabPane('browser-view:focus', (entry, page) => {
    if (page === true) focusPage(entry)
    else if (page === false) focusApp(entry)
  })
  handleTabPane('browser-view:pick', (entry, on) => {
    if (on === true) entry.pick.start()
    else if (on === false) entry.pick.stop()
  })
  handleTabPane('browser-view:pick-target', (entry, targets, copy) => {
    const win = entry.window
    return choosePickTarget(win, targets, copy, () => manager.getEntry(entry.paneId) === entry && entry.window === win)
  })

  // Download rows: only the window showing the pane. The path of a saved file is looked up here, never sent in.
  const handleDownload = (channel: string, run: (paneId: string, id: number) => void) => {
    appIpc.handle(channel, (event, paneId, id) => {
      const win = BrowserWindow.fromWebContents(event.sender)
      const entry = isPaneId(paneId) ? manager.getEntry(paneId) : undefined
      if (win && entry && entry.window === win && Number.isInteger(id)) run(entry.paneId, id as number)
    })
  }
  handleDownload('browser-view:download-show', (paneId, id) => manager.downloads.show(paneId, id))
  handleDownload('browser-view:download-dismiss', (paneId, id) => manager.downloads.dismiss(paneId, id))

  // Open a URL in the OS default browser. Scheme-guarded (http/https only) so a
  // stray token can never hand file:// or a custom scheme to the OS handler.
  // Always resolves (failures are caught + logged), so the renderer's invoke
  // never rejects.
  appIpc.handle('shell:open-external', (_event, url) => (isWebUrl(url) ? openAllowedExternalUrl(url) : undefined))

  // --- State request (SPA loaded after view was created) ---

  handlePane('browser-view:request-state', (paneId) => manager.pushStateNow(paneId))

  // --- Link click from WebContentsView preload ---

  // Sent by web pages, the reverse trust direction: only a registered view, and the payload is untrusted.
  ipcMain.on('browser-view:link-click', (event, data: unknown) => {
    const entry = manager.getEntryByWebContents(event.sender)
    if (!entry) return
    if (typeof data !== 'object' || data === null) return
    const { url, shiftKey } = data as Record<string, unknown>
    if (!isWebUrl(url) || typeof shiftKey !== 'boolean') return
    if (!entry.pageWindows.allowClick()) return

    if (shiftKey) {
      // Shift+Click inside a browser pane → OS default browser (consistent with
      // terminal-link shift+click). Plain click still opens an in-app tab.
      // Fire-and-forget; the helper catches so there is no unhandled rejection.
      void openAllowedExternalUrl(url)
    } else {
      manager.openTab(entry, url)
    }
  })

  // Also from the page's process. The pick takes only the answer it asked for; where it came from is main's to say.
  ipcMain.on('browser-view:picked', (event, data: unknown) => {
    const entry = manager.getEntryByWebContents(event.sender)
    if (entry?.state !== 'active') return
    const element = entry.pick.take(event.senderFrame, data)
    const page = element && pageAddress(event.sender.getURL())
    const { window, paneId, hostId } = entry
    if (!page || window.isDestroyed() || window.webContents.isDestroyed()) return
    // Not from behind another window or App.
    if (window.isFocused()) window.webContents.focus()
    window.webContents.send('browser-view:picked', paneId, { page, hostId, element })
  })
}
