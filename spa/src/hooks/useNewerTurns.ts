// spa/src/hooks/useNewerTurns.ts — reading a history window forward as the reader goes down (#4567), shared by the deck and the chat.
// When to ask is `usePageRequest`'s, here near the bottom. A page that lands must not carry a reader at the bottom along with it:
// `release()` before the caller's follow effect (this one is a layout effect, that one is not), after one write of scrollTop to stop
// a smooth scroll still travelling. Nothing of either while the reader asked for the end (`hasEnd`): the latest is where they go.
import { useCallback, useLayoutEffect, useRef } from 'react'
import { hasEnd } from '../lib/conversations/jump-memory'
import { usePageRequest } from './usePageRequest'

/** Within this many pixels of the bottom the next newer page is read. */
export const BOTTOM_REACH = 120

export interface NewerTurnsOptions {
  box: HTMLElement | null
  /** The turns are a history window. */
  detached: boolean
  paging: boolean
  /** Index of the last turn held now (null: none). */
  lastTurn: number | null
  generation: number
  placed: boolean
  /** The jump-memory key of this pane and session. */
  jumpKey: string
  /** Absent: the caller does not page. */
  load?: () => void
  release: () => void
}

/** A write of scrollTop, even of the same value, ends a smooth scroll in flight. */
function stopGlide(box: HTMLElement): void {
  const top = box.scrollTop
  box.scrollTop = top
}

export function useNewerTurns({ box, detached, paging, lastTurn, generation, placed, jumpKey, load, release }: NewerTurnsOptions): { onScroll: () => void } {
  const committed = useRef({ detached, generation, lastTurn })
  useLayoutEffect(() => {
    const prev = committed.current
    committed.current = { detached, generation, lastTurn }
    if (!box || !prev.detached || prev.generation !== generation || prev.lastTurn === null || lastTurn === null || lastTurn <= prev.lastTurn) return
    // Content that all fits never scrolls, so a reader released in it would not be followed again.
    // `hasEnd` keeps a smooth scroll to the latest from being cut short (jsdom cannot see that: no test guards it).
    if (hasEnd(jumpKey) || box.scrollHeight <= box.clientHeight) return
    stopGlide(box)
    release()
  })
  const near = useCallback((el: HTMLElement) => !hasEnd(jumpKey) && el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_REACH, [jumpKey])
  return usePageRequest({ box, hasMore: detached && !!load, paging, edge: lastTurn, generation, placed, load: load ?? noop, near, auto: near })
}

const noop = () => {}
