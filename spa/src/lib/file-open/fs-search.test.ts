import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fsSearchByCapability, fsListFiles, fsSearchContent, type SearchRootCapability } from './fs-search'
import { useHostStore } from '../../stores/useHostStore'

describe('fsSearchByCapability', () => {
  const baseState = useHostStore.getState()

  beforeEach(() => {
    // Stub host store via merge-mode setState — only override the methods our
    // helper consumes. Avoid replace-mode (which would wipe other actions like
    // `getWsBase`, `addHost`, etc that other tests depend on).
    useHostStore.setState({
      activeHostId: 'h1',
      hostOrder: ['h1'],
      getDaemonBase: () => 'http://daemon',
      getAuthHeaders: () => ({}),
    })
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          matches: [
            { path: '/a/foo.go', modTime: '2026-04-26T00:00:00Z', sizeBytes: 10, root: '/a' },
            { path: '/b/foo.go', modTime: '2026-04-27T00:00:00Z', sizeBytes: 10, root: '/b' },
          ],
          partial: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as never
  })

  it('posts mode-envelope body with capability roots and returns matches sorted by modTime desc', async () => {
    const roots: SearchRootCapability[] = [
      { kind: 'session-cwd', sessionCode: 'sess1' },
      { kind: 'session-cwd', sessionCode: 'sess2' },
    ]
    const matches = await fsSearchByCapability('h1', 'foo.go', roots)
    // Newer mtime sorted first
    expect(matches.map((m) => m.path)).toEqual(['/b/foo.go', '/a/foo.go'])
    const fetchCall = (globalThis.fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]
    expect(fetchCall[0]).toBe('http://daemon/api/fs/search')
    const body = JSON.parse(fetchCall[1].body as string)
    expect(body.mode).toBe('basename')
    expect(body.query).toEqual({ basename: 'foo.go' })
    expect(body.roots).toEqual(roots)
  })

  it('forwards limits when provided', async () => {
    await fsSearchByCapability('h1', 'foo.go', [{ kind: 'session-cwd', sessionCode: 's1' }], { maxResults: 5, maxDepth: 4, timeoutMs: 1000 })
    const body = JSON.parse(((globalThis.fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0])[1].body as string)
    expect(body.limits).toEqual({ maxResults: 5, maxDepth: 4, timeoutMs: 1000 })
  })

  it('throws on 4xx error', async () => {
    globalThis.fetch = vi.fn(async () => new Response('bad request', { status: 400 })) as never
    await expect(
      fsSearchByCapability('h1', 'foo.go', [{ kind: 'session-cwd', sessionCode: 's1' }]),
    ).rejects.toThrow(/400/)
  })

  it('R2-M1: passes AbortSignal into fetch so popup dismiss tears down the request', async () => {
    const ac = new AbortController()
    await fsSearchByCapability('h1', 'foo.go', [{ kind: 'session-cwd', sessionCode: 's1' }], undefined, ac.signal)
    const fetchCall = (globalThis.fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]
    expect(fetchCall[1].signal).toBe(ac.signal)
  })

  it('tags the thrown error with the HTTP status so callers can branch on it', async () => {
    globalThis.fetch = vi.fn(async () => new Response('server error', { status: 500 })) as never
    await expect(
      fsSearchByCapability('h1', 'foo.go', [{ kind: 'session-cwd', sessionCode: 's1' }]),
    ).rejects.toMatchObject({ status: 500 })
  })

  it('fsListFiles posts mode files with one session-cwd root and returns the body', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ root: '/p', files: ['a.ts'], truncated: false }), { status: 200 })) as never
    const ac = new AbortController()
    const res = await fsListFiles('h1', 's1', ac.signal)
    expect(res).toEqual({ root: '/p', files: ['a.ts'], truncated: false })
    const [url, init] = (globalThis.fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]
    expect(url).toBe('http://daemon/api/fs/search')
    expect(JSON.parse(init.body as string)).toEqual({ mode: 'files', roots: [{ kind: 'session-cwd', sessionCode: 's1' }] })
    expect(init.signal).toBe(ac.signal)
  })

  it('fsListFiles throws FsSearchError with the status', async () => {
    globalThis.fetch = vi.fn(async () => new Response('x', { status: 400 })) as never
    await expect(fsListFiles('h1', 's1')).rejects.toMatchObject({ status: 400 })
  })

  it('fsSearchContent posts mode content with the query and case flag and returns the body', async () => {
    const body = { root: '/p', matches: [{ path: 'a.ts', line: 3, column: 5, preview: 'x foo' }], truncated: true }
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })) as never
    const ac = new AbortController()
    const res = await fsSearchContent('h1', 's1', 'foo', true, ac.signal)
    expect(res).toEqual(body)
    const [, init] = (globalThis.fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]
    expect(JSON.parse(init.body as string)).toEqual({ mode: 'content', query: { text: 'foo', caseSensitive: true }, roots: [{ kind: 'session-cwd', sessionCode: 's1' }] })
    expect(init.signal).toBe(ac.signal)
  })

  it('fsSearchContent tolerates a sparse body and throws FsSearchError', async () => {
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as never
    expect(await fsSearchContent('h1', 's1', 'foo', false)).toEqual({ root: '', matches: [], truncated: false })
    globalThis.fetch = vi.fn(async () => new Response('x', { status: 400 })) as never
    await expect(fsSearchContent('h1', 's1', 'foo', false)).rejects.toMatchObject({ status: 400 })
  })

  // Restore baseline so other tests in this file (if added later) and global state aren't polluted.
  it('cleanup: restore default host store fields', () => {
    useHostStore.setState({
      activeHostId: baseState.activeHostId,
      hostOrder: baseState.hostOrder,
      getDaemonBase: baseState.getDaemonBase,
      getAuthHeaders: baseState.getAuthHeaders,
    })
    expect(true).toBe(true)
  })
})
