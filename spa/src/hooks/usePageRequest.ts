// spa/src/hooks/usePageRequest.ts — when to ask for another page of a transcript, and how to back off, for either end of it.
// - ASK: when the reader is near that end (scroll event), AND again whenever a page has just landed or failed and `auto` still says
//   so (`edge` is the dependency: a reader who flung the box there while the request was out gets no further scroll event). Not
//   before the first placement (`placed`): a box still waiting for its remembered anchor is not where the reader is.
// - BACK OFF: a page that fails (paging ends and the edge turn did not move) is not asked for again at once, from the scroll path or
//   the automatic one: 1 s, 2 s, 4 s … up to 8 s. The automatic path gives up after AUTO_PAGE_TRIES until the reader's own scroll
//   asks again. Where `generation` is given, another window starts the count and the back-off over and is asked about at once.
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'

const AUTO_PAGE_TRIES = 3
const RETRY_MS = 1000
const RETRY_MAX_MS = 8000

export interface PageRequestOptions {
  box: HTMLElement | null
  hasMore: boolean
  paging: boolean
  /** Index of the turn at this end of what is held (null: none). */
  edge: number | null
  generation?: number
  placed: boolean
  load: () => void
  /** Whether the reader's scroll position asks for the page. */
  near: (box: HTMLElement) => boolean
  /** Whether it is asked for with no scroll event. */
  auto: (box: HTMLElement) => boolean
}

interface Attempt { edge: number | null; generation?: number; tries: number; fails: number; notBefore: number }

export function usePageRequest({ box, hasMore, paging, edge, generation, placed, load, near, auto }: PageRequestOptions): { onScroll: () => void } {
  const ref = useRef({ load, near, auto })
  useLayoutEffect(() => { ref.current = { load, near, auto } })
  const attempt = useRef<Attempt>({ edge: null, tries: 0, fails: 0, notBefore: 0 })
  const sawPaging = useRef(false)
  const askedAt = useRef<Attempt | null>(null)

  const state = useCallback((): Attempt => {
    if (attempt.current.edge !== edge || attempt.current.generation !== generation) attempt.current = { edge, generation, tries: 0, fails: 0, notBefore: 0 }
    return attempt.current
  }, [edge, generation])

  const request = useCallback(() => {
    sawPaging.current = false
    askedAt.current = state()
    ref.current.load()
  }, [state])

  // A page that ended without moving the edge failed (or came empty, or was aborted): back off.
  useEffect(() => {
    if (paging) { sawPaging.current = true; return }
    if (!sawPaging.current) return
    sawPaging.current = false
    const a = state()
    if (askedAt.current !== a) return // it landed, or the window is another one
    a.fails += 1
    a.notBefore = Date.now() + Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (a.fails - 1))
  }, [paging, state])

  useEffect(() => {
    if (!box || !hasMore || paging || !placed || !ref.current.auto(box)) return
    const a = state()
    if (a.tries >= AUTO_PAGE_TRIES) return
    const run = () => {
      // The live end may have grown the content, or the reader moved away, while the timer waited.
      if (!ref.current.auto(box)) return
      a.tries += 1
      request()
    }
    // After a failure, the same back-off as the scroll path (the failure effect above set `notBefore`).
    const wait = a.fails > 0 ? a.notBefore - Date.now() : 0
    if (wait <= 0) { run(); return }
    const timer = setTimeout(run, wait)
    return () => clearTimeout(timer)
    // Keyed by the EDGE turn, not the turns: a live update elsewhere must not restart a pending retry.
  }, [edge, hasMore, paging, placed, box, state, request])

  const onScroll = useCallback(() => {
    if (!box || !hasMore || paging || !ref.current.near(box)) return
    if (Date.now() < state().notBefore) return
    request()
  }, [box, hasMore, paging, state, request])

  return { onScroll }
}
