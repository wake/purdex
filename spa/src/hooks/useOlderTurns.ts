// spa/src/hooks/useOlderTurns.ts — reading a conversation's earlier turns as the reader goes up, shared by the deck and the chat.
//
// - WHEN to ask for a page, and the back-off: `usePageRequest`, here at the top (within TOP_REACH, or content too short to scroll).
// - KEEP THE PLACE: whenever older turns land above the reader — whoever asked for them (another pane of the same session, a
//   request that outlived an unmount) — the first turn on screen and its offset from the box's top are read in the render that
//   brings them (the DOM is still the old one there; `useMemo` keyed by the first turn, from the box element held in state) and
//   put back right after the DOM change (`shiftBy`). At scrollTop 0 Chrome does not anchor by itself and the box opts out of
//   anchoring anyway. A new `generation` (a jump, a replacing snapshot) is another window, not older turns: nothing to keep.
import { useLayoutEffect, useMemo, useRef } from 'react'
import { usePageRequest } from './usePageRequest'

/** Within this many pixels of the top the next older page is read. */
export const TOP_REACH = 120

export interface OlderTurnsOptions {
  /** The scrolling box (held in state by the caller, so that it can be read while rendering); null before it attaches. */
  box: HTMLElement | null
  hasMore: boolean
  paging: boolean
  /** Index of the first turn held now (null: none). */
  firstTurn: number | null
  /** Changes when the turns held are another window (jump, replacing snapshot), not older turns added. */
  generation: number
  /** The first placement of the reader has happened (`useTranscriptScroll().placed`). */
  placed: boolean
  load: () => void
  shiftBy: (delta: number) => void
}

interface Snap { turn: string; offset: number }

function firstVisible(box: HTMLElement): Snap | null {
  const top = box.getBoundingClientRect().top
  for (const el of box.querySelectorAll<HTMLElement>('[data-turn-index]')) {
    const r = el.getBoundingClientRect()
    if (r.bottom > top) return { turn: el.dataset.turnIndex ?? '', offset: r.top - top }
  }
  return null
}

const nearTop = (box: HTMLElement) => box.scrollTop < TOP_REACH
const shortOrNearTop = (box: HTMLElement) => box.scrollHeight <= box.clientHeight + TOP_REACH || nearTop(box)

export function useOlderTurns({ box, hasMore, paging, firstTurn, generation, placed, load, shiftBy }: OlderTurnsOptions): { onScroll: () => void } {
  const shiftRef = useRef(shiftBy)
  useLayoutEffect(() => { shiftRef.current = shiftBy })
  const committed = useRef<{ first: number | null; generation: number }>({ first: firstTurn, generation })

  // While rendering, the DOM is still the one the reader sees: read their place when the first turn moves.
  const snap = useMemo(() => (box && firstTurn !== null ? firstVisible(box) : null), [box, firstTurn])

  useLayoutEffect(() => {
    const prev = committed.current
    if (box && snap && firstTurn !== null && prev.first !== null && firstTurn < prev.first && generation === prev.generation) {
      const anchor = box.querySelector<HTMLElement>(`[data-turn-index="${snap.turn}"]`)
      if (anchor) {
        const delta = anchor.getBoundingClientRect().top - box.getBoundingClientRect().top - snap.offset
        if (delta !== 0) shiftRef.current(delta)
      }
    }
    committed.current = { first: firstTurn, generation }
  })

  return usePageRequest({ box, hasMore, paging, edge: firstTurn, placed, load, near: nearTop, auto: shortOrNearTop })
}
