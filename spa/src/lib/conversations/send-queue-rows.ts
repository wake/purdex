// spa/src/lib/conversations/send-queue-rows.ts — which row of Claude Code's queue line is which entry of the send queue. Moved out of send-queue.ts;
// `claimRows` writes onto the list it is given, so a caller that only wants to look passes copies.
import { cutRowText, ROW_AFTER_ENTER_MS } from './send-queue-lost'
import type { HeaderRow, QueueEntry } from './send-queue'

// The daemon's echo pairing window (internal/promptq/echo.go): a row may be stamped this long before the hand-out.
export const ECHO_BEFORE_MS = 2000
const tooLate = (e: QueueEntry, at: number): boolean => {
  const from = e.stage?.entered_at ?? e.lost?.from // the ledger's loss takes the stage, not what was learnt from it
  return from !== undefined && at > from + ROW_AFTER_ENTER_MS
}
/** The row stamped `at`, taken for the entry's by a guess, is not: the daemon names another, or the Enter time rules it out. */
export const ruledOut = (e: QueueEntry, at: number): boolean => e.stage?.queue_at === undefined ? tooLate(e, at) : e.stage.queue_at !== at

/**
 * Of the entries that fit a row stamped `at` (handed no later than 2 s after the stamp), the nearest: the latest one handed at or before the
 * stamp (the usual case: the queue sees a message after it was handed out); failing that, the earliest one inside the 2 s of clock slack.
 */
export function nearest<T extends { handedAt?: number }>(cands: readonly T[], at: number, ref: (e: T) => number): T | undefined {
  const before = cands.filter((e) => ref(e) <= at).sort((a, b) => ref(b) - ref(a))
  return before[0] ?? [...cands].sort((a, b) => ref(a) - ref(b))[0]
}

export function coveredOf(list: readonly QueueEntry[], spent: readonly HeaderRow[]): HeaderRow[] {
  return [...list.filter((e) => e.stage !== undefined && e.matched && e.claimAt !== undefined).map((e) => ({ text: e.claimText!, at: e.claimAt! })), ...spent]
}

/** Claims `rows` for the entries of `list`, writing the claims onto them (`setHeaderQueue` has the order). */
export function claimRows(list: QueueEntry[], spentIn: HeaderRow[], rows: readonly HeaderRow[]): { changed: boolean; spent: HeaderRow[] } {
  const rest = rows.map((r) => ({ text: r.text.trimEnd(), at: r.at, used: false }))
  const out = list.filter((e) => e.state === 'sending' || e.state === 'sent')
  const handed = out.filter((e) => e.state === 'sent' && e.mode !== undefined)
  let changed = false
  const claim = (e: QueueEntry, r: (typeof rest)[number]) => {
    r.used = true
    e.matched = true
    e.claimAt = r.at
    e.claimText = r.text
    changed = true
  }
  const stillListed = spentIn.filter((sp) => { // one to one: a row listed once keeps one spent claim, and nothing else takes it
    const r = rest.find((x) => !x.used && x.at === sp.at && x.text === sp.text)
    if (r) r.used = true
    return r !== undefined
  })
  if (stillListed.length !== spentIn.length) changed = true
  for (const e of list) if (!out.includes(e) && e.matched) { e.matched = false; changed = true }
  // a claim the daemon's `queue_at` contradicts was a guess, listed or not: the take-back and the echo pairing read `claimAt` too
  // so was one the Enter time, learnt since, rules out
  for (const e of list) {
    if (e.claimAt === undefined || !ruledOut(e, e.claimAt)) continue
    e.matched = false
    e.claimAt = e.claimText = undefined
    changed = true
  }
  // 1. a claim stands while its row is rendered
  for (const e of out) {
    if (!e.matched) continue
    const r = rest.find((x) => !x.used && x.at === e.claimAt && x.text === e.claimText)
    if (r) r.used = true
    else { e.matched = false; changed = true }
  }
  // 2. the row the daemon names
  for (const e of out) {
    const at = e.stage?.queue_at
    if (e.matched || at === undefined) continue
    const text = cutRowText(e.text)
    const r = rest.find((x) => !x.used && x.at === at && x.text === text)
    if (r) claim(e, r)
  }
  // 3. rows still unclaimed, oldest first, each take the nearest unclaimed entry the daemon named no row for
  for (const r of rest.filter((x) => !x.used).sort((a, b) => a.at - b.at)) {
    const cands = handed.filter((e) => !e.matched && e.stage?.queue_at === undefined && !tooLate(e, r.at) && e.text.trimEnd() === r.text && (e.handedAt ?? 0) <= r.at + ECHO_BEFORE_MS)
    const best = nearest(cands, r.at, (e) => e.handedAt ?? 0)
    if (best) claim(best, r)
  }
  return { changed, spent: stillListed }
}
