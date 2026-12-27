// electron/link-preview.ts — the link preview service: an in-memory cache, one request per URL, a cap on concurrent
// requests, and the check that a request comes from the SPA's main frame. Failures are null; nothing is logged.
import { parsePreviewUrl } from './link-preview-address'
import { fetchPreviewHtml, type PreviewFetchDeps } from './link-preview-fetch'
import { extractPreview, type LinkPreview } from './link-preview-meta'

export type { LinkPreview }
export const PREVIEW_TTL_MS = 10 * 60_000
export const EMPTY_TTL_MS = 60_000
export const MAX_CACHE = 200
export const MAX_IN_FLIGHT = 4

export interface LinkPreviewServiceDeps extends PreviewFetchDeps { now: () => number }

export function createLinkPreviewService(deps: LinkPreviewServiceDeps) {
  const cache = new Map<string, { value: LinkPreview | null; expires: number }>()
  const inFlight = new Map<string, Promise<LinkPreview | null>>()

  function store(key: string, value: LinkPreview | null) {
    cache.delete(key)
    if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value as string)
    cache.set(key, { value, expires: deps.now() + (value ? PREVIEW_TTL_MS : EMPTY_TTL_MS) })
  }

  async function load(url: URL): Promise<LinkPreview | null> {
    try {
      const got = await fetchPreviewHtml(url, deps)
      const p = got === null ? null : extractPreview(got.html)
      if (!p || !(p.title || p.description || p.siteName)) return null
      // only the text goes back: the page's image and icon addresses stay in the main process
      const out: LinkPreview = {}
      if (p.title) out.title = p.title
      if (p.description) out.description = p.description
      if (p.siteName) out.siteName = p.siteName
      return out
    } catch {
      return null
    }
  }

  return {
    get(raw: unknown): Promise<LinkPreview | null> {
      const url = parsePreviewUrl(raw)
      if (!url) return Promise.resolve(null)
      const key = url.href
      const hit = cache.get(key)
      if (hit) {
        if (hit.expires > deps.now()) return Promise.resolve(hit.value)
        cache.delete(key)
      }
      const running = inFlight.get(key)
      if (running) return running
      if (inFlight.size >= MAX_IN_FLIGHT) return Promise.resolve(null)
      const p = load(url).then((value) => {
        store(key, value)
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
