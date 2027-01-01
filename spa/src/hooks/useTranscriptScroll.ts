// spa/src/hooks/useTranscriptScroll.ts — a transcript's stick-to-bottom, shared
// by the deck and the chat.
//
// The transcript calls `follow()` from its own effect whenever it grows (its
// deps say what growth is). The first call (mount, or a view switch
// remounting it) places the reader at once; later ones animate (F3) — over
// up to a screen. A catch-up from further away jumps: it is a conversation
// that landed whole after the box was drawn, not a line arriving. A caller
// whose box has nothing in it yet (a conversation still loading) does not
// call `follow` until it has: the first call is the one that reads the memory.
//
// **One rule: growth follows only a reader at the bottom** (worker pane
// theme spec §6), search bar open or not. A tab the alive pool keeps under
// visibility:hidden that grows while its reader is scrolled up leaves them
// where they were. "At the bottom" is a flag kept from the scroll position,
// read on every scroll event and again by `follow` itself (a jump to a match
// moves `scrollTop` synchronously, before its scroll event arrives):
//
// - within NEAR_BOTTOM of the end → at the bottom;
// - anywhere else, once the reader has moved → not at the bottom, moving up
//   or down alike — except while a smooth scroll that `follow` itself
//   started is still travelling down (`smoothTarget`): that is the box
//   catching up, not the reader leaving. Moving up, arriving, or the
//   reader's own scrolling input (wheel, touch, a press in the scrollbar
//   gutter, a scrolling key — A3) ends it: after that the position alone decides, so
//   a reader who drags down and stops short of the end is not pulled on;
// - `scrollTop` unchanged → the flag unchanged: growth makes the box taller
//   under a reader at the bottom without moving them.
//
// **Holding (R3 plan T3.3, A4)** is that same rule: while the search bar is
// open, a streaming reply cannot pull the reader off a match, because a
// match is not the bottom. What `hold` adds is two edges. Mounted while
// holding (room ⇄ chat under an open bar), the first call does not place the
// reader — the search bar puts them back on the current match, or at the
// bottom when there is none (R1-1); this beats the memory below. And the bar
// closing (hold true → false) is the explicit "back to live" gesture
// (alpha.463: 關掉搜尋列就恢復自動捲到底): the next growth follows the bottom
// wherever the reader is, unless they scroll up first.
//
// **Releasing (A F4, R4 T3.2).** A jump to a match in the last screen leaves
// `scrollTop` clamped within NEAR_BOTTOM of the end, which reads as "at the
// bottom", and the next line would push the match off screen. The search bar
// — and the dock's inspect jump, with the bar closed — calls `release()`
// after every jump: the reader counts as away from the bottom, and the
// position the jump left is remembered so its own (late) scroll event does
// not count. Only the reader moving off it, back to the bottom, resumes
// following.
//
// **Pinning (v3 point 3).** The footer (input, attachments, dock) is a
// sibling under the box, so when it grows the box gets shorter: `scrollTop`
// stays, the distance to the end grows, and the last lines look covered. A
// ResizeObserver on the box notices its height changing; if the reader was at
// the bottom *before* the change (the `atBottom` flag, kept from the last
// scroll event — it is not re-measured in the callback, where the box is
// already squeezed) `scrollTop` goes back to the end, in the same frame. A
// reader scrolled up is left alone: `scrollTop` unchanged, nothing on screen
// moves. A smooth follow still on its way counts as at the bottom.
//
// **Memory (spec §6).** Given `memory`, every observed position — and
// `follow`'s own jump, mount's or a later catch-up alike, which never gets a
// scroll event of its own to observe — is written to the pane's memo
// (`lib/nex/transcript-scroll-memory`): scrollTop, the flag, the view, the
// first turn still on screen, and the anchor — the first turn still on
// screen, with its offset from the box's top (#1534). The first call after a
// mount reads it back: at the bottom → the jump to the bottom as ever (the
// bottom of a history window is put back by its anchor instead);
// elsewhere, the same view puts the anchor back at its offset, so turns that
// landed while the pane was unmounted do not shift the reader (scrollTop when
// the turn is not drawn), and the other view — a different height — brings
// the remembered first turn to the top.
// Either way the browser clamps it, and a clamp that lands at the bottom
// counts as the bottom (A4).
// **Keying.** The caller's `memory.paneId` is whatever key it composes — a
// worker pane's transcript keys it by pane *and* execution
// (WorkerDeckPane), since a handoff / take-back can swap a pane's content to
// a different execution while keeping its paneId.
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref, type UIEvent } from 'react'
import { readScrollMemo, writeScrollMemo, SCROLL_ANCHOR_CLASS, type ScrollAnchor, type ScrollMemo } from '../lib/nex/transcript-scroll-memory'

/** Within this many pixels of the end counts as the bottom (sub-pixel rounding, a last line's margin). */
const NEAR_BOTTOM = 24

/** Tunable (a test shortens it): how long the first placement waits for a remembered anchor turn that has not been drawn. */
export const scrollTuning = { anchorWaitMs: 1500 }

/** Keys that scroll the box (A3). */
const SCROLL_KEYS = new Set(['PageDown', 'PageUp', 'ArrowDown', 'ArrowUp', ' ', 'Spacebar', 'End', 'Home'])
/** Input that is always the reader scrolling (A3). */
const SCROLL_INPUTS = ['wheel', 'touchstart', 'touchmove'] as const

export interface TranscriptScroll {
  /** The container's callback ref: set on the scrolling div (forwards to the caller's `scrollRef`). */
  attach: (node: HTMLDivElement | null) => void
  /** The container's onScroll. */
  onScroll: (e: UIEvent<HTMLDivElement>) => void
  /** Place the reader (first call), then scroll to the bottom only if they are there. */
  follow: () => void
  /** Stop following where the box is now, until the reader is back at the bottom (A F4). */
  release: () => void
  /** Content above the reader changed height by `delta` (older turns paged in, a type-size change): keep what is on screen where it is. */
  shiftBy: (delta: number) => void
  /** The reader is within reach of the end (state: the jump-to-latest button re-renders on it). */
  atBottom: boolean
  /** Back to the end and following again, whatever was released. */
  toBottom: () => void
  /** The first placement has happened (state: callers that wait for it re-render when it does). */
  placed: boolean
}

/** What a transcript hands its `scrollControl` ref (the search bar's handle). */
export interface TranscriptScrollControl {
  release: () => void
}

/** Which pane's memo a transcript keeps, and which view it is. */
export interface TranscriptScrollMemory {
  paneId: string
  view: ScrollMemo['view']
  /** The conversation is a window the store jumped to, not the live end: an anchor it does not draw will not arrive. */
  detached?: boolean
  /** Changes when the turns are another window (a jump, a replacing snapshot), not turns added. */
  generation?: number
  /** How many turns the conversation has (0 or absent: not known yet): an anchor past it does not exist. */
  totalTurns?: number
}

/** Exposes `scroll.release` on a transcript's `scrollControl` prop. */
export function useScrollControl(control: Ref<TranscriptScrollControl> | undefined, scroll: TranscriptScroll): void {
  const { release } = scroll
  useImperativeHandle(control, () => ({ release }), [release])
}

/** Hands `node` to a caller's ref, whichever kind it is. */
function assignRef(target: Ref<HTMLDivElement> | undefined, node: HTMLDivElement | null): void {
  if (typeof target === 'function') target(node)
  else if (target) target.current = node
}

/** The index of the first `[data-turn-index]` whose bottom is below the box's top. */
function firstVisibleTurn(el: HTMLElement): number | null {
  const top = el.getBoundingClientRect().top
  for (const turn of el.querySelectorAll<HTMLElement>('[data-turn-index]')) {
    if (turn.getBoundingClientRect().bottom > top) {
      const n = Number(turn.dataset.turnIndex)
      return Number.isFinite(n) ? n : null
    }
  }
  return null
}

/**
 * What the memory anchors to (#1534): the turns — every element carrying SCROLL_ANCHOR_CLASS, in DOM order. A live list the browser
 * keeps current, taken once per box, so a page landing needs no new query (spec §5.4).
 */
type AnchorList = HTMLCollectionOf<HTMLElement>
const anchorsIn = (el: HTMLElement) => el.getElementsByClassName(SCROLL_ANCHOR_CLASS) as AnchorList

/**
 * The first anchor whose bottom is below the box's top, with its top's
 * offset from the box's top. This runs on every scroll event, so it never
 * rescans the DOM: anchors are stacked rows, so their bottoms only grow in
 * DOM order, and a binary search over the box's live list reads O(log n) of
 * them, however long the conversation.
 */
function firstVisibleAnchor(el: HTMLElement, nodes: AnchorList): ScrollAnchor | undefined {
  const top = el.getBoundingClientRect().top
  let lo = 0
  let hi = nodes.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (nodes[mid].getBoundingClientRect().bottom > top) hi = mid
    else lo = mid + 1
  }
  const node = nodes[lo]
  if (!node) return undefined
  const offset = node.getBoundingClientRect().top - top
  const index = Number(node.dataset.turnIndex)
  return Number.isFinite(index) ? { kind: 'turn', index, offset } : undefined
}

const turnAt = (el: HTMLElement, index: number) => el.querySelector<HTMLElement>(`[data-turn-index="${index}"]`)

/** A press on the box's own scrollbar gutter, not its content or padding (A3). */
function onScrollbar(e: MouseEvent): boolean {
  const el = e.currentTarget
  if (!(el instanceof HTMLElement) || e.target !== el) return false
  return e.offsetX >= el.clientWidth || e.offsetY >= el.clientHeight
}

export function useTranscriptScroll(
  external: Ref<HTMLDivElement> | undefined,
  hold: boolean,
  memory?: TranscriptScrollMemory,
): TranscriptScroll {
  const box = useRef<HTMLDivElement | null>(null)
  // The box's anchors, live (spec §5.4): taken when the box attaches.
  const anchors = useRef<AnchorList | null>(null)
  const atBottom = useRef(true)
  const [bottom, setBottom] = useState(true)
  // The ref stays the source for the scroll handlers; the state only follows it, set when the value flips.
  const mark = useCallback((v: boolean) => {
    if (atBottom.current === v) return
    atBottom.current = v
    setBottom(v)
  }, [])
  const lastTop = useRef(0)
  const scrolled = useRef(false)
  const [placed, setPlaced] = useState(false)
  // The scrollTop a `release()` left, until the reader moves off it.
  const released = useRef<number | null>(null)
  // Set while a smooth scroll `follow` started is on its way down.
  const smoothTarget = useRef<number | null>(null)
  // The bar just closed: the next growth follows wherever the reader is.
  const resume = useRef(false)
  const holding = useRef(hold)
  // The box's clientHeight at the last resize notification (null: none yet), and its observer.
  const lastClient = useRef<number | null>(null)
  const sizeObserver = useRef<ResizeObserver | null>(null)
  // The first placement's wait for a remembered anchor turn: its timer, whether it ran out, and `follow` for the timer to call.
  const waitTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const gaveUp = useRef(false)
  const followRef = useRef<() => void>(() => {})
  const mem = useRef(memory)
  // Before any passive effect of the same commit reads them.
  useLayoutEffect(() => {
    mem.current = memory
  })
  useLayoutEffect(() => {
    if (holding.current && !hold) {
      released.current = null
      resume.current = true
    }
    holding.current = hold
  }, [hold])

  // A3: the reader's own scrolling input ends follow()'s smooth scroll.
  // Native listeners on the box, so neither transcript has to spread more
  // handlers. A press counts only on the scrollbar: on the box itself (not
  // the content) and in its gutter — clientWidth / clientHeight exclude the
  // scrollbar, so a press past them is on it, while one inside is on the
  // box's padding or a gap between messages (re-review round 2). A key
  // counts only when it scrolls.
  const takeOver = useCallback((e: Event) => {
    if (smoothTarget.current === null) return
    if (e.type === 'pointerdown' && !onScrollbar(e as MouseEvent)) return
    if (e.type === 'keydown' && !SCROLL_KEYS.has((e as KeyboardEvent).key)) return
    smoothTarget.current = null
  }, [])

  const remember = useCallback((el: HTMLDivElement) => {
    const m = mem.current
    if (!m) return
    writeScrollMemo(m.paneId, {
      scrollTop: el.scrollTop, atBottom: atBottom.current, view: m.view, firstTurn: firstVisibleTurn(el), detached: m.detached, generation: m.generation,
      anchor: anchors.current ? firstVisibleAnchor(el, anchors.current) : undefined,
    })
  }, [])

  const pin = useCallback(() => {
    const el = box.current
    if (!el) return
    const h = el.clientHeight
    const before = lastClient.current
    lastClient.current = h
    if (before === null || h === before || !scrolled.current) return
    // The state from BEFORE this change: the flag, not a fresh measurement.
    if (!atBottom.current && smoothTarget.current === null) return
    el.scrollTop = el.scrollHeight - h
    smoothTarget.current = null
    mark(true)
    lastTop.current = el.scrollTop
    remember(el)
  }, [remember, mark])

  const attach = useCallback((node: HTMLDivElement | null) => {
    const prev = box.current
    if (node !== prev) {
      sizeObserver.current?.disconnect()
      sizeObserver.current = null
      lastClient.current = node ? node.clientHeight : null
      if (node && typeof ResizeObserver !== 'undefined') {
        sizeObserver.current = new ResizeObserver(() => pin())
        sizeObserver.current.observe(node)
      }
    }
    if (prev && prev !== node) {
      for (const type of SCROLL_INPUTS) prev.removeEventListener(type, takeOver)
      prev.removeEventListener('pointerdown', takeOver)
      prev.removeEventListener('keydown', takeOver)
    }
    if (node && node !== prev) {
      for (const type of SCROLL_INPUTS) node.addEventListener(type, takeOver, { passive: true })
      node.addEventListener('pointerdown', takeOver)
      node.addEventListener('keydown', takeOver)
    }
    if (node !== prev) anchors.current = node ? anchorsIn(node) : null
    box.current = node
    assignRef(external, node)
  }, [external, takeOver, pin])

  const observe = useCallback(() => {
    const el = box.current
    if (!el) return
    const top = el.scrollTop
    if (released.current !== null && top === released.current) {
      // Still where the jump left it (its own scroll event, or growth).
      remember(el)
      return
    }
    released.current = null
    if (el.scrollHeight - top - el.clientHeight <= NEAR_BOTTOM) {
      mark(true)
      smoothTarget.current = null
    } else if (top !== lastTop.current) {
      if (top < lastTop.current) {
        smoothTarget.current = null
        resume.current = false
      }
      if (smoothTarget.current === null) mark(false)
    }
    lastTop.current = top
    remember(el)
  }, [remember, mark])

  /** The first call's restore from memory; false when there is none to do (no memo, or at the bottom). */
  const restore = useCallback((el: HTMLDivElement): boolean => {
    const m = mem.current
    const memo = m && readScrollMemo(m.paneId)
    if (!m || !memo) return false
    // The bottom of a history window is not the end of the conversation: a page may have landed below while the reader was away,
    // or the window may have joined the live end that way (same generation). A window that was replaced is another one: to its end.
    // shortcut: a store entry released and read again counts its generations from the start, so another pane's jumps could bring the
    // same number; then the reader is put back where they left. Give windows a unique id if that matters.
    const kept = memo.detached && (m.detached || m.generation === memo.generation) && memo.anchor && turnAt(el, memo.anchor.index)
    if (memo.atBottom && !kept) return false
    // An element's offset inside the box, like scrollIntoView({ block: 'start' })
    // but without scrolling any ancestor.
    const boxTop = el.getBoundingClientRect().top
    const offsetOf = (node: HTMLElement) => node.getBoundingClientRect().top - boxTop + el.scrollTop
    const { anchor } = memo
    let top = memo.scrollTop
    if (memo.view === m.view) {
      // Same view, same heights: the anchor back at its offset. Content that
      // landed above it meanwhile (#1534) shifts nothing.
      const node = anchor && turnAt(el, anchor.index)
      if (anchor && node) top = offsetOf(node) - anchor.offset
    } else {
      // Another view, other heights: what was on screen (the first turn) goes to the top.
      const node = memo.firstTurn !== null ? turnAt(el, memo.firstTurn) : null
      if (node) top = offsetOf(node)
    }
    el.scrollTo({ top, behavior: 'auto' })
    // Read back where it landed: an instant scroll lands synchronously, and
    // the browser clamps a memo past the max (less content now) — possibly
    // to the bottom, and possibly with no scroll event at all (it all fits).
    // A clamped restore is judged from where it landed (A4); an unclamped
    // one keeps the memo's "not at the bottom" (a released jump into the
    // last screen stays released).
    const landed = el.scrollTop
    // `atBottom` here is a history window left at its bottom: where it all fits there is no scroll event to follow again by.
    const clamped = landed !== top || (memo.atBottom && el.scrollHeight <= el.clientHeight)
    mark(clamped && el.scrollHeight - landed - el.clientHeight <= NEAR_BOTTOM)
    lastTop.current = landed
    return true
  }, [mark])

  useEffect(() => () => { if (waitTimer.current) clearTimeout(waitTimer.current) }, [])

  /**
   * True while the memo's anchor (same view) is not drawn yet but is still to come: a turn anchor past the last turn drawn (the
   * conversation is arriving in pieces). Nothing to put back yet. An anchor
   * older than what is drawn will not come by waiting (a window that starts later): that restores from `scrollTop` as ever.
   */
  const awaitsAnchor = useCallback((el: HTMLDivElement): boolean => {
    const m = mem.current
    const memo = m && readScrollMemo(m.paneId)
    if (!m || !memo || memo.atBottom || memo.view !== m.view || !memo.anchor) return false
    // A box with no height yet (not laid out) says nothing about its content.
    if (el.clientHeight === 0) return false
    // The ways out, so that the first placement always happens: the wait ran out, the conversation is a window that does not
    // draw it, or it is past the end of the conversation.
    if (gaveUp.current || m.detached) return false
    const { anchor } = memo
    if (m.totalTurns && anchor.index >= m.totalTurns) return false
    if (turnAt(el, anchor.index)) return false
    const last = anchors.current?.length ? Number(anchors.current[anchors.current.length - 1].dataset.turnIndex) : -1
    return !Number.isFinite(last) || anchor.index > last
  }, [])

  const follow = useCallback(() => {
    const el = box.current
    if (!el?.scrollTo) return
    const first = !scrolled.current
    if (first) {
      // The first batch of a conversation arriving in pieces can be shorter than the box and hold no trace of the place the
      // reader left: a restore now would clamp to the bottom and spend the placement. Wait for the piece that draws the anchor.
      if (!holding.current && awaitsAnchor(el)) {
        // Not for ever: when the wait is over the placement happens with what is drawn (an anchor still missing restores from
        // scrollTop, or the bottom).
        waitTimer.current ??= setTimeout(() => { gaveUp.current = true; waitTimer.current = null; followRef.current() }, scrollTuning.anchorWaitMs)
        return
      }
      if (waitTimer.current) { clearTimeout(waitTimer.current); waitTimer.current = null }
      scrolled.current = true
      setPlaced(true)
      // Mounted under an open search bar (a view switch): the bar places
      // the reader — at the current match, or the bottom — not this (R1-1).
      if (holding.current) return
      if (restore(el)) return
    } else {
      observe()
      if (!atBottom.current && !resume.current) return
    }
    // A catch-up animates only over a short way (a line, a few): further than a screen — a conversation that arrived whole after
    // the box was drawn — is a jump, or the reader would watch it slide down from where they were.
    const glide = !first && el.scrollHeight - el.scrollTop - el.clientHeight <= el.clientHeight
    el.scrollTo({ top: el.scrollHeight, behavior: glide ? 'smooth' : 'auto' })
    smoothTarget.current = glide ? el.scrollHeight : null
    // An instant jump reports itself later as a scroll event; until it does, `lastTop` must already be where it landed.
    if (!glide) lastTop.current = el.scrollTop
    mark(true)
    released.current = null
    resume.current = false
    // The jump itself must be remembered too (fix round 1, finding 3):
    // jsdom (and, for a smooth scroll, the real browser mid-flight) never
    // fires a scroll event for a programmatic scrollTo, so without this an
    // immediate unmount right after a follow()-driven jump would leave the
    // memo at whatever stale, off-bottom position the reader had before.
    remember(el)
  }, [observe, restore, remember, awaitsAnchor, mark])
  useLayoutEffect(() => { followRef.current = follow }, [follow])

  const release = useCallback(() => {
    const el = box.current
    if (!el) return
    mark(false)
    smoothTarget.current = null
    resume.current = false
    released.current = el.scrollTop
    lastTop.current = el.scrollTop
    remember(el)
  }, [remember, mark])

  const toBottom = useCallback(() => {
    released.current = null
    resume.current = true
    follow()
  }, [follow])

  /**
   * Content above the reader changed height by `delta` (older turns paged in, a type-size change; spec §5.4). A reader scrolled up gets `scrollTop += delta`, so what is on
   * screen stays put. A reader at the bottom, or one a smooth follow is still
   * carrying there, is pinned to the end instead: writing `scrollTop` aborts
   * an in-flight smooth scroll (CSSOM), which would strand a fresh pane
   * mid-way, and the distance to the end is what they want kept. Before the
   * first placement there is nothing to keep: `follow`'s first call places
   * the reader. The box opts out of the browser's own anchoring
   * (`overflow-anchor: none`), so this is the only correction.
   */
  const shiftBy = useCallback((delta: number) => {
    const el = box.current
    if (!el || !scrolled.current || delta === 0) return
    if (atBottom.current || smoothTarget.current !== null) {
      el.scrollTop = el.scrollHeight
      smoothTarget.current = null
      mark(true)
    } else {
      el.scrollTop += delta
    }
    lastTop.current = el.scrollTop
    if (released.current !== null) released.current = el.scrollTop
    remember(el)
  }, [remember, mark])

  return useMemo(() => ({ attach, onScroll: observe, follow, release, shiftBy, placed, atBottom: bottom, toBottom }), [attach, observe, follow, release, shiftBy, placed, bottom, toBottom])
}
