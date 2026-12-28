// spa/src/components/deck/use-width.ts — a container's width, shared by SessionSplit and SessionSidebar.
import { useCallback, useLayoutEffect, useRef, useState } from 'react'

const validWidth = (w: number | null | undefined): number | null => (typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : null)

/** The container's width: read synchronously when the element attaches (so the FIRST paint is already right), then followed by a ResizeObserver. */
export function useWidth(override?: number): [number | null, (el: HTMLDivElement | null) => void, React.RefObject<HTMLDivElement | null>] {
  const [w, setW] = useState<number | null>(null)
  const node = useRef<HTMLDivElement | null>(null)
  const attach = useCallback((el: HTMLDivElement | null) => {
    node.current = el
    if (el) setW(validWidth(el.getBoundingClientRect().width))
  }, [])
  useLayoutEffect(() => {
    const el = node.current
    if (override !== undefined || !el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => setW(validWidth(entries[entries.length - 1]?.contentRect.width)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [override])
  return [override !== undefined ? validWidth(override) : w, attach, node]
}
