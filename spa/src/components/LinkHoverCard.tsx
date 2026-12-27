import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  getLinkHover, subscribeLinkHover, enterCard, leaveCard, dismissAllLinks,
} from '../lib/terminal-link/link-hover'

const GAP = 4
const MARGIN = 8
const WIDTH = 384 // 24rem

export function LinkHoverCard() {
  const state = useSyncExternalStore(subscribeLinkHover, getLinkHover)
  const ref = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(0)

  useEffect(() => {
    window.addEventListener('blur', dismissAllLinks)
    return () => window.removeEventListener('blur', dismissAllLinks)
  }, [])

  useLayoutEffect(() => {
    if (state && ref.current) setHeight(ref.current.offsetHeight)
  }, [state])

  if (!state) return null
  const { anchor, url } = state
  const below = anchor.top - GAP < height
  const width = Math.min(WIDTH, window.innerWidth - MARGIN * 2)
  const left = Math.max(MARGIN, Math.min(anchor.left, window.innerWidth - width - MARGIN))

  return createPortal(
    <div
      ref={ref}
      data-testid="link-hover-card"
      onMouseEnter={enterCard}
      onMouseLeave={leaveCard}
      className="fixed z-50 select-text break-all rounded bg-surface-secondary border border-border-default px-2 py-1 text-xs text-text-primary shadow-lg"
      style={{
        left,
        width,
        top: below ? anchor.bottom + GAP : anchor.top - GAP,
        transform: below ? undefined : 'translateY(-100%)',
      }}
    >
      {url}
    </div>,
    document.body,
  )
}
