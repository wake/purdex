// electron/unresolved-sends.ts — what the deck sent and does not know the outcome of, kept in the main process's memory so that a
// reloaded or reopened page can read it back (spec 2027-01-02-unresolved-sends). Never on disk, never in a log: it is message text.
// No electron import; unresolved-sends-ipc.ts wires it.

export interface HeldStage { stage: string; at: number; reason?: string; mode?: 'fill' | 'keys'; entered_at?: number; queue_at?: number; item_id?: string }
export interface HeldEntry { id: string; ids: string[]; text: string; state: 'sending' | 'sent' | 'maybe' | 'failed' | 'superseded'; createdAt: number; undoUntil: number; startedAt: number; settledAt?: number; handedAt?: number; mode?: 'fill' | 'keys'; matched?: boolean; claimAt?: number; claimText?: string; stage?: HeldStage; lost?: { from: number; at: number; sawQueued: boolean } }
export interface HeldSends { entries: HeldEntry[]; owned: string[]; spent: { text: string; at: number }[] }
export interface HeldPart { page: string; gone: boolean; held: HeldSends }
/** Who wrote: the webContents, compared by identity. */
export interface PageOwner { isDestroyed(): boolean }

const EXPIRES_MS = 24 * 60 * 60 * 1000
const MAX_CONVERSATIONS = 100
const MAX_MESSAGES = 50
const MAX_OWNED = 500
const MAX_SPENT = 100
const MAX_BYTES = 8 * 1024 * 1024
/** Entries looked at in one write: bounds the validation, well above MAX_MESSAGES so that `startedAt` can pick once validated. */
const MAX_RAW_ENTRIES = 200
const MAX_IDS = 32
const MAX_ADOPTED = 100
const MAX_PAGE = 64
const MAX_CONVERSATION = 512
const MAX_ID = 256
const MAX_TEXT = 1_000_000
const STATES = ['sending', 'sent', 'maybe', 'failed', 'superseded'] as const
const MODES = ['fill', 'keys'] as const

// `code` names a field and never carries a value: it is all that reaches the log.
class Rejected extends Error { constructor(readonly code: string) { super(code) } }
function check(ok: boolean, code: string): asserts ok { if (!ok) throw new Rejected(code) }

function str(v: unknown, code: string, max = MAX_ID, min = 1): string {
  check(typeof v === 'string' && v.length >= min && v.length <= max, code)
  return v
}
const text = (v: unknown, code: string) => str(v, code, MAX_TEXT, 0)
function num(v: unknown, code: string): number {
  check(typeof v === 'number' && Number.isFinite(v), code)
  return v
}
function bool(v: unknown, code: string): boolean {
  check(typeof v === 'boolean', code)
  return v
}
function oneOf<T extends string>(v: unknown, all: readonly T[], code: string): T {
  check(all.includes(v as T), code)
  return v as T
}
function obj(v: unknown, code: string): Record<string, unknown> {
  check(typeof v === 'object' && v !== null, code)
  return v as Record<string, unknown>
}
function list(v: unknown, code: string): unknown[] {
  check(Array.isArray(v), code)
  return v
}
/** `map` skips a hole, which would leave it unchecked: as `undefined` it is refused like any bad value. Cut or check the length first. */
const dense = (a: unknown[]): unknown[] => Array.from(a)
/** Where an entry not yet checked sorts: a bad `startedAt` counts as newest, so the cut cannot hide it from the check. */
function rank(v: unknown): number {
  const at = (v as { startedAt?: unknown } | null)?.startedAt
  return Number.isFinite(at) ? (at as number) : Number.MAX_VALUE
}
/** The MAX_RAW_ENTRIES newest. A sort puts holes last, so they survive the cut. */
const newest = (a: unknown[]): unknown[] => (a.length > MAX_RAW_ENTRIES ? a.slice().sort((x, y) => rank(x) - rank(y)).slice(-MAX_RAW_ENTRIES) : a)
/** `{ [key]: parsed }`, or nothing when the field is absent. */
function opt<K extends string, T>(from: Record<string, unknown>, key: K, parse: (v: unknown, code: string) => T, code: string = key): { [P in K]?: T } {
  const v = from[key]
  return (v === undefined ? {} : { [key]: parse(v, code) }) as { [P in K]?: T }
}

function parseStage(v: unknown): HeldStage {
  const s = obj(v, 'stage')
  return {
    stage: str(s.stage, 'stage.stage'), at: num(s.at, 'stage.at'),
    ...opt(s, 'reason', str, 'stage.reason'), ...opt(s, 'mode', (m, c) => oneOf(m, MODES, c), 'stage.mode'),
    ...opt(s, 'entered_at', num, 'stage.entered_at'), ...opt(s, 'queue_at', num, 'stage.queue_at'), ...opt(s, 'item_id', str, 'stage.item_id'),
  }
}

function parseLost(v: unknown): NonNullable<HeldEntry['lost']> {
  const l = obj(v, 'lost')
  return { from: num(l.from, 'lost.from'), at: num(l.at, 'lost.at'), sawQueued: bool(l.sawQueued, 'lost.sawQueued') }
}

function parseEntry(v: unknown): HeldEntry {
  const e = obj(v, 'entry')
  const ids = list(e.ids, 'ids')
  check(ids.length >= 1 && ids.length <= MAX_IDS, 'ids')
  return {
    id: str(e.id, 'id'), ids: dense(ids).map((i) => str(i, 'ids')), text: text(e.text, 'text'), state: oneOf(e.state, STATES, 'state'),
    createdAt: num(e.createdAt, 'createdAt'), undoUntil: num(e.undoUntil, 'undoUntil'), startedAt: num(e.startedAt, 'startedAt'),
    ...opt(e, 'settledAt', num), ...opt(e, 'handedAt', num), ...opt(e, 'mode', (m, c) => oneOf(m, MODES, c)),
    ...opt(e, 'matched', bool), ...opt(e, 'claimAt', num), ...opt(e, 'claimText', text), ...opt(e, 'stage', parseStage), ...opt(e, 'lost', parseLost),
  }
}

/** A checked copy holding only the known fields, its lists cut to their limits. */
function parseHeld(v: unknown, receivedAt: number): HeldSends {
  const h = obj(v, 'held')
  return {
    entries: dense(newest(list(h.entries, 'entries'))).map((raw) => {
      const e = parseEntry(raw)
      e.startedAt = Math.min(e.startedAt, receivedAt) // a start in the future would outlive the expiry
      return e
    }),
    owned: dense(list(h.owned, 'owned').slice(-MAX_OWNED)).map((i) => str(i, 'owned')),
    spent: dense(list(h.spent, 'spent').slice(-MAX_SPENT)).map((raw) => {
      const row = obj(raw, 'spent')
      return { text: text(row.text, 'spent.text'), at: num(row.at, 'spent.at') }
    }),
  }
}

const chars = (v: unknown): number =>
  typeof v === 'string' ? v.length : typeof v === 'object' && v !== null ? Object.values(v).reduce((n: number, x) => n + chars(x), 0) : 0

function reject(e: unknown): void {
  console.warn('[unresolved-sends] rejected', e instanceof Rejected ? e.code : 'unreadable')
}

interface Part { owner: PageOwner; held: HeldSends }

export class UnresolvedSends {
  /** conversation → page id → part. Both maps are in the order of the last write. */
  private data = new Map<string, Map<string, Part>>()
  /** The page id each webContents used last. */
  private current = new WeakMap<PageOwner, string>()

  constructor(private now: () => number = Date.now) {}

  /** Every other page's part of the conversation. An id held by several is given from the last written one. */
  take(owner: PageOwner, page: unknown, conversation: unknown): HeldPart[] | null {
    try {
      const me = str(page, 'page', MAX_PAGE)
      const key = str(conversation, 'conversation', MAX_CONVERSATION)
      this.current.set(owner, me)
      this.sweep()
      const out: HeldPart[] = []
      const seen = new Set<string>()
      for (const [id, part] of [...(this.data.get(key) ?? [])].reverse()) {
        const entries = part.held.entries.filter((e) => !seen.has(e.id))
        for (const e of entries) seen.add(e.id)
        if (id !== me) out.push({ page: id, gone: this.gone(id, part), held: { ...part.held, entries } })
      }
      return out
    } catch (e) {
      reject(e)
      return null
    }
  }

  /** Replace this page's part and delete the `adopted` ones whose page is gone. A refused write changes nothing stored. */
  put(owner: PageOwner, page: unknown, conversation: unknown, held: unknown, adopted: unknown): boolean {
    try {
      const me = str(page, 'page', MAX_PAGE)
      const key = str(conversation, 'conversation', MAX_CONVERSATION)
      for (const parts of this.data.values()) {
        const theirs = parts.get(me)
        check(!theirs || theirs.owner === owner || this.gone(me, theirs), 'page') // another live webContents is using this id
      }
      const next = parseHeld(held, this.now())
      const names = list(adopted, 'adopted')
      check(names.length <= MAX_ADOPTED, 'adopted')
      const drop = dense(names).map((n) => str(n, 'adopted', MAX_PAGE))
      this.current.set(owner, me) // only now: a refused write must not make this webContents' other part look gone

      const parts = this.data.get(key) ?? new Map<string, Part>()
      this.data.delete(key)
      this.data.set(key, parts)
      parts.delete(me)
      for (const id of drop) {
        const part = parts.get(id)
        if (part && this.gone(id, part)) parts.delete(id)
      }
      parts.set(me, { owner, held: next })
      this.sweep()
      this.limit(key)
      return true
    } catch (e) {
      reject(e)
      return false
    }
  }

  /** Forget what has expired, and any part left without a message. */
  sweep(): void {
    const since = this.now() - EXPIRES_MS
    this.keep((e) => e.startedAt > since)
  }

  private gone(page: string, part: Part): boolean {
    return part.owner.isDestroyed() || this.current.get(part.owner) !== page
  }

  private keep(wanted: (e: HeldEntry) => boolean): void {
    for (const [key, parts] of this.data) {
      for (const [page, part] of parts) {
        part.held = { ...part.held, entries: part.held.entries.filter(wanted) }
        if (part.held.entries.length === 0) parts.delete(page)
      }
      if (parts.size === 0) this.data.delete(key)
    }
  }

  /** The limits, after a write to `written`. */
  private limit(written: string): void {
    // by id: a copy in a second part is the same message
    const started = new Map<string, number>()
    for (const part of this.data.get(written)?.values() ?? []) for (const e of part.held.entries) started.set(e.id, e.startedAt)
    const over = new Set([...started].sort((a, b) => a[1] - b[1]).slice(0, -MAX_MESSAGES).map(([id]) => id))
    if (over.size > 0) {
      for (const part of this.data.get(written)!.values()) part.held = { ...part.held, entries: part.held.entries.filter((e) => !over.has(e.id)) }
      this.keep(() => true)
    }

    while (this.data.size > MAX_CONVERSATIONS) this.data.delete(this.data.keys().next().value!)

    const all = [...this.data.values()].flatMap((parts) => [...parts.values()])
    let total = all.reduce((n, part) => n + chars(part.held), 0)
    if (total * 2 <= MAX_BYTES) return
    const oldest = all.flatMap((part) => part.held.entries.map((e) => ({ part, e }))).sort((a, b) => a.e.startedAt - b.e.startedAt)
    for (const { part, e } of oldest) {
      if (total * 2 <= MAX_BYTES) break
      part.held = { ...part.held, entries: part.held.entries.filter((x) => x !== e) }
      total -= chars(e)
      if (part.held.entries.length === 0) total -= chars(part.held) // its `owned` and `spent` go with it
    }
    this.keep(() => true)
  }
}
