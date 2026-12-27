// Renderer-side link preview cache. Memory only: never persisted or synced.
import { shouldFetchLinkPreview } from './should-fetch'

type Preview = ElectronLinkPreview

const OK_TTL_MS = 10 * 60_000
const NULL_TTL_MS = 60_000
const MAX_ENTRIES = 100
const MAX_IN_FLIGHT = 4 // same as the main process's concurrency cap
// the main process cuts each field to these (electron/link-preview-meta.ts); an older or broken bridge is cut here again
const MAX_LEN = { title: 200, description: 300, siteName: 100 } as const
let generation = 0 // a reset makes the requests already running drop their answer

// Map order is write order: a rewrite deletes first, so the first key is the oldest write.
const cache = new Map<string, { value: Preview | null; expires: number }>()
const inFlight = new Map<string, Promise<Preview | null>>()

/** undefined = unknown (never loaded or expired). */
export function peekLinkPreview(url: string): Preview | null | undefined {
  const e = cache.get(url)
  if (!e) return undefined
  if (Date.now() >= e.expires) { cache.delete(url); return undefined }
  return e.value
}

function store(url: string, value: Preview | null) {
  cache.delete(url)
  cache.set(url, { value, expires: Date.now() + (value ? OK_TTL_MS : NULL_TTL_MS) })
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value as string)
}

function clean(raw: unknown): Preview | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const out: Preview = {}
  for (const k of ['title', 'description', 'siteName'] as const) {
    const v = r[k]
    if (typeof v !== 'string' || !v) continue
    out[k] = v.length > MAX_LEN[k] ? Array.from(v.slice(0, MAX_LEN[k] * 2)).slice(0, MAX_LEN[k]).join('') : v
  }
  return Object.keys(out).length ? out : null
}

export function loadLinkPreview(url: string): Promise<Preview | null> {
  const hit = peekLinkPreview(url)
  if (hit !== undefined) return Promise.resolve(hit)
  if (!shouldFetchLinkPreview(url)) return Promise.resolve(null)
  const bridge = window.electronAPI?.fetchLinkPreview
  if (!bridge) return Promise.resolve(null)
  const pending = inFlight.get(url)
  if (pending) return pending
  if (inFlight.size >= MAX_IN_FLIGHT) return Promise.resolve(null)
  const gen = generation
  const p: Promise<Preview | null> = (async () => {
    let value: Preview | null = null
    try { value = clean(await bridge(url)) } catch { value = null }
    if (gen === generation) store(url, value)
    return value
  })().finally(() => { if (inFlight.get(url) === p) inFlight.delete(url) })
  inFlight.set(url, p)
  return p
}

export function resetLinkPreviewCache(): void {
  generation++
  cache.clear()
  inFlight.clear()
}
