import { isHostId } from './loopback-url'

/**
 * Whether a browser pane with this host can have a view of its own. When it cannot, a view left under its pane id
 * belongs to what the pane showed before (possibly this Mac's localhost), so nothing may ask, record or steer it.
 * Main refuses a malformed host id, and a host pane has no fallback to openBrowserView.
 */
export function canOpenBrowserPane(hostId: string | undefined): boolean {
  const api = window.electronAPI
  if (hostId === undefined) return typeof api?.openBrowserView === 'function'
  return isHostId(hostId) && typeof api?.openHostBrowserView === 'function'
}
