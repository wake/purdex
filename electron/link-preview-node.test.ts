import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { createNodeDeps, PREVIEW_USER_AGENT, type NodeModules } from './link-preview-node'

type Result = string[] | { code: string }

function setup(r4: Result = ['1.1.1.1'], r6: Result = ['2606::1']) {
  const made: { opts: unknown; cancel: ReturnType<typeof vi.fn> }[] = []
  const settle = (r: Result) => 'code' in (r as object) && !Array.isArray(r)
    ? Promise.reject(Object.assign(new Error('x'), r)) : Promise.resolve(r)
  class FakeResolver {
    cancel = vi.fn()
    constructor(opts: unknown) { made.push({ opts, cancel: this.cancel }) }
    resolve4() { return settle(r4) }
    resolve6() { return settle(r6) }
  }
  const req = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() })
  const httpRequest = vi.fn((..._a: unknown[]) => req)
  const httpsRequest = vi.fn((..._a: unknown[]) => req)
  const mods = {
    Resolver: FakeResolver, http: { request: httpRequest }, https: { request: httpsRequest },
  } as unknown as NodeModules
  return { deps: createNodeDeps(mods), made, req, httpRequest, httpsRequest }
}

const pinned = { address: '9.9.9.9', family: 4 as const }
const optsOf = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls[0][1] as Record<string, any>

describe('resolve', () => {
  it('merges v4 then v6 with a fresh resolver each call', async () => {
    const { deps, made } = setup()
    const sig = new AbortController().signal
    expect(await deps.resolve('a.com', sig)).toEqual([
      { address: '1.1.1.1', family: 4 }, { address: '2606::1', family: 6 }])
    await deps.resolve('a.com', sig)
    expect(made).toHaveLength(2)
    expect(made[0].opts).toEqual({ timeout: 2000, tries: 1 })
  })
  it('tolerates one side failing', async () => {
    const { deps } = setup({ code: 'ENODATA' }, ['2606::1'])
    expect(await deps.resolve('a.com', new AbortController().signal)).toEqual([{ address: '2606::1', family: 6 }])
  })
  it('returns [] when both fail', async () => {
    const { deps } = setup({ code: 'ENODATA' }, { code: 'ENOTFOUND' })
    expect(await deps.resolve('a.com', new AbortController().signal)).toEqual([])
  })
  it('cancels on abort, also when already aborted', async () => {
    const a = setup()
    const ac = new AbortController()
    const p = a.deps.resolve('a.com', ac.signal)
    ac.abort()
    await p
    expect(a.made[0].cancel).toHaveBeenCalled()
    const b = setup()
    await b.deps.resolve('a.com', AbortSignal.abort())
    expect(b.made[0].cancel).toHaveBeenCalled()
  })
})

describe('request', () => {
  it('routes by protocol with safe options', async () => {
    const a = setup()
    const sig = new AbortController().signal
    void a.deps.request(new URL('https://example.com/x'), pinned, sig, 'text/html')
    expect(a.httpsRequest).toHaveBeenCalledTimes(1)
    expect(a.httpRequest).not.toHaveBeenCalled()
    const o = optsOf(a.httpsRequest)
    expect(o).toMatchObject({ method: 'GET', agent: false, signal: sig, servername: 'example.com' })
    for (const k of ['rejectUnauthorized', 'ca', 'cert', 'key', 'checkServerIdentity'])
      expect(Object.keys(o)).not.toContain(k)
    expect(Object.keys(o.headers).sort()).toEqual(['accept', 'accept-encoding', 'user-agent'])
    expect(o.headers['user-agent']).toBe(PREVIEW_USER_AGENT)
    expect(a.req.end).toHaveBeenCalled()
    const b = setup()
    void b.deps.request(new URL('http://example.com/'), pinned, sig, 'text/html')
    expect(b.httpRequest).toHaveBeenCalledTimes(1)
    expect(b.httpsRequest).not.toHaveBeenCalled()
  })
  it('omits servername for IP literals', () => {
    for (const u of ['https://1.2.3.4/', 'https://[2606::1]/']) {
      const a = setup()
      void a.deps.request(new URL(u), pinned, new AbortController().signal, 'text/html')
      expect(Object.keys(optsOf(a.httpsRequest))).not.toContain('servername')
    }
  })
  it('lookup always answers the pinned address without DNS', () => {
    const a = setup()
    void a.deps.request(new URL('https://example.com/'), pinned, new AbortController().signal, 'text/html')
    const lookup = optsOf(a.httpsRequest).lookup
    const cb = vi.fn()
    lookup('example.com', { all: true }, cb)
    expect(cb).toHaveBeenLastCalledWith(null, [{ address: '9.9.9.9', family: 4 }])
    lookup('example.com', {}, cb)
    expect(cb).toHaveBeenLastCalledWith(null, '9.9.9.9', 4)
    lookup('example.com', cb)
    expect(cb).toHaveBeenLastCalledWith(null, '9.9.9.9', 4)
    expect(a.made).toHaveLength(0)
  })
  it('resolves with response, joins array headers, destroys both', async () => {
    const a = setup()
    const p = a.deps.request(new URL('https://example.com/'), pinned, new AbortController().signal, 'text/html')
    const res = Object.assign(Readable.from([Buffer.from('hi')]), {
      statusCode: 200, headers: { 'content-type': 'text/html', 'set-x': ['a', 'b'] },
    })
    const spy = vi.spyOn(res, 'destroy')
    a.req.emit('response', res)
    const r = await p
    expect(r.status).toBe(200)
    expect(r.headers).toEqual({ 'content-type': 'text/html', 'set-x': 'a, b' })
    r.destroy()
    expect(spy).toHaveBeenCalled()
    expect(a.req.destroy).toHaveBeenCalled()
  })
  it('rejects on request error', async () => {
    const a = setup()
    const p = a.deps.request(new URL('https://example.com/'), pinned, new AbortController().signal, 'text/html')
    a.req.emit('error', new Error('boom'))
    await expect(p).rejects.toThrow('boom')
  })
})

describe('request headers are the same for every kind', () => {
  it('differ only in accept', () => {
    const sent: Record<string, string>[] = []
    for (const accept of ['text/html', 'image/png,image/jpeg,image/gif,image/webp']) {
      const a = setup()
      void a.deps.request(new URL('https://a.test/'), pinned, new AbortController().signal, accept)
      sent.push(optsOf(a.httpsRequest).headers)
    }
    const { accept: a0, ...rest0 } = sent[0]
    const { accept: a1, ...rest1 } = sent[1]
    expect(a0).toBe('text/html')
    expect(a1).toBe('image/png,image/jpeg,image/gif,image/webp')
    expect(rest1).toEqual(rest0)
    expect(rest1).toEqual({ 'user-agent': PREVIEW_USER_AGENT, 'accept-encoding': 'identity' })
  })
})
