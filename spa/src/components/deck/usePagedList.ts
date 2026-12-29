// spa/src/components/deck/usePagedList.ts — a list read batch by batch as the reader nears the bottom of `box`. The rows and the cursor live
// in `sidebar-memory` (the tab unmounts on a tab switch); only the request in flight lives here, and it is aborted with the component.
// A batch is asked for on mount (nothing loaded), when the box is within NEAR_END of the bottom (scroll, or after a batch landed — which also
// covers a content too short to scroll). 409 `cursor_stale` empties the list and starts over; any other failure asks the same
// batch again by itself (1 s, 2 s, 4 s, as useOlderTurns backs off), then waits for the reader.
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import { ConversationApiError } from '../../lib/conversations/api'
import { readSidebar, setSidebarList, useSidebar, type SidebarTab } from '../../lib/conversations/sidebar-memory'

export interface PagedPage<T> { items: T[]; cursor?: string }
export interface PagedList<T> { key: string; items: T[]; cursor: string | null; done: boolean }

/** As `TOP_REACH` of `hooks/useOlderTurns.ts`, at the other end. */
export const NEAR_END = 120
const AUTO_RETRIES = 3
const RETRY_MS = 1000

interface Args<T> {
  paneKey: string
  binding: string
  tab: SidebarTab
  /** What the list is of (P4b: the search text); another key drops the list and the request. */
  listKey: string
  /** The scrolling element; null before it attaches. */
  box: HTMLElement | null
  fetchPage: (cursor: string | undefined, signal: AbortSignal) => Promise<PagedPage<T>>
}

export function usePagedList<T>({ paneKey, binding, tab, listKey, box, fetchPage }: Args<T>): PagedList<T> | undefined {
  const stored = useSidebar(paneKey, binding).lists[tab] as PagedList<T> | undefined
  const list = stored?.key === listKey ? stored : undefined
  const fetchRef = useRef(fetchPage)
  useLayoutEffect(() => { fetchRef.current = fetchPage })
  const inflight = useRef<AbortController | null>(null)

  // Declared first: on a new key the old request is gone before the next effect asks.
  useEffect(() => () => { inflight.current?.abort(); inflight.current = null }, [paneKey, binding, tab, listKey])

  const ask = useCallback(() => {
    if (inflight.current) return
    const read = () => {
      const l = readSidebar(paneKey, binding).lists[tab] as PagedList<T> | undefined
      return l?.key === listKey ? l : undefined
    }
    if (read()?.done) return
    const ac = new AbortController()
    inflight.current = ac
    const run = async (retries: number) => {
      if (ac.signal.aborted) return
      try {
        const page = await fetchRef.current(read()?.cursor ?? undefined, ac.signal)
        if (ac.signal.aborted) return
        inflight.current = null
        // Read again: rows may have been added on top while the request was out.
        setSidebarList(paneKey, binding, tab, { key: listKey, items: [...(read()?.items ?? []), ...page.items], cursor: page.cursor ?? null, done: !page.cursor })
      } catch (err) {
        if (ac.signal.aborted) return
        const code = err instanceof ConversationApiError ? err.code : ''
        if (code !== 'cursor_stale' && retries < AUTO_RETRIES) { setTimeout(() => void run(retries + 1), RETRY_MS * 2 ** retries); return }
        inflight.current = null // given up: the reader's next scroll (or coming back to the tab) asks again
        if (code === 'cursor_stale') setSidebarList(paneKey, binding, tab, undefined)
      }
    }
    void run(0)
  }, [paneKey, binding, tab, listKey])

  const nearEnd = useCallback(() => box !== null && box.scrollHeight - box.scrollTop - box.clientHeight <= NEAR_END, [box])

  useEffect(() => { if (!list || nearEnd()) ask() }, [list, nearEnd, ask])
  useEffect(() => {
    if (!box) return
    const onScroll = () => { if (nearEnd()) ask() }
    box.addEventListener('scroll', onScroll)
    return () => box.removeEventListener('scroll', onScroll)
  }, [box, nearEnd, ask])

  return list
}
