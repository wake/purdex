import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { DaemonBackend, createDaemonBackendForHost } from './fs-backend-daemon'
import { supportsSafeWrite, supportsWatch, type FsBackend, type SupportsSafeWrite } from './fs-backend'
import { useHostStore } from '../stores/useHostStore'

describe('DaemonBackend', () => {
  let backend: DaemonBackend
  const testGlobal = globalThis as typeof globalThis & { fetch: ReturnType<typeof vi.fn> }

  beforeEach(() => {
    backend = new DaemonBackend('http://localhost:7860', () => ({ Authorization: 'Bearer test-token' }))
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('available() returns true when baseUrl is set', () => {
    expect(backend.available()).toBe(true)
  })

  it('available() returns false when baseUrl is empty', () => {
    const emptyBackend = new DaemonBackend('', () => ({}))
    expect(emptyBackend.available()).toBe(false)
  })

  it('list sends POST to /api/fs/list and returns entries', async () => {
    const mockEntries = [
      { name: 'file.txt', isDir: false, size: 42 },
      { name: 'subdir', isDir: true, size: 0 },
    ]
    testGlobal.fetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ path: '/home/user', entries: mockEntries }),
    })

    const result = await backend.list('/home/user')

    expect(testGlobal.fetch).toHaveBeenCalledOnce()
    const [url, options] = testGlobal.fetch.mock.calls[0]
    expect(url).toBe('http://localhost:7860/api/fs/list')
    expect(options.method).toBe('POST')
    expect(JSON.parse(options.body)).toEqual({ path: '/home/user' })
    expect(options.headers).toMatchObject({ 'Content-Type': 'application/json', Authorization: 'Bearer test-token' })
    expect(result).toEqual(mockEntries)
  })

  it('read returns Uint8Array from response arrayBuffer', async () => {
    const bytes = new Uint8Array([72, 101, 108, 108, 111]) // "Hello"
    testGlobal.fetch.mockResolvedValueOnce({
      ok: true,
      arrayBuffer: () => Promise.resolve(bytes.buffer),
    })

    const result = await backend.read('/home/user/file.txt')

    expect(testGlobal.fetch).toHaveBeenCalledOnce()
    const [url, options] = testGlobal.fetch.mock.calls[0]
    expect(url).toBe('http://localhost:7860/api/fs/read')
    expect(JSON.parse(options.body)).toEqual({ path: '/home/user/file.txt' })
    expect(result).toBeInstanceOf(Uint8Array)
    expect(new TextDecoder().decode(result)).toBe('Hello')
  })

  it('stat returns FileStat from JSON response', async () => {
    const mockStat = { size: 1024, mtime: 1712345678000, isDirectory: false, isFile: true }
    testGlobal.fetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve(mockStat),
    })

    const result = await backend.stat('/home/user/file.txt')

    expect(testGlobal.fetch).toHaveBeenCalledOnce()
    const [url, options] = testGlobal.fetch.mock.calls[0]
    expect(url).toBe('http://localhost:7860/api/fs/stat')
    expect(JSON.parse(options.body)).toEqual({ path: '/home/user/file.txt' })
    expect(result).toEqual(mockStat)
  })

  it('write sends base64 encoded content', async () => {
    testGlobal.fetch.mockResolvedValueOnce({
      ok: true,
      status: 204,
    })

    const content = new TextEncoder().encode('Hello, World!')
    await backend.write('/home/user/file.txt', content)

    expect(testGlobal.fetch).toHaveBeenCalledOnce()
    const [url, options] = testGlobal.fetch.mock.calls[0]
    expect(url).toBe('http://localhost:7860/api/fs/write')
    const body = JSON.parse(options.body)
    expect(body.path).toBe('/home/user/file.txt')
    // Verify content is base64 encoded
    expect(typeof body.content).toBe('string')
    const decoded = atob(body.content)
    const decodedBytes = new Uint8Array(decoded.length)
    for (let i = 0; i < decoded.length; i++) {
      decodedBytes[i] = decoded.charCodeAt(i)
    }
    expect(new TextDecoder().decode(decodedBytes)).toBe('Hello, World!')
  })

  it('mkdir sends POST to /api/fs/mkdir', async () => {
    testGlobal.fetch.mockResolvedValueOnce({
      ok: true,
      status: 204,
    })

    await backend.mkdir('/home/user/newdir', true)

    const [url, options] = testGlobal.fetch.mock.calls[0]
    expect(url).toBe('http://localhost:7860/api/fs/mkdir')
    expect(JSON.parse(options.body)).toEqual({ path: '/home/user/newdir', recursive: true })
  })

  it('delete sends POST to /api/fs/delete', async () => {
    testGlobal.fetch.mockResolvedValueOnce({
      ok: true,
      status: 204,
    })

    await backend.delete('/home/user/file.txt', false)

    const [url, options] = testGlobal.fetch.mock.calls[0]
    expect(url).toBe('http://localhost:7860/api/fs/delete')
    expect(JSON.parse(options.body)).toEqual({ path: '/home/user/file.txt', recursive: false })
  })

  it('rename sends POST to /api/fs/rename', async () => {
    testGlobal.fetch.mockResolvedValueOnce({
      ok: true,
      status: 204,
    })

    await backend.rename('/home/user/old.txt', '/home/user/new.txt')

    const [url, options] = testGlobal.fetch.mock.calls[0]
    expect(url).toBe('http://localhost:7860/api/fs/rename')
    expect(JSON.parse(options.body)).toEqual({ from: '/home/user/old.txt', to: '/home/user/new.txt' })
  })

  it('throws on non-ok response', async () => {
    testGlobal.fetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      text: () => Promise.resolve('file not found'),
    })

    await expect(backend.read('/nonexistent.txt')).rejects.toThrow('file not found')
  })

  it('throws with HTTP status when text() fails', async () => {
    testGlobal.fetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      text: () => Promise.reject(new Error('network error')),
    })

    await expect(backend.stat('/some/path')).rejects.toThrow('HTTP 500')
  })

  it('attaches response status to thrown error so isNotFoundError can detect 404', async () => {
    // P5 codex R1 P1: missing-file popup pipeline relied on `status` on the
    // thrown error. Without this, daemon 404 stat errors were classified as
    // "auth/network" and re-thrown instead of triggering the popup flow.
    testGlobal.fetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      text: () => Promise.resolve('not found'),
    })
    await expect(backend.stat('/nope')).rejects.toMatchObject({ status: 404 })
  })
})

describe('createDaemonBackendForHost', () => {
  const testGlobal = globalThis as typeof globalThis & { fetch: ReturnType<typeof vi.fn> }

  beforeEach(() => {
    useHostStore.setState({
      hosts: {
        hostA: { id: 'hostA', name: 'A', ip: '10.0.0.1', port: 7860, order: 0 },
      },
      hostOrder: ['hostA'],
      activeHostId: 'hostA',
    })
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    useHostStore.getState().reset()
  })

  it('addresses its own host', async () => {
    testGlobal.fetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ size: 0 }) })

    await createDaemonBackendForHost('hostA').stat('/p/a.md')

    expect(testGlobal.fetch.mock.calls[0][0]).toBe('http://10.0.0.1:7860/api/fs/stat')
  })

  it('carries read options, the signal and showHidden through to the request', async () => {
    testGlobal.fetch.mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({ path: '/p', entries: [] }) })
    const signal = new AbortController().signal
    const backend = createDaemonBackendForHost('hostA')

    await backend.read('/p/a.zip', signal, { head: true })
    await backend.list('/p', { showHidden: true })

    const [, readInit] = testGlobal.fetch.mock.calls[0]
    expect(JSON.parse(readInit.body)).toEqual({ path: '/p/a.zip', head: true })
    expect(readInit.signal).toBe(signal)
    expect(JSON.parse(testGlobal.fetch.mock.calls[1][1].body)).toEqual({ path: '/p', showHidden: true })
  })

  it('downloads through the response blob, never through a buffer in this process', async () => {
    const blob = new Blob(['x'])
    const arrayBuffer = vi.fn()
    testGlobal.fetch.mockResolvedValue({ ok: true, arrayBuffer, blob: async () => blob })
    await expect(createDaemonBackendForHost('hostA').readBlob!('/p/a.zip')).resolves.toBe(blob)
    expect(JSON.parse(testGlobal.fetch.mock.calls[0][1].body)).toEqual({ path: '/p/a.zip', full: true })
    expect(arrayBuffer).not.toHaveBeenCalled()
  })

  it('sends a plain read body when no options are given', async () => {
    testGlobal.fetch.mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) })
    await createDaemonBackendForHost('hostA').read('/p/a.md')
    expect(JSON.parse(testGlobal.fetch.mock.calls[0][1].body)).toEqual({ path: '/p/a.md' })
  })

  it('rejects instead of falling back to the active host once its host is gone', async () => {
    // `getDaemonBase` answers an unknown host with the ACTIVE host's base, so a
    // backend bound to a removed host used to read — and write — the same path
    // on a different machine, letting hostA vouch for hostB's paths.
    const backend = createDaemonBackendForHost('hostB')

    expect(backend.available()).toBe(false)
    await expect(backend.stat('/p/a.md')).rejects.toThrow(/hostB/)
    await expect(backend.read('/p/a.md')).rejects.toThrow(/hostB/)
    await expect(backend.write('/p/a.md', new Uint8Array())).rejects.toThrow(/hostB/)
    await expect(backend.list('/p')).rejects.toThrow(/hostB/)
    await expect(backend.mkdir('/p/dir')).rejects.toThrow(/hostB/)
    await expect(backend.delete('/p/a.md')).rejects.toThrow(/hostB/)
    await expect(backend.rename('/p/a.md', '/p/b.md')).rejects.toThrow(/hostB/)
    expect(testGlobal.fetch).not.toHaveBeenCalled()
  })

  it('rejects (never throws synchronously) so existing async call sites still catch it', () => {
    const result = createDaemonBackendForHost('hostB').stat('/p/a.md')
    expect(result).toBeInstanceOf(Promise)
    return expect(result).rejects.toThrow()
  })

  it('is not classified as "file not found" — a gone host must surface as itself', async () => {
    const error = await createDaemonBackendForHost('hostB').stat('/p/a.md').catch((e: unknown) => e)
    expect((error as { code?: string; status?: number }).code).toBeUndefined()
    expect((error as { code?: string; status?: number }).status).toBeUndefined()
  })
})

describe('DaemonBackend error bodies', () => {
  const testGlobal = globalThis as typeof globalThis & { fetch: ReturnType<typeof vi.fn> }
  const backend = new DaemonBackend('http://localhost:7860', () => ({}))
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()) })
  afterEach(() => { vi.unstubAllGlobals() })

  it('unwraps the JSON error body into message, status and fsCode', async () => {
    testGlobal.fetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      text: () => Promise.resolve('{"error":"open /x: permission denied","code":"permission_denied"}'),
    })
    const err = await backend.stat('/x').catch((e: unknown) => e)
    expect(err).toMatchObject({ message: 'open /x: permission denied', status: 403, fsCode: 'permission_denied' })
  })

  it('keeps the raw text when the body is not JSON or has no code', async () => {
    testGlobal.fetch.mockResolvedValueOnce({ ok: false, status: 502, text: () => Promise.resolve('bad gateway') })
    expect(await backend.stat('/x').catch((e: unknown) => e)).toMatchObject({ message: 'bad gateway', status: 502, fsCode: undefined })
    testGlobal.fetch.mockResolvedValueOnce({ ok: false, status: 404, text: () => Promise.resolve('{"error":"no such file"}') })
    expect(await backend.stat('/x').catch((e: unknown) => e)).toMatchObject({ message: 'no such file', status: 404, fsCode: undefined })
  })
})

describe('safe write capability', () => {
  const testGlobal = globalThis as typeof globalThis & { fetch: ReturnType<typeof vi.fn> }
  const backend = new DaemonBackend('http://localhost:7860', () => ({}))
  const headers = (h: Record<string, string>) => ({ get: (k: string) => h[k] ?? null })
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()) })
  afterEach(() => { vi.unstubAllGlobals() })

  const serveFile = (readHeaders: Record<string, string>, statStamp = 's1') =>
    testGlobal.fetch.mockImplementation(async (url: string) => url.endsWith('/stat')
      ? { ok: true, json: async () => ({ size: 9, mtime: 1234, stamp: statStamp }) }
      : { ok: true, headers: headers(readHeaders), arrayBuffer: async () => new TextEncoder().encode('abc').buffer })

  it('readWithMeta stats first, then reads, and takes stamp and hash from the read', async () => {
    serveFile({ 'X-Pdx-File-Sha256': 'aa', 'X-Pdx-File-Stamp': 's2' }, 's1')
    const { bytes, meta } = await backend.readWithMeta('/p/a.md')
    expect(testGlobal.fetch.mock.calls.map((c) => c[0])).toEqual(['http://localhost:7860/api/fs/stat', 'http://localhost:7860/api/fs/read'])
    expect(new TextDecoder().decode(bytes)).toBe('abc')
    expect(meta).toEqual({ size: 3, mtime: 1234, stamp: 's2', sha256: 'aa' })
  })

  it('readWithMeta gives only size and mtime for a daemon that sends no headers', async () => {
    serveFile({})
    expect((await backend.readWithMeta('/p/a.md')).meta).toEqual({ size: 3, mtime: 1234 })
  })

  it('readWithMeta passes the signal to both requests', async () => {
    serveFile({ 'X-Pdx-File-Sha256': 'aa', 'X-Pdx-File-Stamp': 's1' })
    const signal = new AbortController().signal
    await backend.readWithMeta('/p/a.md', signal)
    expect(testGlobal.fetch.mock.calls.map((c) => c[1].signal)).toEqual([signal, signal])
  })

  it('writeWithMeta returns the body of the response and sends expect and signal', async () => {
    const body = { size: 3, mtime: 5, stamp: 's3', sha256: 'bb' }
    testGlobal.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => body })
    const signal = new AbortController().signal
    const meta = await backend.writeWithMeta('/p/a.md', new TextEncoder().encode('abc'), { expect: { sha256: 'aa' }, signal })
    expect(meta).toEqual(body)
    const init = testGlobal.fetch.mock.calls[0][1]
    expect(JSON.parse(init.body)).toEqual({ path: '/p/a.md', content: btoa('abc'), expect: { sha256: 'aa' } })
    expect(init.signal).toBe(signal)
  })

  it('writeWithMeta gives null for 204 and for a body that is not a file meta', async () => {
    testGlobal.fetch.mockResolvedValueOnce({ ok: true, status: 204 })
    expect(await backend.writeWithMeta('/p/a.md', new Uint8Array())).toBeNull()
    testGlobal.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ size: 'x' }) })
    expect(await backend.writeWithMeta('/p/a.md', new Uint8Array())).toBeNull()
    testGlobal.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new SyntaxError('empty') } })
    expect(await backend.writeWithMeta('/p/a.md', new Uint8Array())).toBeNull()
  })

  it('writeWithMeta keeps the changed code of a 409', async () => {
    testGlobal.fetch.mockResolvedValueOnce({ ok: false, status: 409, text: async () => '{"error":"changed","code":"changed"}' })
    expect(await backend.writeWithMeta('/p/a.md', new Uint8Array(), { expect: { missing: true } }).catch((e: unknown) => e)).toMatchObject({ fsCode: 'changed' })
  })
})

describe('createDaemonBackendForHost safe write', () => {
  const testGlobal = globalThis as typeof globalThis & { fetch: ReturnType<typeof vi.fn> }
  beforeEach(() => {
    useHostStore.setState({
      hosts: { hostA: { id: 'hostA', name: 'A', ip: '10.0.0.1', port: 7860, order: 0 } },
      hostOrder: ['hostA'],
      activeHostId: 'hostA',
    })
    vi.stubGlobal('fetch', vi.fn())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    useHostStore.getState().reset()
  })

  it('forwards both methods with the signal, to its own host', async () => {
    testGlobal.fetch.mockResolvedValue({ ok: true, status: 204, json: async () => ({}), headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) })
    const backend = createDaemonBackendForHost('hostA') as FsBackend & SupportsSafeWrite
    expect(supportsSafeWrite(backend)).toBe(true)
    const signal = new AbortController().signal
    await backend.readWithMeta('/p/a.md', signal)
    await backend.writeWithMeta('/p/a.md', new Uint8Array(), { signal })
    await backend.rename('/p/a.md', '/p/b.md', signal)
    expect(testGlobal.fetch.mock.calls.map((c) => c[0])).toEqual([
      'http://10.0.0.1:7860/api/fs/stat', 'http://10.0.0.1:7860/api/fs/read', 'http://10.0.0.1:7860/api/fs/write', 'http://10.0.0.1:7860/api/fs/rename',
    ])
    expect(testGlobal.fetch.mock.calls.map((c) => c[1].signal)).toEqual([signal, signal, signal, signal])
  })

  it('fails once its host is gone', async () => {
    const backend = createDaemonBackendForHost('hostB') as FsBackend & SupportsSafeWrite
    await expect(backend.readWithMeta('/p/a.md')).rejects.toThrow('no longer configured')
    await expect(backend.writeWithMeta('/p/a.md', new Uint8Array())).rejects.toThrow('no longer configured')
    expect(testGlobal.fetch).not.toHaveBeenCalled()
  })
})

describe('watch capability', () => {
  const testGlobal = globalThis as typeof globalThis & { fetch: ReturnType<typeof vi.fn> }
  const backend = () => new DaemonBackend('http://localhost:7860', () => ({}))
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()) })
  afterEach(() => { vi.unstubAllGlobals(); useHostStore.getState().reset() })

  it('posts client and paths and returns the lease and files', async () => {
    const reply = { ttlSeconds: 60, files: [{ path: '/a', state: 'missing' }] }
    testGlobal.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => reply })
    expect(await backend().watch('c1', ['/a'])).toEqual(reply)
    const [url, options] = testGlobal.fetch.mock.calls[0]
    expect(url).toBe('http://localhost:7860/api/fs/watch')
    expect(JSON.parse(options.body)).toEqual({ client: 'c1', paths: ['/a'] })
  })

  it('answers null on 404 (an older daemon)', async () => {
    testGlobal.fetch.mockResolvedValueOnce({ ok: false, status: 404, text: async () => 'not found' })
    expect(await backend().watch('c1', ['/a'])).toBeNull()
  })

  it.each([400, 429])('rethrows %i with its status', async (status) => {
    testGlobal.fetch.mockResolvedValueOnce({ ok: false, status, text: async () => JSON.stringify({ error: 'no', code: 'watch_full' }) })
    expect(await backend().watch('c1', ['/a']).catch((e: unknown) => e)).toMatchObject({ status, fsCode: 'watch_full' })
  })

  it('rethrows a network error', async () => {
    testGlobal.fetch.mockRejectedValueOnce(new Error('offline'))
    await expect(backend().watch('c1', [])).rejects.toThrow('offline')
  })

  it('the host-bound backend has it, sends to its own host, and fails once the host is gone', async () => {
    useHostStore.setState({
      hosts: { hostA: { id: 'hostA', name: 'A', ip: '10.0.0.1', port: 7860, order: 0 } },
      hostOrder: ['hostA'],
      activeHostId: 'hostA',
    })
    testGlobal.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ttlSeconds: 60, files: [] }) })
    const a = createDaemonBackendForHost('hostA')
    expect(supportsWatch(a)).toBe(true)
    await a.watch('c1', [])
    expect(testGlobal.fetch.mock.calls[0][0]).toBe('http://10.0.0.1:7860/api/fs/watch')
    await expect(createDaemonBackendForHost('hostB').watch('c1', [])).rejects.toThrow('no longer configured')
  })
})
