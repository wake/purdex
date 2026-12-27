// spa/src/lib/conversations/insertion-anchor.ts — where the text of a running upload goes into the draft (#3393). A file dropped or
// pasted into the input remembers the caret it came in at; the draft keeps changing while the upload runs, so the point follows the
// edits (draft-memory reports every write here) and the text lands where the reader meant it. Kept OUTSIDE the component, keyed like the
// draft (the tab-hosted rule: the input may be unmounted when the upload lands). A point that cannot be found falls back to the end.

export type InsertMode = 'inline' | 'line'

interface Anchor { id: string; group: string; order: number; pos: number }
/** What landed in the draft: `length` characters at `at`. `end` is where typing goes on behind it: past the space (or line break) after it. */
export interface Landing { at: number; length: number; end: number }

const anchors = new Map<string, Anchor[]>()
/** The paths of a drop that landed on a line of their own, per drop group (#4188): an image that lands in front of one ends its line. */
const landedLines = new Map<string, string[]>()
/** The inline texts of a drop that ended their line that way: the next image of the drop goes in front of that line break, not behind it. */
const lineEnders = new Map<string, string[]>()
const forgetGroup = (group: string): void => { landedLines.delete(group); lineEnders.delete(group) }
let seq = 0
/** Set while `landAnchor` writes its own insertion: the anchors have been moved by hand then. */
let landing = false

/**
 * Where `pos` is after `[p, p + oldMid)` of the text was replaced by `newMid` characters. Before the edit: unchanged. At the start of
 * it, or inside the replaced part: the end of what is there now (typing at the point goes before whatever lands at it). After it:
 * carried by the change in length.
 */
export function shiftOffset(pos: number, p: number, oldMid: number, newMid: number): number {
  if (pos < p) return pos
  if (pos <= p + oldMid) return p + newMid
  return pos + newMid - oldMid
}

/** Opens one point per file of a drop, all at `pos`, in the files' order. Returns their ids. */
export function openAnchors(key: string, pos: number, count: number): string[] {
  const group = `grp-${++seq}`
  const made = Array.from({ length: count }, (_, order): Anchor => ({ id: `anc-${++seq}`, group, order, pos }))
  anchors.set(key, [...(anchors.get(key) ?? []), ...made])
  return made.map((a) => a.id)
}

export function closeAnchor(key: string, id: string): void {
  const all = anchors.get(key) ?? []
  const rest = all.filter((a) => a.id !== id)
  const gone = all.find((a) => a.id === id)
  if (gone && !rest.some((a) => a.group === gone.group)) forgetGroup(gone.group)
  if (rest.length === 0) anchors.delete(key)
  else anchors.set(key, rest)
}

export const hasAnchor = (key: string, id: string): boolean => (anchors.get(key) ?? []).some((a) => a.id === id)

/**
 * The draft of `key` went from `from` to `to`: every open point moves with the one edit between them. The edit is found by cutting
 * away the common head and tail, which cannot tell where it was when it repeats the text beside it ("foo foo" typed "foo " at the
 * start looks like "foo " added at the end). `caret`, the box's own caret after a typed or pasted change, ends the edit: the tail
 * after it is what the change left alone. A caret that does not fit the change is ignored.
 */
export function rebaseAnchors(key: string, from: string, to: string, caret?: number): void {
  const list = anchors.get(key)
  if (!list || landing || from === to) return
  let tail = -1
  if (caret !== undefined && caret >= 0 && caret <= to.length) {
    const kept = to.length - caret
    if (kept <= from.length && from.endsWith(to.slice(caret))) tail = kept
  }
  let head = 0
  const room = tail >= 0 ? Math.min(from.length, to.length) - tail : Infinity
  while (head < from.length && head < to.length && head < room && from[head] === to[head]) head++
  if (tail < 0) {
    tail = 0
    while (tail < from.length - head && tail < to.length - head && from[from.length - 1 - tail] === to[to.length - 1 - tail]) tail++
  }
  const oldMid = from.length - head - tail
  const newMid = to.length - head - tail
  for (const a of list) a.pos = shiftOffset(a.pos, head, oldMid, newMid)
}

/** `text` put into `draft` at `pos` (clamped): inline with a space kept on each side, or on a line of its own. `lineFollows`: a line of its own comes right behind the point, so an inline text ends its line instead of taking a space (#4188). */
export function insertAt(draft: string, pos: number, text: string, mode: InsertMode, lineFollows = false): Landing & { draft: string } {
  const at = Math.max(0, Math.min(pos, draft.length))
  const before = draft.slice(0, at)
  const after = draft.slice(at)
  const sep = mode === 'inline' ? ' ' : '\n'
  const endSep = lineFollows ? '\n' : sep
  const pre = before !== '' && (mode === 'inline' ? !/\s$/.test(before) : !before.endsWith('\n')) ? sep : ''
  // at the very end of the draft the separator is added too (#4111), so typing goes on behind it
  const post = (mode === 'inline' && !lineFollows ? !/^\s/.test(after) : !after.startsWith('\n')) ? endSep : ''
  const put = `${pre}${text}${post}`
  // the separator behind it (a space, or the line break of a path on its own line) may be one that was already there
  return { draft: `${before}${put}${after}`, at, length: put.length, end: at + put.length + (post === '' && after.startsWith(endSep) ? 1 : 0) }
}

/** Where a caret at `pos` is once `l` has landed: at the point itself it goes behind what landed, anywhere else it keeps its place in the text. */
export const caretAfter = (pos: number, l: Landing): number => (pos === l.at ? l.end : shiftOffset(pos, l.at, 0, l.length))

/**
 * Puts `text` where the point `id` is and closes it; `write` stores the new draft. The other points move with the insertion, except
 * that a file of the same drop that comes earlier stays in front (so the files end up in their order whichever lands first).
 * An unknown point (the pane was released, or the file came without a caret) appends, as an upload without a caret always did.
 */
export function landAnchor(key: string, id: string, draft: string, text: string, mode: InsertMode, write: (next: string) => void): Landing {
  const list = anchors.get(key) ?? []
  const me = list.find((a) => a.id === id)
  let pos = me ? me.pos : draft.length
  let after = draft.slice(Math.max(0, Math.min(pos, draft.length)))
  const ended = me && mode === 'inline' ? (lineEnders.get(me.group) ?? []).find((t) => draft.slice(0, pos).endsWith(`${t}\n`)) : undefined
  if (ended !== undefined) { pos -= 1; after = draft.slice(pos) }
  const lineFollows = mode === 'inline' && !!me && (landedLines.get(me.group) ?? []).some((t) => after === t || after.startsWith(`${t}\n`))
  const placed = insertAt(draft, pos, text, mode, lineFollows)
  if (me) {
    if (mode === 'line') landedLines.set(me.group, [...(landedLines.get(me.group) ?? []), text])
    else if (lineFollows) lineEnders.set(me.group, [...(lineEnders.get(me.group) ?? []), text])
    for (const a of list) {
      if (a === me) continue
      const before = a.group === me.group && a.order < me.order && a.pos <= placed.at
      if (!before) a.pos = shiftOffset(a.pos, placed.at, 0, placed.length)
    }
    closeAnchor(key, id)
  }
  landing = true
  try { write(placed.draft) } finally { landing = false }
  return { at: placed.at, length: placed.length, end: placed.end }
}

export function forgetAnchorsWhere(match: (key: string) => boolean): void {
  for (const key of [...anchors.keys()]) {
    if (!match(key)) continue
    for (const a of anchors.get(key)!) forgetGroup(a.group)
    anchors.delete(key)
  }
}

/** Tests only: module state outlives a test. */
export function clearAllAnchors(): void { anchors.clear(); landedLines.clear(); lineEnders.clear() }
