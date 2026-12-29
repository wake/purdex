// spa/src/components/deck/use-newest-last.ts — where "my messages" stands (spec 2026-12-30 §5): newest at the bottom. The one owner of that
// tab's scroll box: the first placement, keeping the place as the list changes, and writing it to `sidebar-memory`
// (`scroll.prompts` absent = at the bottom). Returns `placed`: until then the box's scrollTop says nothing, so nothing is written or read ahead.
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { readSidebar, setSidebarScroll, useSidebar } from '../../lib/conversations/sidebar-memory'
import type { PagedList } from './usePagedList'

/** This close to the bottom counts as at it. */
const AT_BOTTOM = 8

const rowsOf = (box: HTMLElement) => [...box.querySelectorAll<HTMLElement>('[data-row-id]')]

// The box is the caller's element: it is written through these, which the compiler's lint accepts.
const scrollBox = (box: HTMLElement, top: number) => { box.scrollTop = top }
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

export function useNewestLast(paneKey: string, binding: string, box: HTMLElement | null): boolean {
  const list = useSidebar(paneKey, binding).lists.prompts as PagedList<unknown> | undefined
  const rev = list?.rev
  /** The `rev` of the list the box was placed for. */
  const seen = useRef<number | undefined>(undefined)
  const [placed, setPlaced] = useState<number>()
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
      scrollBox(box, at ?? box.scrollHeight)
      // eslint-disable-next-line react-hooks/set-state-in-effect -- known only after the DOM has been placed
      setPlaced(rev)
    } else if (at === undefined) {
      scrollBox(box, box.scrollHeight)
    } else {
      const row = snap && rowsOf(box).find((el) => el.dataset.rowId === snap.id)
      const delta = row ? row.getBoundingClientRect().top - box.getBoundingClientRect().top - snap.offset : 0
      if (!delta) return
      scrollBox(box, box.scrollTop + delta)
      setSidebarScroll(paneKey, 'prompts', box.scrollTop)
    }
  }, [box, list, rev, snap, paneKey, binding])

  useLayoutEffect(() => {
    if (!box) return
    noNativeAnchor(box)
    const onScroll = () => {
      if (seen.current === undefined) return
      const below = box.scrollHeight - box.scrollTop - box.clientHeight
      setSidebarScroll(paneKey, 'prompts', below <= AT_BOTTOM ? undefined : box.scrollTop)
    }
    box.addEventListener('scroll', onScroll)
    // A re-wrap (the width dragged) or a line added under a row: no scroll event, and the bottom moves away.
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (seen.current !== undefined && readSidebar(paneKey, binding).scroll.prompts === undefined) scrollBox(box, box.scrollHeight)
    })
    ro?.observe(box)
    if (box.firstElementChild) ro?.observe(box.firstElementChild)
    return () => { box.removeEventListener('scroll', onScroll); ro?.disconnect() }
  }, [box, paneKey, binding])

  return placed !== undefined && placed === rev
}
