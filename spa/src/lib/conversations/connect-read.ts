// spa/src/lib/conversations/connect-read.ts — what a (re)connect reads before the stream: the increment from the held cursor, else the
// newest window. A snapshot must not take a reader out of the history window they jumped to (#4583, a daemon restart starts a new
// epoch): the window is read again from the daemon that answered and put over it in the same step.
import { ConversationApiError, fetchConversationIncrement, fetchConversationSnapshot } from './api'
import { applyAround, applyChanges, applySnapshot, windowAnchor, type ConversationDoc } from './model'
import type { Snapshot } from './types'

export interface ConnectRead {
  doc: () => ConversationDoc | undefined
  /** The connect attempt this is for has been replaced or stopped. */
  gone: () => boolean
  signal: AbortSignal
  /** Starts the deadline over, for a further read. */
  rearm: () => void
  /** Turns of the newest window (no cursor). */
  turns: number
}

/** Resolves to what the answer does to the document; undefined: `gone`. */
export async function readConnect(hostId: string, sessionId: string, req: ConnectRead): Promise<((d: ConversationDoc) => ConversationDoc) | undefined> {
  const cursor = req.doc()?.cursor ?? ''
  if (!cursor) {
    // no cursor: the newest window was asked for on purpose (first read, returnToLive)
    const snap = await fetchConversationSnapshot(hostId, sessionId, { turns: req.turns, signal: req.signal })
    return (d) => applySnapshot(d, snap)
  }
  const ans = await fetchConversationIncrement(hostId, sessionId, cursor, req.signal)
  if (req.gone()) return undefined
  if (ans.kind !== 'snapshot') return (d) => applyChanges(d, ans.increment)
  const kept = req.doc()?.detached ? await readKeptWindow(hostId, sessionId, req) : null
  if (kept === undefined) return undefined
  return (d) => {
    const next = applySnapshot(d, ans.snapshot)
    // A window that now reaches the newest turn keeps the SNAPSHOT's cursor: it was read first, so the stream from it repeats at most
    // what the window already has, and misses nothing.
    return kept ? applyAround(next, kept, next.generation) : next
  }
}

/**
 * The held window read again. Null: nothing to keep (no longer a window, or its item is not there any more). Undefined: `gone`.
 * A window that changes while it is read (a later jump, a page) is asked for again. Any other failure is thrown.
 */
async function readKeptWindow(hostId: string, sessionId: string, { doc, gone, signal, rearm }: ConnectRead): Promise<Snapshot | null | undefined> {
  for (let held = doc(); held?.detached; held = doc()) {
    const anchor = windowAnchor(held)
    if (!anchor) break
    rearm()
    let snap: Snapshot | null = null
    try {
      snap = await fetchConversationSnapshot(hostId, sessionId, { turns: anchor.turns, around: anchor.itemId, signal })
    } catch (err) {
      if (!(err instanceof ConversationApiError && (err.code === 'item_not_found' || err.code === 'item_not_shown'))) throw err
    }
    if (gone()) return undefined
    if (doc()?.turns === held.turns) return snap
  }
  return null
}
