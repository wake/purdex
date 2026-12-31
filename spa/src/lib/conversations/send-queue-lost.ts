// spa/src/lib/conversations/send-queue-lost.ts — deck-send-lingering P1c (C2): what became of a message whose stage the daemon's ledger lost, judged from
// what the App itself holds (the conversation, Claude Code's queue, the other stages). Pure. `unsure` is the safe answer: a wrong `absent` invites a
// second send, a wrong `read` drops a message that never arrived.
import type { ConversationItem, HeaderQueued, Stage, Turn, UserItem } from './types'

/** The daemon reads an item or a row as a message's from this long before its Enter (stageEnterSlack). */
const SLACK_MS = 500
const ABSENT_AFTER_MS = 60_000
/** The daemon's cut of a queued text (ccnorm.maxQueuedText), in code points. */
const ROW_CUT = 2000

/** `text` as its row shows it when the daemon cuts it: 2000 code points (ccnorm.ShownQueued), not UTF-16 units; then trailing whitespace off, as for any row. */
export const cutRowText = (text: string): string => Array.from(text).slice(0, ROW_CUT).join('').trimEnd()

// The daemon's text comparison (normText: strings.Fields, i.e. Unicode White_Space); `\s` differs (U+0085, U+FEFF), `normalizePrompt` keeps newlines.
const normText = (s: string): string => s.split(/\p{White_Space}+/u).filter(Boolean).join(' ')
const rowKey = (text: string): string => normText(cutRowText(text))

/** A message the ledger lost. `hostFrom` is its `entered_at` (the HOST's clock, as items and rows are); `appHandedAt` is on the APP's clock. */
export interface LostEntry { id: string; text: string; hostFrom: number; appHandedAt?: number }
/** A message the daemon still follows and has not reported `read`: it may own an item or a row. `hostFrom` is its `entered_at`, if it has one. */
export interface TrackedEntry { text: string; hostFrom?: number }

export interface LostEvidence {
  items: readonly ConversationItem[]
  /** The queue rows the screen draws. */
  shownRows: readonly HeaderQueued[]
  /** The header's own rows, drawn or not (an idle conversation draws none). */
  rawRows: readonly HeaderQueued[]
  queueCut: boolean
  stages: Readonly<Record<string, Stage>>
  live: boolean
  /** `coveredFrom` of the loaded window (host clock). */
  coveredFrom: number
}

export type LostVerdict = { kind: 'read'; itemId: string } | { kind: 'queued'; row: HeaderQueued } | { kind: 'absent' } | { kind: 'unsure' }

/** The host time from which the loaded window has every message: Infinity when it cannot be said, -Infinity when nothing is missing. */
export function coveredFrom(turns: readonly Turn[], hasMoreBefore: boolean, detached: boolean): number {
  if (detached) return Infinity
  for (let i = turns.length - 1; i >= 0; i--) {
    // a user item's time may be earlier than its place in the turn, so it vouches for nothing
    if (turns[i].omitted_items) return turns[i].items.find((it) => it.type !== 'user')?.at ?? Infinity
  }
  return hasMoreBefore ? turns[0]?.started_at ?? Infinity : -Infinity
}

/**
 * Hands the rows or items of ONE text to the messages of that text, by their starts. What lies between a start and the next is that message's; what lies
 * after the last start goes one each, in order, to those still without one, and to none of them when there are too few (or a message cannot be placed).
 */
function pairByStart<T extends { at: number }>(claimants: readonly TrackedEntry[], found: readonly T[]): Map<TrackedEntry, T | 'unsure'> {
  const placed = claimants.filter((c): c is TrackedEntry & { hostFrom: number } => c.hostFrom !== undefined).sort((x, y) => x.hostFrom - y.hostFrom)
  const out = new Map<TrackedEntry, T | 'unsure'>()
  const sorted = found.filter((f) => f.at >= placed[0].hostFrom - SLACK_MS).sort((x, y) => x.at - y.at)
  const lastStart = placed.length > 1 ? placed[placed.length - 1].hostFrom : -Infinity
  for (const f of sorted.filter((x) => x.at < lastStart)) {
    const owner = [...placed].reverse().find((c) => c.hostFrom <= f.at) ?? placed[0]
    if (!out.has(owner)) out.set(owner, f)
  }
  const pool = sorted.filter((f) => f.at >= lastStart)
  if (pool.length === 0) return out
  const waiting = placed.filter((c) => !out.has(c))
  const short = pool.length < waiting.length || placed.length < claimants.length
  waiting.forEach((c, i) => out.set(c, short ? 'unsure' : pool[i]))
  return out
}

/**
 * The verdict per lost message (spec P1c). `tracked` is every message the daemon still follows and has not reported `read`; `owned` is the items that
 * already have an owner (claimed or reserved by the queue); `appNow` is the App's clock.
 */
export function judgeLost(lost: readonly LostEntry[], tracked: readonly TrackedEntry[], ev: LostEvidence, owned: ReadonlySet<string>, appNow: number): Map<string, LostVerdict> {
  const takenItems = new Set(owned)
  const takenRows = new Set<number>()
  for (const s of Object.values(ev.stages)) {
    if (s.item_id !== undefined) takenItems.add(s.item_id)
    if (s.queue_at !== undefined) takenRows.add(s.queue_at)
  }
  const users = ev.items.filter((i): i is UserItem => i.type === 'user')
  const items = users.filter((u) => (u.source === 'user' || u.source === 'queued') && u.client_msg_id == null && !takenItems.has(u.id))
  const rows = ev.shownRows.filter((r) => r.source !== 'peer' && !takenRows.has(r.at))
  const all: readonly TrackedEntry[] = [...lost, ...tracked]
  const unsure: LostVerdict = { kind: 'unsure' }

  const verdict = (e: LostEntry): LostVerdict => {
    if (!ev.live) return unsure
    const rowTwins = all.filter((c) => rowKey(c.text) === rowKey(e.text))
    const myRows = rows.filter((r) => normText(r.text) === rowKey(e.text))
    // a row at the cut may be any of the messages that share its beginning
    if (rowTwins.length > 1 && myRows.some((r) => Array.from(r.text).length >= ROW_CUT)) return unsure
    const row = pairByStart(rowTwins, myRows).get(e)
    if (row) return row === 'unsure' ? unsure : { kind: 'queued', row }
    const text = normText(e.text)
    const item = pairByStart(all.filter((c) => normText(c.text) === text), items.filter((u) => normText(u.text) === text)).get(e)
    if (item) return item === 'unsure' ? unsure : { kind: 'read', itemId: item.id }
    const from = e.hostFrom - SLACK_MS
    const gone = e.appHandedAt !== undefined && appNow - e.appHandedAt >= ABSENT_AFTER_MS
      && ev.coveredFrom <= from
      && !ev.queueCut
      && !ev.rawRows.some((r) => r.source !== 'peer' && normText(r.text) === rowKey(e.text))
      && !users.some((u) => u.truncated && u.at >= from)
      // several queued messages may be merged into one, and a command is not always written as typed
      && !users.some((u) => u.at >= from && normText(u.text).includes(text) && normText(u.text) !== text)
      && !/^[/!#]/.test(text)
    return gone ? { kind: 'absent' } : unsure
  }
  return new Map(lost.map((e) => [e.id, verdict(e)]))
}
