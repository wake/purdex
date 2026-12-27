import { describe, it, expect, vi, afterEach } from 'vitest'
import { createLinkPreviewService, isSpaMainFrame, PREVIEW_TTL_MS, EMPTY_TTL_MS, MAX_CACHE, MAX_REQUESTS, MAX_CACHE_BYTES } from './link-preview'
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
  it('never carries the page\'s image or icon address: what is not an image adds no key', async () => {
    // every request here answers with HTML, so the thumbnail and the icon are asked for and both turned down
    const { request, svc } = setup('<head><title>T</title><meta name="description" content="D"><meta property="og:site_name" content="S">'
      + '<meta property="og:image" content="https://a.test/i.png"><link rel="icon" href="/f.png"></head>')
    expect(await svc.get('https://a.test/')).toEqual({ title: 'T', description: 'D', siteName: 'S' })
    expect(request.mock.calls.map((c) => (c[0] as URL).href).sort()).toEqual(['https://a.test/', 'https://a.test/f.png', 'https://a.test/i.png'])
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
    const first = Array.from({ length: MAX_REQUESTS }, (_, i) => svc.get(`https://h${i}.test/`))
    await vi.waitFor(() => expect(gates.length).toBe(MAX_REQUESTS))
    expect(await svc.get('https://over.test/')).toBeNull()
    const again = svc.get('https://h0.test/')
    expect(request).toHaveBeenCalledTimes(MAX_REQUESTS)
    gates.forEach((g) => g())
    expect(await again).toEqual({ title: 'T' })
    await Promise.all(first)
    const retry = svc.get('https://over.test/')
    await vi.waitFor(() => expect(gates.length).toBe(MAX_REQUESTS + 1))
    gates[MAX_REQUESTS]()
    expect(await retry).toEqual({ title: 'T' })
    expect(request).toHaveBeenCalledTimes(MAX_REQUESTS + 1)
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

afterEach(() => { vi.useRealTimers() })

// ---- thumbnails and favicons -------------------------------------------------------------------------------------
const b = (...n: number[]) => new Uint8Array(n)
const be32 = (n: number) => b((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255)
function png(w = 40, h = 30, total = 0): Uint8Array {
  const head = [b(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), be32(13), enc('IHDR'), be32(w), be32(h), b(8, 6, 0, 0, 0)]
  const len = head.reduce((n, x) => n + x.length, 0)
  const out = new Uint8Array(Math.max(len, total))
  let i = 0
  for (const x of head) { out.set(x, i); i += x.length }
  return out
}
const imgRes = (bytes: Uint8Array, type = 'image/png'): PreviewResponse => {
  async function* body() { yield bytes }
  return { status: 200, headers: { 'content-type': type }, body: body(), destroy: vi.fn() }
}
const redirectTo = (loc: string): PreviewResponse => ({ status: 302, headers: { location: loc }, body: (async function* () {})(), destroy: vi.fn() })
const page = (head: string) => `<html><head><title>T</title>${head}</head></html>`

type Route = PreviewResponse | (() => Promise<PreviewResponse>)
function world(routes: Record<string, Route>, dns: Record<string, ResolvedAddress[]> = {}) {
  const clock = { t: 1_000_000 }
  const resolve = vi.fn(async (h: string, _s: AbortSignal) => dns[h] ?? [PUB])
  const request = vi.fn(async (u: URL, _p: ResolvedAddress, _s: AbortSignal, _a: string): Promise<PreviewResponse> => {
    const r = routes[u.href]
    if (!r) return { status: 404, headers: {}, body: (async function* () {})(), destroy: vi.fn() }
    return typeof r === 'function' ? r() : r
  })
  const svc = createLinkPreviewService({ resolve, request, now: () => clock.t })
  const hosts = () => request.mock.calls.map((c) => c[0].hostname)
  return { clock, resolve, request, svc, hosts }
}
const html = (h: string): PreviewResponse => res(h)
const IMG = 'https://img.test/a.png'

describe('image and favicon', () => {
  it('returns both as data urls made from the bytes, with the sniffed mime', async () => {
    const w = world({
      'https://p.test/': html(page(`<meta property="og:image" content="${IMG}"><link rel="icon" href="https://img.test/f.png">`)),
      [IMG]: imgRes(png(), 'image/webp'),
      'https://img.test/f.png': imgRes(png(16, 16)),
    })
    const r = await w.svc.get('https://p.test/')
    expect(r?.title).toBe('T')
    expect(r?.image).toMatch(/^data:image\/png;base64,/)
    expect(r?.favicon).toMatch(/^data:image\/png;base64,/)
    expect(Object.keys(r as object).sort()).toEqual(['favicon', 'image', 'title'])
  })
  it('sends the image accept header, and image and favicon are in flight at once', async () => {
    const gates: Array<() => void> = []
    const hold = (): Route => () => new Promise((ok) => { gates.push(() => ok(imgRes(png()))) })
    const w = world({
      'https://p.test/': html(page(`<meta property="og:image" content="${IMG}"><link rel="icon" href="https://img.test/f.png">`)),
      [IMG]: hold(), 'https://img.test/f.png': hold(),
    })
    const p = w.svc.get('https://p.test/')
    await vi.waitFor(() => expect(gates.length).toBe(2))
    expect(w.request.mock.calls.map((c) => c[3])).toEqual(['text/html', 'image/png,image/jpeg,image/gif,image/webp', 'image/png,image/jpeg,image/gif,image/webp'])
    gates.forEach((g) => g())
    expect((await p)?.image).toBeDefined()
  })
  it('a page with only an image and no text is null and the image is never fetched', async () => {
    const w = world({ 'https://p.test/': html(`<head><meta property="og:image" content="${IMG}"><link rel="icon" href="/f.png"></head>`), [IMG]: imgRes(png()) })
    expect(await w.svc.get('https://p.test/')).toBeNull()
    expect(w.request).toHaveBeenCalledTimes(1)
  })
  it.each([
    ['not an image', imgRes(enc('<html>'), 'image/png')],
    ['wrong type', imgRes(png(), 'text/html')],
    ['svg', imgRes(enc('<svg/>'), 'image/svg+xml')],
    ['too large a side', imgRes(png(4000, 10))],
    ['404', { status: 404, headers: {}, body: (async function* () {})(), destroy: vi.fn() } as PreviewResponse],
  ])('a failed image (%s) only drops that field', async (_n, bad) => {
    const w = world({
      'https://p.test/': html(page(`<meta property="og:image" content="${IMG}"><link rel="icon" href="https://img.test/f.png">`)),
      [IMG]: bad, 'https://img.test/f.png': imgRes(png(16, 16)),
    })
    const r = await w.svc.get('https://p.test/')
    expect(r?.title).toBe('T')
    expect(r?.image).toBeUndefined()
    expect(r?.favicon).toBeDefined()
  })
  it('a throwing image request drops only that field', async () => {
    const w = world({
      'https://p.test/': html(page(`<meta property="og:image" content="${IMG}">`)),
      [IMG]: () => Promise.reject(new Error('boom')),
    })
    expect(await w.svc.get('https://p.test/')).toEqual({ title: 'T' })
  })
  it('an image over 512 KB and a favicon over 32 KB are dropped', async () => {
    const w = world({
      'https://p.test/': html(page(`<meta property="og:image" content="${IMG}"><link rel="icon" href="https://img.test/f.png">`)),
      [IMG]: imgRes(png(40, 30, 512 * 1024 + 1)), 'https://img.test/f.png': imgRes(png(16, 16, 32 * 1024 + 1)),
    })
    expect(await w.svc.get('https://p.test/')).toEqual({ title: 'T' })
  })
})

describe('relative urls resolve against the final page url', () => {
  it.each([
    ['https://a.test/dir/page', 'a.png', 'https://a.test/dir/a.png'],
    ['https://a.test/dir/page', '/a.png', 'https://a.test/a.png'],
    ['https://a.test/dir/sub/page', '../a.png', 'https://a.test/dir/a.png'],
    ['https://a.test/dir/page', '?v=2', 'https://a.test/dir/page?v=2'],
    ['https://a.test/dir/page', '//cdn.example/a.png', 'https://cdn.example/a.png'],
    ['https://a.test/dir/', 'a.png', 'https://a.test/dir/a.png'],
    ['https://a.test/dir', 'a.png', 'https://a.test/a.png'],
  ])('%s + %s', async (finalPage, raw, expected) => {
    for (const field of ['og', 'icon']) {
      const head = field === 'og' ? `<meta property="og:image" content="${raw}">` : `<link rel="icon" href="${raw}">`
      const w = world({
        'https://start.test/s': redirectTo(finalPage),
        [finalPage]: html(page(head)),
        [expected]: imgRes(png()),
      })
      const r = await w.svc.get('https://start.test/s')
      expect(w.request.mock.calls.some((c) => c[0].href === expected)).toBe(true)
      expect(field === 'og' ? r?.image : r?.favicon).toBeDefined()
      expect(w.request.mock.calls.some((c) => c[0].hostname === 'start.test' && c[0].pathname !== '/s')).toBe(false)
    }
  })
  it('the og:image url is judged after resolving; an &amp; in it is decoded', async () => {
    const w = world({
      'https://p.test/': html(page('<meta property="og:image" content="/i.png?a=1&amp;b=2">')),
      'https://p.test/i.png?a=1&b=2': imgRes(png()),
    })
    expect((await w.svc.get('https://p.test/'))?.image).toBeDefined()
  })
})

describe('image address guard', () => {
  const HOSTS = [
    'http://127.0.0.1/a.png', 'http://localhost/a.png', 'http://10.1.2.3/a.png', 'http://172.16.0.9/a.png', 'http://172.31.255.1/a.png',
    'http://192.168.1.1/a.png', 'http://169.254.169.254/latest/meta-data', 'http://100.64.0.2/a.png', 'http://[::1]/a.png',
    'http://[fc00::1]/a.png', 'http://[fd12::1]/a.png', 'http://[::ffff:10.0.0.1]/a.png',
  ]
  const BAD_SCHEMES = ['file:///etc/passwd', 'data:image/png;base64,iVBORw0KGgo=', 'javascript:alert(1)', 'blob:https://p.test/abc', 'https://user:pass@img.test/a.png', 'ftp://img.test/a.png']
  const dns = { localhost: [{ address: '127.0.0.1', family: 4 as const }], 'internal.test': [{ address: '10.0.0.5', family: 4 as const }] }
  const ALLOWED = new Set(['p.test', 'img.test'])
  const heads = (u: string) => [['image', `<meta property="og:image" content="${u}">`], ['favicon', `<link rel="icon" href="${u}">`]] as const

  for (const [field, _] of [['image', 0], ['favicon', 0]] as const) {
    it.each([...HOSTS, 'http://internal.test/a.png'])(`${field}: direct %s is never requested`, async (target) => {
      const w = world({ 'https://p.test/': html(page(heads(target).find((h) => h[0] === field)![1])) }, dns)
      const r = await w.svc.get('https://p.test/')
      expect(r).toEqual({ title: 'T' })
      expect(w.hosts().every((h) => ALLOWED.has(h))).toBe(true)
    })
    it.each([...HOSTS, 'http://internal.test/a.png'])(`${field}: a redirect to %s is never followed`, async (target) => {
      const w = world({
        'https://p.test/': html(page(heads('https://img.test/r').find((h) => h[0] === field)![1])),
        'https://img.test/r': redirectTo(target),
        [target]: imgRes(png()),
      }, dns)
      const r = await w.svc.get('https://p.test/')
      expect(r).toEqual({ title: 'T' })
      expect(w.hosts().every((h) => ALLOWED.has(h))).toBe(true)
    })
    it.each(BAD_SCHEMES)(`${field}: %s is never requested`, async (target) => {
      const w = world({ 'https://p.test/': html(page(heads(target).find((h) => h[0] === field)![1])), [target]: imgRes(png()) }, dns)
      expect(await w.svc.get('https://p.test/')).toEqual({ title: 'T' })
      expect(w.request).toHaveBeenCalledTimes(1)
    })
  }
  it('an image host that resolves to several addresses with one private is never requested', async () => {
    const w = world({ 'https://p.test/': html(page(`<meta property="og:image" content="https://img.test/a.png">`)), [IMG]: imgRes(png()) },
      { 'img.test': [PUB, { address: '192.168.0.1', family: 4 }] })
    expect(await w.svc.get('https://p.test/')).toEqual({ title: 'T' })
    expect(w.hosts()).toEqual(['p.test'])
  })
})

describe('image dns pinning', () => {
  it.each(['image', 'favicon'])('%s connects to the first checked address and resolves once per hop', async (kind) => {
    const other: ResolvedAddress = { address: '93.184.216.35', family: 4 }
    const head = kind === 'image' ? `<meta property="og:image" content="${IMG}">` : `<link rel="icon" href="${IMG}">`
    const w = world({ 'https://p.test/': html(page(head)), [IMG]: imgRes(png()) }, { 'img.test': [PUB, other] })
    const r = await w.svc.get('https://p.test/')
    expect(kind === 'image' ? r?.image : r?.favicon).toBeDefined()
    const imgCall = w.request.mock.calls.find((c) => c[0].hostname === 'img.test')!
    expect(imgCall[1]).toBe(PUB)
    expect(w.resolve.mock.calls.filter((c) => c[0] === 'img.test')).toHaveLength(1)
  })
  it.each(['image', 'favicon'])('%s: DNS flipping to loopback after the check does not change where the request goes', async (kind) => {
    const head = kind === 'image' ? `<meta property="og:image" content="${IMG}">` : `<link rel="icon" href="${IMG}">`
    const clock = { t: 0 }
    const resolve = vi.fn()
      .mockImplementation(async (h: string) => h === 'img.test' ? (resolve.mock.calls.filter((c) => c[0] === 'img.test').length === 1 ? [PUB] : [{ address: '127.0.0.1', family: 4 }]) : [PUB])
    const request = vi.fn(async (u: URL, _p: ResolvedAddress) => u.hostname === 'p.test' ? html(page(head)) : imgRes(png()))
    const svc = createLinkPreviewService({ resolve, request, now: () => clock.t })
    await svc.get('https://p.test/')
    expect(request.mock.calls.find((c) => (c[0] as URL).hostname === 'img.test')![1]).toBe(PUB)
  })
})

describe('request slots', () => {
  function blocked(n: number, extra: Record<string, Route> = {}) {
    const gates: Array<() => void> = []
    const routes: Record<string, Route> = { ...extra }
    for (let i = 0; i < n; i++) routes[`https://h${i}.test/`] = () => new Promise((ok) => { gates.push(() => ok(html(page('')))) })
    return { gates, routes }
  }
  it('an image with no slot left drops only that field; the whole result is still cached 10 minutes', async () => {
    const { gates, routes } = blocked(3, {
      'https://p.test/': html(page(`<meta property="og:image" content="${IMG}"><link rel="icon" href="https://img.test/f.png">`)),
      [IMG]: imgRes(png()), 'https://img.test/f.png': imgRes(png(16, 16)),
    })
    const w = world(routes)
    for (let i = 0; i < 3; i++) void w.svc.get(`https://h${i}.test/`)
    await vi.waitFor(() => expect(gates.length).toBe(3))
    const r = await w.svc.get('https://p.test/')
    expect(r?.title).toBe('T')
    expect(r?.image).toBeDefined() // the one free slot goes to the image first
    expect(r?.favicon).toBeUndefined()
    const calls = w.request.mock.calls.length
    w.clock.t += 9 * 60_000
    expect(await w.svc.get('https://p.test/')).toEqual(r)
    expect(w.request).toHaveBeenCalledTimes(calls)
    gates.forEach((g) => g())
  })
  it('a fifth preview whose HTML finds no slot is null and not cached', async () => {
    const { gates, routes } = blocked(MAX_REQUESTS, { 'https://p.test/': html(page('')) })
    const w = world(routes)
    for (let i = 0; i < MAX_REQUESTS; i++) void w.svc.get(`https://h${i}.test/`)
    await vi.waitFor(() => expect(gates.length).toBe(MAX_REQUESTS))
    expect(await w.svc.get('https://p.test/')).toBeNull()
    expect(w.hosts()).not.toContain('p.test')
    gates.forEach((g) => g())
    await vi.waitFor(() => expect(w.request).toHaveBeenCalledTimes(MAX_REQUESTS))
    await new Promise((r) => setTimeout(r, 0))
    expect((await w.svc.get('https://p.test/'))?.title).toBe('T')
  })
  it('redirects stay in one slot', async () => {
    const { gates, routes } = blocked(MAX_REQUESTS - 1, {
      'https://p.test/': redirectTo('/b'), 'https://p.test/b': redirectTo('/c'), 'https://p.test/c': html(page('')),
    })
    const w = world(routes)
    for (let i = 0; i < MAX_REQUESTS - 1; i++) void w.svc.get(`https://h${i}.test/`)
    await vi.waitFor(() => expect(gates.length).toBe(MAX_REQUESTS - 1))
    expect((await w.svc.get('https://p.test/'))?.title).toBe('T')
    gates.forEach((g) => g())
  })
  it('the same URL asked twice runs one set of requests', async () => {
    const w = world({
      'https://p.test/': html(page(`<meta property="og:image" content="${IMG}"><link rel="icon" href="https://img.test/f.png">`)),
      [IMG]: imgRes(png()), 'https://img.test/f.png': imgRes(png(16, 16)),
    })
    const [a, c] = await Promise.all([w.svc.get('https://p.test/'), w.svc.get('https://p.test/')])
    expect(a).toEqual(c)
    expect(w.request).toHaveBeenCalledTimes(3)
  })
  describe('every way out gives the slot back', () => {
    async function canFillAll(w: ReturnType<typeof world>, gates: Array<() => void>) {
      for (let i = 0; i < MAX_REQUESTS; i++) void w.svc.get(`https://h${i}.test/`)
      await vi.waitFor(() => expect(gates.length).toBe(MAX_REQUESTS))
      gates.forEach((g) => g())
    }
    it.each([
      ['request throws', () => Promise.reject(new Error('x'))],
      ['404', () => Promise.resolve({ status: 404, headers: {}, body: (async function* () {})(), destroy: vi.fn() } as PreviewResponse)],
      ['not html', () => Promise.resolve(imgRes(png()))],
    ])('html: %s', async (_n, bad) => {
      const { gates, routes } = blocked(MAX_REQUESTS)
      for (let i = 0; i < MAX_REQUESTS * 2; i++) routes[`https://bad.test/${i}`] = bad
      const w = world(routes)
      for (let i = 0; i < MAX_REQUESTS * 2; i++) await w.svc.get(`https://bad.test/${i}`)
      await canFillAll(w, gates)
    })
    it('image: throws, and a body that fails halfway', async () => {
      const { gates, routes } = blocked(MAX_REQUESTS, {
        'https://p.test/': html(page(`<meta property="og:image" content="${IMG}"><link rel="icon" href="https://img.test/f.png">`)),
        [IMG]: () => Promise.reject(new Error('x')),
        'https://img.test/f.png': () => Promise.resolve({ status: 200, headers: { 'content-type': 'image/png' }, body: (async function* () { yield png(); throw new Error('mid') })(), destroy: vi.fn() } as PreviewResponse),
      })
      const w = world(routes)
      expect(await w.svc.get('https://p.test/')).toEqual({ title: 'T' })
      await canFillAll(w, gates)
    })
    it('html timeout', async () => {
      vi.useFakeTimers()
      const { gates, routes } = blocked(MAX_REQUESTS, { 'https://slow.test/': () => new Promise<PreviewResponse>(() => {}) })
      const w = world(routes)
      const p = w.svc.get('https://slow.test/')
      await vi.advanceTimersByTimeAsync(5000)
      expect(await p).toBeNull()
      await canFillAll(w, gates)
    })
    it('image timeout (3 s) and the whole preview never takes more than 8 s', async () => {
      vi.useFakeTimers()
      const { gates, routes } = blocked(MAX_REQUESTS, {
        'https://p.test/': () => new Promise<PreviewResponse>((ok) => setTimeout(() => ok(html(page(`<meta property="og:image" content="${IMG}"><link rel="icon" href="https://img.test/f.png">`))), 4900)),
        [IMG]: () => new Promise<PreviewResponse>(() => {}), 'https://img.test/f.png': () => new Promise<PreviewResponse>(() => {}),
      })
      const w = world(routes)
      let out: unknown = 'pending'
      void w.svc.get('https://p.test/').then((v) => { out = v })
      await vi.advanceTimersByTimeAsync(7899)
      expect(out).toBe('pending')
      await vi.advanceTimersByTimeAsync(101)
      expect(out).toEqual({ title: 'T' })
      await canFillAll(w, gates)
    })
  })
})

describe('cache bytes', () => {
  const big = () => png(40, 30, 500 * 1024)
  const pages = (n: number) => {
    const routes: Record<string, Route> = {}
    for (let i = 0; i < n; i++) {
      routes[`https://p.test/${i}`] = () => Promise.resolve(html(page(`<meta property="og:image" content="https://img.test/${i}.png">`)))
      routes[`https://img.test/${i}.png`] = () => Promise.resolve(imgRes(big()))
    }
    return routes
  }
  it('drops the oldest entries past 32 MB', async () => {
    const w = world(pages(70))
    for (let i = 0; i < 70; i++) await w.svc.get(`https://p.test/${i}`)
    expect(w.svc.cacheBytes()).toBeLessThanOrEqual(MAX_CACHE_BYTES)
    expect(w.svc.cacheBytes()).toBeGreaterThan(MAX_CACHE_BYTES - 700_000)
    const before = w.request.mock.calls.length
    await w.svc.get('https://p.test/69')
    expect(w.request).toHaveBeenCalledTimes(before)
    await w.svc.get('https://p.test/0')
    expect(w.request.mock.calls.length).toBeGreaterThan(before)
  })
  it('overwrite and expiry give the bytes back', async () => {
    const w = world(pages(3))
    for (let i = 0; i < 3; i++) await w.svc.get(`https://p.test/${i}`)
    const total = w.svc.cacheBytes()
    expect(total).toBeGreaterThan(3 * 600_000)
    w.clock.t += PREVIEW_TTL_MS + 1
    await w.svc.get('https://p.test/0') // expired entry is dropped, then stored again
    expect(w.svc.cacheBytes()).toBe(total)
    for (let i = 1; i < 3; i++) await w.svc.get(`https://p.test/${i}`)
    expect(w.svc.cacheBytes()).toBe(total)
  })
  it('counts nothing for null results', async () => {
    const w = world({ 'https://p.test/': html('<head></head>') })
    await w.svc.get('https://p.test/')
    expect(w.svc.cacheBytes()).toBe(0)
  })
})
