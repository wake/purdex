// spa/src/lib/conversations/send-now-intent.ts — deck-send-lingering P3: a remembered 「強制送出」.
import type { QueueEntry } from './send-queue'

// A message that went out but is not on the queue this long after its hand-out is not waited for: one that claimed a row has no `seenDeadline`.
const WAY_MS = 60_000

/** `queue`: on Claude Code's queue; `way`: on its way there; `out`: nothing to wait for. */
export type Where = 'queue' | 'way' | 'out'

export function whereIs(e: QueueEntry, stagesMode: boolean, now: number): Where {
  if (e.state === 'undo' || e.state === 'sending') return 'way'
  if (e.state !== 'sent' || e.stage?.stage === 'read') return 'out'
  if (stagesMode ? e.stage?.stage === 'queued' : e.matched) return 'queue'
  return e.handedAt !== undefined && now < e.handedAt + WAY_MS ? 'way' : 'out'
}
