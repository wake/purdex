import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { peekLinkPreview, loadLinkPreview, resetLinkPreviewCache } from './preview-cache'
import { useUISettingsStore } from '../../stores/useUISettingsStore'

const MIN = 60_000
const u = (n: number) => `https://e.com/${n}`
let bridge: ReturnType<typeof vi.fn>
const win = window as unknown as { electronAPI?: unknown }

function deferred() {
  let resolve!: (v: unknown) => void
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

describe('preview-cache', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    resetLinkPreviewCache()
    bridge = vi.fn().mockResolvedValue({ title: 't' })
    win.electronAPI = { fetchLinkPreview: bridge }
    useUISettingsStore.setState({ linkHoverPreview: true })
  })
  afterEach(() => {
    vi.useRealTimers()
    delete win.electronAPI
    vi.restoreAllMocks()
  })

  it('keeps a success 10 minutes, then asks again', async () => {
    expect(peekLinkPreview(u(1))).toBeUndefined()
    expect(await loadLinkPreview(u(1))).toEqual({ title: 't' })
    expect(peekLinkPreview(u(1))).toEqual({ title: 't' })
    vi.setSystemTime(1_000_000 + 10 * MIN - 1)
    await loadLinkPreview(u(1))
    expect(bridge).toHaveBeenCalledTimes(1)
    vi.setSystemTime(1_000_000 + 10 * MIN)
    expect(peekLinkPreview(u(1))).toBeUndefined()
    await loadLinkPreview(u(1))
    expect(bridge).toHaveBeenCalledTimes(2)
  })

  it('keeps null 1 minute', async () => {
    bridge.mockResolvedValue(null)
    expect(await loadLinkPreview(u(1))).toBeNull()
    expect(peekLinkPreview(u(1))).toBeNull()
    vi.setSystemTime(1_000_000 + MIN - 1)
    await loadLinkPreview(u(1))
    expect(bridge).toHaveBeenCalledTimes(1)
    vi.setSystemTime(1_000_000 + MIN)
    await loadLinkPreview(u(1))
    expect(bridge).toHaveBeenCalledTimes(2)
  })

  it('the 101st entry evicts the 1st', async () => {
    for (let i = 1; i <= 101; i++) { await loadLinkPreview(u(i)); vi.advanceTimersByTime(1) }
    expect(peekLinkPreview(u(1))).toBeUndefined()
    expect(peekLinkPreview(u(2))).toBeDefined()
    expect(peekLinkPreview(u(101))).toBeDefined()
  })

  it('age is write time: A issued first but finished last is newer than B', async () => {
    const a = deferred(), b = deferred()
    bridge.mockImplementation((url: string) => (url === u(1000) ? a.promise : url === u(1001) ? b.promise : Promise.resolve({ title: 't' })))
    const pa = loadLinkPreview(u(1000))
    const pb = loadLinkPreview(u(1001))
    b.resolve({ title: 'b' }); await pb; vi.advanceTimersByTime(1)
    a.resolve({ title: 'a' }); await pa; vi.advanceTimersByTime(1)
    for (let i = 1; i <= 98; i++) { await loadLinkPreview(u(i)); vi.advanceTimersByTime(1) } // 100 entries
    await loadLinkPreview(u(99)) // 101st
    expect(peekLinkPreview(u(1001))).toBeUndefined()
    expect(peekLinkPreview(u(1000))).toEqual({ title: 'a' })
  })

  it('same url in flight shares one request', async () => {
    const d = deferred()
    bridge.mockReturnValue(d.promise)
    const p1 = loadLinkPreview(u(1)), p2 = loadLinkPreview(u(1))
    expect(p1).toBe(p2)
    d.resolve({ title: 'x' })
    await p1
    expect(bridge).toHaveBeenCalledTimes(1)
  })

  it('a 5th concurrent url gets null and is not cached', async () => {
    const ds = [1, 2, 3, 4].map(() => deferred())
    let n = 0
    bridge.mockImplementation(() => ds[n++]?.promise ?? Promise.resolve({ title: 'late' }))
    const ps = [1, 2, 3, 4].map((i) => loadLinkPreview(u(i)))
    expect(await loadLinkPreview(u(5))).toBeNull()
    expect(bridge).toHaveBeenCalledTimes(4)
    expect(peekLinkPreview(u(5))).toBeUndefined()
    ds.forEach((d) => d.resolve({ title: 'x' }))
    await Promise.all(ps)
    expect(await loadLinkPreview(u(5))).toEqual({ title: 'late' })
  })

  it.each([
    ['switch off', () => useUISettingsStore.setState({ linkHoverPreview: false }), 'https://e.com/s'],
    ['non-http', () => {}, 'javascript:alert(1)'],
  ])('%s: null, no bridge call, not cached', async (_n, setup, url) => {
    setup()
    expect(await loadLinkPreview(url)).toBeNull()
    expect(bridge).not.toHaveBeenCalled()
    expect(peekLinkPreview(url)).toBeUndefined()
    useUISettingsStore.setState({ linkHoverPreview: true })
    if (/^https?:/.test(url)) {
      await loadLinkPreview(url)
      expect(bridge).toHaveBeenCalledTimes(1)
    }
  })

  it('no bridge: null, not cached; installing one later works', async () => {
    delete win.electronAPI
    expect(await loadLinkPreview(u(1))).toBeNull()
    expect(peekLinkPreview(u(1))).toBeUndefined()
    win.electronAPI = { fetchLinkPreview: bridge }
    expect(await loadLinkPreview(u(1))).toEqual({ title: 't' })
  })

  it.each([
    ['throws', () => bridge.mockRejectedValue(new Error('x'))],
    ['string', () => bridge.mockResolvedValue('s')],
    ['array', () => bridge.mockResolvedValue([{ title: 't' }])],
    ['non-string field', () => bridge.mockResolvedValue({ title: 1 })],
    ['all empty', () => bridge.mockResolvedValue({ title: '', other: 'x' })],
  ])('%s -> null cached 1 minute', async (_n, setup) => {
    setup()
    expect(await loadLinkPreview(u(1))).toBeNull()
    expect(peekLinkPreview(u(1))).toBeNull()
    vi.setSystemTime(1_000_000 + MIN)
    expect(peekLinkPreview(u(1))).toBeUndefined()
  })

  it('keeps only title, description, siteName', async () => {
    bridge.mockResolvedValue({ title: 'a', description: 'b', siteName: 'c', image: 'x', extra: 1 })
    expect(await loadLinkPreview(u(1))).toEqual({ title: 'a', description: 'b', siteName: 'c' })
  })

  it('cuts each field by code point to the main process limits', async () => {
    bridge.mockResolvedValue({ title: '😀'.repeat(500), description: 'd'.repeat(5000), siteName: 's'.repeat(101) })
    const r = (await loadLinkPreview(u(1)))!
    expect(Array.from(r.title!)).toHaveLength(200)
    expect(r.title!.endsWith('😀')).toBe(true)
    expect(r.description).toHaveLength(300)
    expect(r.siteName).toHaveLength(100)
  })
  it('a reset drops the answers of requests already running, and does not lift the cap for them', async () => {
    const old = [1, 2, 3, 4].map(() => deferred())
    bridge.mockImplementation(() => old.shift()!.promise)
    const first = [1, 2, 3, 4].map((n) => { const d = deferred(); bridge.mockImplementationOnce(() => d.promise); return { d, p: loadLinkPreview(u(n)) } })
    resetLinkPreviewCache()
    const again = deferred()
    bridge.mockImplementationOnce(() => again.promise)
    const p1 = loadLinkPreview(u(1)) // after the reset: a request of its own
    first.forEach(({ d }) => d.resolve({ title: 'old' }))
    await Promise.all(first.map(({ p }) => p))
    expect(peekLinkPreview(u(2))).toBeUndefined() // the old answer is not stored
    expect(loadLinkPreview(u(1))).toBe(p1) // the old finally did not drop the new in-flight entry
    again.resolve({ title: 'new' })
    expect(await p1).toEqual({ title: 'new' })
    expect(peekLinkPreview(u(1))).toEqual({ title: 'new' })
  })
  describe('image and favicon data URLs', () => {
    const b64 = (n: number) => 'A'.repeat(n)
    const png = (n = 8) => `data:image/png;base64,${b64(n)}`
    const load = async (raw: unknown) => { bridge.mockResolvedValueOnce(raw); return loadLinkPreview(u(Math.random() * 1e9 | 0)) }
    it('keeps a valid image and favicon', async () => {
      const r = await load({ title: 't', image: png(), favicon: 'data:image/gif;base64,AAA=' })
      expect(r).toEqual({ title: 't', image: png(), favicon: 'data:image/gif;base64,AAA=' })
    })
    it.each([
      ['remote url', 'https://evil.com/a.png'],
      ['svg', 'data:image/svg+xml;base64,AAAA'],
      ['too much padding', 'data:image/png;base64,A==='],
      ['length not multiple of 4', 'data:image/png;base64,AAAAA'],
      ['empty base64', 'data:image/png;base64,'],
      ['not a string', 5],
    ])('drops only the field: %s', async (_n, bad) => {
      expect(await load({ title: 't', image: bad, favicon: bad })).toEqual({ title: 't' })
    })
    it('enforces the length caps per field', async () => {
      expect((await load({ title: 't', image: png(699_976) }))?.image).toBeDefined()
      expect((await load({ title: 't', image: png(700_000) }))?.image).toBeUndefined()
      expect((await load({ title: 't', favicon: png(43_976) }))?.favicon).toBeDefined()
      expect((await load({ title: 't', favicon: png(44_000) }))?.favicon).toBeUndefined()
    })
    it('evicts the oldest past 16 MB', async () => {
      const big = png(696_000) // ~0.7 MB each, 25 of them > 16 MB
      for (let n = 1; n <= 25; n++) { bridge.mockResolvedValueOnce({ title: 't', image: big }); await loadLinkPreview(u(n)) }
      expect(peekLinkPreview(u(1))).toBeUndefined()
      expect(peekLinkPreview(u(25))).toBeDefined()
      expect(peekLinkPreview(u(2))).toBeDefined() // only as many as needed are evicted
    })
    it('keeps the total right after overwrite, expiry and reset', async () => {
      const big = png(696_000)
      const fill = async (from: number, to: number) => { for (let n = from; n <= to; n++) { bridge.mockResolvedValueOnce({ title: 't', image: big }); await loadLinkPreview(u(n)) } }
      await fill(1, 20) // ~14 MB
      vi.setSystemTime(1_000_000 + 10 * MIN)
      for (let n = 1; n <= 20; n++) peekLinkPreview(u(n)) // expiry drops each
      await fill(101, 120) // if expiry leaked, these would evict early ones
      expect(peekLinkPreview(u(101))).toBeDefined()
      await fill(101, 120) // overwrite same keys needs a miss: expire first
      vi.setSystemTime(1_000_000 + 25 * MIN)
      await fill(101, 120)
      await fill(101, 120)
      expect(peekLinkPreview(u(101))).toBeDefined()
      resetLinkPreviewCache()
      await fill(201, 220)
      expect(peekLinkPreview(u(201))).toBeDefined()
    })
  })
  it('does not touch localStorage', async () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem')
    await loadLinkPreview(u(1))
    expect(spy).not.toHaveBeenCalled()
  })
})
