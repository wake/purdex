// What main keeps of a pane's view, and of one it has let go (a snapshot).
import type { BrowserWindow, WebContentsView } from 'electron'
import type { PageFind } from './browser-find'
import type { PagePick } from './browser-pick'
import type { PageWindows } from './browser-popups'
import type { LoadError } from './browser-view-load'

export interface ViewEntry {
  view: WebContentsView
  paneId: string
  url: string
  /** The host whose loopback this pane shows; fixed for the life of the view. */
  hostId?: string
  /** The load waiting for that host to be ready. Replaced or cleared, it never happens. */
  pending: { url: string; from: string } | null
  /** Whose page the load under way brings (a `from`). Null once it ended or was cancelled: what commits then is still `loaded.from`'s. */
  own: { from: string } | null
  /** Whose page a retry of `error` brings. */
  failedFrom?: string
  window: BrowserWindow
  /** Where the page's new tabs go: a mini window has no tab strip, so its parent. */
  tabWindow: BrowserWindow
  pageWindows: PageWindows
  find: PageFind
  pick: PagePick
  state: 'active' | 'background'
  lastActiveAt: number
  /** When the App page that showed it went away; until the next one asks for it. */
  leftAt?: number
  cleanupListeners?: () => void
  /** Set while the last main-frame load is a failed one; the view is hidden meanwhile. */
  error: LoadError | null
  /** The pane content's url this view is showing pages for; the page itself may have moved on from it. */
  from: string
  /** The last main-frame page that committed; null until one has. A 204, a stop or a failure leaves it. */
  loaded: { url: string; from: string } | null
  /** `from`, once that turned out to be a download and not a page: the SPA then puts New Tab in the pane. */
  downloadOnly?: string
}

export interface Snapshot {
  url: string
  paneId: string
  error: ViewEntry['error']
  from: string
  window: BrowserWindow
  hostId?: string
}
