import { browserHostId } from './browser-pane-open'
import { hostFor, hostUrl } from './loopback-url'
import { openBrowserTab } from './open-browser-tab'

export interface LinkOpenDeps {
  openBrowserTab: (url: string, hostId?: string) => void
  // Open in the OS default browser (Electron shell.openExternal).
  openExternal: (url: string) => void
}

/** Where a clicked http(s) link opens: a plain click → an in-app browser tab beside the active one, on the host `hostId` it came from if it is a loopback address; Shift or Cmd → the OS default browser. Any other scheme opens nothing (false). */
export function openLinkByClick(url: string, e: { shiftKey: boolean; metaKey: boolean }, deps: LinkOpenDeps, hostId?: string | null): boolean {
  // Re-checked here so a bad matcher token never reaches openExternal / a browser tab as `javascript:` or `data:`.
  if (!/^https?:\/\//i.test(url)) return false
  if (e.shiftKey || e.metaKey) deps.openExternal(url)
  else {
    const from = browserHostId(hostId)
    const target = hostUrl(url, from)
    const host = hostFor(target, from)
    if (host === undefined) deps.openBrowserTab(target)
    else deps.openBrowserTab(target, host)
  }
  return true
}

export const appLinkDeps: LinkOpenDeps = {
  openBrowserTab,
  openExternal: (url) => window.electronAPI?.openExternalUrl(url),
}
