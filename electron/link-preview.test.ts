import { describe, it, expect, vi } from 'vitest'
import { createLinkPreviewService, isSpaMainFrame, PREVIEW_TTL_MS, EMPTY_TTL_MS, MAX_CACHE, MAX_IN_FLIGHT } from './link-preview'
import type { PreviewResponse, ResolvedAddress } from './link-preview-fetch'

const PUB: ResolvedAddress = { address: '93.184.216.34', family: 4 }
const enc = (s: string) => new TextEncoder().encode(s)

function res(html: string): PreviewResponse {
  async function* body() { yield enc(html) }
  return { status: 200, headers: { 'content-type': 'text/html' }, body: body(), destroy: vi.fn() }
}

function setup(html = '<head><title>T</title></head>') {
  const clock = { t: 1_000_000 }
  const resolve = vi.fn(async () => [PUB])
  const request = vi.fn(async (_u: URL, _p: ResolvedAddress, _s: AbortSignal) => res(html))
  const svc = createLinkPreviewService({ resolve, request, now: () => clock.t })
  return { clock, resolve, request, svc }
}

describe('cache', () => {
  it('keeps a result for 10 minutes then refetches', async () => {
    const { clock, request, svc } = setup()
    expect(await svc.get('https://a.test/')).toEqual({ title: 'T' })
    clock.t += PREVIEW_TTL_MS - 1
    await svc.get('https://a.test/')
    expect(request).toHaveBeenCalledTimes(1)
    clock.t += 1
    await svc.get('https://a.test/')
    expect(request).toHaveBeenCalledTimes(2)
  })
  it('keeps a null for 1 minute then refetches', async () => {
    const { clock, request, svc } = setup('<head></head>')
    expect(await svc.get('https://a.test/')).toBeNull()
    clock.t += EMPTY_TTL_MS - 1
    await svc.get('https://a.test/')
    expect(request).toHaveBeenCalledTimes(1)
    clock.t += 1
    await svc.get('https://a.test/')
    expect(request).toHaveBeenCalledTimes(2)
  })
  it('evicts the oldest entry past the cap', async () => {
    const { request, svc } = setup()
    for (let i = 1; i <= MAX_CACHE + 1; i++) await svc.get(`https://a.test/${i}`)
    expect(request).toHaveBeenCalledTimes(MAX_CACHE + 1)
    await svc.get('https://a.test/2')
    expect(request).toHaveBeenCalledTimes(MAX_CACHE + 1)
    await svc.get('https://a.test/1')
    expect(request).toHaveBeenCalledTimes(MAX_CACHE + 2)
  })
  it('normalises the key but keeps the query', async () => {
    const { request, svc } = setup()
    await svc.get('https://A.test/x')
    await svc.get('https://a.test/x')
    expect(request).toHaveBeenCalledTimes(1)
    await svc.get('https://a.test/x?q=1')
    expect(request).toHaveBeenCalledTimes(2)
  })
})

describe('what goes back to the renderer', () => {
  it('is only title, description and site name: a page naming a thumbnail and an icon adds no key and no request', async () => {
    const { request, svc } = setup('<head><title>T</title><meta name="description" content="D"><meta property="og:site_name" content="S">'
      + '<meta property="og:image" content="https://a.test/i.png"><link rel="icon" href="/f.png"></head>')
    expect(await svc.get('https://a.test/')).toEqual({ title: 'T', description: 'D', siteName: 'S' })
    expect(request).toHaveBeenCalledTimes(1)
  })
})

describe('in flight', () => {
  function blocked() {
    const gates: Array<() => void> = []
    const resolve = vi.fn(async () => [PUB])
    const request = vi.fn((_u: URL, _p: ResolvedAddress, _s: AbortSignal) =>
      new Promise<PreviewResponse>((ok) => { gates.push(() => ok(res('<head><title>T</title></head>'))) }))
    const svc = createLinkPreviewService({ resolve, request, now: () => 0 })
    return { gates, request, svc }
  }
  it('shares one request per URL', async () => {
    const { gates, request, svc } = blocked()
    const a = svc.get('https://a.test/')
    const b = svc.get('https://a.test/')
    const c = svc.get('https://b.test/')
    await vi.waitFor(() => expect(gates.length).toBe(2))
    gates.forEach((g) => g())
    expect(await a).toEqual(await b)
    expect(await c).toEqual({ title: 'T' })
    expect(request).toHaveBeenCalledTimes(2)
  })
  it('returns null over the cap without caching, but joins an existing request', async () => {
    const { gates, request, svc } = blocked()
    const first = Array.from({ length: MAX_IN_FLIGHT }, (_, i) => svc.get(`https://h${i}.test/`))
    await vi.waitFor(() => expect(gates.length).toBe(MAX_IN_FLIGHT))
    expect(await svc.get('https://over.test/')).toBeNull()
    const again = svc.get('https://h0.test/')
    expect(request).toHaveBeenCalledTimes(MAX_IN_FLIGHT)
    gates.forEach((g) => g())
    expect(await again).toEqual({ title: 'T' })
    await Promise.all(first)
    const retry = svc.get('https://over.test/')
    await vi.waitFor(() => expect(gates.length).toBe(MAX_IN_FLIGHT + 1))
    gates[MAX_IN_FLIGHT]()
    expect(await retry).toEqual({ title: 'T' })
    expect(request).toHaveBeenCalledTimes(MAX_IN_FLIGHT + 1)
  })
})

describe('failures', () => {
  it('returns null when resolve throws', async () => {
    const resolve = vi.fn(async () => { throw new Error('x') })
    const request = vi.fn()
    const svc = createLinkPreviewService({ resolve, request, now: () => 0 })
    expect(await svc.get('https://a.test/')).toBeNull()
  })
  it.each([42, null, undefined, 'http://u:p@a.test/', 'ftp://a.test/'])('rejects %s without resolving', async (raw) => {
    const { resolve, svc } = setup()
    expect(await svc.get(raw)).toBeNull()
    expect(resolve).not.toHaveBeenCalled()
  })
})

describe('isSpaMainFrame', () => {
  const mkSender = (over: Record<string, unknown> = {}) => {
    const mainFrame = { id: 'main' }
    return { isDestroyed: () => false, mainFrame, ...over }
  }
  const ev = (sender: { mainFrame: unknown; isDestroyed(): boolean }, frame: unknown = sender.mainFrame) => ({ sender, senderFrame: frame })
  it('accepts the main frame of a listed window', () => {
    const wc = mkSender()
    expect(isSpaMainFrame(ev(wc), [{ webContents: wc }])).toBe(true)
  })
  it('accepts either of two windows', () => {
    const a = mkSender(), b = mkSender()
    expect(isSpaMainFrame(ev(a), [{ webContents: a }, { webContents: b }])).toBe(true)
    expect(isSpaMainFrame(ev(b), [{ webContents: a }, { webContents: b }])).toBe(true)
  })
  it('rejects a view hosted in a listed window: its webContents is not the window\'s own', () => {
    // An embedded browser's WebContentsView sits on the SPA window, and its frame is its own main frame.
    const own = mkSender(), view = mkSender()
    expect(isSpaMainFrame(ev(view), [{ webContents: own }])).toBe(false)
  })
  it('rejects a subframe, a null frame, an unlisted sender, a destroyed or throwing sender', () => {
    const wc = mkSender()
    const listed = [{ webContents: wc }]
    expect(isSpaMainFrame(ev(wc, {}), listed)).toBe(false)
    expect(isSpaMainFrame(ev(wc, null), listed)).toBe(false)
    expect(isSpaMainFrame(ev(wc), [])).toBe(false)
    const dead = mkSender({ isDestroyed: () => true })
    expect(isSpaMainFrame(ev(dead), [{ webContents: dead }])).toBe(false)
    const bad = mkSender({ isDestroyed: () => { throw new Error('x') } })
    expect(isSpaMainFrame(ev(bad), [{ webContents: bad }])).toBe(false)
  })
})
