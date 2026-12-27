// electron/link-preview.ts — the link preview service: an in-memory cache (by count and by bytes), one request per URL, a
// cap on concurrent requests, and the check that a request comes from the SPA's main frame. A preview is the page's HTML
// first, then its thumbnail and favicon fetched side by side; every failure is "no data" for that part, nothing is logged.
import { parsePreviewUrl } from './link-preview-address'
import { fetchPreviewBody, fetchPreviewHtml, FAVICON_ACCEPT, IMAGE_ACCEPT, type Accept, type PreviewFetchDeps } from './link-preview-fetch'
import { sniffImage, toDataUrl } from './link-preview-image'
import { extractPreview, type LinkPreview } from './link-preview-meta'

export type { LinkPreview }
export const PREVIEW_TTL_MS = 10 * 60_000
export const EMPTY_TTL_MS = 60_000
export const MAX_CACHE = 200
/** Requests in flight at once (HTML, thumbnail and favicon each count one; a redirect stays in its request's slot). */
export const MAX_REQUESTS = 4
/** Data URLs are ASCII and text is counted in UTF-16 units, so string length is the size. */
export const MAX_CACHE_BYTES = 32 * 1024 * 1024

export interface LinkPreviewServiceDeps extends PreviewFetchDeps { now: () => number }

const NO_SLOT = Symbol('no slot')
const weigh = (v: LinkPreview | null) => v ? Object.values(v).reduce((n, f) => n + (f?.length ?? 0), 0) : 0

export function createLinkPreviewService(deps: LinkPreviewServiceDeps) {
  const cache = new Map<string, { value: LinkPreview | null; expires: number; bytes: number }>()
  const inFlight = new Map<string, Promise<LinkPreview | null>>()
  let cacheBytes = 0
  let slots = 0

  // Every removal from the cache goes through drop(), every insertion through put(), so the byte total cannot drift.
  function drop(key: string) {
    const e = cache.get(key)
    if (!e) return
    cache.delete(key)
    cacheBytes -= e.bytes
  }
  function put(key: string, value: LinkPreview | null) {
    drop(key)
    const bytes = weigh(value)
    cache.set(key, { value, expires: deps.now() + (value ? PREVIEW_TTL_MS : EMPTY_TTL_MS), bytes })
    cacheBytes += bytes
    while (cache.size > MAX_CACHE || cacheBytes > MAX_CACHE_BYTES) drop(cache.keys().next().value as string)
  }

  /** Takes a slot without waiting; the slot comes back on every way out. */
  async function withSlot<T>(fn: () => Promise<T>): Promise<T | typeof NO_SLOT> {
    if (slots >= MAX_REQUESTS) return NO_SLOT
    slots++
    try { return await fn() } finally { slots-- }
  }

  /** The data URL of an image the page named, or undefined for any reason at all. */
  async function fetchImage(raw: string | undefined, base: URL, accept: Accept): Promise<string | undefined> {
    if (!raw) return undefined
    try {
      const url = parsePreviewUrl(new URL(raw, base).href)
      if (!url) return undefined
      const got = await withSlot(() => fetchPreviewBody(url, deps, accept))
      if (got === NO_SLOT || !got) return undefined
      const sniffed = sniffImage(got.bytes)
      return sniffed ? toDataUrl(got.bytes, sniffed.mime) : undefined
    } catch {
      return undefined
    }
  }

  /** undefined: no slot for the HTML, so nothing is cached. */
  async function load(url: URL): Promise<LinkPreview | null | undefined> {
    try {
      const got = await withSlot(() => fetchPreviewHtml(url, deps))
      if (got === NO_SLOT) return undefined
      const p = got === null ? null : extractPreview(got.html)
      if (!got || !p || !(p.title || p.description || p.siteName)) return null
      const out: LinkPreview = {}
      if (p.title) out.title = p.title
      if (p.description) out.description = p.description
      if (p.siteName) out.siteName = p.siteName
      const [image, favicon] = await Promise.all([
        fetchImage(p.imageUrl, got.url, IMAGE_ACCEPT), fetchImage(p.iconUrl, got.url, FAVICON_ACCEPT),
      ])
      if (image) out.image = image
      if (favicon) out.favicon = favicon
      return out
    } catch {
      return null
    }
  }

  return {
    cacheBytes: () => cacheBytes,
    get(raw: unknown): Promise<LinkPreview | null> {
      const url = parsePreviewUrl(raw)
      if (!url) return Promise.resolve(null)
      const key = url.href
      const hit = cache.get(key)
      if (hit) {
        if (hit.expires > deps.now()) return Promise.resolve(hit.value)
        drop(key)
      }
      const running = inFlight.get(key)
      if (running) return running
      const p = load(url).then((value) => {
        if (value === undefined) return null
        put(key, value)
        return value
      }).finally(() => { inFlight.delete(key) })
      inFlight.set(key, p)
      return p
    },
  }
}

export interface SenderLike { sender: { isDestroyed(): boolean; mainFrame: unknown }; senderFrame: unknown }

/**
 * True only for the main frame of a SPA window's own webContents. The sender is compared with each window's webContents
 * itself, not looked up through BrowserWindow.fromWebContents: a WebContentsView (the embedded browser) hosted on a SPA
 * window would resolve to that window, and its frame is its own main frame.
 */
export function isSpaMainFrame(event: SenderLike, spaWindows: readonly { webContents: unknown }[]): boolean {
  try {
    if (event.sender.isDestroyed()) return false
    if (event.senderFrame == null || event.senderFrame !== event.sender.mainFrame) return false
    return spaWindows.some((w) => w.webContents === event.sender)
  } catch {
    return false
  }
}
