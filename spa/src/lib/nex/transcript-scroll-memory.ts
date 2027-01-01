// spa/src/lib/nex/transcript-scroll-memory.ts — where each worker pane's
// transcript was scrolled (worker pane theme spec §6). A remount (a deck ⇄
// chat switch, the pane re-rendering from scratch) reads it back. Memory
// only: a reload starts every transcript at the bottom again.

/**
 * What was on screen: the first turn (`data-turn-index`) still showing, and its top's distance from the box's top (negative once
 * partly scrolled past). Unlike `scrollTop`, it survives content landing above it.
 */
export type ScrollAnchor = { kind: 'turn'; index: number; offset: number }

/**
 * The class every anchor element carries — each one with `data-turn-index`,
 * and nothing else — so the scroll hook keeps one live
 * `getElementsByClassName` list per box instead of rescanning the DOM on
 * every scroll event (spec §5.4). A marker, not a style: no CSS rule names it
 * and Tailwind generates nothing for it.
 */
export const SCROLL_ANCHOR_CLASS = 'scroll-anchor'

export interface ScrollMemo {
  scrollTop: number
  atBottom: boolean
  /** The view that wrote it: only that view can reuse `scrollTop` and the anchor's offset. */
  view: 'chat' | 'deck'
  /** The first turn (`data-turn-index`) still on screen — both views share the index. */
  firstTurn: number | null
  /** Absent when nothing anchorable was on screen. */
  anchor?: ScrollAnchor
  /** Written from a history window: its bottom is not the end of the conversation. */
  detached?: boolean
  /** Which window of the conversation it was written from. */
  generation?: number
}

const memos = new Map<string, ScrollMemo>()

export function readScrollMemo(paneId: string): ScrollMemo | undefined {
  return memos.get(paneId)
}

export function writeScrollMemo(paneId: string, memo: ScrollMemo): void {
  memos.set(paneId, memo)
}

export function forgetScrollMemo(paneId: string): void {
  memos.delete(paneId)
}

/** Forgets every memo whose key is `${prefix}\0…` (a view that keys its memo by pane and session). */
export function forgetScrollMemosWithPrefix(prefix: string, keep?: (key: string) => boolean): void {
  for (const key of [...memos.keys()]) if (key.startsWith(`${prefix}\0`) && !keep?.(key)) memos.delete(key)
}
