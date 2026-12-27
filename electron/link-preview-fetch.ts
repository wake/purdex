// electron/link-preview-fetch.ts — fetches the HTML of a page for a link preview. The URL comes from page text and is
// untrusted, so every hop is checked: only public addresses, the connection goes to the very address that was checked
// (the caller's `request` pins it, so DNS cannot change its answer in between), redirects are re-judged and capped, the
// whole thing has one deadline that cuts off every await, and only an uncompressed body of an accepted type up to a byte
// cap is read (HTML: 5 s, 1 MB; thumbnail: 3 s, 512 KB; favicon: 3 s, 32 KB). Any failure is null; nothing is logged.
import { hostIsIpLiteral, isPublicAddress, parsePreviewUrl } from './link-preview-address'

export interface ResolvedAddress { address: string; family: 4 | 6 }
export interface PreviewResponse {
  status: number
  /** Keys are lower case. */
  headers: Record<string, string | undefined>
  body: AsyncIterable<Uint8Array>
  destroy(): void
}
export interface PreviewFetchDeps {
  resolve: (hostname: string, signal: AbortSignal) => Promise<ResolvedAddress[]>
  /** `accept` is the value of the Accept request header; every other header is the same for every kind. */
  request: (url: URL, pinned: ResolvedAddress, signal: AbortSignal, accept: string) => Promise<PreviewResponse>
}

export const PREVIEW_TIMEOUT_MS = 5000
export const MAX_PREVIEW_BYTES = 1024 * 1024
export const MAX_PREVIEW_HOPS = 3
export interface Accept { types: readonly string[]; maxBytes: number; timeoutMs: number }
export const HTML_ACCEPT: Accept = { types: ['text/html'], maxBytes: MAX_PREVIEW_BYTES, timeoutMs: PREVIEW_TIMEOUT_MS }
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export const IMAGE_ACCEPT: Accept = { types: IMAGE_TYPES, maxBytes: 512 * 1024, timeoutMs: 3000 }
export const FAVICON_ACCEPT: Accept = { types: IMAGE_TYPES, maxBytes: 32 * 1024, timeoutMs: 3000 }
const REDIRECTS = new Set([301, 302, 303, 307, 308])

/** Rejects the moment `signal` fires, whether or not the underlying promise listens to it. */
function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) { promise.catch(() => {}); return reject(new Error('aborted')) }
    const onAbort = () => reject(new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function charsetFromMeta(head: Uint8Array): string | null {
  const text = new TextDecoder('latin1').decode(head.subarray(0, 1024)).toLowerCase()
  const at = text.indexOf('charset=')
  if (at === -1) return null
  let i = at + 'charset='.length
  while (text[i] === '"' || text[i] === "'" || text[i] === ' ') i++
  let end = i
  while (end < text.length && !'"\' ;>\t\r\n/'.includes(text[end])) end++
  return text.slice(i, end) || null
}

function decode(bytes: Uint8Array, contentType: string): string {
  const fromHeader = /;\s*charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1]
  for (const label of [fromHeader, charsetFromMeta(bytes), 'utf-8']) {
    if (!label) continue
    try { return new TextDecoder(label).decode(bytes) } catch { /* unknown label: try the next */ }
  }
  return ''
}

/** `type` is the raw Content-Type value; `url` is the address after the redirects. */
export async function fetchPreviewBody(url: URL, deps: PreviewFetchDeps, accept: Accept): Promise<{ bytes: Uint8Array; type: string; url: URL } | null> {
  const acceptHeader = accept.types.join(',')
  const ac = new AbortController()
  const { signal } = ac
  const timer = setTimeout(() => ac.abort(), accept.timeoutMs)
  let res: PreviewResponse | null = null
  let iterator: AsyncIterator<Uint8Array> | null = null
  let ok = false
  try {
    // The first hop meets the same URL rule as every redirect (protocol, length, no credentials).
    const first = parsePreviewUrl(url.href)
    if (!first) return null
    let current = first
    for (let hop = 0; ; hop++) {
      let pinned: ResolvedAddress
      const literal = hostIsIpLiteral(current.hostname)
      if (literal) {
        if (!isPublicAddress(literal)) return null
        pinned = { address: literal, family: literal.includes(':') ? 6 : 4 }
      } else {
        const found = await untilAbort(deps.resolve(current.hostname, signal), signal)
        if (found.length === 0 || !found.every((a) => isPublicAddress(a.address))) return null
        pinned = found[0]
      }
      const pending = deps.request(current, pinned, signal, acceptHeader)
      // An answer that arrives after the deadline is still ours to close.
      void pending.then((late) => { if (signal.aborted) late.destroy() }, () => {})
      res = await untilAbort(pending, signal)

      if (REDIRECTS.has(res.status)) {
        const location = res.headers['location']
        res.destroy()
        res = null
        if (!location || hop >= MAX_PREVIEW_HOPS) return null
        const next = parsePreviewUrl(new URL(location, current).href)
        if (!next) return null
        current = next
        continue
      }
      break
    }

    const headers = res.headers
    const encoding = headers['content-encoding']?.trim().toLowerCase()
    const type = headers['content-type'] ?? ''
    const declared = Number(headers['content-length'])
    if (res.status !== 200 || (encoding && encoding !== 'identity')
      || !accept.types.includes(type.split(';')[0].trim().toLowerCase())
      || (Number.isFinite(declared) && declared > accept.maxBytes)) return null

    iterator = res.body[Symbol.asyncIterator]()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const step = await untilAbort(iterator.next(), signal)
      if (step.done) break
      total += step.value.byteLength
      if (total > accept.maxBytes) return null
      chunks.push(step.value)
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength }
    ok = true
    return { bytes, type, url: current }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    if (!ok) {
      try { res?.destroy() } catch { /* already gone */ }
      void Promise.resolve(iterator?.return?.()).catch(() => {})
    }
  }
}

export async function fetchPreviewHtml(url: URL, deps: PreviewFetchDeps): Promise<{ html: string; url: URL } | null> {
  const got = await fetchPreviewBody(url, deps, HTML_ACCEPT)
  return got && { html: decode(got.bytes, got.type), url: got.url }
}
