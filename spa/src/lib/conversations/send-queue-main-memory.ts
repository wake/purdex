// spa/src/lib/conversations/send-queue-main-memory.ts — what was sent with no outcome known, kept in the MAIN PROCESS's memory (never on disk, never in a
// log) so that a reloaded or reopened page reads it back (spec 2027-01-02-unresolved-sends §7). Per conversation: read once, then written whenever it
// changes. Nothing here may throw into the send queue: a failure leaves the page as it is without this.
import { generateId } from '../id'
import { adoptDeparted, departedOf, revived, type Departed } from './send-queue-departed'
import type { QueueEntry } from './send-queue-types'

const LOAD_WAIT_MS = 2000
const STORE_WAIT_MS = 500
// Also the main process's (electron/unresolved-sends.ts): one bad item would get the whole write refused.
const EXPIRES_MS = 24 * 60 * 60 * 1000
const MAX_MESSAGES = 50
const MAX_ID = 256
const MAX_IDS = 32
const MAX_TEXT = 1_000_000
const MAX_OWNED = 500
const MAX_SPENT = 100
const NOTHING: HeldSends = { entries: [], owned: [], spent: [] }

interface Memory {
  put: NonNullable<NonNullable<Window['electronAPI']>['putUnresolvedSends']>
  /** What would be remembered if every queue of the conversation left now; undefined: no message of it (the ordinary case). */
  sent: () => Departed | undefined
  pending: boolean
  /** Resolved when the read is over, or after LOAD_WAIT_MS. */
  ready: Promise<void>
  /** The reply of the last write. */
  reply: Promise<void>
  /** The last write's content; undefined: write again. */
  written?: string
  /** Gone pages merged here that no write has deleted yet. */
  adopted: Set<string>
  /** Ids read back: they count for 24 h only. */
  readBack: Set<string>
  /** The parts of windows still open: judged along, never written. */
  others: Departed
}

const memories = new Map<string, Memory>()
let pageId: string | undefined
// Made on first use, and not by `crypto.randomUUID`: an insecure origin (the dev page over HTTP) has none.
const thisPage = (): string => (pageId ??= generateId())

const isText = (s: unknown): boolean => typeof s === 'string' && s.length <= MAX_TEXT
const isId = (s: unknown): boolean => typeof s === 'string' && s.length >= 1 && s.length <= MAX_ID
const optional = (v: unknown, ok: (v: unknown) => boolean): boolean => v === undefined || ok(v)
const isMode = (m: unknown): boolean => m === 'fill' || m === 'keys'

/** Within what the main process accepts (spec §5). */
const sendable = (e: QueueEntry): boolean =>
  isId(e.id) && e.ids.length >= 1 && e.ids.length <= MAX_IDS && e.ids.every(isId) && isText(e.text)
  && [e.createdAt, e.undoUntil, e.startedAt].every(Number.isFinite) && [e.settledAt, e.handedAt, e.claimAt].every((n) => optional(n, Number.isFinite))
  && optional(e.claimText, isText) && optional(e.mode, isMode)
  && optional(e.stage, () => isId(e.stage!.stage) && Number.isFinite(e.stage!.at) && optional(e.stage!.reason, isId) && optional(e.stage!.item_id, isId)
    && optional(e.stage!.mode, isMode) && optional(e.stage!.entered_at, Number.isFinite) && optional(e.stage!.queue_at, Number.isFinite))
  && optional(e.lost, () => Number.isFinite(e.lost!.from) && Number.isFinite(e.lost!.at) && typeof e.lost!.sawQueued === 'boolean')

/** The fields of the spec's table and no other: no draft, no attachment, nothing of the composer. */
const pick = ({ id, ids, text, state, createdAt, undoUntil, startedAt, settledAt, handedAt, mode, matched, claimAt, claimText, stage, lost }: QueueEntry): HeldEntry =>
  ({ id, ids, text, state: state as HeldEntry['state'], createdAt, undoUntil, startedAt, settledAt, handedAt, mode, matched, claimAt, claimText, stage, lost })

export function heldOf(sent: Departed): HeldSends {
  let list = sent.entries.filter(sendable)
  if (list.length > MAX_MESSAGES) list = list.sort((a, b) => b.startedAt - a.startedAt).slice(0, MAX_MESSAGES)
  if (list.length === 0) return NOTHING // the main process deletes the part
  return {
    entries: list.map(pick),
    owned: [...sent.owned].filter(isId).slice(-MAX_OWNED),
    spent: sent.spent.filter((r) => isText(r.text) && Number.isFinite(r.at)).slice(-MAX_SPENT).map(({ text, at }) => ({ text, at })),
  }
}

/** Drops what was read back and is 24 h old by now. */
function expire(conversation: string, m: Memory): void {
  const old = (e: QueueEntry): boolean => m.readBack.has(e.id) && e.startedAt <= Date.now() - EXPIRES_MS
  const departed = departedOf(conversation)
  if (departed?.entries.some(old)) departed.entries = departed.entries.filter((e) => !old(e))
  m.others.entries = m.others.entries.filter((e) => !old(e))
}

function merge(conversation: string, m: Memory, parts: HeldPart[]): void {
  for (const { page, gone, held } of parts) {
    const known = new Set([...(m.sent()?.entries ?? []), ...m.others.entries].map((e) => e.id))
    for (const e of held.entries) m.readBack.add(e.id)
    if (gone) {
      adoptDeparted(conversation, held, known)
      m.adopted.add(page)
      m.written = undefined // the write that names it must go even if nothing else changed
    } else {
      m.others.entries.push(...held.entries.filter((e) => !known.has(e.id)).map(revived))
      for (const id of held.owned) m.others.owned.add(id)
      m.others.spent.push(...held.spent)
    }
  }
}

/** Reads the conversation, once per page. `loaded` is called when the read is over, after 2 s, and again if the reply comes later. */
export function openMemory(conversation: string, sent: () => Departed | undefined, loaded: () => void): void {
  const api = window.electronAPI
  const take = api?.takeUnresolvedSends
  const put = api?.putUnresolvedSends
  // COMPAT(unresolved-sends) revisit:2027-04-30 使用中的 App 都有這兩個方法之後，拿掉這個判斷
  if (!take || !put || memories.has(conversation)) return
  let resolve!: () => void
  const m: Memory = {
    put, sent, pending: true, ready: new Promise<void>((r) => { resolve = r }), reply: Promise.resolve(),
    written: JSON.stringify(NOTHING), adopted: new Set(), readBack: new Set(), others: { entries: [], owned: new Set(), spent: [] },
  }
  memories.set(conversation, m)
  const current = (): boolean => memories.get(conversation) === m
  const over = (): void => {
    resolve() // first: a request waiting for this goes whatever happens below
    if (!current()) return
    m.pending = false
    saveMemory(conversation)
    loaded()
  }
  const timer = setTimeout(over, LOAD_WAIT_MS)
  void (async () => {
    try {
      const parts = await take(thisPage(), conversation)
      if (current() && parts) merge(conversation, m, parts)
    } catch {
      console.warn('[unresolved-sends] read failed') // no error object: it could carry message text
    }
    clearTimeout(timer)
    over()
  })()
}

export const memoryPending = (conversation: string): boolean => memories.get(conversation)?.pending === true

/** What the windows still open hold; also where read-back messages expire, so call it before `departedOf`. */
export function heldElsewhere(conversation: string): Departed | undefined {
  const m = memories.get(conversation)
  if (m) expire(conversation, m)
  return m?.others
}

/** Writes the conversation's state if it differs from the last write. No reply is waited for. */
export function saveMemory(conversation: string): void {
  const m = memories.get(conversation)
  if (!m || m.pending) return
  const failed = (): void => { m.written = undefined }
  try {
    expire(conversation, m)
    const sent = m.sent()
    const held = sent ? heldOf(sent) : NOTHING
    const content = JSON.stringify(held)
    if (content === m.written) return
    m.written = content
    const adopted = [...m.adopted]
    m.reply = m.put(thisPage(), conversation, held, adopted).then((ok) => {
      if (ok) for (const page of adopted) m.adopted.delete(page)
      else failed()
    }, failed)
  } catch {
    failed()
    console.warn('[unresolved-sends] write failed')
  }
}

/** Resolves when the message now `sending` is stored, or it is no use waiting; undefined: there is nothing to wait for. Never rejects. */
export function storedBeforeSend(conversation: string): Promise<void> | undefined {
  const m = memories.get(conversation)
  return m?.ready.then(() => {
    saveMemory(conversation)
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, STORE_WAIT_MS)
      void m.reply.then(() => { clearTimeout(timer); resolve() })
    })
  })
}

/** Tests only: what a reload does. */
export function forgetMainMemory(): void {
  memories.clear()
  pageId = undefined
}
