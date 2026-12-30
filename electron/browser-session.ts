import { session, type DownloadItem, type Event, type WebContents } from 'electron'

export const BROWSER_PARTITION = 'persist:browser'

// Web pages get nothing by default. These two read none of the user's data, and ordinary pages break without them.
const ALLOWED_PERMISSIONS = new Set(['fullscreen', 'clipboard-sanitized-write'])

let installed = false

export function ensureBrowserSession(onWillDownload: (event: Event, item: DownloadItem, wc: WebContents) => void): void {
  if (installed) return
  const ses = session.fromPartition(BROWSER_PARTITION)
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)))
  ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission))
  ses.on('will-download', onWillDownload)
  installed = true
}
