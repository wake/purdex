// spa/src/lib/conversations/connect-read.ts — what a (re)connect reads before the stream: the increment from the held cursor, else the
// newest window. A snapshot must not take a reader out of the history window they jumped to (#4583, a daemon restart starts a new
// epoch): the window is read again from the daemon that answered and put over it in the same step.
import { ConversationApiError, fetchConversationIncrement, fetchConversationSnapshot } from './api'
import { applyAround, applyChanges, applySnapshot, windowAnchor, type ConversationDoc } from './model'
import type { Snapshot } from './types'

/** Refusals the same `around` would get again (gone, over the id or size limit): retrying them would keep the stream closed for good. */
const NOT_KEEPABLE: readonly string[] = ['item_not_found', 'item_not_shown', 'bad_around', 'too_large']

export interface ConnectRead {
  doc: () => ConversationDoc | undefined
  /** The connect attempt this is for has been replaced or stopped. */
  gone: () => boolean
  signal: AbortSignal
  /** Starts the deadline over, for a further read. */
  rearm: () => void
  /** Turns of the newest window (no cursor). */
  turns: number
  patch: (f: (d: ConversationDoc) => ConversationDoc) => void
}

/** Reads and applies. Resolves to false when `gone`, and then nothing was applied. */
export async function readConnect(hostId: string, sessionId: string, req: ConnectRead): Promise<boolean> {
  const put = (f: (d: ConversationDoc) => ConversationDoc) => { req.patch(f); return true }
  const cursor = req.doc()?.cursor ?? ''
  if (!cursor) {
    // no cursor: the newest window was asked for on purpose (first read, returnToLive)
    const snap = await fetchConversationSnapshot(hostId, sessionId, { turns: req.turns, signal: req.signal })
    return !req.gone() && put((d) => applySnapshot(d, snap))
  }
  const ans = await fetchConversationIncrement(hostId, sessionId, cursor, req.signal)
  if (req.gone()) return false
  if (ans.kind !== 'snapshot') return put((d) => applyChanges(d, ans.increment))
  for (;;) {
    const kept = await readKeptWindow(hostId, sessionId, req)
    if (!kept || req.gone()) return false
    let moved = false
    req.patch((d) => {
      // a jump or a page can still land between that read and here: nothing is applied over it, the window is read again
      if (d.turns !== kept.turns) { moved = true; return d }
      const next = applySnapshot(d, ans.snapshot)
      // A window that now reaches the newest turn keeps the SNAPSHOT's cursor: it was read first, so the stream from it repeats at
      // most what the window already has, and misses nothing.
      return kept.around ? applyAround(next, kept.around, next.generation) : next
    })
    if (!moved) return true
  }
}
/**
 * The held window read again: `around` goes over the snapshot (null: nothing to keep, it is no window or the daemon will not give it)
 * as long as the document still holds `turns`. Undefined: `gone`. A window that changes while it is read is asked for again. Any other
 * failure is thrown.
 */
async function readKeptWindow(
  hostId: string, sessionId: string, { doc, gone, signal, rearm }: ConnectRead,
): Promise<{ turns: ConversationDoc['turns'] | undefined; around: Snapshot | null } | undefined> {
  // shortcut: one read holds at most 200 turns and the daemon's size cap; a longer window comes back shorter (over the size cap, the
  // oldest turns go first). Page it back together if readers lose their place.
  for (let held = doc(); held?.detached; held = doc()) {
    const anchor = windowAnchor(held)
    if (!anchor) break
    rearm()
    let around: Snapshot | null = null
    try {
      around = await fetchConversationSnapshot(hostId, sessionId, { turns: anchor.turns, around: anchor.itemId, signal })
    } catch (err) {
      if (!(err instanceof ConversationApiError && NOT_KEEPABLE.includes(err.code))) throw err
    }
    if (gone()) return undefined
    if (doc()?.turns === held.turns) return { turns: held.turns, around }
  }
  return { turns: doc()?.turns, around: null }
}
