// spa/src/lib/conversations/send-queue-lost.ts — deck-send-lingering P1c (C2): what became of a message whose stage the daemon's ledger lost, judged from
// what the App itself holds (the conversation, Claude Code's queue, the other stages). Pure. `unsure` is the safe answer: a wrong `absent` invites a
// second send, a wrong `read` drops a message that never arrived. `judgeQueue` (C3) writes the verdicts onto the send queue's entries.
import { isSlashCommand } from './send-plan'
import type { HeaderRow, QueueEntry } from './send-queue'
import type { ConversationItem, HeaderQueued, Stage, Turn, UserItem } from './types'

/** The daemon reads an item or a row as a message's from this long before its Enter (stageEnterSlack). */
const SLACK_MS = 500
/** The daemon's stageEnterRowMax: a row stamped longer than this after a message's Enter is another send's. Both times are the host's clock. */
export const ROW_AFTER_ENTER_MS = 10_000
const ABSENT_AFTER_MS = 60_000
/** A timer this far past its time means the machine stopped in between (a sleep): what is held may be the evidence from before it. */
const SLEPT_MS = 5000
export const slept = (due: number, now: number): boolean => now - due > SLEPT_MS
/** The messages not yet called `absent` get their minute again from `now`: it did not run on evidence that could be trusted. */
export function restartMinute(list: readonly QueueEntry[], now: number): void {
  for (const e of list) if (e.lost && e.stage?.reason !== 'not_delivered') e.lost.at = now
}
/** The daemon's cut of a queued text (ccnorm.maxQueuedText), in code points. */
const ROW_CUT = 2000

/** `text` as its row shows it when the daemon cuts it: 2000 code points (ccnorm.ShownQueued), not UTF-16 units; then trailing whitespace off, as for any row. */
export const cutRowText = (text: string): string => Array.from(text).slice(0, ROW_CUT).join('').trimEnd()

// The daemon's text comparison (normText: strings.Fields, i.e. Unicode White_Space); `\s` differs (U+0085, U+FEFF), `normalizePrompt` keeps newlines.
const normText = (s: string): string => s.split(/\p{White_Space}+/u).filter(Boolean).join(' ')
const rowKey = (text: string): string => normText(cutRowText(text))

/** A message the ledger lost. `hostFrom` is its `entered_at` (the HOST's clock, as items and rows are); `appSince` is on the APP's. */
export interface LostEntry { id: string; text: string; hostFrom: number; /** App clock: the latest of the hand-out, the finding of the loss and the link coming back. */ appSince: number; sawQueued?: boolean }
/** A message the daemon still follows and has not reported `read`: it may own an item or a row. `hostFrom` is its `entered_at`, if it has one; `onRow`: it has claimed a row that is listed now. */
export interface TrackedEntry { text: string; hostFrom?: number; onRow?: boolean }

export interface LostEvidence {
  items: readonly ConversationItem[]
  /** The queue rows the screen draws. */
  shownRows: readonly HeaderQueued[]
  /** The header's own rows, drawn or not (an idle conversation draws none). */
  rawRows: readonly HeaderQueued[]
  queueCut: boolean
  stages: Readonly<Record<string, Stage>>
  live: boolean
  /** The pane is ready on a live socket, whether or not the ledger is whole (a remembered send-now, send-now-intent.ts). Absent: it is not. */
  linked?: boolean
  /** `coveredFrom` of the loaded window (host clock). */
  coveredFrom: number
  /** `draftKey('', host, session)` (`conversationOf` of every pane's queue of this conversation): their messages are judged along. */
  scope?: string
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
 * Hands the rows or items of ONE text to the messages of that text: none at all → an empty map; every message gets its own, in order of start and time, none
 * earlier than its start → those; anything else (too few, a start unknown) → all `unsure`. A time between two starts proves nothing: an older message may
 * have been written late. What is stamped more than `within` after every start is nobody's here; a start that is not known rules nothing out.
 */
function pairByStart<T extends { at: number }>(claimants: readonly TrackedEntry[], found: readonly T[], within = Infinity): Map<TrackedEntry, T | 'unsure'> {
  const byStart = claimants.map((c) => [c, c.hostFrom ?? Infinity] as const).sort((x, y) => x[1] - y[1])
  const late = (at: number, from: number): boolean => at > from + within
  const pool = found.filter((f) => f.at >= (byStart[0]?.[1] ?? Infinity) - SLACK_MS && byStart.some(([, from]) => !late(f.at, from))).sort((x, y) => x.at - y.at)
  if (pool.length === 0) return new Map()
  let i = 0
  const pairs = byStart.map(([c, from]) => {
    while (i < pool.length && pool[i].at < from - SLACK_MS) i++
    return [c, pool[i++]] as const
  })
  return new Map<TrackedEntry, T | 'unsure'>(pairs.every(([, f], k) => f && !late(f.at, byStart[k][1])) ? pairs : byStart.map(([c]) => [c, 'unsure'] as const))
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
  // what is shown of these is not all that was sent: their text proves nothing either way
  const partial = (u: UserItem): boolean => u.truncated === true || (u.images?.length ?? 0) > 0
  const items = users.filter((u) => (u.source === 'user' || u.source === 'queued') && u.client_msg_id == null && !takenItems.has(u.id) && !partial(u))
  const rows = ev.shownRows.filter((r) => r.source !== 'peer' && !takenRows.has(r.at))
  const all: readonly TrackedEntry[] = [...lost, ...tracked]
  const unsure: LostVerdict = { kind: 'unsure' }

  const verdict = (e: LostEntry): LostVerdict => {
    if (!ev.live) return unsure
    const rowTwins = all.filter((c) => !c.onRow && rowKey(c.text) === rowKey(e.text))
    const myRows = rows.filter((r) => normText(r.text) === rowKey(e.text))
    // a row at the cut may be any of the messages that share its beginning
    if (rowTwins.length > 1 && myRows.some((r) => Array.from(r.text).length >= ROW_CUT)) return unsure
    const row = pairByStart(rowTwins, myRows, ROW_AFTER_ENTER_MS).get(e)
    if (row) return row === 'unsure' ? unsure : { kind: 'queued', row }
    const text = normText(e.text)
    const item = pairByStart(all.filter((c) => normText(c.text) === text), items.filter((u) => normText(u.text) === text)).get(e)
    if (item) return item === 'unsure' ? unsure : { kind: 'read', itemId: item.id }
    const from = e.hostFrom - SLACK_MS
    const gone = !e.sawQueued && appNow - e.appSince >= ABSENT_AFTER_MS
      && ev.coveredFrom <= from
      && !ev.queueCut
      && !ev.rawRows.some((r) => r.source !== 'peer' && normText(r.text) === rowKey(e.text))
      && !users.some((u) => partial(u) && u.at >= from)
      // several queued messages may be merged into one, and a command is not always written as typed. The daemon reads a queued text that opens with a
      // harness tag (queueSource) as the system's, not the person's: its row is never seen here. Any `<letter` is left unsure rather than matching its list
      && !users.some((u) => u.at >= from && normText(u.text).includes(text) && normText(u.text) !== text)
      && !isSlashCommand(text) && !/^(?:[!#]|<[a-z])/i.test(text)
    return gone ? { kind: 'absent' } : unsure
  }
  return new Map(lost.map((e) => [e.id, verdict(e)]))
}

export interface Judged {
  /** The entries found in the conversation, each with its item: the queue takes them off. */
  read: Array<{ entry: QueueEntry; itemId: string }>
  changed: boolean
  /** When (App's clock) another entry has waited long enough to be called `absent`. */
  next?: number
}

/**
 * Judge the queue's lost entries and write `queued` / `absent` / `unsure` onto them; `lost` stays, so later evidence judges again. One still `sending` waits for
 * its answer. Idempotent: the same evidence changes nothing the second time.
 * `others` are the entries of the other panes' queues of this conversation: read, never written (`spent` and `owned` include theirs).
 */
export function judgeQueue(list: readonly QueueEntry[], spent: readonly HeaderRow[], ev: LostEvidence, owned: ReadonlySet<string>, now: number, others: readonly QueueEntry[] = []): Judged {
  // a row of its text means it may have been on the queue: kept on the entry, so it outlives the row (also noted while the link is not live)
  const listed = new Set([...ev.shownRows, ...ev.rawRows].filter((r) => r.source !== 'peer').map((r) => normText(r.text)))
  for (const e of list) if (e.lost && listed.has(rowKey(e.text))) e.lost.sawQueued = true
  const judged = list.filter((e) => e.lost !== undefined && (e.state === 'sent' || e.state === 'maybe' || e.state === 'failed'))
  const out: Judged = { read: [], changed: false }
  if (judged.length === 0 || !ev.live) return out
  const handedAt = (e: QueueEntry): number => e.handedAt ?? e.startedAt
  const since = (e: QueueEntry): number => Math.max(handedAt(e), e.lost!.at)
  // every message but the ones judged here; rows another message already stands for, one to one
  const rest = [...list.filter((e) => !judged.includes(e)), ...others]
  // entries first: one that was removed has its row both as its claim and as a covered one, and it must know the row is its own
  // shortcut: a removed entry also stands in `spent`, so two rows with its text and the same `at` are both taken by it (it reads as not sure).
  // Needs two messages of one text queued in one millisecond; give claims an owner id if that shows up
  const claims = [...rest.filter((e) => e.matched && e.claimAt !== undefined).map((e) => ({ text: e.claimText!, at: e.claimAt!, of: e })), ...spent.map((s) => ({ ...s, of: undefined }))]
  const onRow = new Set<QueueEntry>()
  const shownRows = ev.shownRows.filter((r) => {
    const i = claims.findIndex((c) => c.at === r.at && c.text === r.text.trimEnd())
    if (i < 0) return true
    const [{ of }] = claims.splice(i, 1)
    if (of) onRow.add(of)
    return false
  })
  // a `superseded` one stays in: the item may be its own. A refused one sent nothing (`failed` with `lost` is the App's verdict, not a refusal).
  const tracked = rest.filter((e) => e.state !== 'undo' && !e.unsent && (e.state !== 'failed' || e.lost !== undefined) && e.stage?.stage !== 'read')
    .map((e) => ({ text: e.text, hostFrom: e.lost?.from ?? e.stage?.entered_at, onRow: onRow.has(e) }))
  const lost = judged.map((e) => ({ id: e.id, text: e.text, hostFrom: e.lost!.from, appSince: since(e), sawQueued: e.lost!.sawQueued }))
  const verdicts = judgeLost(lost, tracked, { ...ev, shownRows }, owned, now)
  for (const e of judged) {
    const v = verdicts.get(e.id)!
    let due = since(e) + ABSENT_AFTER_MS
    // blocked when its time came: the minute runs again, so that while this is undecided there is a time to be late for (`slept`)
    if (v.kind === 'unsure' && !e.lost!.sawQueued && due <= now) { e.lost!.at = now; due = now + ABSENT_AFTER_MS }
    if (due > now && (out.next === undefined || due < out.next)) out.next = due
    if (v.kind === 'read') { out.read.push({ entry: e, itemId: v.itemId }); continue }
    if (v.kind === 'queued') {
      if (e.state === 'sent' && e.stage?.stage === 'queued' && e.matched && e.claimAt === v.row.at) continue
      e.state = 'sent'
      e.outcome = undefined
      e.mode ??= 'fill'
      e.handedAt = handedAt(e)
      e.stage = { stage: 'queued', at: now, queue_at: v.row.at }
      e.matched = true
      e.claimAt = v.row.at
      e.claimText = v.row.text.trimEnd()
    } else if (v.kind === 'absent') {
      if (e.state === 'failed' && e.stage?.reason === 'not_delivered') continue
      e.state = 'failed'
      e.outcome = undefined
      e.stage = { stage: 'failed', at: now, reason: 'not_delivered' }
    } else {
      if (e.state === 'maybe' && e.stage?.stage === 'unknown') continue
      e.state = 'maybe'
      e.outcome = { kind: 'unknown', reason: 'not_seen' }
      e.stage = { stage: 'unknown', at: now, reason: 'ledger_lost' }
    }
    out.changed = true
  }
  return out
}
