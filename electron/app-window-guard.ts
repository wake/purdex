import type { WebContents } from 'electron'
import { isAllowedUrl } from './browser-view-manager'
import { openAllowedExternalUrl } from './browser-view-ipc'

/** True when `target` is the App's own page: same origin for a dev server, same protocol/host/path for a packaged (opaque-origin) URL. */
export function isOwnAppNavigation(target: string, appUrl: string): boolean {
  try {
    const t = new URL(target)
    const a = new URL(appUrl)
    if (a.protocol === 'http:' || a.protocol === 'https:') return t.origin === a.origin
    return t.protocol === a.protocol && t.host === a.host && t.pathname === a.pathname
  } catch {
    return false
  }
}

/** An App window never opens another Electron window and never leaves its own page; http(s) window.open goes to the OS browser. */
export function guardAppWindow(wc: Pick<WebContents, 'setWindowOpenHandler' | 'on'>, appUrl: () => string): void {
  wc.setWindowOpenHandler(({ url }) => {
    if (isAllowedUrl(url)) void openAllowedExternalUrl(new URL(url).href)
    return { action: 'deny' }
  })
  wc.on('will-navigate', (event, url) => {
    if (!isOwnAppNavigation(url, appUrl())) event.preventDefault()
  })
}
