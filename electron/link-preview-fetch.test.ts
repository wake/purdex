import { describe, it, expect, vi, afterEach } from 'vitest'
import { fetchPreviewHtml, fetchPreviewBody, IMAGE_ACCEPT, FAVICON_ACCEPT, MAX_PREVIEW_BYTES, type PreviewResponse, type PreviewFetchDeps, type ResolvedAddress } from './link-preview-fetch'

const PUB: ResolvedAddress = { address: '93.184.216.34', family: 4 }
const enc = (s: string) => new TextEncoder().encode(s)

function res(over: Partial<PreviewResponse> & { chunks?: Uint8Array[]; read?: { n: number } } = {}): PreviewResponse & { destroy: ReturnType<typeof vi.fn> } {
  const chunks = over.chunks ?? [enc('<html>ok</html>')]
  const read = over.read ?? { n: 0 }
  async function* body() { for (const c of chunks) { read.n++; yield c } }
  return {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body: over.body ?? body(),
    ...over,
    destroy: vi.fn(),
  } as PreviewResponse & { destroy: ReturnType<typeof vi.fn> }
}

function deps(responses: Array<PreviewResponse>, resolveTo: ResolvedAddress[] = [PUB]) {
  const resolve = vi.fn(async (_h: string, _s: AbortSignal) => resolveTo)
  let i = 0
  const request = vi.fn(async (_u: URL, _p: ResolvedAddress, _s: AbortSignal, _a: string) => responses[Math.min(i++, responses.length - 1)])
  return { resolve, request } satisfies PreviewFetchDeps
}
const u = (s: string) => new URL(s)
const redirect = (loc?: string, status = 302) => res({ status, headers: loc ? { location: loc } : {} })

afterEach(() => { vi.useRealTimers() })

// Codex R2 A1: the first hop is judged by the same URL rule as a redirect; Node would turn user:pass@ into Authorization.
describe('the first URL', () => {
  it.each([
    'http://user:pass@a.test/', 'http://user@a.test/', 'ftp://a.test/', 'file:///etc/passwd', `http://a.test/${'x'.repeat(2048)}`,
  ])('refuses %s without resolving or requesting', async (s) => {
    const d = deps([res()])
    expect(await fetchPreviewHtml(u(s), d)).toBeNull()
    expect(d.resolve).not.toHaveBeenCalled()
    expect(d.request).not.toHaveBeenCalled()
  })
})

describe('addresses', () => {
  it('rejects when any resolved address is private, without requesting', async () => {
    const d = deps([res()], [PUB, { address: '10.0.0.1', family: 4 }])
    expect(await fetchPreviewHtml(u('http://a.test/'), d)).toBeNull()
    expect(d.request).not.toHaveBeenCalled()
  })
  it('rejects an empty resolution', async () => {
    const d = deps([res()], [])
    expect(await fetchPreviewHtml(u('http://a.test/'), d)).toBeNull()
    expect(d.request).not.toHaveBeenCalled()
  })
  it.each(['http://127.0.0.1/', 'http://[::1]/', 'http://2130706433/'])('blocks IP literal %s without resolving', async (s) => {
    const d = deps([res()])
    expect(await fetchPreviewHtml(u(s), d)).toBeNull()
    expect(d.resolve).not.toHaveBeenCalled()
    expect(d.request).not.toHaveBeenCalled()
  })
  it('lets a public IP literal through without resolving', async () => {
    const d = deps([res()])
    expect((await fetchPreviewHtml(u('http://8.8.8.8/'), d))?.html).toBe('<html>ok</html>')
    expect(d.resolve).not.toHaveBeenCalled()
    expect(d.request.mock.calls[0][1]).toEqual({ address: '8.8.8.8', family: 4 })
  })
  it('pins the checked address: resolve is called once and request gets that address', async () => {
    const resolve = vi.fn()
      .mockResolvedValueOnce([PUB])
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
    const request = vi.fn(async (_u: URL, _p: ResolvedAddress, _s: AbortSignal) => res())
    expect((await fetchPreviewHtml(u('https://a.test/'), { resolve, request }))?.html).toBe('<html>ok</html>')
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][1]).toBe(PUB)
  })
})

describe('redirects', () => {
  it('resolves again on every hop and follows a relative Location', async () => {
    const d = deps([redirect('/b'), res()])
    expect((await fetchPreviewHtml(u('http://a.test/a'), d))?.html).toBe('<html>ok</html>')
    expect(d.resolve).toHaveBeenCalledTimes(2)
    expect(d.request.mock.calls[1][0].href).toBe('http://a.test/b')
  })
  it('destroys the redirect response', async () => {
    const r = redirect('/b')
    await fetchPreviewHtml(u('http://a.test/'), deps([r, res()]))
    expect(r.destroy).toHaveBeenCalled()
  })
  it.each(['http://127.0.0.1/', 'file:///etc/passwd', 'http://u:p@b.test/'])('refuses redirect to %s', async (loc) => {
    const d = deps([redirect(loc), res()])
    expect(await fetchPreviewHtml(u('http://a.test/'), d)).toBeNull()
    expect(d.request).toHaveBeenCalledTimes(1)
  })
  it('refuses a redirect whose new host resolves privately', async () => {
    const resolve = vi.fn().mockResolvedValueOnce([PUB]).mockResolvedValueOnce([{ address: '192.168.1.1', family: 4 }])
    const request = vi.fn(async () => redirect('http://b.test/'))
    expect(await fetchPreviewHtml(u('http://a.test/'), { resolve, request })).toBeNull()
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('follows 3 redirects but not a 4th', async () => {
    expect((await fetchPreviewHtml(u('http://a.test/'), deps([redirect('/1'), redirect('/2'), redirect('/3'), res()])))?.html).toBe('<html>ok</html>')
    const last = redirect('/4')
    const d = deps([redirect('/1'), redirect('/2'), redirect('/3'), last, res()])
    expect(await fetchPreviewHtml(u('http://a.test/'), d)).toBeNull()
    expect(d.request).toHaveBeenCalledTimes(4)
    expect(last.destroy).toHaveBeenCalled()
  })
  it('returns null for a redirect without Location', async () => {
    const r = redirect(undefined)
    expect(await fetchPreviewHtml(u('http://a.test/'), deps([r]))).toBeNull()
    expect(r.destroy).toHaveBeenCalled()
  })
})

describe('response checks', () => {
  it.each([
    ['status 404', { status: 404 }],
    ['not html', { headers: { 'content-type': 'application/json' } }],
    ['no content-type', { headers: {} }],
    ['gzip', { headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' } }],
    ['br', { headers: { 'content-type': 'text/html', 'content-encoding': 'br' } }],
    ['declared too big', { headers: { 'content-type': 'text/html', 'content-length': String(MAX_PREVIEW_BYTES + 1) } }],
  ])('rejects %s and destroys', async (_n, over) => {
    const read = { n: 0 }
    const r = res({ ...over, read })
    expect(await fetchPreviewHtml(u('http://a.test/'), deps([r]))).toBeNull()
    expect(r.destroy).toHaveBeenCalled()
    expect(read.n).toBe(0)
  })
  it('accepts identity encoding and a missing encoding header', async () => {
    expect((await fetchPreviewHtml(u('http://a.test/'), deps([res({ headers: { 'content-type': 'text/html', 'content-encoding': 'identity' } })])))?.html).toBe('<html>ok</html>')
    expect((await fetchPreviewHtml(u('http://a.test/'), deps([res({ headers: { 'content-type': 'TEXT/HTML' } })])))?.html).toBe('<html>ok</html>')
  })
  it('stops at the chunk that crosses 1 MB', async () => {
    const read = { n: 0 }
    const big = new Uint8Array(MAX_PREVIEW_BYTES / 2 + 1)
    const r = res({ chunks: [big, big, big, big], read })
    expect(await fetchPreviewHtml(u('http://a.test/'), deps([r]))).toBeNull()
    expect(r.destroy).toHaveBeenCalled()
    expect(read.n).toBe(2)
  })
  it('accepts exactly 1 MB', async () => {
    const r = res({ chunks: [new Uint8Array(MAX_PREVIEW_BYTES).fill(97)] })
    expect((await fetchPreviewHtml(u('http://a.test/'), deps([r])))?.html.length).toBe(MAX_PREVIEW_BYTES)
  })
  it('returns null when a dep throws', async () => {
    const d = { resolve: vi.fn(async () => { throw new Error('dns') }), request: vi.fn() }
    expect(await fetchPreviewHtml(u('http://a.test/'), d as never)).toBeNull()
  })
})

describe('timeout (deps that ignore the signal)', () => {
  const never = () => new Promise<never>(() => {})
  it('resolve never returns', async () => {
    vi.useFakeTimers()
    const d = { resolve: vi.fn(never), request: vi.fn() }
    const p = fetchPreviewHtml(u('http://a.test/'), d as never)
    await vi.advanceTimersByTimeAsync(5000)
    expect(await p).toBeNull()
    expect(d.request).not.toHaveBeenCalled()
  })
  it('request never returns', async () => {
    vi.useFakeTimers()
    const d = { resolve: vi.fn(async () => [PUB]), request: vi.fn(never) }
    const p = fetchPreviewHtml(u('http://a.test/'), d)
    await vi.advanceTimersByTimeAsync(5000)
    expect(await p).toBeNull()
  })
  it('request answers late: that response is destroyed', async () => {
    vi.useFakeTimers()
    const late = res()
    let give!: (r: PreviewResponse) => void
    const d = { resolve: vi.fn(async () => [PUB]), request: vi.fn(() => new Promise<PreviewResponse>((r) => { give = r })) }
    const p = fetchPreviewHtml(u('http://a.test/'), d)
    await vi.advanceTimersByTimeAsync(5000)
    expect(await p).toBeNull()
    give(late)
    await vi.advanceTimersByTimeAsync(0)
    expect(late.destroy).toHaveBeenCalled()
  })
  it('body next() never returns: destroys and calls return()', async () => {
    vi.useFakeTimers()
    const ret = vi.fn(async () => ({ done: true as const, value: undefined }))
    const body = { [Symbol.asyncIterator]: () => ({ next: never, return: ret }) }
    const r = res({ body: body as never })
    const p = fetchPreviewHtml(u('http://a.test/'), deps([r]))
    await vi.advanceTimersByTimeAsync(5000)
    expect(await p).toBeNull()
    expect(r.destroy).toHaveBeenCalled()
    expect(ret).toHaveBeenCalled()
  })
  it('a slow trickle over 5 s in total is cut off', async () => {
    vi.useFakeTimers()
    async function* slow() { for (;;) { await new Promise((r) => setTimeout(r, 1000)); yield enc('x') } }
    const r = res({ body: slow() })
    const p = fetchPreviewHtml(u('http://a.test/'), deps([r]))
    await vi.advanceTimersByTimeAsync(6000)
    expect(await p).toBeNull()
    expect(r.destroy).toHaveBeenCalled()
  })
  it('clears the timer after a normal finish', async () => {
    vi.useFakeTimers()
    await fetchPreviewHtml(u('http://a.test/'), deps([res()]))
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('charset', () => {
  const big5 = new Uint8Array([0xa4, 0xa4, 0xa4, 0xe5]) // 中文
  const withBody = (head: string, tail: string, type: string) => res({
    headers: { 'content-type': type },
    chunks: [new Uint8Array([...enc(head), ...big5, ...enc(tail)])],
  })
  it('uses the Content-Type charset', async () => {
    expect((await fetchPreviewHtml(u('http://a.test/'), deps([withBody('<p>', '</p>', 'text/html; charset=big5')])))?.html).toBe('<p>中文</p>')
  })
  it('uses <meta charset> when the header has none', async () => {
    expect((await fetchPreviewHtml(u('http://a.test/'), deps([withBody('<meta charset="Big5"><p>', '</p>', 'text/html')])))?.html).toContain('中文')
  })
  it('uses http-equiv content charset', async () => {
    const h = '<meta http-equiv="Content-Type" content="text/html; charset=big5"><p>'
    expect((await fetchPreviewHtml(u('http://a.test/'), deps([withBody(h, '</p>', 'text/html')])))?.html).toContain('中文')
  })
  it('falls back to UTF-8 for an unknown label', async () => {
    const r = res({ headers: { 'content-type': 'text/html; charset=nope-9' }, chunks: [enc('<p>日本</p>')] })
    expect((await fetchPreviewHtml(u('http://a.test/'), deps([r])))?.html).toBe('<p>日本</p>')
  })
  it('defaults to UTF-8', async () => {
    const r = res({ headers: { 'content-type': 'text/html' }, chunks: [enc('<p>日本</p>')] })
    expect((await fetchPreviewHtml(u('http://a.test/'), deps([r])))?.html).toBe('<p>日本</p>')
  })
})

describe('final url', () => {
  it('is the URL of the last hop (relative, absolute, cross-origin Location)', async () => {
    const r1 = await fetchPreviewHtml(u('http://a.test/x/y'), deps([redirect('../z'), res()]))
    expect(r1?.url.href).toBe('http://a.test/z')
    const r2 = await fetchPreviewHtml(u('http://a.test/x/y'), deps([redirect('http://b.test/p/q?r=1'), redirect('s'), res()]))
    expect(r2?.url.href).toBe('http://b.test/p/s')
    expect((await fetchPreviewHtml(u('http://a.test/x'), deps([res()])))?.url.href).toBe('http://a.test/x')
  })
})

describe('fetchPreviewBody for images', () => {
  const png = (over: Partial<PreviewResponse> & { chunks?: Uint8Array[]; read?: { n: number } } = {}) => res({ headers: { 'content-type': 'image/png' }, chunks: [new Uint8Array([1, 2, 3])], ...over })
  it('returns the bytes, the type and the final url', async () => {
    const out = await fetchPreviewBody(u('http://a.test/i'), deps([redirect('/j.png'), png()]), IMAGE_ACCEPT)
    expect(out?.bytes).toEqual(new Uint8Array([1, 2, 3]))
    expect(out?.type).toBe('image/png')
    expect(out?.url.href).toBe('http://a.test/j.png')
  })
  it('sends accept built from the allowed types', async () => {
    const d = deps([png()])
    await fetchPreviewBody(u('http://a.test/i'), d, IMAGE_ACCEPT)
    expect(d.request.mock.calls[0][3]).toBe('image/png,image/jpeg,image/gif,image/webp')
    const h = deps([res()])
    await fetchPreviewHtml(u('http://a.test/'), h)
    expect(h.request.mock.calls[0][3]).toBe('text/html')
  })
  it.each(['image/svg+xml', 'image/x-icon', 'text/html', 'application/octet-stream'])('rejects type %s without reading', async (t) => {
    const read = { n: 0 }
    const r = png({ headers: { 'content-type': t }, read })
    expect(await fetchPreviewBody(u('http://a.test/i'), deps([r]), IMAGE_ACCEPT)).toBeNull()
    expect(r.destroy).toHaveBeenCalled()
    expect(read.n).toBe(0)
  })
  it('does not take an image when only html is accepted, and the reverse', async () => {
    expect(await fetchPreviewHtml(u('http://a.test/'), deps([png()]))).toBeNull()
  })
  it.each([['image', IMAGE_ACCEPT, 512 * 1024], ['favicon', FAVICON_ACCEPT, 32 * 1024]])('%s limit: declared and per chunk', async (_n, acc, max) => {
    expect(acc.maxBytes).toBe(max)
    expect(acc.timeoutMs).toBe(3000)
    const declared = png({ headers: { 'content-type': 'image/png', 'content-length': String(max + 1) } })
    expect(await fetchPreviewBody(u('http://a.test/i'), deps([declared]), acc)).toBeNull()
    const read = { n: 0 }
    const half = new Uint8Array(max / 2 + 1)
    const r = png({ chunks: [half, half, half], read })
    expect(await fetchPreviewBody(u('http://a.test/i'), deps([r]), acc)).toBeNull()
    expect(read.n).toBe(2)
    expect(r.destroy).toHaveBeenCalled()
    const exact = png({ chunks: [new Uint8Array(max)] })
    expect((await fetchPreviewBody(u('http://a.test/i'), deps([exact]), acc))?.bytes.length).toBe(max)
  })
  it('has a 3 s deadline', async () => {
    vi.useFakeTimers()
    const d = { resolve: vi.fn(async () => [PUB]), request: vi.fn(() => new Promise<PreviewResponse>(() => {})) }
    let done = false
    const p = fetchPreviewBody(u('http://a.test/i'), d, IMAGE_ACCEPT).then((x) => { done = true; return x })
    await vi.advanceTimersByTimeAsync(2999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await p).toBeNull()
  })
})
