// Who gets the keyboard: a pane's page, or the App page around it.
import type { BrowserViewManager } from './browser-view-manager'

type Entry = NonNullable<ReturnType<BrowserViewManager['getEntry']>>

/** Unless that would steal the keyboard or the page is not on show. */
export function focusPage(entry: Entry): void {
  const { view, window, state, error } = entry
  if (state !== 'active' || error || window.isDestroyed() || !window.isFocused()) return
  const wc = view.webContents
  if (wc && !wc.isDestroyed()) wc.focus()
}

export function focusApp({ window }: Entry): void {
  if (window.isDestroyed() || window.webContents.isDestroyed() || !window.isFocused()) return
  window.webContents.focus()
}

/** Before a page is closed: the keyboard would go with it. Only its own, as the page of another pane may have it. */
export function leavePage(entry: Entry): void {
  const wc = entry.view.webContents
  if (wc && !wc.isDestroyed() && wc.isFocused()) focusApp(entry)
}

/** The App's own record of the pane used last hears only its HTML, not a click in a page. A mini window has no panes. */
export function pageFocused({ paneId, window, tabWindow }: Entry): void {
  if (window !== tabWindow || window.isDestroyed() || window.webContents.isDestroyed()) return
  window.webContents.send('browser-view:focused', paneId)
}
