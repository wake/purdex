import { ipcMain, BrowserWindow, session, shell, type IpcMainInvokeEvent } from 'electron'
import { isAllowedUrl, logUrlError } from './browser-view-manager'
import type { BrowserViewManager } from './browser-view-manager'
import type { MiniWindowManager } from './mini-browser-window'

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

/** True only for the top frame of an App window: not a guest view, and not a window a guest opened. */
export function isAppSender(event: IpcMainInvokeEvent): boolean {
  const { sender } = event
  // Read once, on entry: it turns null after a navigation or destroy, and so may mainFrame.
  const frame = event.senderFrame
  return BrowserWindow.fromWebContents(sender)?.webContents === sender
    && sender.session === session.defaultSession
    && frame !== null && frame === sender.mainFrame
}

const isPaneId = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 128
// Chromium's own limit, so no page that could load is refused here.
const MAX_URL_LENGTH = 2 * 1024 * 1024
const isWebUrl = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_URL_LENGTH && isAllowedUrl(v)

export function registerBrowserViewIpc(
  manager: BrowserViewManager,
  miniWindowManager: MiniWindowManager,
): void {
  // Every channel an App page calls is registered through these, so none can miss the sender check.
  const handle = (channel: string, run: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event, ...args) => (isAppSender(event) ? run(event, ...args) : undefined))
  }
  const handlePane = (channel: string, run: (paneId: string) => void) => {
    handle(channel, (_event, paneId) => {
      if (isPaneId(paneId)) run(paneId)
    })
  }

  // --- Existing handlers (moved from main.ts) ---

  handle('browser-view:open', (event, url, paneId) => {
    if (!isWebUrl(url) || !isPaneId(paneId)) return
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win) manager.open(win, url, paneId)
  })

  handlePane('browser-view:close', (paneId) => manager.background(paneId))

  handle('browser-view:navigate', (_event, paneId, url) => {
    if (isPaneId(paneId) && isWebUrl(url)) manager.navigate(paneId, url)
  })

  handle('browser-view:resize', (_event, paneId, boundsJson) => {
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
  handlePane('browser-view:destroy', (paneId) => manager.destroy(paneId))

  // --- Mini browser window ---

  handle('browser-view:open-mini-window', (event, url) => {
    if (!isWebUrl(url)) return
    const parentWin = BrowserWindow.fromWebContents(event.sender)
    if (parentWin) miniWindowManager.open(parentWin, url)
  })

  handlePane('browser-view:move-to-tab', (paneId) => miniWindowManager.moveToTab(paneId))

  // Open a URL in the OS default browser. Scheme-guarded (http/https only) so a
  // stray token can never hand file:// or a custom scheme to the OS handler.
  // Always resolves (failures are caught + logged), so the renderer's invoke
  // never rejects.
  handle('shell:open-external', (_event, url) => (isWebUrl(url) ? openAllowedExternalUrl(url) : undefined))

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

    if (shiftKey) {
      // Shift+Click inside a browser pane → OS default browser (consistent with
      // terminal-link shift+click). Plain click still opens an in-app tab.
      // Fire-and-forget; the helper catches so there is no unhandled rejection.
      void openAllowedExternalUrl(url)
    } else {
      // Notify parent window SPA to open new browser tab
      try {
        entry.window.webContents.send('browser-view:open-in-tab', url)
      } catch { /* window may be closed */ }
    }
  })
}
