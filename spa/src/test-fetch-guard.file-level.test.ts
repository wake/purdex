// spa/src/test-fetch-guard.file-level.test.ts — a file that mocks fetch while it loads keeps that mock for all its tests:
// the setup restores what fetch was when the file's first test started, not the bare guard (#4038). Own file, because the
// mock below is file-wide.
import { describe, it, expect, vi } from 'vitest'
import { guardFetch } from './test-fetch-guard'

const fileFetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in this file'))

describe('test-setup: the fetch guard and a file-wide fetch mock', () => {
  it('the file mock answers the first test', async () => {
    await expect(fetch('/api/a')).rejects.toThrow('no network in this file')
    expect(fileFetch).toHaveBeenCalledTimes(1)
  })

  it('a test may still assign its own fetch…', async () => {
    globalThis.fetch = vi.fn(async () => new Response('own')) as typeof fetch
    expect(await (await fetch('/api/b')).text()).toBe('own')
  })

  it('…and the next test has the file mock back, not the guard', () => {
    expect(globalThis.fetch).toBe(fileFetch)
    expect(globalThis.fetch).not.toBe(guardFetch)
  })
})
