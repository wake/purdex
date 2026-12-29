// spa/src/components/deck/usePagedList.ts — a list read batch by batch as the reader nears one end (`end`) of `box`. The rows and the cursor live
// in `sidebar-memory` (the tab unmounts on a tab switch); only the request in flight lives here, and it is aborted with the component.
// A batch is asked for on mount (nothing loaded), when the box is within NEAR_END of that end (scroll, or after a batch landed — which also
// covers a content too short to scroll); the later batches only while `ready`. 409 `cursor_stale` and 400 `bad_cursor` empty the list and start over (at once the first time,
// after the back-off below when cursors are refused in a row); any other failure,
// including no answer within REQUEST_MS, asks the same batch again by itself (1 s, 2 s, 4 s, then every 8 s, as useOlderTurns backs off)
// for as long as the tab is open.
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import { ConversationApiError } from '../../lib/conversations/api'
import { readSidebar, setSidebarList, useSidebar, type SidebarTab } from '../../lib/conversations/sidebar-memory'

/** `note` is the fetcher's own word about a batch; it is kept with the list. */
export interface PagedPage<T> { items: T[]; cursor?: string; note?: string }
/** `first` is the first item of the first batch (none when that batch was empty) and `rev` a number no other first batch has: both are
 *  written with the first batch, so an answer that is not taken (aborted, late, another key) changes neither. */
export interface PagedList<T> { key: string; items: T[]; cursor: string | null; done: boolean; first?: T; rev: number; note?: string }
let revs = 0

/** As `TOP_REACH` of `hooks/useOlderTurns.ts`. */
export const NEAR_END = 120
const RETRY_MS = 1000
const RETRY_MAX_MS = 8000
const REQUEST_MS = 15_000

interface Args<T> {
  paneKey: string
  binding: string
  tab: SidebarTab
  /** What the list is of (P4b: the search text); another key drops the list and the request. */
  listKey: string
  /** The scrolling element; null before it attaches. */
  box: HTMLElement | null
  fetchPage: (cursor: string | undefined, signal: AbortSignal) => Promise<PagedPage<T>>
  end?: 'top' | 'bottom'
  /** False while the box is not where the reader is yet (its scrollTop says nothing). */
  ready?: boolean
}

export function usePagedList<T>({ paneKey, binding, tab, listKey, box, fetchPage, end = 'bottom', ready = true }: Args<T>): PagedList<T> | undefined {
  const stored = useSidebar(paneKey, binding).lists[tab] as PagedList<T> | undefined
  const list = stored?.key === listKey ? stored : undefined
  // A list of another key is dropped, not just hidden: going back to that key reads it again. Not on unmount: the list outlives the tab.
  useEffect(() => { if (stored && stored.key !== listKey) setSidebarList(paneKey, binding, tab, undefined) }, [stored, listKey, paneKey, binding, tab])
  const fetchRef = useRef(fetchPage)
  useLayoutEffect(() => { fetchRef.current = fetchPage })
  const inflight = useRef<AbortController | null>(null)
  /** Cursors refused in a row: no batch asked with a cursor was taken in between. */
  const refused = useRef(0)

  // Declared first: on a new key the old request is gone before the next effect asks. Another list starts its count of refusals again.
  useEffect(() => () => { inflight.current?.abort(); inflight.current = null; refused.current = 0 }, [paneKey, binding, tab, listKey])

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
      // This attempt's own controller: the deadline ends the request, `ac` ends the list's asking. The deadline is a race, not only
      // an abort, so a transport that ignores its signal ends on time too (as `lib/host-transfer-api.ts`).
      const req = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error('timeout')); req.abort() }, REQUEST_MS) })
      const cancel = () => { clearTimeout(timer); req.abort() }
      ac.signal.addEventListener('abort', cancel)
      try {
        const cursor = read()?.cursor ?? undefined
        const page = await Promise.race([fetchRef.current(cursor, req.signal), expired])
        if (ac.signal.aborted) return
        inflight.current = null
        // Read again: rows may have been added on top while the request was out.
        const old = read()
        if (cursor !== undefined) refused.current = 0
        setSidebarList(paneKey, binding, tab, {
          ...(old && cursor !== undefined ? old : { key: listKey, first: page.items[0], rev: ++revs }),
          items: [...(old?.items ?? []), ...page.items], cursor: page.cursor ?? null, done: !page.cursor,
          ...(page.note ? { note: page.note } : {}),
        })
      } catch (err) {
        if (ac.signal.aborted) return
        const code = err instanceof ConversationApiError ? err.code : ''
        if (code !== 'cursor_stale' && code !== 'bad_cursor') { setTimeout(() => void run(retries + 1), Math.min(RETRY_MS * 2 ** retries, RETRY_MAX_MS)); return }
        const restart = () => { if (ac.signal.aborted) return; inflight.current = null; setSidebarList(paneKey, binding, tab, undefined) }
        const again = refused.current++
        if (!again) restart()
        else setTimeout(restart, Math.min(RETRY_MS * 2 ** (again - 1), RETRY_MAX_MS))
      } finally {
        clearTimeout(timer)
        ac.signal.removeEventListener('abort', cancel)
      }
    }
    void run(0)
  }, [paneKey, binding, tab, listKey])

  const nearEnd = useCallback(
    () => box !== null && (end === 'top' ? box.scrollTop : box.scrollHeight - box.scrollTop - box.clientHeight) <= NEAR_END,
    [box, end],
  )

  useEffect(() => { if (!list || (ready && nearEnd())) ask() }, [list, ready, nearEnd, ask])
  useEffect(() => {
    if (!box) return
    const onScroll = () => { if (ready && nearEnd()) ask() }
    box.addEventListener('scroll', onScroll)
    return () => box.removeEventListener('scroll', onScroll)
  }, [box, ready, nearEnd, ask])

  return list
}
