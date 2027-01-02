// spa/src/lib/conversations/send-now-intent.ts — deck-send-lingering P3: a remembered 「強制送出」. Pressing it marks every message of the queue that
// has not been read (and the terminal's rows on the queue line); once none of them is still on its way and at least one is on Claude Code's queue,
// `run` (the adapter's sendNow) is called once. The request's members are fixed when it is launched. The state machine is here, `SendQueue` only
// wires it; it lives with the queue, so a tab switch keeps it and an App restart forgets it.
//
// /send-now names the conversation, so the daemon refuses a pane that has moved to another (`owner_changed`); a daemon without that check is
// covered only by running while the pane watches (`live`). Known limit: a message the terminal or another pane puts on the queue goes out too.
import { holdsPeerWrapper } from './peer-wrapper'
import type { SendNowOutcome } from './send'
import type { HeaderRow, QueueEntry } from './send-queue'
import { ruledOut } from './send-queue-rows'

// A message that went out but is not on the queue this long after its hand-out is not waited for: one that claimed a row has no `seenDeadline`.
const WAY_MS = 60_000
// Messages sent later are held no longer than this after the last press that marked something: the messages' own limits add up.
const HOLD_MS = 60_000
// A `busy` refusal pressed no key: retried after 1 s, 2 s, 4 s.
const BUSY_RETRY_BASE_MS = 1000
const BUSY_RETRIES = 3

export type Rush = 'wait' | 'going' | 'sent'

/** How a send-now ended, for the input to say. `nothing_to_send`: the daemon found no queue and no message was part of the request. */
export type SendNowNotice = SendNowOutcome | { kind: 'nothing_to_send' }

/** `queue`: on Claude Code's queue; `way`: on its way there; `out`: nothing to wait for. */
export type Where = 'queue' | 'way' | 'out'

export function whereIs(e: QueueEntry, stagesMode: boolean, now: number): Where {
  if (e.state === 'undo' || e.state === 'sending') return 'way'
  if (e.state !== 'sent' || e.stage?.stage === 'read') return 'out'
  if (stagesMode ? e.stage?.stage === 'queued' : e.matched) return 'queue'
  return e.handedAt !== undefined && now < e.handedAt + WAY_MS ? 'way' : 'out'
}

/** `rows` less `taken`, one to one. */
function without<T extends HeaderRow>(rows: readonly T[], taken: readonly HeaderRow[]): T[] {
  const left = [...taken]
  return rows.filter((r) => {
    const i = left.findIndex((t) => t.at === r.at && t.text === r.text)
    if (i < 0) return true
    left.splice(i, 1)
    return false
  })
}
/** The marks whose row is still there, one to one; of two with one text and time the later stays (Claude Code takes the oldest first). */
const stillListed = <T extends HeaderRow>(marks: readonly T[], rows: readonly HeaderRow[]): T[] => {
  const gone = without([...marks].reverse(), rows)
  return marks.filter((m) => !gone.includes(m))
}
const claimsOf = (list: readonly QueueEntry[]): HeaderRow[] => list.filter((e) => e.matched && e.claimAt !== undefined && !ruledOut(e, e.claimAt)).map((e) => ({ text: e.claimText!, at: e.claimAt! }))

/** What the intent reads of its queue and asks of it. */
export interface IntentHost {
  entries(): QueueEntry[]
  spent(): readonly HeaderRow[]
  stagesMode(): boolean
  now(): number
  /** The pane is here, on a live socket: what holds a message back. */
  linked(): boolean
  /** Linked, and what a send-now is judged by is current: what it takes to run one. */
  live(): boolean
  queueCut(): boolean
  stopped(): boolean
  emit(): void
  pump(): void
}

export class SendNowIntent {
  /** The queue line's `user` rows, as last reported (trimmed as the claims are). */
  private rows: HeaderRow[] = []
  private marks: Array<HeaderRow & { rush: Rush }> = []
  /** The rows that stood for a message when it was marked: on the queue already, so the press is theirs should the message turn out not to be (#4701). */
  private guesses: Array<HeaderRow & { of: QueueEntry }> = []
  private run: (() => Promise<SendNowOutcome>) | null = null
  /** The request outside, a busy retry's wait included. `members`: something was marked for it (else it only asked the daemon). `cut`: the queue line was when it went. */
  private asking: { members: boolean; cut: boolean } | null = null
  /** Busy retries used by this intent: kept across a retry that has to wait for its members again. */
  private tries = 0
  private retry: ReturnType<typeof setTimeout> | null = null
  /** The members `tries` were used on: once none of them is among those launched, the budget is new. */
  private batch = new Set<unknown>()
  private notice: SendNowNotice | undefined
  /** Something is marked or asked: only then is anything judged. */
  private engaged = false
  private scheduled = false
  private deadline: ReturnType<typeof setTimeout> | null = null
  private holdUntil = 0
  private holdTimer: ReturnType<typeof setTimeout> | null = null
  private readonly host: IntentHost

  constructor(host: IntentHost) { this.host = host }

  listed(rows: readonly HeaderRow[]): void {
    // a peer's message an old daemon calls the person's is never a member (the claims and what is drawn still see it)
    this.rows = rows.filter((r) => !holdsPeerWrapper(r.text)).map((r) => ({ text: r.text.trimEnd(), at: r.at }))
    this.poke()
  }

  press(run: () => Promise<SendNowOutcome>): void {
    if (this.host.stopped()) return
    const list = this.host.entries()
    const mode = this.host.stagesMode()
    const now = this.host.now()
    const fresh = list.filter((e) => !e.rush && whereIs(e, mode, now) !== 'out')
    const rows = without(this.rows, [...claimsOf(list), ...this.host.spent(), ...this.marks])
    if (fresh.length === 0 && rows.length === 0) {
      if (this.asking || this.marked()) return // a repeat
      if (!this.host.live()) {
        // linked: the ledger of this connection is not whole yet, which is not a lost link
        this.notice = { kind: 'refused', reason: this.host.linked() ? 'no_owner' : 'offline' }
        this.host.emit()
        return
      }
      this.run = run
      this.engaged = true
      this.hold(now)
      this.asking = { members: false, cut: false }
      this.send() // nothing known here: the daemon may still see a queue
      return
    }
    this.guesses.push(...fresh.flatMap((of) => claimsOf([of]).map((r) => ({ ...r, of }))))
    for (const e of fresh) {
      e.rush = 'wait'
      this.batch.delete(e) // a new press: the retries used were another's
      if (e.state === 'undo') e.undoUntil = now
    }
    this.marks.push(...rows.map((r) => ({ ...r, rush: 'wait' as const })))
    this.run = run
    this.engaged = true
    this.hold(now)
    this.host.emit()
    this.host.pump()
  }

  /** The rows that stand for a marked message, out of the entries and covered rows a header would give: what the screen emphasizes. */
  rushed(list: readonly QueueEntry[], spent: readonly HeaderRow[], rows: readonly HeaderRow[]): HeaderRow[] {
    const marked = list.filter((e) => e.rush)
    const free = without(rows.map((r) => ({ text: r.text.trimEnd(), at: r.at })), [...claimsOf(marked), ...spent])
    // a staged entry is its own bubble; without stages the row stands for it
    const claimed = claimsOf(marked.filter((e) => e.stage === undefined))
    return [...stillListed(this.marks, free).map((m) => ({ text: m.text, at: m.at })), ...claimed]
  }

  /**
   * Whether the queue must keep this one for now: the key sends Claude Code's whole queue, so what the person sends after pressing stays in the App
   * until the intent is over. Not while the pane is gone or the link down (it would stick in the background), and not past `HOLD_MS`.
   */
  holds(e: QueueEntry): boolean {
    if (!this.host.linked() || this.host.now() >= this.holdUntil) return false
    if (e.rush) return e.rush === 'wait' && this.asking !== null // marked during the request: the key may still be to come
    return this.asking !== null || this.marks.some((m) => m.rush !== 'sent') || this.host.entries().some((x) => x.rush && x.rush !== 'sent')
  }

  /** The result not told yet, once. */
  take(): SendNowNotice | undefined {
    const n = this.notice
    this.notice = undefined
    return n
  }

  /** Judge once, after whatever changed has finished changing. */
  poke(): void {
    if (!this.engaged || this.scheduled || this.host.stopped()) return
    this.scheduled = true
    queueMicrotask(() => { this.scheduled = false; this.judge() })
  }

  stop(): void {
    this.clearDeadline()
    this.clearHold()
    if (this.retry) clearTimeout(this.retry)
    for (const e of this.host.entries()) delete e.rush
    this.marks = []
    this.guesses = []
    this.dropBudget()
    this.run = null
    this.engaged = false
  }

  /** The retries used, and the members they were used on (held by reference: let go with the count). */
  private dropBudget(): void {
    this.tries = 0
    this.batch.clear()
  }

  private marked(): boolean {
    return this.marks.length > 0 || this.host.entries().some((e) => e.rush)
  }

  private clearDeadline(): void {
    if (this.deadline) clearTimeout(this.deadline)
    this.deadline = null
  }

  private clearHold(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer)
    this.holdTimer = null
  }

  private hold(now: number): void {
    this.holdUntil = now + HOLD_MS
    this.clearHold()
    // the timer ends the hold itself: it can fire a moment before `now` reaches `holdUntil`, and nothing else would wake the queue
    this.holdTimer = setTimeout(() => { this.holdUntil = 0; this.host.pump() }, HOLD_MS)
  }

  /** Nothing is cancelled or run while the pane does not watch: what it would be judged by is not current. */
  private judge(): void {
    if (this.host.stopped() || !this.engaged) return
    this.clearDeadline()
    if (this.host.live()) {
      const list = this.host.entries()
      const mode = this.host.stagesMode()
      const now = this.host.now()
      let changed = false
      for (const e of list) {
        if (e.rush && whereIs(e, mode, now) === 'out') { delete e.rush; changed = true }
      }
      if (!this.asking && this.handOver(list)) changed = true
      // a row gone from the line takes its mark; so does one a marked message (or one that moved on) claims
      const marks = stillListed(this.marks, without(this.rows, [...claimsOf(list.filter((e) => e.rush)), ...this.host.spent()]))
      if (marks.length !== this.marks.length) {
        // the claim may be a guess like any other: the press comes back to the row if it is given up
        const claimed = list.filter((e) => e.rush === 'wait').flatMap((of) => claimsOf([of]).map((r) => ({ ...r, of })))
        for (const m of this.marks) {
          if (m.rush === 'wait' && !marks.includes(m)) this.guesses.push(...claimed.filter((c) => c.at === m.at && c.text === m.text))
        }
        this.marks = marks
        changed = true
      }
      if (changed) this.host.emit()
      this.launch(now)
      this.arm(now)
    }
    this.engaged = this.asking !== null || this.marked()
    if (!this.engaged) this.dropBudget()
    this.host.pump()
  }

  /** A message given up, or one whose row is another send's after all, leaves the press (and the busy retries used) to that row. One that was read had it as its own. */
  private handOver(list: readonly QueueEntry[]): boolean {
    const before = this.marks.length
    this.guesses = this.guesses.filter(({ of, text, at }) => {
      const here = list.includes(of)
      const over = !here || of.rush !== 'wait'
      if (ruledOut(of, at) || (over && here && of.stage?.stage !== 'read')) {
        const mark = { text, at, rush: 'wait' as const }
        this.marks.push(mark)
        if (this.batch.has(of)) this.batch.add(mark)
        return false
      }
      return !over
    })
    return this.marks.length > before
  }

  private launch(now: number): void {
    if (this.asking) return
    const list = this.host.entries()
    const waiting = list.filter((e) => e.rush === 'wait')
    const rows = this.marks.filter((m) => m.rush === 'wait')
    if (waiting.length === 0 && rows.length === 0) return
    if (waiting.some((e) => whereIs(e, this.host.stagesMode(), now) === 'way')) return
    if (![...waiting, ...rows].some((m) => this.batch.has(m))) this.dropBudget()
    this.batch = new Set<unknown>([...waiting, ...rows])
    for (const e of [...waiting, ...rows]) e.rush = 'going'
    this.asking = { members: true, cut: false } // before anything is told: a re-entry finds the request outside
    this.host.emit()
    this.send()
  }

  /** Wake up when the earliest message on its way has been waited for long enough. */
  private arm(now: number): void {
    const due = this.host.entries()
      .filter((e) => e.rush === 'wait' && e.state === 'sent' && e.handedAt !== undefined && whereIs(e, this.host.stagesMode(), now) === 'way')
      .map((e) => e.handedAt! + WAY_MS)
    if (due.length > 0) this.deadline = setTimeout(() => this.judge(), Math.min(...due) - now)
  }

  /** The only way `run` is called. What was told of the request just before may have retired the queue or taken the pane away. */
  private send(): void {
    if (this.host.stopped() || !this.asking) return
    if (!this.host.live()) {
      // with nothing marked there is no member to wait again: the press would end in silence
      if (!this.asking.members && !this.marked()) this.notice = { kind: 'refused', reason: 'busy' } // only a busy retry gets here with none
      this.settle('wait')
      this.asking = null
      this.host.emit()
      return
    }
    this.asking.cut ||= this.host.queueCut()
    void this.run!().catch((): SendNowOutcome => ({ kind: 'unknown', reason: 'network' })).then((o) => this.answer(o))
  }

  /** The answer acts on the members of this request (`going`) only. */
  private answer(o: SendNowOutcome): void {
    const asked = this.asking
    if (this.host.stopped() || !asked) return
    if (o.kind === 'refused' && o.reason === 'busy' && this.tries < BUSY_RETRIES) {
      this.retry = setTimeout(() => this.again(), BUSY_RETRY_BASE_MS * 2 ** this.tries++)
      return
    }
    this.dropBudget()
    const empty = o.kind === 'refused' && o.reason === 'nothing_queued'
    const cut = empty && (asked.cut || this.host.queueCut()) // the daemon may have read fewer rows than there are
    if (o.kind === 'sent_now' || (empty && !cut)) {
      this.settle('sent') // an empty queue for marked messages: they went already, nothing to tell
      if (!empty) this.notice = o
      else if (!asked.members) this.notice = { kind: 'nothing_to_send' }
    } else {
      this.settle(undefined)
      this.notice = cut ? { kind: 'unknown', reason: 'queue_cut' } : o
    }
    this.end()
  }

  /** The busy retry: nothing was pressed, so the members wait again and are judged like any others (one back on its way waits for evidence). */
  private again(): void {
    this.retry = null
    if (this.host.stopped() || !this.asking) return
    if (!this.asking.members) { this.send(); return }
    this.settle('wait')
    this.asking = null
    this.host.emit()
    this.judge()
  }

  private end(): void {
    this.asking = null
    this.guesses = this.guesses.filter((g) => g.of.rush === 'wait') // the request had the whole queue, their rows too
    this.host.emit()
    this.host.pump()
  }

  private settle(rush: Rush | undefined): void {
    for (const e of this.host.entries()) if (e.rush === 'going') { if (rush) e.rush = rush; else delete e.rush }
    if (rush) for (const m of this.marks) { if (m.rush === 'going') m.rush = rush }
    else this.marks = this.marks.filter((m) => m.rush !== 'going')
  }
}
