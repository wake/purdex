import { useUISettingsStore } from '../../stores/useUISettingsStore'

// Module-level hover state for URL links, shared by the terminal and RoomProse links. One card at a time, owned by whoever opened it.
export interface LinkAnchor { left: number; top: number; bottom: number }
export interface LinkHoverState { url: string; anchor: LinkAnchor }

const SHOW_DELAY_MS = 500
const CLOSE_DELAY_MS = 120

interface Current { owner: string; url: string; anchor: LinkAnchor; shown: boolean }

let current: Current | null = null
let snapshot: LinkHoverState | null = null
let showTimer: ReturnType<typeof setTimeout> | null = null
let closeTimer: ReturnType<typeof setTimeout> | null = null
let ownerSeq = 0
let unwatch: (() => void) | null = null
const listeners = new Set<() => void>()

const notify = () => listeners.forEach((l) => l())
const clearShow = () => { if (showTimer) clearTimeout(showTimer); showTimer = null }
const clearClose = () => { if (closeTimer) clearTimeout(closeTimer); closeTimer = null }

function close() {
  clearShow(); clearClose()
  unwatch?.()
  const wasShown = snapshot !== null
  current = null
  snapshot = null
  if (wasShown) notify()
}

function scheduleClose() {
  clearClose()
  closeTimer = setTimeout(close, CLOSE_DELAY_MS)
}

export function newLinkOwner(): string { return `terminal-${++ownerSeq}` }

export function getLinkHover(): LinkHoverState | null { return snapshot }

export function subscribeLinkHover(l: () => void): () => void {
  listeners.add(l)
  return () => { listeners.delete(l) }
}

/**
 * While a card is pending or shown for a link in the page (not a terminal: it passes no element), a scroll of anything that
 * holds the link moves it away from the card's anchor, so the card closes. One listener at most, removed by close(). It sits
 * on `window` in the capture phase: a scroll aimed at `window` never passes through `document`, and one aimed at `document`
 * or any element reaches `window` first. The one scroll target that is not a Node is the window: the page itself scrolled.
 */
function watchScroll(el: Element) {
  const h = (e: Event) => {
    const t = e.target
    if (!(t instanceof Node) || t === document || t.contains(el)) close()
  }
  window.addEventListener('scroll', h, true)
  unwatch = () => { window.removeEventListener('scroll', h, true); unwatch = null }
}

export function hoverLink(owner: string, url: string, anchor: LinkAnchor, el?: Element): void {
  if (current && current.owner === owner && current.url === url) {
    clearClose()
    current.anchor = anchor
    if (current.shown) { snapshot = { url, anchor }; notify() }
    return
  }
  close()
  current = { owner, url, anchor, shown: false }
  if (el) watchScroll(el)
  showTimer = setTimeout(() => {
    showTimer = null
    if (!current) return
    current.shown = true
    snapshot = { url: current.url, anchor: current.anchor }
    notify()
  }, SHOW_DELAY_MS)
}

/** hoverLink for a URL: only http(s), and only while the hover-preview switch is on. `el`: the link in the page, if any. */
export function hoverUrl(owner: string, url: string, anchor: LinkAnchor, el?: Element): void {
  if (!/^https?:\/\//i.test(url) || useUISettingsStore.getState().linkHoverPreview === false) return
  hoverLink(owner, url, anchor, el)
}

export function leaveLink(owner: string): void {
  if (current?.owner === owner) scheduleClose()
}

export function enterCard(): void { clearClose() }

export function leaveCard(): void { if (current) scheduleClose() }

export function dismissLink(owner: string): void {
  if (current?.owner === owner) close()
}

export function dismissAllLinks(): void { close() }

export function resetLinkHover(): void {
  close()
  listeners.clear()
  ownerSeq = 0
}
