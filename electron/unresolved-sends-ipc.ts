// electron/unresolved-sends-ipc.ts — the two channels of unresolved-sends.ts. Only the main frame of a SPA window's own webContents
// may use them: `appIpc` alone would also let the mini window in, which has the same preload and session.
import { appIpc } from './app-ipc'
import { isSpaMainFrame } from './link-preview'
import { UnresolvedSends } from './unresolved-sends'
import type { WindowManager } from './window-manager'

const SWEEP_MS = 60 * 60 * 1000

export function registerUnresolvedSendsIpc(windowManager: WindowManager): void {
  const sends = new UnresolvedSends()
  appIpc.handle('unresolved-sends:take', (event, page: unknown, conversation: unknown) =>
    isSpaMainFrame(event, windowManager.getAllWindows()) ? sends.take(event.sender, page, conversation) : null,
  )
  appIpc.handle('unresolved-sends:put', (event, page: unknown, conversation: unknown, held: unknown, adopted: unknown) =>
    isSpaMainFrame(event, windowManager.getAllWindows()) ? sends.put(event.sender, page, conversation, held, adopted) : false,
  )
  setInterval(() => sends.sweep(), SWEEP_MS).unref() // an idle App keeps text at most about an hour past its expiry; a read never answers it
}
