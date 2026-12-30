import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { attachPageWindows } from './browser-popups'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('allowClick', () => {
  it('refuses the 31st click within 10 seconds, then lets clicks through again', () => {
    const page = attachPageWindows()
    for (let i = 0; i < 30; i++) expect(page.allowClick()).toBe(true)
    expect(page.allowClick()).toBe(false)
    vi.advanceTimersByTime(9_999)
    expect(page.allowClick()).toBe(false)
    vi.advanceTimersByTime(1)
    expect(page.allowClick()).toBe(true)
  })

  it('counts each pane on its own', () => {
    const a = attachPageWindows()
    for (let i = 0; i < 31; i++) a.allowClick()
    expect(attachPageWindows().allowClick()).toBe(true)
  })
})
