// spa/src/lib/conversations/newer-page.ts — reading the turns after the last one a history window holds. The daemon only has
// `before` + `turns`, so the page is asked as `before = last + 1 + n`; over its size cap it drops the OLDER turns of the answer, which
// leaves a hole after `last`: half as many are asked until the answer joins on.
import { fetchConversationSnapshot } from './api'
import type { Snapshot } from './types'

export interface NewerPageRequest {
  last: number
  turns: number
  /** Each request has this long; `ac` is aborted when one runs out. */
  timeoutMs: number
  ac: AbortController
  /** An answer to take as it is, hole or not (another epoch: the caller reads the newest window instead). */
  stop: (snap: Snapshot) => boolean
}

/** Null when the request was aborted. */
export async function fetchNewerPage(hostId: string, sessionId: string, { last, turns, timeoutMs, ac, stop }: NewerPageRequest): Promise<Snapshot | null> {
  for (let n = turns; ; n = Math.floor(n / 2)) {
    const deadline = setTimeout(() => ac.abort(), timeoutMs)
    let snap: Snapshot
    try {
      snap = await fetchConversationSnapshot(hostId, sessionId, { turns: n, before: last + 1 + n, signal: ac.signal })
    } finally {
      clearTimeout(deadline)
    }
    if (ac.signal.aborted) return null
    const first = snap.conversation.turns?.[0]?.index
    if (n <= 1 || first === undefined || first <= last + 1 || stop(snap)) return snap
  }
}
