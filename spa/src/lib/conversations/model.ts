// spa/src/lib/conversations/model.ts — one conversation as the client holds it, and the pure transitions that keep it true
// to the daemon's (U1 spec §8.2 client rules; U3 plan D4). No store, no I/O: `useConversationStore` calls these.
//
// The rules, in one place:
//  - a snapshot (first, after a `conversation.reset`, or a stale cursor's answer) replaces the document;
//  - a changes frame upserts the turn header by id and each item by id, placing it by `index` (its position in the turn's
//    FULL item list); every change is the item's full current state, so applying one twice is harmless;
//  - an item whose `index` is below the turn's `omitted_items` is one of the omitted ones: skipped, it stays counted in
//    「前面還有 N 步未顯示」;
//  - a change for a turn older than the loaded `first_index` is ignored (it arrives again when the client pages back);
//  - the cursor moves only on `conversation.*` live frames, never on a paging (`before=` / `around=`) answer — except that
//    the page which brings a history window to the newest turn hands the cursor back to `windowCursor` (`applyNewerPage`);
//  - a page from another epoch (the transcript was rewritten) is not applied: its indexes may name other turns.
import type {
  Capabilities, Change, ConversationApproval, ConversationItem, Header, Increment, Snapshot, Stage, Turn, TurnHeader, Window,
} from './types'

export interface ConversationDoc {
  /** Held turns in index order (a window: older ones are paged in, newer ones arrive live). */
  turns: Turn[]
  header: Header | null
  capabilities: Capabilities | null
  /** The live position: only live frames and a replacing snapshot move it. '' = nothing loaded yet. */
  cursor: string
  /** There are older turns than the first one held (drives `loadBefore`). */
  hasMoreBefore: boolean
  /** The window shows a stretch around a jump and does not reach the newest turn: live changes are not merged in. */
  detached: boolean
  /** The cursor of the jump snapshot: every page read since is newer, so resuming from it fills in all a history window missed. '' = not a window. */
  windowCursor: string
  totalTurns: number
  /** The open approvals of this conversation (the WebSocket's set; a snapshot replaces it). */
  approvals: ConversationApproval[]
  /** This connection has said which approvals are open. False = `approvals` is empty because nobody knows, not because they closed. */
  approvalsKnown: boolean
  /** The latest stage per client_msg_id the daemon reported (message stages); empty for a daemon without them. */
  stages: Record<string, Stage>
  /** The CURRENT stream has given the whole ledger (a snapshot frame or a `full` list). False = `stages` may be an earlier connection's. */
  stagesKnown: boolean
  /**
   * Bumped by every replacing snapshot (a new epoch, a reset) and every jump. A paging or jump request remembers the generation it was
   * issued under and its answer is dropped if a snapshot has replaced the document since: a late page of the old epoch
   * must not put obsolete turns, items or a stale position into the new one.
   */
  generation: number
}

export function emptyDoc(): ConversationDoc {
  return { turns: [], header: null, capabilities: null, cursor: '', hasMoreBefore: false, detached: false, windowCursor: '', totalTurns: 0, approvals: [], approvalsKnown: false, stages: {}, stagesKnown: false, generation: 0 }
}

const byIndex = (a: { index: number }, b: { index: number }) => a.index - b.index

/** A turn from the wire with its items in index order (the daemon sends them so; this is the cheap guard). */
function normalizeTurn(t: Turn): Turn {
  const items = t.items ?? []
  for (let i = 1; i < items.length; i++) {
    if (items[i].index < items[i - 1].index) return { ...t, items: [...items].sort(byIndex) }
  }
  return t.items ? t : { ...t, items }
}

/** The turn's `omitted_items` boundary: items below it are not in the document. */
const boundary = (t: TurnHeader): number => t.omitted_items ?? 0

/** The snapshot replaces the document: turns, header, capabilities, cursor, approvals kept (a reset does not close them). */
export function applySnapshot(doc: ConversationDoc, snap: Snapshot): ConversationDoc {
  const turns = (snap.conversation.turns ?? []).map(normalizeTurn).sort(byIndex)
  return {
    ...doc,
    turns,
    header: snap.header,
    capabilities: snap.conversation.capabilities ?? doc.capabilities,
    cursor: snap.cursor,
    hasMoreBefore: snap.window.has_more_before,
    detached: false,
    windowCursor: '',
    totalTurns: snap.window.total_turns,
    stages: stagesOf(snap.stages ?? []), // absent = an older daemon, or an empty ledger: what the last epoch held is not this one's
    generation: doc.generation + 1,
  }
}

const epochOf = (cursor: string): string => cursor.slice(0, Math.max(0, cursor.lastIndexOf(':')))

/** Whether a page read at `cursor` belongs to the document's epoch; not comparable (either side without one) counts as yes. */
export function sameEpoch(doc: ConversationDoc, cursor: string): boolean {
  const held = epochOf(doc.windowCursor || doc.cursor)
  const page = epochOf(cursor ?? '')
  return !held || !page || held === page
}

/** An older page (`before=`): its turns go in front. The cursor, header and capabilities stay: they are the live ones. */
export function applyOlderPage(doc: ConversationDoc, snap: Snapshot, generation: number): ConversationDoc {
  if (generation !== doc.generation || !sameEpoch(doc, snap.cursor)) return doc // asked under an epoch that has since been replaced
  const incoming = (snap.conversation.turns ?? []).map(normalizeTurn)
  const have = new Set(doc.turns.map((t) => t.index))
  const merged = [...incoming.filter((t) => !have.has(t.index)), ...doc.turns].sort(byIndex)
  return { ...doc, turns: merged, hasMoreBefore: snap.window.has_more_before, totalTurns: Math.max(doc.totalTurns, snap.window.total_turns) }
}

/**
 * A page after the last turn of a history window (`before=`, which the daemon fills from the newest end). The same document comes back
 * when there is nothing to take: a hole after the last held turn, no progress, another generation or epoch. The page that reaches the
 * newest turn ends the detachment and puts the cursor back to `windowCursor`; the caller then resumes the stream from it.
 */
export function applyNewerPage(doc: ConversationDoc, snap: Snapshot, generation: number): ConversationDoc {
  if (!doc.detached || generation !== doc.generation || !sameEpoch(doc, snap.cursor)) return doc
  const incoming = (snap.conversation.turns ?? []).map(normalizeTurn).sort(byIndex)
  const last = lastIndex(doc)
  if (last === null || incoming.length === 0 || incoming[0].index > last + 1) return doc
  const fresh = incoming.filter((t) => t.index > last)
  const atEnd = snap.window.last_index >= snap.window.total_turns - 1
  if (fresh.length === 0 && !atEnd) return doc
  return {
    ...doc,
    turns: [...doc.turns, ...fresh],
    totalTurns: Math.max(doc.totalTurns, snap.window.total_turns),
    ...(atEnd ? { detached: false, cursor: doc.windowCursor, windowCursor: '' } : {}),
  }
}

/**
 * A jump (`around=`): the window around an item replaces the turns, but is NOT the live position — the cursor stays, and
 * while the window does not reach the newest turn live changes are not merged (`detached`) until a snapshot returns. The store
 * does not apply an answer that does reach it unless it stands where the stream does: it reads the newest window again (#4310).
 */
export function applyAround(doc: ConversationDoc, snap: Snapshot, generation: number): ConversationDoc {
  if (generation !== doc.generation) return doc
  const turns = (snap.conversation.turns ?? []).map(normalizeTurn).sort(byIndex)
  const w: Window = snap.window
  const detached = w.last_index < w.total_turns - 1
  return {
    ...doc,
    turns,
    hasMoreBefore: w.has_more_before,
    detached,
    windowCursor: detached ? snap.cursor : '',
    totalTurns: w.total_turns,
    generation: doc.generation + 1, // a page asked before the jump must not be prepended to the new window
  }
}

/** The daemon's most turns per read. */
const MAX_TURNS = 200

/**
 * How to ask for the held window again: the daemon centres `turns` turns on the turn of `itemId`, so the middle turn spans it. The last
 * item of that turn, because a turn over the size cap loses its oldest ones. Null: nothing to ask by.
 */
export function windowAnchor(doc: ConversationDoc): { itemId: string; turns: number } | null {
  const mid = (doc.turns.length - 1) >> 1
  const turn = [...doc.turns.slice(mid), ...doc.turns.slice(0, mid).reverse()].find((t) => t.items.length > 0)
  return turn ? { itemId: turn.items[turn.items.length - 1].id, turns: Math.min(doc.turns.length, MAX_TURNS) } : null
}

function upsertItems(turn: Turn, incoming: ConversationItem[], bound: number): Turn {
  let items = turn.items
  let changed = false
  for (const it of incoming) {
    if (it.index < bound) continue // an omitted item
    const at = items.findIndex((x) => x.id === it.id)
    if (at >= 0) {
      if (items === turn.items) items = [...items]
      items[at] = it // an item's index is stable within an epoch: it keeps its place
      changed = true
      continue
    }
    if (items === turn.items) items = [...items]
    // insert by index, keeping the order the daemon defines
    let pos = items.length
    while (pos > 0 && items[pos - 1].index > it.index) pos--
    items.splice(pos, 0, it)
    changed = true
  }
  return changed ? { ...turn, items } : turn
}

function applyChange(turns: Turn[], ch: Change, firstIndex: number | null): Turn[] {
  const header = ch.turn
  if (firstIndex !== null && header.index < firstIndex) return turns // older than what is loaded
  let at = turns.findIndex((t) => t.id === header.id)
  if (at < 0) at = turns.findIndex((t) => t.index === header.index) // same slot, a re-keyed turn
  if (at >= 0) {
    const cur = turns[at]
    // Rebuilt from the incoming header (a reopened turn must lose its old `ended_at`, a cleared `error` must go), keeping
    // only what is view-local: the items held and the omitted boundary the snapshot gave
    const merged: Turn = { ...header, omitted_items: header.omitted_items ?? cur.omitted_items, items: cur.items }
    // the boundary of what the document holds: an increment usually does not repeat `omitted_items` (a view-only field),
    // and the spread above keeps the one the snapshot gave
    const next = upsertItems(merged, ch.items, boundary(merged))
    const out = turns.slice()
    out[at] = next
    return out
  }
  const fresh = upsertItems({ ...header, items: [] }, ch.items, boundary(header))
  const out = turns.slice()
  let pos = out.length
  while (pos > 0 && out[pos - 1].index > fresh.index) pos--
  out.splice(pos, 0, fresh)
  return out
}

/** A live changes frame (or a catch-up increment): merged into the window, the cursor and header taken. */
export function applyChanges(doc: ConversationDoc, inc: Increment): ConversationDoc {
  let turns = doc.turns
  if (!doc.detached) {
    const first = turns.length > 0 ? turns[0].index : null
    for (const ch of inc.changes) turns = applyChange(turns, ch, first)
  }
  const last = turns.length > 0 ? turns[turns.length - 1].index : -1
  return { ...doc, turns, header: inc.header, cursor: inc.cursor, totalTurns: Math.max(doc.totalTurns, last + 1) }
}

/** `conversation.header`: only the header (title, status, usage) changed. */
export function applyHeader(doc: ConversationDoc, header: Header, cursor: string): ConversationDoc {
  return { ...doc, header, cursor }
}

const ORDER: Record<string, number> = { received: 1, filled: 2, entered: 3, queued: 4 }
const TERMINAL = new Set(['read', 'failed', 'recalled'])

/** Whether `next` may replace `held` for one id: stages only move forward, a terminal one stays, `unknown` stands in before the queue and may still advance. */
function advances(held: Stage | undefined, next: Stage): boolean {
  if (!held) return true
  if (held.stage === next.stage) return held.at !== next.at || held.reason !== next.reason ? !TERMINAL.has(held.stage) : false
  if (TERMINAL.has(held.stage)) return false
  if (held.stage === 'unknown') return next.stage === 'queued' || next.stage === 'read' || next.stage === 'recalled' || next.stage === 'failed'
  if (next.stage === 'unknown') return (ORDER[held.stage] ?? 0) <= ORDER.entered
  const a = ORDER[held.stage]
  const b = ORDER[next.stage]
  if (a === undefined || b === undefined) return true // a stage this client does not know: the daemon's word
  return b > a || TERMINAL.has(next.stage)
}

function stagesOf(list: readonly Stage[]): Record<string, Stage> {
  const out: Record<string, Stage> = {}
  for (const s of list) if (advances(out[s.client_msg_id], s)) out[s.client_msg_id] = s
  return out
}

const sameStages = (a: Record<string, Stage>, b: Record<string, Stage>): boolean =>
  Object.keys(a).length === Object.keys(b).length && Object.keys(b).every((id) => JSON.stringify(a[id]) === JSON.stringify(b[id]))

/**
 * `conversation.stages`: the changed stages since the last frame, or (`full`, after a cursor resume) the daemon's whole ledger, which replaces the
 * held ones as a snapshot's does: what is held came from before the resume, so it is never the newer word. The same document comes back when nothing moved.
 */
export function applyStages(doc: ConversationDoc, list: readonly Stage[], full = false): ConversationDoc {
  if (full) {
    const next = stagesOf(list)
    if (!sameStages(doc.stages, next)) return { ...doc, stages: next, stagesKnown: true }
    return doc.stagesKnown ? doc : { ...doc, stagesKnown: true }
  }
  let stages = doc.stages
  for (const s of list) {
    if (!advances(stages[s.client_msg_id], s)) continue
    if (stages === doc.stages) stages = { ...stages }
    stages[s.client_msg_id] = s
  }
  return stages === doc.stages ? doc : { ...doc, stages }
}

export function applyCapabilities(doc: ConversationDoc, capabilities: Capabilities): ConversationDoc {
  return { ...doc, capabilities }
}

/** `approvals.snapshot` replaces the set (client rule §8.2). */
export function applyApprovals(doc: ConversationDoc, approvals: ConversationApproval[]): ConversationDoc {
  return { ...doc, approvals, approvalsKnown: true }
}

/** A new connect: what the stream has not said again is not current (`stagesKnown`). */
export function staleStages(doc: ConversationDoc): ConversationDoc {
  return doc.stagesKnown ? { ...doc, stagesKnown: false } : doc
}

/** The connection is gone, and what is open with it: nothing stays answerable until the next `approvals.snapshot`, and the ledger is not current. */
export function dropApprovals(doc: ConversationDoc): ConversationDoc {
  return staleStages(doc.approvalsKnown || doc.approvals.length > 0 ? { ...doc, approvals: [], approvalsKnown: false } : doc)
}

/** `approval {op}`: opened adds (or replaces by id), closed removes. */
export function applyApprovalOp(doc: ConversationDoc, op: 'opened' | 'closed', approval: ConversationApproval): ConversationDoc {
  const rest = doc.approvals.filter((a) => a.id !== approval.id)
  return { ...doc, approvals: op === 'opened' ? [...rest, approval] : rest }
}

/** Where a client resumes a reading position after a reset: the turn and item ids it was looking at, if still there. */
export function hasItem(doc: ConversationDoc, itemId: string): boolean {
  return doc.turns.some((t) => t.items.some((i) => i.id === itemId))
}

/** The lowest turn index held (the paging edge), or null. */
export function firstIndex(doc: ConversationDoc): number | null {
  return doc.turns.length > 0 ? doc.turns[0].index : null
}

/** The highest turn index held, or null. */
export function lastIndex(doc: ConversationDoc): number | null {
  return doc.turns.length > 0 ? doc.turns[doc.turns.length - 1].index : null
}
