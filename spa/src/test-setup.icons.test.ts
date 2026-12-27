// spa/src/test-setup.icons.test.ts — test-setup.ts turns the icon set prefetch into a no-op for every test (#4038), so a
// component that draws a workspace icon never asks the network for /icons/<weight>.json. icon-path-cache.test.ts unmocks it
// and still runs the real code.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { prefetchWeight, isWeightLoaded } from './features/workspace/lib/icon-path-cache'

afterEach(() => { vi.restoreAllMocks() })

describe('test-setup: the icon set prefetch', () => {
  it('asks the network for nothing and leaves the weight unloaded', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch')
    await prefetchWeight('regular')
    expect(fetch).not.toHaveBeenCalled()
    expect(isWeightLoaded('regular')).toBe(false)
  })
})
