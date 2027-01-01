import { useEffect, useRef, type RefObject } from 'react'

const OFF_SCREEN = -10000

/**
 * Observes the given element and pushes its bounds to Electron's BrowserViewManager
 * via the resizeBrowserView IPC. Used by BrowserPane (tab context).
 *
 * Not `shown`: the tab is kept alive, its HTML only hidden. That does not reach the page, a native layer over the App, so it is moved off
 * the screen. Its size stays, or the page would lay itself out anew. Not closeBrowserView: main lets go of closed views after a while.
 */
export function useBrowserViewResize(paneId: string, ref: RefObject<HTMLDivElement | null>, shown = true): void {
  const placed = useRef<DOMRect | null>(null)
  useEffect(() => {
    const el = ref.current
    // The App loads the SPA from the dev server, so its preload can be older than this code and lack the
    // IPC (#1816): then there is nothing to push bounds to — observe nothing.
    if (typeof window.electronAPI?.resizeBrowserView !== 'function' || !el) return

    const send = (rect: DOMRect, x: number) => window.electronAPI?.resizeBrowserView?.(paneId, {
      x: Math.round(x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    })
    if (!shown) {
      send(placed.current ?? el.getBoundingClientRect(), OFF_SCREEN)
      return
    }

    let rafId = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        const rect = el.getBoundingClientRect()
        if (!rect.width || !rect.height) return
        placed.current = rect
        send(rect, rect.x)
      })
    })
    observer.observe(el)

    return () => {
      cancelAnimationFrame(rafId)
      observer.disconnect()
    }
  }, [paneId, ref, shown])
}
