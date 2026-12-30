// The pane's "⋯" menu. Native, because the page's WebContentsView paints over anything the App page draws below the toolbar.
import { Menu, clipboard, type BrowserWindow, type WebContents } from 'electron'
import { isAllowedUrl } from './browser-url'
import { wantedUrl } from './browser-view-load'
import { isLoopbackUrl } from './loopback-url'
import type { BrowserViewManager } from './browser-view-manager'
import type { MiniWindowManager } from './mini-browser-window'

// Same wording as en.json; the mini window sends no English labels.
const DEFAULT_LABELS = {
  openExternal: 'Open in browser',
  copyUrl: 'Copy URL',
  popOut: 'Open in mini browser',
  moveToTab: 'Open in main window',
  devTools: 'Developer Tools',
}

/** `at` and `labels` come from the page; the url never does. */
export function showBrowserMenu(
  entry: NonNullable<ReturnType<BrowserViewManager['getEntry']>>,
  win: BrowserWindow,
  at: unknown,
  labels: unknown,
  miniWindows: MiniWindowManager,
  openExternal: (url: string) => Promise<void>,
): void {
  if (entry.window !== win) return
  const { x, y } = (at ?? {}) as Record<string, unknown>
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return
  const { width, height } = win.getContentBounds()
  const inside = (v: number, max: number) => Math.min(Math.max(Math.round(v), 0), max) || 0 // not -0

  const given = (labels ?? {}) as Record<string, unknown>
  const label = (key: keyof typeof DEFAULT_LABELS) => {
    const v = given[key]
    return typeof v === 'string' && v.length >= 1 && v.length <= 200 ? v : DEFAULT_LABELS[key]
  }

  const current = (wc: WebContents) => wantedUrl(entry, wc.getURL() || entry.url)
  // The system browser would take a host pane's localhost for the Mac's.
  const macCannot = (url: string) => !!entry.hostId && isLoopbackUrl(url)

  // Read at click time: the view may have navigated, or gone, while the menu was open.
  const onPage = (run: (wc: WebContents, url: string) => void) => () => {
    const wc = entry.view.webContents
    if (!wc || wc.isDestroyed()) return
    run(wc, current(wc))
  }
  const onWebPage = (run: (url: string) => void) => onPage((_wc, url) => { if (isAllowedUrl(url)) run(url) })

  Menu.buildFromTemplate([
    {
      label: label('openExternal'),
      ...(entry.hostId && { enabled: !macCannot(current(entry.view.webContents)) }),
      click: onWebPage((url) => { if (!macCannot(url)) void openExternal(url) }),
    },
    { label: label('copyUrl'), click: onPage((_wc, url) => clipboard.writeText(url)) },
    entry.tabWindow !== entry.window
      ? { label: label('moveToTab'), click: onWebPage(() => miniWindows.moveToTab(entry.paneId)) }
      : { label: label('popOut'), click: onWebPage((url) => miniWindows.open(win, url, ...((entry.hostId ? [entry.hostId] : []) as [string?]))) },
    { type: 'separator' },
    { label: label('devTools'), click: onPage((wc) => wc.openDevTools({ mode: 'detach' })) },
  ]).popup({ window: win, x: inside(x, width), y: inside(y, height) })
}
