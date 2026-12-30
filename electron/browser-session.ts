import { session, type DownloadItem, type Event, type Session, type WebContents } from 'electron'

export const BROWSER_PARTITION = 'persist:browser'

// Web pages get nothing by default. These two read none of the user's data, and ordinary pages break without them.
const ALLOWED_PERMISSIONS = new Set(['fullscreen', 'clipboard-sanitized-write'])

const installed = new Map<string, Session>()

export function ensureBrowserSession(partition: string, onWillDownload: (event: Event, item: DownloadItem, wc: WebContents) => void): Session {
  const known = installed.get(partition)
  if (known) return known
  const ses = session.fromPartition(partition)
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)))
  ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission))
  ses.on('will-download', onWillDownload)
  installed.set(partition, ses)
  return ses
}
