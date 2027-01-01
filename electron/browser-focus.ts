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
