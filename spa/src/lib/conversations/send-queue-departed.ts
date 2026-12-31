// spa/src/lib/conversations/send-queue-departed.ts — what messages that left a queue (removed, pane closed or moved on) still count for, per conversation,
// while some pane shows it. In memory only, never localStorage or a log: the entries hold message text.
import type { HeaderRow, QueueEntry } from './send-queue'
import { cutRowText, type LostEvidence } from './send-queue-lost'
import type { UserItem } from './types'

export interface Departed {
  /** Sent, with no outcome known: they compete for items and rows like any other message. Frozen: no stage reaches them any more. */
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

/** `entries` leave their queue, with what else it owned (`owned`, `spent`). One never sent (`undo`, refused) counts for nothing; a `read` one only owns its item. */
export function recordDeparted(conversation: string, entries: readonly QueueEntry[], owned: Iterable<string> = [], spent: readonly HeaderRow[] = []): void {
  const d = departed.get(conversation) ?? { entries: [], owned: new Set<string>(), spent: [] }
  departed.set(conversation, d)
  for (const id of owned) d.owned.add(id)
  d.spent.push(...spent)
  for (const e of entries) {
    if (e.state === 'undo' || (e.state === 'failed' && !e.lost)) continue
    if (e.stage?.stage === 'read') { if (e.stage.item_id !== undefined) d.owned.add(e.stage.item_id); continue }
    // the row the daemon names is its own even if no header has shown the claim yet (the same pick as the covered row of a leaving entry)
    const at = e.stage?.queue_at ?? e.claimAt
    d.entries.push({ ...e, ids: [...e.ids], held: undefined, ...(at === undefined ? {} : { matched: true, claimAt: at, claimText: e.stage?.queue_at === undefined ? e.claimText : cutRowText(e.text) }) })
  }
}

/**
 * A queue was just taken off the registry (`rest`: the keys still in it): with another pane on its conversation, `record` remembers what it held;
 * with none, everything of the conversation is forgotten.
 */
export function queueLeft(key: string, rest: Iterable<string>, record: () => void): void {
  const conversation = conversationOf(key)
  if ([...rest].some((k) => conversationOf(k) === conversation)) record()
  else departed.delete(conversation)
}

/** Those the evidence now settles (the daemon says `read`, or an item carries one of their ids) stop competing, and their item is owned from then on. */
export function settleDeparted(conversation: string, ev: LostEvidence): void {
  const d = departed.get(conversation)
  if (!d) return
  d.entries = d.entries.filter((e) => {
    const item = ev.items.find((i): i is UserItem => i.type === 'user' && e.ids.includes((i as UserItem).client_msg_id ?? ''))
    const read = e.ids.map((id) => ev.stages[id]).find((s) => s?.stage === 'read')
    if (item) d.owned.add(item.id)
    if (read?.item_id !== undefined) d.owned.add(read.item_id)
    return !item && !read
  })
}
