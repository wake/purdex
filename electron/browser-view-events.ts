// What a pane's page did: failed, committed, or moved within itself: kept on the entry, then pushed. Or took the keyboard: only told.
import { pageFocused } from './browser-focus'
import { hostError, isHttpsLoopback, type HostSessions } from './browser-view-load'
import type { ViewEntry } from './browser-view-manager'

/** Returns what takes the listeners off again. */
export function watchPage(entry: ViewEntry, hosts: HostSessions, pushState: () => void): () => void {
  // Push state updates to the SPA in the owning window
  const { view, hostId } = entry
  const wc = view.webContents
  // The committed document is the proxy's refusal, not a page: moving within it shows nothing.
  let refused = false
  const owner = () => (entry.own ?? entry.loaded)?.from
  // -3 (ERR_ABORTED): the user stopped the load or a newer navigation replaced it.
  const onFailLoad = (_e: unknown, code: number, _desc: string, failedUrl: string, isMainFrame: boolean) => {
    if (!isMainFrame || code === -3) return
    // The proxy refuses it before any tunnel: links, redirects and history end up here.
    entry.error = hostId && isHttpsLoopback(failedUrl) ? hostError(failedUrl, 'https-loopback') : { code, url: failedUrl }
    entry.failedFrom = owner()
    view.setVisible(false)
    pushState()
  }
  // Cleared only here: a load that starts and is stopped leaves Chromium's blank error page in the view.
  const onNavigate = (_e?: unknown, _url?: string, _status?: number, statusText = '') => {
    // The proxy's 502 arrives as a page; a dev server's own 502 has no reason in it and is shown.
    const reason = hostId ? hosts.reasonOf(hostId, statusText) : undefined
    refused = !!reason
    if (reason) {
      entry.error = hostError(wc.getURL(), reason)
      entry.failedFrom = owner()
      view.setVisible(false)
      return pushState()
    }
    entry.error = null
    const from = owner()
    if (from !== undefined) entry.loaded = { url: wc.getURL(), from }
    view.setVisible(true)
    pushState()
  }
  const onNavigateInPage = (_e: unknown, pageUrl: string, isMainFrame: boolean) => {
    // An earlier failure never left this document, and the url asked for since turned out to be a place in it.
    const next = entry.error?.next
    const arrived = isMainFrame && !entry.pending && !!next && new URL(next).href === pageUrl
    if (refused) {
      // Chromium only moved within the refusal, so nothing asked the host again.
      if (arrived) {
        entry.own &&= { ...entry.own } // the reload takes over from the load asked for, which then ends as replaced
        wc.reload()
      }
      return pushState()
    }
    if (arrived) {
      entry.error = null
      view.setVisible(true)
    }
    // Still the same document, so still the same content's, whatever url it takes: a swap that answers 204 leaves it
    // in place. Arriving where asked is as much that load's as a commit would be.
    const from = arrived ? entry.failedFrom : entry.loaded?.from ?? (entry.pending ? undefined : entry.from)
    if (isMainFrame && from !== undefined) entry.loaded = { url: pageUrl, from }
    pushState()
  }
  const onFocus = () => pageFocused(entry)
  wc.on('focus', onFocus)
  wc.on('did-fail-load', onFailLoad)
  wc.on('did-navigate', onNavigate)
  wc.on('did-navigate-in-page', onNavigateInPage)
  wc.on('did-start-loading', pushState)
  wc.on('did-stop-loading', pushState)
  wc.on('page-title-updated', pushState)

  return () => {
    wc.off('focus', onFocus)
    wc.off('did-fail-load', onFailLoad)
    wc.off('did-navigate', onNavigate)
    wc.off('did-navigate-in-page', onNavigateInPage)
    wc.off('did-start-loading', pushState)
    wc.off('did-stop-loading', pushState)
    wc.off('page-title-updated', pushState)
  }
}
