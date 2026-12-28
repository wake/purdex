// spa/src/test-fetch-guard.test.ts — the guard test-setup.ts installs (#4038): no test reaches the network. An unmocked fetch
// is recorded and failed the way an unreachable daemon fails it, and the setup's afterEach turns the record into a red test.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { checkNoRealFetch, guardFetch } from './test-fetch-guard'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('test-setup: the fetch guard', () => {
  it('is what fetch is in every test', () => {
    expect(globalThis.fetch).toBe(guardFetch)
  })

  it('fails the request as an unreachable host would, and the check names it', async () => {
    await expect(fetch('/api/x', { method: 'POST' })).rejects.toThrow(TypeError)
    await expect(fetch(new URL('http://daemon.test/api/y'))).rejects.toThrow(TypeError)
    // Checked here instead of in the setup's afterEach, so this test stays green; the check starts over after it throws.
    expect(() => checkNoRealFetch()).toThrow(/POST \/api\/x \| GET http:\/\/daemon\.test\/api\/y/)
    expect(() => checkNoRealFetch()).not.toThrow()
  })

  // `.fails` passes only when the test fails: the body swallows the rejection, so the only thing that can fail it is the
  // setup's afterEach finding the request.
  it.fails('a test that sent a real request is failed by the setup', async () => {
    await fetch('/api/z').catch(() => {})
  })

  it('leaves a test that spies on fetch alone, and is back once the spy is restored', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('spied'))
    expect(await (await fetch('/api/a')).text()).toBe('spied')
    expect(() => checkNoRealFetch()).not.toThrow()
    vi.restoreAllMocks()
    expect(globalThis.fetch).toBe(guardFetch)
  })

  // A plain `globalThis.fetch = vi.fn()` is undone by neither restoreAllMocks nor unstubAllGlobals: the setup puts the guard
  // back before every test, so it cannot leak into the next one. These two run in order.
  it('leaves a test that assigns fetch directly alone…', async () => {
    globalThis.fetch = vi.fn(async () => new Response('assigned')) as typeof fetch
    expect(await (await fetch('/api/c')).text()).toBe('assigned')
  })

  it('…and the next test has the guard again', () => {
    expect(globalThis.fetch).toBe(guardFetch)
  })

  describe('a file that assigns fetch in its own beforeEach', () => {
    beforeEach(() => { globalThis.fetch = vi.fn(async () => new Response('own')) as typeof fetch })

    it('keeps its own fetch: the setup reinstalls the guard before it', async () => {
      expect(await (await fetch('/api/d')).text()).toBe('own')
    })
  })

  it('leaves a test that stubs fetch alone, and is back once it unstubs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('stubbed')))
    expect(await (await fetch('/api/b')).text()).toBe('stubbed')
    expect(() => checkNoRealFetch()).not.toThrow()
    vi.unstubAllGlobals()
    expect(globalThis.fetch).toBe(guardFetch)
  })
})
