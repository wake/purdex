import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createRegistry } from './registry'
import type { LinkMatcher, LinkOpener, LinkToken } from './types'

describe('terminal-link registry', () => {
  let registry: ReturnType<typeof createRegistry>
  beforeEach(() => { registry = createRegistry() })

  it('registers and lists matchers', () => {
    const m: LinkMatcher = { id: 'm1', type: 'url', provide: () => [] }
    const dispose = registry.registerMatcher(m)
    expect(registry.getMatchers()).toEqual([m])
    dispose()
    expect(registry.getMatchers()).toEqual([])
  })

  it('dispatches to first opener whose canOpen returns true', () => {
    const calls: string[] = []
    const o1: LinkOpener = {
      id: 'o1', priority: 0,
      canOpen: (t) => t.type === 'url',
      open: () => { calls.push('o1') },
    }
    const o2: LinkOpener = {
      id: 'o2', priority: 10,
      canOpen: (t) => t.type === 'url',
      open: () => { calls.push('o2') },
    }
    registry.registerOpener(o1)
    registry.registerOpener(o2)
    const token: LinkToken = { type: 'url', text: 'https://x', range: { startCol: 0, endCol: 9 } }
    registry.dispatch(token, {}, new MouseEvent('click'))
    expect(calls).toEqual(['o2'])
  })

  it('dispatch returns false when no opener matches', () => {
    const token: LinkToken = { type: 'unknown', text: 'x', range: { startCol: 0, endCol: 1 } }
    expect(registry.dispatch(token, {}, new MouseEvent('click'))).toBe(false)
  })

  it('clear() empties matchers and openers', () => {
    registry.registerMatcher({ id: 'm', type: 't', provide: () => [] })
    registry.registerOpener({ id: 'o', canOpen: () => true, open: () => {} })
    registry.clear()
    expect(registry.getMatchers()).toEqual([])
    const token: LinkToken = { type: 't', text: 'x', range: { startCol: 0, endCol: 1 } }
    expect(registry.dispatch(token, {}, new MouseEvent('click'))).toBe(false)
  })
})

describe('terminal-link registry hover', () => {
  it('forwards only url tokens, and only when the setting is on', async () => {
    const { useUISettingsStore } = await import('../../stores/useUISettingsStore')
    const hover = await import('./link-hover')
    const r = createRegistry()
    const anchor = { left: 0, top: 0, bottom: 1 }
    const tok = (type: string): LinkToken => ({ type, text: 'https://e.com', range: { startCol: 0, endCol: 1 } })
    vi.useFakeTimers(); hover.resetLinkHover()
    useUISettingsStore.setState({ linkHoverPreview: true })
    r.hover('o', tok('file-path'), anchor)
    vi.advanceTimersByTime(600)
    expect(hover.getLinkHover()).toBeNull()
    useUISettingsStore.setState({ linkHoverPreview: false })
    r.hover('o', tok('url'), anchor)
    vi.advanceTimersByTime(600)
    expect(hover.getLinkHover()).toBeNull()
    useUISettingsStore.setState({ linkHoverPreview: true })
    r.hover('o', tok('url'), anchor)
    vi.advanceTimersByTime(600)
    expect(hover.getLinkHover()?.url).toBe('https://e.com')
    r.leave('o')
    vi.advanceTimersByTime(120)
    expect(hover.getLinkHover()).toBeNull()
    hover.resetLinkHover(); vi.useRealTimers()
  })
})
