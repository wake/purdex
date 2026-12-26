// spa/src/lib/rebuild/restart-on-account.ts — "start again on another account" (accounts phase 7). A module-level flow, not a
// component's: the card may unmount mid-way and the rebuild still finishes and reports to the rebuild store.
// Order matters: the new session is made first (a failure leaves the old one and its card to try again), and the old one is
// ended BEFORE the engine resumes, so two processes never write one conversation.
import { rebuildPane, type RebuildReport } from './engine'
import { pinHost } from './transport'

export function restartOnAccount(
  hostId: string, tabId: string, paneId: string, oldCode: string, account: { provider: string; id: string },
): Promise<RebuildReport> {
  return rebuildPane(hostId, tabId, paneId, { createSession: true, applyCwd: true, runResume: true }, {
    // `conversation` from the engine is dropped on purpose: the chosen account wins, and the daemon prefers `account` anyway.
    createSession: async (_host, name, cwd, mode) => {
      // One pinned daemon for all three: a host re-pointed meanwhile is refused, never sent the delete meant for this one.
      const pinned = pinHost(hostId)
      const created = await pinned.createSession(name, cwd, mode, { account: `${account.provider}/${account.id}` })
      try {
        await pinned.deleteSession(oldCode)
      } catch (err) {
        // Never two processes on one conversation: the new one (still a bare shell) goes too, and the engine records a create failure.
        const left = await pinned.deleteSession(created.code).then(() => false, () => true)
        if (left) throw new Error(`${err instanceof Error ? err.message : String(err)}; the new session ${created.code} could not be removed either`)
        throw err
      }
      return created
    },
  })
}
