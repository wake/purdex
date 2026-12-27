import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  getLinkHover, subscribeLinkHover, enterCard, leaveCard, dismissAllLinks,
} from '../lib/terminal-link/link-hover'
import { loadLinkPreview, peekLinkPreview } from '../lib/link-preview/preview-cache'
import { useUISettingsStore } from '../stores/useUISettingsStore'

const GAP = 4
const MARGIN = 8
const WIDTH = 384 // 24rem

export function LinkHoverCard() {
  const state = useSyncExternalStore(subscribeLinkHover, getLinkHover)
  const ref = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(0)
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set()) // srcs whose <img> errored (the cache only lets data URLs through)
  const [, setLoaded] = useState(0) // a load finished: draw again (the preview itself is read from the cache at render)
  const [decoded, setDecoded] = useState(0) // an <img> finished decoding: its height is known only now, so measure again

  useEffect(() => {
    window.addEventListener('blur', dismissAllLinks)
    // the toggle can go off with the pointer on a link (another window's sync, a profile pull): drop a pending or shown card
    const unsub = useUISettingsStore.subscribe((s, prev) => { if (prev.linkHoverPreview !== false && s.linkHoverPreview === false) dismissAllLinks() })
    return () => { window.removeEventListener('blur', dismissAllLinks); unsub() }
  }, [])

  const url = state?.url
  useEffect(() => {
    setFailed(new Set())
    if (url) void loadLinkPreview(url).then(() => setLoaded((n) => n + 1))
  }, [url])

  const preview = url ? peekLinkPreview(url) : undefined
  useLayoutEffect(() => {
    if (state && ref.current) setHeight(ref.current.scrollHeight) // scrollHeight: maxHeight below caps offsetHeight
  }, [state, preview, failed, decoded])

  if (!state) return null
  const img = (src: string | undefined, className: string) => src && !failed.has(src)
    ? <img src={src} alt="" draggable={false} className={className} onLoad={() => setDecoded((n) => n + 1)} onError={() => setFailed((f) => new Set(f).add(src))} />
    : null
  const { anchor } = state
  const shown = preview && (preview.title || preview.siteName || preview.description) ? preview : undefined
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
      className={`fixed z-40 overflow-y-auto select-text rounded bg-surface-secondary border border-border-default px-2 py-1 text-xs text-text-primary shadow-lg${shown ? '' : ' break-all'}`}
      style={{
        left,
        width,
        maxHeight: below ? roomBelow : roomAbove,
        top: below ? anchor.bottom + GAP : anchor.top - GAP,
        transform: below ? undefined : 'translateY(-100%)',
      }}
    >
      {shown ? (
        <>
          {img(shown.image, 'mb-1 block max-h-40 w-full rounded object-cover')}
          {shown.title && <div className="font-medium line-clamp-2">{shown.title}</div>}
          {(shown.siteName || shown.favicon) && (
            <div className="flex items-center gap-1 min-w-0">
              {img(shown.favicon, 'h-4 w-4 shrink-0 rounded-sm')}
              {shown.siteName && <span className="text-text-muted truncate">{shown.siteName}</span>}
            </div>
          )}
          {shown.description && <div className="text-text-secondary line-clamp-2">{shown.description}</div>}
        </>
      ) : url}
    </div>,
    document.body,
  )
}
