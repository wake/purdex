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

/** The first row on screen and its distance from the box's top (as `useOlderTurns`). */
function firstVisible(box: HTMLElement): { id: string; offset: number } | null {
  const top = box.getBoundingClientRect().top
  for (const el of rowsOf(box)) {
    const r = el.getBoundingClientRect()
    if (r.bottom > top) return { id: el.dataset.rowId!, offset: r.top - top }
  }
  return null
}

export function useNewestLast(paneKey: string, binding: string, box: HTMLElement | null): void {
  const list = useSidebar(paneKey, binding).lists.prompts as PagedList<unknown> | undefined
  const rev = list?.rev
  /** The `rev` of the list the box was placed for. */
  const seen = useRef<number | undefined>(undefined)
  /** Where this hook last put the box. Its scroll event comes a frame later, when a drag may have wrapped the text again: read then, the
   *  distance to the bottom would look like the reader's own scroll. */
  const own = useRef<number | null>(null)
  const move = useCallback((el: HTMLElement, top: number) => { own.current = scrollBox(el, top) }, [])
  // While rendering, the DOM is still the one the reader sees.
  const snap = useMemo(() => (box && list ? firstVisible(box) : null), [box, list])

  useLayoutEffect(() => {
    // No list, or one read again from the start: the old place means nothing.
    if (rev === undefined || (seen.current !== undefined && seen.current !== rev)) {
      setSidebarScroll(paneKey, 'prompts', undefined)
      seen.current = undefined
    }
    if (!box || rev === undefined) return
    const at = readSidebar(paneKey, binding).scroll.prompts
    if (seen.current === undefined) {
      seen.current = rev
      move(box, at ?? box.scrollHeight)
    } else if (at === undefined) {
      move(box, box.scrollHeight)
    } else {
      const row = snap && rowsOf(box).find((el) => el.dataset.rowId === snap.id)
      const delta = row ? row.getBoundingClientRect().top - box.getBoundingClientRect().top - snap.offset : 0
      if (!delta) return
      move(box, box.scrollTop + delta)
      setSidebarScroll(paneKey, 'prompts', box.scrollTop)
    }
  }, [box, list, rev, snap, paneKey, binding, move])

  useLayoutEffect(() => {
    if (!box) return
    noNativeAnchor(box)
    const onScroll = () => {
      if (seen.current === undefined || box.scrollTop === own.current) return
      own.current = null
      const below = box.scrollHeight - box.scrollTop - box.clientHeight
      setSidebarScroll(paneKey, 'prompts', below <= AT_BOTTOM ? undefined : box.scrollTop)
    }
    box.addEventListener('scroll', onScroll)
    // A re-wrap (the width dragged) or a line added under a row: no scroll event, and the bottom moves away.
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (seen.current !== undefined && readSidebar(paneKey, binding).scroll.prompts === undefined) move(box, box.scrollHeight)
    })
    ro?.observe(box)
    if (box.firstElementChild) ro?.observe(box.firstElementChild)
    return () => { box.removeEventListener('scroll', onScroll); ro?.disconnect() }
  }, [box, paneKey, binding, move])
}
