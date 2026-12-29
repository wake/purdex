// spa/src/components/deck/use-newest-last.ts — where "my messages" stands (spec 2026-12-30 §5): newest at the bottom. The one owner of that
// tab's scroll box: the first placement, keeping the place as the list changes, and writing it to `sidebar-memory`
// (`scroll.prompts` absent = at the bottom). It places in a layout effect, so before `usePagedList` (a later effect) looks how far the top is.
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import { readSidebar, setSidebarScroll, useSidebar } from '../../lib/conversations/sidebar-memory'
import type { PagedList } from './usePagedList'

/** This close to the bottom counts as at it. */
const AT_BOTTOM = 8

const rowsOf = (box: HTMLElement) => [...box.querySelectorAll<HTMLElement>('[data-row-id]')]

// The box is the caller's element: it is written through these, which the compiler's lint accepts.
const scrollBox = (box: HTMLElement, top: number) => { box.scrollTop = top; return box.scrollTop }
/** The place is kept here, not twice. */
const noNativeAnchor = (box: HTMLElement) => { box.style.overflowAnchor = 'none' }

const extent = (box: HTMLElement) => ({ top: box.scrollTop, below: box.scrollHeight - box.scrollTop - box.clientHeight })
/** `extent`, and the first row on screen with its distance from the box's top (as `useOlderTurns`). Walks the rows: once per list change, not per scroll. */
function standing(box: HTMLElement) {
  const top = box.getBoundingClientRect().top
  const row = rowsOf(box).find((el) => el.getBoundingClientRect().bottom > top)
  return { ...extent(box), id: row?.dataset.rowId, offset: row ? row.getBoundingClientRect().top - top : 0 }
}

export function useNewestLast(paneKey: string, binding: string, box: HTMLElement | null): void {
  const list = useSidebar(paneKey, binding).lists.prompts as PagedList<unknown> | undefined
  const rev = list?.rev
  /** The `rev` of the list the box was placed for. */
  const seen = useRef<number | undefined>(undefined)
  /** The box's scrollTop the memory already knows of. Its own moves count: their scroll event comes a frame later, when a drag may have
   *  wrapped the text again, and the distance to the bottom read then would look like the reader's. */
  const known = useRef<number | null>(null)
  const move = useCallback((el: HTMLElement, top: number) => { known.current = scrollBox(el, top) }, [])
  const remember = useCallback((at: { top: number; below: number }) => {
    known.current = at.top
    setSidebarScroll(paneKey, 'prompts', at.below <= AT_BOTTOM ? undefined : at.top)
  }, [paneKey])
  // While rendering, the DOM is still the one the reader sees.
  const before = useMemo(() => (box && list ? standing(box) : null), [box, list])

  useLayoutEffect(() => {
    // No list, or one read again from the start: the old place means nothing.
    if (rev === undefined || (seen.current !== undefined && seen.current !== rev)) {
      setSidebarScroll(paneKey, 'prompts', undefined)
      seen.current = undefined
    }
    if (!box || !before || rev === undefined) return
    const first = seen.current === undefined
    seen.current = rev
    // The reader scrolled and the event is still out: it would come after this change, too late to tell where they were.
    if (!first && before.top !== known.current) remember(before)
    const at = readSidebar(paneKey, binding).scroll.prompts
    if (at === undefined) { move(box, box.scrollHeight); return }
    const row = rowsOf(box).find((el) => el.dataset.rowId === before.id)
    move(box, first ? at : box.scrollTop + (row ? row.getBoundingClientRect().top - box.getBoundingClientRect().top - before.offset : 0))
    remember(extent(box)) // a shorter list or a taller box may have cut it to the bottom
  }, [box, list, rev, before, paneKey, binding, move, remember])

  useLayoutEffect(() => {
    if (!box) return
    noNativeAnchor(box)
    const onScroll = () => { if (seen.current !== undefined && box.scrollTop !== known.current) remember(extent(box)) }
    box.addEventListener('scroll', onScroll)
    // A re-wrap (the width dragged), a line added under a row, a taller window: no scroll event, and the bottom moves.
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (seen.current === undefined) return
      if (readSidebar(paneKey, binding).scroll.prompts === undefined) move(box, box.scrollHeight)
      else remember(extent(box))
    })
    ro?.observe(box)
    if (box.firstElementChild) ro?.observe(box.firstElementChild)
    return () => { box.removeEventListener('scroll', onScroll); ro?.disconnect() }
  }, [box, paneKey, binding, move, remember])
}
