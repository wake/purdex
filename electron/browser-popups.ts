// What one pane's page may open, and how often.
import { BrowserWindow, type BrowserWindowConstructorOptions, type WebContents } from 'electron'
import { BROWSER_PARTITION } from './browser-session'
import { isAllowedUrl, logUrlError } from './browser-url'

const WINDOW_MS = 10_000
// Far above a person's hand: it only stops a compromised renderer from flooding the link-click channel.
const MAX_CLICKS = 30
const MAX_TABS = 5
const MAX_POPUPS = 3

export function limiter(max: number): () => boolean {
  const times: number[] = []
  return () => {
    const now = Date.now()
    while (times.length > 0 && now - times[0] >= WINDOW_MS) times.shift()
    if (times.length >= max) return false
    times.push(now)
    return true
  }
}

// The `features` string as Electron splits it. Its own options are no use: they default to 800x600.
function parseFeatures(features: string): Record<string, string | undefined> {
  return Object.fromEntries(features.split(',').map((pair) => pair.split('=').map((s) => s.trim())))
}

function clamp(written: string | undefined, min: number, max: number, fallback: number): number {
  const n = parseInt(written ?? '', 10)
  return Number.isNaN(n) ? fallback : Math.min(max, Math.max(min, n))
}

/** The url each popup was opened for. */
export const openedUrls = new WeakMap<BrowserWindow, string>()

function openPopup(url: string, features: Record<string, string | undefined>, options: BrowserWindowConstructorOptions): BrowserWindow {
  // None for some opens (a scripted Shift-click): then nothing puts the window in the browser session or loads it.
  const guest = (options as { webContents?: WebContents }).webContents
  const win = new BrowserWindow({
    width: clamp(features.width, 320, 1200, 500),
    height: clamp(features.height, 240, 900, 600),
    title: 'about:blank',
    ...(guest
      ? { webPreferences: options.webPreferences, webContents: guest }
      : { webPreferences: { partition: BROWSER_PARTITION, sandbox: true, contextIsolation: true } }),
  })
  const wc = win.webContents

  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', (event, to) => {
    if (!isAllowedUrl(to)) event.preventDefault()
  })
  wc.on('will-redirect', (details) => {
    if (details.isMainFrame && !isAllowedUrl(details.url)) details.preventDefault()
  })
  // The title is the only address the user sees, so the page does not get to write it.
  wc.on('did-navigate', (_event, to) => win.setTitle(isAllowedUrl(to) ? new URL(to).origin : 'about:blank'))
  // Without this a page's beforeunload handler makes the window impossible to close.
  wc.on('will-prevent-unload', (event) => event.preventDefault())
  // window.moveTo and resizeTo: the page chose its size once, within limits.
  wc.on('content-bounds-updated', (event) => event.preventDefault())
  win.on('page-title-updated', (event) => event.preventDefault())
  // The App menu's Cmd-W is a message to the SPA, which a popup never gets.
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key.toLowerCase() !== 'w') return
    if (!input.meta || input.control || input.alt || input.shift) return
    event.preventDefault()
    win.close()
  })

  if (!guest) wc.loadURL(url).catch((err) => logUrlError('[browser-popup] loadURL failed:', url, err))
  return win
}

export interface PageWindows {
  /** Ask before acting on a link the user clicked: false from the 31st within 10 seconds. */
  allowClick(): boolean
  hasPopup(): boolean
  popupOf(wc: WebContents): BrowserWindow | undefined
}

export function attachPageWindows(wc: WebContents, openTab: (url: string) => void): PageWindows {
  const allowTab = limiter(MAX_TABS)
  const popups = new Set<BrowserWindow>()

  wc.setWindowOpenHandler(({ url, disposition, features }) => {
    if (disposition === 'foreground-tab' || disposition === 'background-tab') {
      if (isAllowedUrl(url) && allowTab()) openTab(url)
    } else if (disposition === 'new-window' && (url === 'about:blank' || isAllowedUrl(url))) {
      const written = parseFeatures(features)
      // Electron merges every written key into the options, this one over the guest's webContents.
      if (popups.size < MAX_POPUPS && !('webContents' in written)) {
        return {
          action: 'allow',
          createWindow: (options) => {
            const win = openPopup(url, written, options)
            popups.add(win)
            openedUrls.set(win, url)
            win.on('closed', () => popups.delete(win))
            return win.webContents
          },
        }
      }
    }
    return { action: 'deny' }
  })
  // Electron closes a popup with its opener only when it created the popup's webContents.
  wc.once('destroyed', () => {
    for (const win of popups) if (!win.isDestroyed()) win.destroy()
  })

  return {
    allowClick: limiter(MAX_CLICKS),
    hasPopup: () => popups.size > 0,
    popupOf: (of) => [...popups].find((win) => !win.isDestroyed() && win.webContents === of),
  }
}
