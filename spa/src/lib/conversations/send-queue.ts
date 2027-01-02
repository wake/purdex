// spa/src/lib/conversations/send-queue.ts — the App-side send queue (U3 plan D7; K-2 plan D3–D6): a 1.5 s send buffer (`undo`), ONE serial
// chain (a message goes out only after the one before it settled), and a local echo (framed 「你 · 排隊中」) until the transcript's user item
// for it appears. The App does not wait for the agent to be idle: Claude Code queues a busy session's message itself. Framework-free; the
// port is injected. Module-level registry per pane so the queue outlives the component (tab-hosted rule).
//
// At most once: a message has ONE client_msg_id per attempt. Only a `busy` refusal (nothing was sent) is retried by the queue itself, 1 s /
// 2 s / 4 s, each attempt under a NEW id (the daemon records a fill refusal under its id and replays it); the entry keeps every id it used
// and an echo carrying any of them settles it. `unknown`, a lost connection and `text_left_in_terminal` leave the entry `maybe`: it is
// settled by the transcript or brought back to `sent` by the daemon's stage (`recover`), and otherwise stays 「可能已送出」 until the person decides.
// One whose stage the daemon's ledger lost is judged from what the App holds instead (`setEvidence`, send-queue-lost.ts). What was sent with no outcome
// known outlives a reload in the main process's memory (send-queue-main-memory.ts).
// A port that `replays` (a worker's) is the exception: its `maybe` message is sent again under the SAME id.
import { mayHaveRun, newClientMsgId, type SendNowOutcome, type SendOutcome, type SendPort } from './send'
import { revokePreviewUrl } from './attachment-memory'
import { adapterOf } from './deck-adapter'
import { normalizePrompt } from './send-plan'
import { claimRows, coveredOf, ECHO_BEFORE_MS, nearest, ruledOut } from './send-queue-rows'
import type { Reset } from './send-refusal'
import type { HeaderRow, HeldDraft, QueueEntry } from './send-queue-types'
import { cutRowText, judgeQueue, restartMinute, slept, type LostEvidence } from './send-queue-lost'
import { addLeft, competesAfterLeaving, settleLeft, clearDeparted, answerDeparted, conversationOf, departedOf, recordDeparted, settleDeparted, type Departed } from './send-queue-departed'
import { forgetMainMemory, heldElsewhere, memoryPending, openMemory, saveMemory, storedBeforeSend } from './send-queue-main-memory'
import { SendNowIntent, type SendNowNotice } from './send-now-intent'
import type { Stage, UserItem } from './types'

export type { EntryState, HeaderRow, HeldDraft, QueueEntry, StageMark } from './send-queue-types'

export const UNDO_MS = 1500
// The daemon's echo pairing window (internal/promptq/echo.go): ECHO_BEFORE_MS before the hand-out, up to 30 s after
// a result that never came (the hand timeout, 10 s, plus 30 s).
const ECHO_AFTER_MS = 30_000
const HAND_TIMEOUT_MS = 10_000
// A `busy` refusal (the pane / session lock, or Claude Code's queue is full for a moment) did not send anything: retried after 1 s, 2 s, 4 s.
const BUSY_RETRY_BASE_MS = 1000
const BUSY_RETRIES = 3
// A message the daemon handed over (`handed`) that is neither on Claude Code's queue line nor echoed by the transcript after this long is `maybe`.
const HANDED_SEEN_MS = 10_000
// Longer once the daemon says it has it (`received` / `filled` / `entered`): an Enter eaten by a dialog must not stay 「已到主機」 for ever.
const STAGED_SEEN_MS = 60_000
// A message the daemon reports `read` is in the transcript; the transcript frame is a moment behind, so the entry (shown without a mark) waits for its echo this long.
export const READ_GRACE_MS = 5000
// A longer wait for the write asks the daemon for the same session: old text is not typed into a new conversation, and a pane whose owner differs still sends.
const PIN_CHECK_MS = 250

/** When a `sent` entry that nothing shows turns `maybe`; undefined = time never does it. */
function seenDeadline(e: QueueEntry): number | undefined {
  if (e.state !== 'sent' || e.handedAt === undefined || e.matched) return undefined
  const s = e.stage?.stage
  if (s === 'queued' || s === 'read') return undefined
  return e.handedAt + (s === 'received' || s === 'filled' || s === 'entered' ? STAGED_SEEN_MS : HANDED_SEEN_MS)
}

/** The transcript item a `read` message became, when the daemon names it. */
const readItem = (e: QueueEntry): string | undefined => e.stage?.stage === 'read' ? e.stage.item_id : undefined

export class SendQueue {
  private list: QueueEntry[] = []
  private view: readonly QueueEntry[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private claimed = new Set<string>()
  /** Items a message that left was `read` as: kept from the `item_id` and text pairings. Not from `client_msg_id`, which is the daemon's other pairing and may disagree. */
  private reserved = new Set<string>()
  private disposed = false
  /** At most one: only the head can be waiting to retry a busy refusal. */
  private retry: { id: string; timer: ReturnType<typeof setTimeout> } | null = null
  /** Per entry with a `seenDeadline`: the timer that turns it `maybe`, and the time it was set for. */
  private seen = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>()
  private retiredDone: (() => void) | null = null
  /** Per entry reported `read`: the timer that lets it go if the transcript's echo never settles it. */
  private readTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Header rows that a staged entry claimed before it left, while the header still lists them (no second copy of a message that moved on). */
  private spent: HeaderRow[] = []
  private covered: readonly HeaderRow[] = []
  /** The host's daemon reports stages (`conversations.stages.v1`): a message is confirmed by its own id or its `read` stage, never by its text. */
  private stagesMode = false
  private listeners = new Set<() => void>()
  private userSends = new Set<() => void>()
  /** What the lost entries are judged from (null: no screen reports it), and the timer for the next one to come of age. */
  private evidence: LostEvidence | null = null
  private lostTimer: { due: number; id: ReturnType<typeof setTimeout> } | null = null

  private readonly intent = new SendNowIntent({
    entries: () => this.list,
    spent: () => this.spent,
    stagesMode: () => this.stagesMode,
    now: () => this.now(),
    linked: () => this.linked(),
    live: () => this.watching(),
    queueCut: () => this.evidence?.queueCut === true,
    stopped: () => this.disposed || this.retiredDone !== null,
    emit: () => this.emit(),
    pump: () => this.pump(),
  })

  private readonly port: SendPort
  private readonly now: () => number
  /** Set by the registry: where what leaves this queue is remembered (send-queue-departed.ts). */
  conversation?: string

  constructor(port: SendPort, now: () => number = Date.now) {
    this.port = port
    this.now = now
  }

  subscribe = (fn: () => void): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }
  entries = (): readonly QueueEntry[] => this.view
  /** Told of each message the person sends here (`enqueue`, `resend`), never of one the queue already held. */
  onUserSend = (fn: () => void): (() => void) => { this.userSends.add(fn); return () => { this.userSends.delete(fn) } }
  private tellSend(): void { // each on its own: a screen that throws stops neither the others nor the caller
    for (const fn of this.userSends) try { fn() } catch (err) { console.error('send subscriber failed', err) }
  }

  private clearRetry(): void {
    if (this.retry) clearTimeout(this.retry.timer)
    this.retry = null
  }

  private clearSeen(): void {
    for (const t of this.seen.values()) clearTimeout(t.timer)
    this.seen.clear()
    for (const t of this.readTimers.values()) clearTimeout(t)
    this.readTimers.clear()
    if (this.lostTimer) clearTimeout(this.lostTimer.id)
    this.lostTimer = null
  }

  /** The header rows a staged entry stands for (claimed now, or claimed before it left and still listed): PendingTail does not draw them. */
  coveredRows = (): readonly HeaderRow[] => this.covered

  /** A staged entry leaves the list: its row (`queue_at`'s, else the one it claimed) stays covered until the header stops listing it, and the item it was read as is reserved, loaded or not. */
  private leave(e: QueueEntry): void {
    const item = readItem(e)
    if (item !== undefined) this.reserved.add(item)
    if (e.stage === undefined) return
    // `queue_at` first: the settle can run before the header is read again, while the claim is still the old guess
    if (e.stage.queue_at !== undefined) this.spent.push({ text: cutRowText(e.text), at: e.stage.queue_at })
    else if (e.matched && e.claimAt !== undefined && !ruledOut(e, e.claimAt)) this.spent.push({ text: e.claimText!, at: e.claimAt })
  }

  private emit(): void {
    // timers belong to entries still in the list in the state they wait in: any way out (echo, dismiss, resend) takes the timer too
    if (this.retry && !this.list.some((e) => e.id === this.retry!.id && e.state === 'sending')) this.clearRetry()
    for (const [id, t] of [...this.seen]) {
      if (!this.list.some((e) => e.id === id && seenDeadline(e) === t.at)) { clearTimeout(t.timer); this.seen.delete(id) }
    }
    for (const e of this.list) {
      const at = seenDeadline(e)
      if (at !== undefined && !this.seen.has(e.id)) this.seen.set(e.id, { at, timer: setTimeout(() => this.handedTimeout(e), Math.max(0, at - this.now())) })
    }
    for (const [id, t] of [...this.readTimers]) {
      if (!this.list.some((e) => e.id === id && e.stage?.stage === 'read')) { clearTimeout(t); this.readTimers.delete(id) }
    }
    const rows = coveredOf(this.list, this.spent)
    if (rows.length !== this.covered.length || rows.some((r, i) => r.text !== this.covered[i].text || r.at !== this.covered[i].at)) this.covered = rows
    this.view = this.list.map((e) => this.viewOf(e))
    this.listeners.forEach((l) => l())
    this.intent.poke()
    this.remember()
  }

  private remember(): void {
    if (this.conversation !== undefined) saveMemory(this.conversation)
  }

  /** Let the held box go (the message left the App's hands, or was dropped): its previews are revoked, nothing of it comes back. */
  private release(e: QueueEntry): void {
    if (!e.held) return
    for (const a of e.held.chips) revokePreviewUrl(a.previewUrl)
    e.held = undefined
  }

  /** Queue a message (already planned / normalized). `held` is the box it came from, for a recall. Returns its client_msg_id. */
  enqueue(text: string, held?: HeldDraft): string {
    const at = this.now()
    const id = newClientMsgId()
    this.list.push({ id, ids: [id], text, state: 'undo', createdAt: at, undoUntil: at + UNDO_MS, startedAt: at, ...(held ? { held } : {}) })
    this.emit()
    this.pump()
    this.tellSend()
    return id
  }

  /**
   * Take messages back from the App: only entries still in its hands (the send buffer, `undo`) can go; one the driver has handed out
   * (`sending` and later) cannot. The check and the removal are one synchronous step, so a message is either taken here or handed
   * out by `pump`, never both. Returns what the box held, in sending order.
   */
  private take(match: (e: QueueEntry) => boolean): Array<{ text: string; held?: HeldDraft }> {
    const taken = this.list.filter((e) => e.state === 'undo' && match(e))
    if (taken.length === 0) return []
    this.list = this.list.filter((e) => !taken.includes(e))
    this.emit()
    this.pump()
    return taken.map((e) => ({ text: e.text, ...(e.held ? { held: e.held } : {}) })) // the previews now belong to the caller
  }

  /** Take one message back (the Undo button, inside the send buffer): its box, or undefined when it has left. */
  takeBack(id: string): { text: string; held?: HeldDraft } | undefined { return this.take((e) => e.id === id)[0] }

  /** Take every message the App still holds back (the Up key in an empty box), oldest first. */
  takeAllHeld(): Array<{ text: string; held?: HeldDraft }> { return this.take(() => true) }

  /** How many messages the App still holds (the send buffer). */
  heldCount(): number { return this.list.filter((e) => e.state === 'undo').length }

  /** Take a message back inside the send buffer: returns its text for the box. */
  undo(id: string): string | undefined {
    const back = this.takeBack(id)
    if (back?.held) for (const a of back.held.chips) revokePreviewUrl(a.previewUrl) // a caller that only wants the text lets the previews go
    return back?.text
  }

  /**
   * The person asks to send a `maybe` / `failed` entry again. A `maybe` one on a port that `replays` is the SAME message again, under
   * the same id (returned). Otherwise it is a NEW message with a NEW client_msg_id: the daemon's
   * ledger is in memory with a TTL, so the old id may be replayed (a cached `dropped`) or forgotten (a restart: the request
   * would run a second time under the old id). The old entry stays, marked superseded. The caller confirms first for a
   * `maybe` (it may have run). Returns the new id.
   */
  resend(id: string, reset?: Reset): string | undefined {
    const i = this.list.findIndex((x) => x.id === id)
    const e = this.list[i]
    if (!e || (e.state !== 'maybe' && e.state !== 'failed')) return undefined
    const at = this.now()
    if (e.state === 'maybe' && this.port.replays) {
      Object.assign(e, { state: 'undo', undoUntil: at, resent: true, outcome: undefined })
      this.emit()
      this.pump()
      this.tellSend()
      return id
    }
    const next = newClientMsgId()
    if (e.state === 'failed' && !e.lost) e.unsent = true
    e.state = 'superseded'
    e.supersededBy = next
    e.outcome = undefined // it may hold the composer's text, which lives only while its bubble shows it
    this.list.splice(i + 1, 0, { id: next, ids: [next], text: e.text, state: 'undo', createdAt: at, undoUntil: at, startedAt: at, resent: true, ...(reset ? { reset } : {}) })
    this.emit()
    this.pump()
    this.tellSend()
    return next
  }

  dismiss(id: string): void {
    for (const x of this.list) if (x.id === id && x.state !== 'sending') {
      this.release(x)
      this.leave(x)
      if (this.conversation !== undefined) recordDeparted(this.conversation, [x])
    }
    this.list = this.list.filter((x) => x.id !== id || x.state === 'sending')
    this.emit()
  }

  /**
   * An observation of Claude Code's own queue line (header.queued, only the rows the deck actually renders: `shownHeaderQueue`, the `user`
   * ones). A row is identified by (text, at), and claimed one to one, in this order: the rows of entries that left (`spent`); the claims that
   * stand; a `sending` / `sent` entry whose stage names it (`queue_at`, the same text once cut); else a `handed` entry with the same text
   * (trailing whitespace trimmed) handed no later than 2 s after the row's stamp (an older row is someone else's), the nearest of those. An
   * entry with a `queue_at` takes no other row, and drops a claim on one, and no row far after the Enter is its own (`claimRows`). A claim is otherwise sticky: the entry keeps its row while that row is rendered. A claimed entry is hidden (the row stands
   * for it) and never goes `maybe`; when its row stops being rendered without an echo it shows again, and past its `seenDeadline` it is
   * `maybe`. Idempotent: it emits only on a change (the caller reports on every header change and on every queue change).
   */
  setHeaderQueue(rows: readonly HeaderRow[]): void {
    const res = this.claim(this.list, this.spent, rows)
    this.spent = res.spent
    if (res.changed) this.emit()
    this.intent.listed(rows)
  }

  /**
   * What the entries and the covered rows will be once `rows` is reported (setHeaderQueue), without touching the queue: PendingTail draws from this, so a
   * header frame that arrives before the driver's effect has run is already one bubble in the render it arrives in.
   */
  previewHeaderQueue(rows: readonly HeaderRow[]): { entries: readonly QueueEntry[]; covered: readonly HeaderRow[]; rushed: readonly HeaderRow[] } {
    const list = this.list.map((e) => this.viewOf(e))
    const res = this.claim(list, [...this.spent], rows)
    return { entries: list, covered: coveredOf(list, res.spent), rushed: this.intent.rushed(list, res.spent, rows) }
  }

  private viewOf(e: QueueEntry): QueueEntry {
    return this.stagesMode ? { ...e, stagesHost: true } : { ...e }
  }

  private claim(list: QueueEntry[], spent: HeaderRow[], rows: readonly HeaderRow[]): { changed: boolean; spent: HeaderRow[] } {
    const res = claimRows(list, spent, rows)
    for (const e of list) if (e.state === 'sent' && e.mode !== undefined && !e.matched && this.staleHanded(e)) { this.markUnseen(e); res.changed = true }
    return res
  }

  private staleHanded(e: QueueEntry): boolean {
    const at = seenDeadline(e)
    return at !== undefined && this.now() >= at
  }

  /** A `maybe` the daemon still vouches for (queued, read, or entered inside its window) is `sent` again. A `superseded` one is not `maybe`, so it stays. */
  private recover(e: QueueEntry): boolean {
    const s = e.stage?.stage
    if (e.state !== 'maybe' || !(s === 'queued' || s === 'read' || (s === 'entered' && (e.handedAt === undefined || this.now() < e.handedAt + STAGED_SEEN_MS)))) return false
    e.state = 'sent'
    e.outcome = undefined
    e.mode ??= e.stage!.mode ?? 'fill'
    e.handedAt ??= this.now() // the App's own clock: the daemon's `entered_at` is another machine's
    return true
  }

  private markUnseen(e: QueueEntry): void {
    e.state = 'maybe'
    e.outcome = { kind: 'unknown', reason: 'not_seen' }
  }

  /** Whether the host reports stages. On, the transcript's text is no longer a way to confirm a message (a terminal-typed twin has no id and would take an older message's place). */
  setStagesMode(on: boolean): void {
    if (this.stagesMode === on) return
    this.stagesMode = on
    if (!on) {
      // The host no longer reports stages (a downgraded daemon): what the entries held from the old one is not true any more, and today's matching takes over.
      // An entry the daemon already called `read` is in the transcript by its word: it is finished here (its claimed row stays covered until the header lets it go).
      const finished = this.list.filter((e) => e.stage?.stage === 'read')
      for (const e of finished) { this.release(e); this.leave(e) }
      if (finished.length > 0) this.list = this.list.filter((e) => !finished.includes(e))
      for (const e of this.list) {
        if (e.lost && e.stage?.reason === 'not_delivered') this.markUnseen(e) // a `failed` without its stage or outcome says nothing
        e.stage = e.lost = undefined
      }
      for (const t of this.readTimers.values()) clearTimeout(t)
      this.readTimers.clear()
    }
    this.emit()
    this.pump() // a finished entry may have been the one being sent: the next must not wait for an event that will not come
  }

  /**
   * The daemon's stages by client_msg_id (message stages, `conversations.stages.v1`). An entry's stage is the stage of its NEWEST id that has one (L1: a busy
   * retry's new id takes over from an earlier id's terminal `failed/busy`). An entry none of whose ids has a stage is untouched (today's matching).
   * `read` leaves the entry without a mark until `reconcile` settles it (at once when the item it names is loaded) or `READ_GRACE_MS`; `recalled` takes it off. Idempotent.
   */
  setStages(stages: Readonly<Record<string, Stage>>): void {
    let changed = false
    const gone = new Set<QueueEntry>()
    for (const e of this.list) {
      if (e.state === 'superseded') continue
      let s: Stage | undefined
      // a retry that did not get it through: only its own id speaks, not an earlier attempt's `failed/busy`
      const from = e.state === 'failed' || e.state === 'maybe' ? e.ids.length - 1 : 0
      for (let i = e.ids.length - 1; i >= from && !s; i--) s = stages[e.ids[i]]
      if (!s) {
        // The ledger lost what it had told (the daemon restarted, or forgot the id): where the message is is not known any more, and its text must not settle it.
        // A failure both the answer and the ledger told stands; a `failed` stage on a `maybe` / `sent` entry does not (mark and buttons would disagree).
        const failed = e.state === 'failed' && e.stage?.stage === 'failed'
        if (this.stagesMode && !e.lost && !failed && e.stage !== undefined && e.stage.stage !== 'unknown' && e.stage.stage !== 'read') {
          // only the host's Enter time can bound what the App may judge it from; a refusal (`failed`) is already an answer
          if (e.stage.entered_at !== undefined && e.state !== 'failed') e.lost = { from: e.stage.entered_at, at: this.now(), sawQueued: e.stage.stage === 'queued' || e.stage.queue_at !== undefined || e.claimAt !== undefined }
          e.stage = { stage: 'unknown', at: this.now(), reason: 'ledger_lost' }
          if (e.state === 'sent') this.markUnseen(e)
          changed = true
        }
        continue
      }
      if (e.lost) { // the daemon speaks of it again: the App's verdict gives way
        if (e.stage?.reason === 'not_delivered') this.markUnseen(e)
        e.lost = undefined
        changed = true
      }
      const same = e.stage && e.stage.stage === s.stage && e.stage.at === s.at && e.stage.reason === s.reason && e.stage.mode === s.mode
        && e.stage.entered_at === s.entered_at && e.stage.queue_at === s.queue_at && e.stage.item_id === s.item_id
      if (same) { if (this.recover(e)) changed = true; continue }
      if (s.stage === 'recalled') { gone.add(e); continue }
      e.stage = { stage: s.stage, at: s.at, ...(s.reason !== undefined ? { reason: s.reason } : {}), ...(s.mode !== undefined ? { mode: s.mode } : {}),
        ...(s.entered_at !== undefined ? { entered_at: s.entered_at } : {}), ...(s.queue_at !== undefined ? { queue_at: s.queue_at } : {}), ...(s.item_id !== undefined ? { item_id: s.item_id } : {}) }
      this.recover(e)
      changed = true
      if (s.stage === 'read' && !this.readTimers.has(e.id)) this.readTimers.set(e.id, setTimeout(() => this.readGraceOver(e), READ_GRACE_MS))
    }
    if (gone.size > 0) {
      for (const e of gone) { this.release(e); this.leave(e) }
      this.list = this.list.filter((x) => !gone.has(x))
      changed = true
    }
    if (!changed) return
    this.emit()
    if (gone.size > 0) this.pump()
  }

  /** What the screen holds right now (conversation, queue rows, stages, link), from one render; null when it leaves. The lost entries are judged from it. */
  setEvidence(ev: LostEvidence | null): void {
    // time without a settled link does not count towards the minute, nor does time with the pane unmounted (nobody saw whether the link held);
    // a verdict already reached is not taken back
    if (ev?.live && !this.evidence?.live) restartMinute(this.list, this.now())
    const linked = this.linked()
    this.evidence = ev
    if (linked && !this.linked()) this.pump() // nothing is held while the pane is gone or the link down
    this.judge()
    this.intent.poke()
  }

  private linked(): boolean {
    return this.evidence?.linked === true
  }

  /** Whether a send-now may go out: the pane is on a live socket and, where the host reports stages, has the whole ledger of this connection. */
  private watching(): boolean {
    return this.linked() && (this.evidence!.live || !this.stagesMode)
  }

  judge(): void {
    this.judgeNow()
    this.remember() // it may have changed what has left, or only a lost entry's notes
  }

  /** Without a live link nothing is concluded, and what was concluded stands (judgeQueue). */
  private judgeNow(): void {
    if (this.lostTimer && slept(this.lostTimer.due, this.now())) restartMinute(this.list, this.now()) // whatever runs first after it
    if (this.lostTimer) clearTimeout(this.lostTimer.id)
    this.lostTimer = null
    if (this.disposed || this.retiredDone || !this.evidence) return
    // the conversation may be open in other panes: their messages and what they own count here too (read only), and so does what left a queue of it
    const scope = this.evidence.scope
    const others = scope === undefined ? [] : [...queues].filter(([k, q]) => q !== this && conversationOf(k) === scope).map(([, q]) => q)
    const all = [this, ...others]
    // before `departedOf`: what was read back expires here
    const open = scope === undefined ? undefined : heldElsewhere(scope)
    // only on a live link: the stages held otherwise are an old connection's
    if (scope !== undefined && this.evidence.live) {
      settleDeparted(scope, this.evidence)
      if (open) settleLeft(open, this.evidence, true)
    }
    const gone = scope === undefined ? undefined : departedOf(scope)
    // until the stored messages are read, who else may own an item or a row is not known: nothing is concluded, a row seen is still noted
    const ev = scope !== undefined && memoryPending(scope) ? { ...this.evidence, live: false } : this.evidence
    const res = judgeQueue(this.list, [...all.flatMap((q) => q.spent), ...(gone?.spent ?? []), ...(open?.spent ?? [])], ev,
      new Set([...all.flatMap((q) => [...q.claimed, ...q.reserved]), ...(gone?.owned ?? []), ...(open?.owned ?? [])]), this.now(),
      [...others.flatMap((q) => q.list), ...(gone?.entries ?? []), ...(open?.entries ?? [])])
    if (res.next !== undefined) this.lostTimer = { due: res.next, id: setTimeout(() => this.judge(), res.next - this.now()) }
    for (const { entry, itemId } of res.read) {
      this.claimed.add(itemId)
      this.release(entry)
      this.leave(entry)
      this.list = this.list.filter((x) => x !== entry)
    }
    if (!res.changed && res.read.length === 0) return
    this.emit()
    if (res.read.length > 0) this.pump()
  }

  /** `read` and nothing in the loaded transcript settled the entry: it is in the transcript by the daemon's word, so it goes. */
  private readGraceOver(e: QueueEntry): void {
    this.readTimers.delete(e.id)
    if (this.disposed || !this.list.includes(e)) return
    this.release(e)
    this.leave(e)
    this.list = this.list.filter((x) => x !== e)
    this.emit()
    this.pump()
  }

  /** The transcript's user messages: an entry whose echo is there is done (the transcript shows it from now on). */
  reconcile(items: readonly UserItem[]): void {
    const sources = this.port.echo?.sources ?? ['user']
    const users = items.filter((i) => sources.includes(i.source) && !this.claimed.has(i.id))
    // one called 「沒有送到」 (`failed` and `lost`) is still settled by its item, should it show up
    const open = this.list.filter((e) => e.state === 'sent' || e.state === 'maybe' || e.state === 'sending' || (e.state === 'failed' && e.lost))
    const done = new Set<QueueEntry>()
    const take = (e: QueueEntry, u: UserItem) => { this.claimed.add(u.id); done.add(e) }
    // 1. an item that carries a client_msg_id is paired by that id and by nothing else (the daemon already paired it)
    for (const u of users) {
      const e = u.client_msg_id != null ? open.find((x) => x.ids.includes(u.client_msg_id!) && !done.has(x)) : undefined
      if (e) take(e, u)
    }
    const taken = (id: string): boolean => this.claimed.has(id) || this.reserved.has(id)
    // 2. the item the daemon names for a `read` message, whatever its source (it is the daemon's own pairing); one carrying an id is that id's
    for (const e of open) {
      const id = readItem(e)
      if (done.has(e) || id === undefined || taken(id)) continue
      const u = items.find((i) => i.id === id && i.client_msg_id == null)
      if (u) take(e, u)
    }
    // 3. the rest by text, in the daemon's window (2 s before the request, 30 s after it was handed out). A message still `sending` is never
    // settled this way: only the steps above or its transport outcome can. A row stamped more than 2 s before the entry was handed is someone
    // else's: never a match. Rows go oldest first; each takes
    //  - a `queued` row (Claude Code read its queue): first the entry that claimed a header row (FIFO by the claimed row's stamp: the queue
    //    is read in order), else the nearest unclaimed one;
    //  - a `user` row: only the nearest entry that never claimed a header row.
    const refOf = (e: QueueEntry) => e.handedAt ?? e.startedAt
    const rows = this.stagesMode ? [] : users.filter((u) => !taken(u.id) && u.client_msg_id == null).sort((a, b) => a.at - b.at)
    for (const u of rows) {
      const fits = (e: QueueEntry): boolean => {
        if (e.state === 'sending' || done.has(e) || normalizePrompt(u.text) !== e.text || u.at < refOf(e) - ECHO_BEFORE_MS) return false
        // one sent again under its id keeps its first `startedAt`, so its last answer bounds the window.
        // a handed message's echo may come minutes later (Claude Code read it off its queue), even after it went `maybe`
        const to = e.state === 'sent' || (e.state === 'maybe' && e.handedAt !== undefined) ? (e.settledAt ?? e.startedAt) + (this.port.echo?.afterMs ?? ECHO_BEFORE_MS) : Math.max(e.startedAt + HAND_TIMEOUT_MS, this.replaying(e) ? e.settledAt! : 0) + ECHO_AFTER_MS
        return u.at <= to
      }
      const cands = open.filter(fits)
      let pick: QueueEntry | undefined
      if (u.source === 'queued') pick = cands.filter((e) => e.claimAt !== undefined).sort((a, b) => a.claimAt! - b.claimAt!)[0]
      if (!pick) pick = nearest(cands.filter((e) => e.claimAt === undefined), u.at, refOf)
      if (pick) take(pick, u)
    }
    if (done.size === 0) return
    for (const x of done) { this.release(x); this.leave(x) }
    this.list = this.list.filter((x) => !done.has(x))
    this.emit()
    this.pump()
  }

  /** 「強制送出」: remembered until the messages it marks are on Claude Code's queue, then `run` once (send-now-intent.ts). */
  sendNow(run: () => Promise<SendNowOutcome>): void { this.intent.press(run) }

  /** The result of the last send-now not told yet; each is handed out once (subscribers are woken when one arrives). */
  takeSendNowNotice(): SendNowNotice | undefined { return this.intent.take() }

  interrupt(): Promise<SendOutcome> { return this.port.interrupt() }

  /** What this queue would leave behind now. One waiting to retry a busy refusal sent nothing. */
  private leftBehind(): [QueueEntry[], string[], HeaderRow[]] {
    return [this.list.filter((e) => e.id !== this.retry?.id), [...this.claimed, ...this.reserved], this.spent]
  }

  addSent(d: Departed): void { addLeft(d, ...this.leftBehind()) }

  /** Whether `addSent` would add a message, without gathering anything. */
  hasSent(): boolean { return this.list.some((e) => e.id !== this.retry?.id && competesAfterLeaving(e)) }

  /** The queue leaves the registry: what it held still counts for its conversation. */
  depart(): void {
    if (this.conversation !== undefined) recordDeparted(this.conversation, ...this.leftBehind())
  }

  /**
   * The queue's conversation will not be shown again (the pane moved to another session): everything not yet handed out (undo
   * window, waiting for idle, a settled entry) is dropped, since the old text must never reach another session and nobody is
   * left to drive it. A request already in flight is let run; when its answer lands the queue disposes itself and calls
   * `onDone` (at once when nothing is in flight).
   */
  retire(onDone: () => void): void {
    // an entry waiting to retry a busy refusal has no request in flight: it goes with the rest
    const waiting = this.retry?.id
    for (const e of this.list) if (e.state !== 'sending' || e.id === waiting) this.release(e)
    this.list = this.list.filter((e) => e.state === 'sending' && e.id !== waiting)
    this.intent.stop()
    this.clearRetry()
    this.clearSeen()
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.listeners.clear()
    if (this.list.length === 0) { this.dispose(); onDone(); return }
    this.retiredDone = onDone
    this.view = this.list.map((e) => ({ ...e }))
  }

  /**
   * The pane is gone for good: no timer, no further request, nothing emitted. A message already handed out (`sending`) keeps
   * whatever the daemon makes of it and its answer is ignored; one still in its undo window or waiting for idle is dropped.
   */
  dispose(): void {
    this.disposed = true
    this.intent.stop()
    this.clearRetry()
    this.clearSeen()
    for (const e of this.list) this.release(e)
    this.list = []
    this.view = []
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.listeners.clear()
  }

  // One at a time: nothing goes while any entry is being sent (a resend is spliced in before it), else the first one in its undo window that a
  // remembered send-now does not hold back is next.
  private pump(): void {
    if (this.disposed || this.retiredDone) return
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    if (this.list.some((e) => e.state === 'sending')) return
    const head = this.list.find((e) => e.state === 'undo' && !this.intent.holds(e))
    if (!head) return
    const left = head.undoUntil - this.now()
    if (left > 0) { this.timer = setTimeout(() => this.pump(), left); return }
    this.dispatch(head)
  }

  /** One attempt under the entry's current id. Through a port that can pin, the request waits until the message is stored (spec 2027-01-02 §7). */
  private dispatch(e: QueueEntry): void {
    // sent again under its id, its row may carry the first hand-out's time: the text match still starts there
    if (!this.replaying(e)) e.startedAt = this.now()
    e.state = 'sending'
    this.emit()
    const id = e.ids[e.ids.length - 1]
    const { text, resent, reset } = e
    const submit = (port: SendPort, sameSession?: boolean): void => {
      void (sameSession ? port.submit(text, id, { sameSession: true, ...(reset ? { reset } : {}) }) : port.submit(text, id)).then((o) => this.settle(e, o))
    }
    const stored = this.port.pin && this.conversation !== undefined ? storedBeforeSend(this.conversation) : undefined
    if (!stored) return submit(this.port, resent)
    const pinned = this.port.pin!() // where it goes is settled now, not when the wait is over
    const since = this.now()
    void stored.then(() => {
      e.startedAt = this.now()
      // the queue left, or the wait was long: the pane may show another conversation by now, and this text must not reach it
      submit(pinned, resent || this.disposed || this.retiredDone !== null || e.startedAt - since > PIN_CHECK_MS)
    })
  }

  /** This attempt sends an id that already had an outcome. */
  private replaying(e: QueueEntry): boolean {
    return this.port.replays === true && e.settledAt !== undefined
  }

  /** The retry timer fired: the next attempt, under the id chosen when it was scheduled. */
  private retryBusy(e: QueueEntry): void {
    this.retry = null
    if (this.disposed || this.retiredDone || e.state !== 'sending' || !this.list.includes(e)) return
    this.dispatch(e)
  }

  private settle(e: QueueEntry, o: SendOutcome): void {
    // the queue has left: what is remembered of the message takes the answer
    if ((this.disposed || this.retiredDone) && this.conversation !== undefined) {
      answerDeparted(this.conversation, e.id, o)
      this.remember()
    }
    if (this.disposed) return
    if (this.retiredDone) {
      // retired: the answer changes nothing and starts nothing; the last one in flight frees the queue
      this.release(e)
      this.list = this.list.filter((x) => x !== e)
      if (this.list.every((x) => x.state !== 'sending')) { const done = this.retiredDone; this.dispose(); done() }
      return
    }
    if (e.state !== 'sending' || !this.list.includes(e)) return // already echoed by the transcript
    // this attempt never went out, but the first may have arrived: still `maybe`, or the next try would take a new id and send it twice
    if (this.replaying(e) && o.kind === 'rejected' && o.unsent) o = { kind: 'network' }
    e.outcome = o
    e.settledAt = this.now()
    if (o.kind === 'refused' && o.reason === 'busy' && (e.busyRetries ?? 0) < BUSY_RETRIES) {
      // nothing was sent: try again, under a NEW id (a fill refusal is recorded under its id and would replay itself). The entry stays `sending`.
      const delay = BUSY_RETRY_BASE_MS * 2 ** (e.busyRetries ?? 0)
      e.busyRetries = (e.busyRetries ?? 0) + 1
      const next = newClientMsgId()
      e.ids.push(next)
      this.clearRetry()
      this.retry = { id: e.id, timer: setTimeout(() => this.retryBusy(e), delay) }
      this.emit()
      return
    }
    e.reset = undefined // it holds the composer's text, and no retry is scheduled
    this.release(e) // the daemon took it (or it failed): its box is not coming back
    if (o.kind === 'accepted') e.state = 'sent'
    else if (o.kind === 'handed') {
      e.state = 'sent'
      e.mode = o.mode
      e.handedAt = this.now()
    }
    else if (mayHaveRun(o)) e.state = 'maybe'
    else e.state = 'failed'
    if (e.state === 'failed') e.lost = undefined // a refusal is an answer: nothing left to judge
    if (e.state !== 'sent' && e.ids.length > 1 && e.stage?.stage === 'failed' && e.stage.reason === 'busy') e.stage = undefined // an earlier attempt's
    this.recover(e) // the stage may have beaten the answer
    this.emit()
    this.pump()
    this.judge()
  }

  /** `handed` and nothing showed it by its `seenDeadline`: neither the queue line nor the transcript. */
  private handedTimeout(e: QueueEntry): void {
    this.seen.delete(e.id)
    if (this.disposed || !this.list.includes(e)) return
    if (this.staleHanded(e)) this.markUnseen(e)
    this.emit() // a timer can fire a moment before `now` reaches the deadline: emit sets it again
  }
}

const queues = new Map<string, SendQueue>()

/** What would be remembered if every queue of the conversation left now, with what already has. */
function sentOf(conversation: string): Departed | undefined {
  const gone = departedOf(conversation)
  const mine = [...queues].filter(([key]) => conversationOf(key) === conversation).map(([, q]) => q)
  if (!gone?.entries.length && !mine.some((q) => q.hasSent())) return undefined
  const d: Departed = { entries: [...(gone?.entries ?? [])], owned: new Set(gone?.owned), spent: [...(gone?.spent ?? [])] }
  for (const q of mine) q.addSent(d)
  return d
}

/** The pane's queue: it survives the component (a tab switch unmounts the pane). Made on the port of the adapter bound to `key` (a worker's), else on `make` (a terminal's). */
export function sendQueueFor(key: string, make: () => SendPort): SendQueue {
  let q = queues.get(key)
  if (!q) {
    q = new SendQueue((adapterOf(key)?.port ?? make)())
    const conversation = conversationOf(key)
    q.conversation = conversation
    queues.set(key, q)
    openMemory(conversation, () => sentOf(conversation), () => { for (const [k, x] of queues) if (conversationOf(k) === conversation) x.judge() })
  }
  return q
}

/** Whether a queue is held under this key (the registry's size is `sendQueueCount`). */
export const hasSendQueue = (key: string): boolean => queues.has(key)
export const sendQueueCount = (): number => queues.size

/** Dispose and forget the queues whose key matches (a pane that is gone for good); returns how many were released. */
export function releaseSendQueues(match: (key: string) => boolean): number {
  let n = 0
  for (const [key, q] of [...queues]) {
    if (!match(key)) continue
    queues.delete(key)
    q.depart() // before `dispose` empties it
    q.dispose()
    saveMemory(conversationOf(key))
    n++
  }
  return n
}

let retiring = 0
/** Retired queues still waiting for a request in flight (they are no longer in the registry). */
export const retiringQueueCount = (): number => retiring

// A retired queue's request in flight is still a write on its way to the execution: the pane's hand-over controls wait for it (#2659).
// Counted per key and announced, because a retired queue emits nothing of its own.
const retiringByKey = new Map<string, number>()
const retiringListeners = new Set<() => void>()
const announceRetiring = (): void => retiringListeners.forEach((l) => l())
export const subscribeRetiring = (fn: () => void): (() => void) => { retiringListeners.add(fn); return () => { retiringListeners.delete(fn) } }
/** How many retired queues whose key starts with `prefix` still have a request in flight. */
export function retiringInFlight(prefix: string): number {
  let n = 0
  for (const [key, c] of retiringByKey) if (key.startsWith(prefix)) n += c
  return n
}

/**
 * Retire the queues whose key matches (the pane shows another session now): see `SendQueue.retire`. Each is detached from the
 * registry AT ONCE, so the next `sendQueueFor` of the same key (the pane flips back) is a fresh queue; the old one only waits
 * for its request in flight and then disposes itself.
 */
export function retireSendQueues(match: (key: string) => boolean): void {
  for (const [key, q] of [...queues]) {
    if (!match(key)) continue
    queues.delete(key)
    q.depart() // before `retire` drops what is not in flight
    retiring++
    retiringByKey.set(key, (retiringByKey.get(key) ?? 0) + 1)
    q.retire(() => {
      retiring--
      const left = (retiringByKey.get(key) ?? 1) - 1
      if (left > 0) retiringByKey.set(key, left); else retiringByKey.delete(key)
      announceRetiring()
    })
    saveMemory(conversationOf(key))
    announceRetiring()
  }
}

/** Tests only. */
export function clearAllSendQueues(): void {
  retiring = 0
  retiringByKey.clear()
  queues.forEach((q) => q.dispose())
  queues.clear()
  clearDeparted()
  forgetMainMemory()
}
