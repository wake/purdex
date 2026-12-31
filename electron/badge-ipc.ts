// electron/badge-ipc.ts — wires the Dock badge (badge.ts, app-badge spec §3.2) to the renderers and to the OS.
// The SPA of every window sends its report on `badge:set` (with the id its preload minted for that document); main
// keeps the last one per `webContents.id` and sets `app.setBadgeCount` to the union count. `setBadgeCount` is the Dock
// badge on macOS (and a no-op where unsupported).
import { app } from 'electron'
import { appIpc } from './app-ipc'
import { attachBadgeSender, BadgeCenter, submitBadgeReport } from './badge'

export function registerBadgeIpc(): BadgeCenter {
  const center = new BadgeCenter((n) => { app.setBadgeCount(n) })
  center.clear() // a crashed run may have left its badge on the Dock

  app.on('browser-window-created', (_event, win) => {
    const { id } = win.webContents // unreadable once the window is closed
    attachBadgeSender(center, win.webContents)
    // `destroyed` already covers a window closing; the window's own `closed` is the same fact from its side.
    win.once('closed', () => center.drop(id))
  })

  appIpc.on('badge:set', (event, raw: unknown, doc: unknown) => {
    if (!submitBadgeReport(center, event.sender, raw, doc)) console.warn('[badge] ignored a report (malformed, or from a document that is over)')
  })
  return center
}
