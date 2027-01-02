// spa/src/lib/conversations/send-queue-departed.ts — what messages that left a queue (removed, pane closed or moved on) still count for, per conversation,
// while the page lives, and past it through the main process's memory (send-queue-main-memory.ts). Never localStorage or a log: the entries hold message text.
import type { HeaderRow, QueueEntry } from './send-queue'
import { cutRowText, type LostEvidence } from './send-queue-lost'
import { mayHaveRun, type SendOutcome } from './send'
import type { UserItem } from './types'

export interface Departed {
  /** Sent, with no outcome known: they compete for items and rows like any other message. No queue drives them: `settleDeparted` keeps them up to date. */
  entries: QueueEntry[]
  /** Items that already have an owner. */
  owned: Set<string>
  /** Queue rows covered when a queue left. */
  spent: HeaderRow[]
}

const departed = new Map<string, Departed>()

/** A queue key (`pane|host|session`) without its pane: `draftKey('', host, session)`, the same for every pane of the conversation. */
export const conversationOf = (key: string): string => key.slice(Math.max(0, key.indexOf('|')))

export const departedOf = (conversation: string): Departed | undefined => departed.get(conversation)
/** Tests only. */
export const clearDeparted = (): void => departed.clear()

const ofConversation = (conversation: string): Departed => {
  const d = departed.get(conversation) ?? { entries: [], owned: new Set<string>(), spent: [] }
  departed.set(conversation, d)
  return d
}

const neverSent = (e: QueueEntry): boolean => e.state === 'undo' || e.unsent === true || (e.state === 'failed' && !e.lost)
/** Whether an entry leaving its queue is still one to compete: one never sent is not, a `read` one only owns its item. */
export const competesAfterLeaving = (e: QueueEntry): boolean => !neverSent(e) && e.stage?.stage !== 'read'

/** Writes onto `d` what `entries` leaving their queue count for, with what else it owned (`owned`, `spent`). */
export function addLeft(d: Departed, entries: readonly QueueEntry[], owned: Iterable<string> = [], spent: readonly HeaderRow[] = []): void {
  for (const id of owned) d.owned.add(id)
  d.spent.push(...spent)
  for (const e of entries) {
    if (neverSent(e)) continue
    if (e.stage?.stage === 'read') { if (e.stage.item_id !== undefined) d.owned.add(e.stage.item_id); continue }
    // the row the daemon names is its own even if no header has shown the claim yet (the same pick as the covered row of a leaving entry)
    const at = e.stage?.queue_at ?? e.claimAt
    d.entries.push({ ...e, ids: [...e.ids], held: undefined, reset: undefined, outcome: undefined, ...(at === undefined ? {} : { matched: true, claimAt: at, claimText: e.stage?.queue_at === undefined ? e.claimText : cutRowText(e.text) }) })
  }
}

export function recordDeparted(conversation: string, entries: readonly QueueEntry[], owned: Iterable<string> = [], spent: readonly HeaderRow[] = []): void {
  addLeft(ofConversation(conversation), entries, owned, spent)
}

/** A message as another page stored it: the page that had it `sending` may be gone. */
export const revived = (e: HeldEntry): QueueEntry => ({ ...e, ids: [...e.ids], state: e.state === 'sending' ? 'maybe' : e.state })

/** What a page that is gone had stored becomes this page's own. */
export function adoptDeparted(conversation: string, held: HeldSends, knownIds: ReadonlySet<string>): void {
  const d = ofConversation(conversation)
  d.entries.push(...held.entries.filter((e) => !knownIds.has(e.id)).map(revived))
  for (const id of held.owned) d.owned.add(id)
  d.spent.push(...held.spent.filter((r) => !d.spent.some((s) => s.at === r.at && s.text === r.text)))
}

/** The answer of a request that was in flight when its queue left: read as `settle` reads it, except that nothing is tried again. */
export function answerDeparted(conversation: string, id: string, o: SendOutcome): void {
  const d = departed.get(conversation)
  const e = d?.entries.find((x) => x.id === id)
  if (!d || !e) return
  if (o.kind === 'accepted' || o.kind === 'handed') e.state = 'sent'
  else if (mayHaveRun(o)) e.state = 'maybe'
  else d.entries = d.entries.filter((x) => x !== e) // refused, a busy one too: nobody is left to try it again
}

/**
 * What the evidence says of those that left, as `setStages` does for the listed ones. One the daemon calls `read`, or an item carries the id of, stops
 * competing and its item is owned from then on; one whose id in use failed was not sent. Otherwise its newest stage is taken over, `recalled` too:
 * an older daemon marks every queued message so (`recallAll`), more than what came back; today's marks only what it took back and could pair.
 */
export function settleDeparted(conversation: string, ev: LostEvidence): void {
  const d = departed.get(conversation)
  if (d) settleLeft(d, ev)
}

/**
 * `settleDeparted` on any `Departed`. `stillOpen`: the copy of a window still open, where a `failed` settles nothing: that window tries a busy one again
 * under an id the copy does not have.
 */
export function settleLeft(d: Departed, ev: LostEvidence, stillOpen = false): void {
  d.entries = d.entries.filter((e) => {
    const item = ev.items.find((i): i is UserItem => i.type === 'user' && e.ids.includes((i as UserItem).client_msg_id ?? ''))
    const read = e.ids.map((id) => ev.stages[id]).find((s) => s?.stage === 'read')
    if (item) d.owned.add(item.id)
    if (read?.item_id !== undefined) d.owned.add(read.item_id)
    if (item || read) return false
    const id = [...e.ids].reverse().find((i) => ev.stages[i])
    if (id === undefined) return true
    const s = ev.stages[id]
    if (s.stage === 'failed') return stillOpen || id !== e.ids[e.ids.length - 1] // an older id's `failed/busy` says nothing of the try after it
    e.stage = { ...s, entered_at: s.entered_at ?? e.lost?.from ?? e.stage?.entered_at } // a stage with no Enter time keeps the start it had
    e.lost = undefined // the daemon speaks of it: its start, not the one the App kept
    if (e.state === 'failed') e.state = 'maybe' // `failed` was the App's own verdict
    if (s.queue_at !== undefined) { e.matched = true; e.claimAt = s.queue_at; e.claimText = cutRowText(e.text) }
    return true
  })
}
