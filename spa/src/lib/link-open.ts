import { openBrowserTab } from './open-browser-tab'

export interface LinkOpenDeps {
  openBrowserTab: (url: string) => void
  // Open in the OS default browser (Electron shell.openExternal).
  openExternal: (url: string) => void
}

/** Where a clicked http(s) link opens: a plain click → an in-app browser tab beside the active one; Shift or Cmd → the OS default browser. Any other scheme opens nothing (false). */
export function openLinkByClick(url: string, e: { shiftKey: boolean; metaKey: boolean }, deps: LinkOpenDeps): boolean {
  // Re-checked here so a bad matcher token never reaches openExternal / a browser tab as `javascript:` or `data:`.
  if (!url.startsWith('http://') && !url.startsWith('https://')) return false
  if (e.shiftKey || e.metaKey) deps.openExternal(url)
  else deps.openBrowserTab(url)
  return true
}

export const appLinkDeps: LinkOpenDeps = {
  openBrowserTab,
  openExternal: (url) => window.electronAPI?.openExternalUrl(url),
}
