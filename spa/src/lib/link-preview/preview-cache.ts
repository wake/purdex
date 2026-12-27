// Renderer-side link preview cache. Memory only: never persisted or synced.
import { shouldFetchLinkPreview } from './should-fetch'

type Preview = ElectronLinkPreview

const OK_TTL_MS = 10 * 60_000
const NULL_TTL_MS = 60_000
const MAX_ENTRIES = 100
const MAX_BYTES = 16 * 1024 * 1024 // string length of everything cached (data URLs are ASCII)
const MAX_IN_FLIGHT = 4 // same as the main process's concurrency cap
// the main process cuts each field to these (electron/link-preview-meta.ts); an older or broken bridge is cut here again
const MAX_LEN = { title: 200, description: 300, siteName: 100 } as const
// strict base64 data URL of the four sniffed image types, non-empty; the only shape that may reach an <img src>
const DATA_URL = /^data:image\/(png|jpeg|gif|webp);base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const IMG_MAX = { image: 700_000, favicon: 44_000 } as const
let generation = 0 // a reset makes the requests already running drop their answer

// Map order is write order: a rewrite deletes first, so the first key is the oldest write.
const cache = new Map<string, Entry>()
const inFlight = new Map<string, Promise<Preview | null>>()

type Entry = { value: Preview | null; expires: number; size: number }
let total = 0

function sizeOf(v: Preview | null): number {
  return v ? (v.title?.length ?? 0) + (v.description?.length ?? 0) + (v.siteName?.length ?? 0) + (v.image?.length ?? 0) + (v.favicon?.length ?? 0) : 0
}
// every insert and removal goes through put/drop so `total` stays right
function drop(url: string) {
  const e = cache.get(url)
  if (e) { total -= e.size; cache.delete(url) }
}
function put(url: string, value: Preview | null) {
  drop(url)
  const size = sizeOf(value)
  cache.set(url, { value, expires: Date.now() + (value ? OK_TTL_MS : NULL_TTL_MS), size })
  total += size
  while (cache.size > MAX_ENTRIES || total > MAX_BYTES) drop(cache.keys().next().value as string)
}

/** undefined = unknown (never loaded or expired). */
export function peekLinkPreview(url: string): Preview | null | undefined {
  const e = cache.get(url)
  if (!e) return undefined
  if (Date.now() >= e.expires) { drop(url); return undefined }
  return e.value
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
  for (const k of ['image', 'favicon'] as const) {
    const v = r[k]
    if (typeof v === 'string' && v.length <= IMG_MAX[k] && DATA_URL.test(v) && v.length > v.indexOf(',') + 1) out[k] = v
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
    if (gen === generation) put(url, value)
    return value
  })().finally(() => { if (inFlight.get(url) === p) inFlight.delete(url) })
  inFlight.set(url, p)
  return p
}

export function resetLinkPreviewCache(): void {
  generation++
  cache.clear()
  total = 0
  inFlight.clear()
}
