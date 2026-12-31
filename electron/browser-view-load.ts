// What a pane's view is asked to load. A host pane's page waits for that host's proxy first.
import type { BrowserHostSessions } from './browser-host-session'
import type { HostErrorReason } from './browser-tunnel'
import { logUrlError } from './browser-url'
import type { ViewEntry } from './browser-view-manager'
import { isLoopbackUrl } from './loopback-url'

export type HostSessions = Pick<BrowserHostSessions, 'prepare' | 'reasonOf'>

export interface LoadError {
  code: number
  url: string
  /** Set for what a host pane's own connection ran into; a retry then has to prepare again. */
  reason?: HostErrorReason | 'other'
  /** Asked for since, with this failure still on show; a retry goes here. */
  next?: string
}

export const isHttpsLoopback = (url: string): boolean => isLoopbackUrl(url) && new URL(url).protocol === 'https:'

// The codes are for screens that know no reason: the mini window, an older SPA.
export function hostError(url: string, reason: HostErrorReason | 'other'): LoadError {
  return { code: reason === 'port-closed' ? -102 : -2, url, reason }
}

/** The url this pane is asking for, which the view may not be on; `shown` when the two cannot differ. */
export function wantedUrl(entry: Pick<ViewEntry, 'pending' | 'error'>, shown: string): string {
  return entry.pending?.url ?? (entry.error?.reason ? entry.error.next ?? entry.error.url : shown)
}

/** Whose page `wantedUrl` is: after going back it may be the previous content's. */
export function wantedFrom(entry: Pick<ViewEntry, 'pending' | 'error' | 'failedFrom' | 'from'>): string {
  return entry.pending?.from ?? (entry.error ? entry.failedFrom : undefined) ?? entry.from
}

/** `from`: whose page `url` is. `starting` runs right before the page is asked for. A pane without a host loads at once. */
export function loadPage(entry: ViewEntry, url: string, from: string, hosts: HostSessions, changed: () => void, starting?: () => void): void {
  const wc = entry.view.webContents
  const start = () => {
    starting?.()
    const own = entry.own = { from }
    wc.loadURL(url).catch((err) => {
      // Failed, stopped, answered with no page, or replaced: this comes before the other page commits.
      if (entry.own === own) entry.own = null
      logUrlError('[browser-view] loadURL failed:', url, err)
    })
  }
  const { hostId } = entry
  if (!hostId) return start()

  // A page committing during the wait is still the old content's.
  entry.own = null
  const pending = { url, from }
  entry.pending = isHttpsLoopback(url) ? null : pending
  // A load still running would otherwise commit during the wait and pass for the new content's page.
  wc.stop()
  const fail = (reason: HostErrorReason | 'other') => {
    entry.error = hostError(url, reason)
    entry.failedFrom = from
    entry.view.setVisible(false)
  }
  if (!entry.pending) {
    fail('https-loopback')
    return changed()
  }
  changed()
  void hosts.prepare(hostId)
    .catch(() => ({ ok: false as const, reason: 'other' as const }))
    .then((result) => {
      if (entry.pending !== pending) return
      entry.pending = null
      // Anything but ok never loads: there is no falling back to a direct connection.
      if (!result.ok) fail(result.reason)
      else {
        // Until this page commits, an earlier failure stays on show under its own url.
        if (entry.error?.reason) {
          entry.error = { ...entry.error, next: url }
          entry.failedFrom = from
        }
        start()
      }
      changed()
    })
}
