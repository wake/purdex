import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  getLinkHover, subscribeLinkHover, enterCard, leaveCard, dismissAllLinks,
} from '../lib/terminal-link/link-hover'
import { useUISettingsStore } from '../stores/useUISettingsStore'

const GAP = 4
const MARGIN = 8
const WIDTH = 384 // 24rem

export function LinkHoverCard() {
  const state = useSyncExternalStore(subscribeLinkHover, getLinkHover)
  const ref = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(0)

  useEffect(() => {
    window.addEventListener('blur', dismissAllLinks)
    // the toggle can go off with the pointer on a link (another window's sync, a profile pull): drop a pending or shown card
    const unsub = useUISettingsStore.subscribe((s, prev) => { if (prev.linkHoverPreview !== false && s.linkHoverPreview === false) dismissAllLinks() })
    return () => { window.removeEventListener('blur', dismissAllLinks); unsub() }
  }, [])

  useLayoutEffect(() => {
    if (state && ref.current) setHeight(ref.current.scrollHeight) // scrollHeight: maxHeight below caps offsetHeight
  }, [state])

  if (!state) return null
  const { anchor, url } = state
  const roomAbove = anchor.top - GAP - MARGIN
  const roomBelow = window.innerHeight - anchor.bottom - GAP - MARGIN
  // above when it fits there, otherwise the larger side; a long url scrolls inside that side
  const below = height > roomAbove && roomBelow > roomAbove
  const width = Math.min(WIDTH, window.innerWidth - MARGIN * 2)
  const left = Math.max(MARGIN, Math.min(anchor.left, window.innerWidth - width - MARGIN))

  return createPortal(
    <div
      ref={ref}
      data-testid="link-hover-card"
      onMouseEnter={enterCard}
      onMouseLeave={leaveCard}
      // z-40, one under the modal backdrops' z-50: this portals after #root, so on the same level it would paint over them
      className="fixed z-40 overflow-y-auto select-text break-all rounded bg-surface-secondary border border-border-default px-2 py-1 text-xs text-text-primary shadow-lg"
      style={{
        left,
        width,
        maxHeight: below ? roomBelow : roomAbove,
        top: below ? anchor.bottom + GAP : anchor.top - GAP,
        transform: below ? undefined : 'translateY(-100%)',
      }}
    >
      {url}
    </div>,
    document.body,
  )
}
