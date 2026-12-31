import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('./open-browser-tab', () => ({ openBrowserTab: vi.fn() }))

import { openBrowserTab } from './open-browser-tab'
import { openLinkByClick, appLinkDeps } from './link-open'

const plain = { shiftKey: false, metaKey: false }

describe('openLinkByClick from a host', () => {
  const deps = { openBrowserTab: vi.fn(), openExternal: vi.fn() }
  const plain = { shiftKey: false, metaKey: false }
  const preload = (api: object | undefined) => { (window as unknown as Record<string, unknown>).electronAPI = api }
  beforeEach(() => { deps.openBrowserTab.mockClear(); deps.openExternal.mockClear(); preload({ openHostBrowserView: vi.fn() }) })
  afterEach(() => preload(undefined))

  it.each([
    ['http://localhost:3000/x', 'h1', 'http://localhost:3000/x', 'h1'],
    ['https://127.0.0.1:3000/', 'h1', 'https://127.0.0.1:3000/', 'h1'],
    ['http://0.0.0.0:3000/x', 'h1', 'http://localhost:3000/x', 'h1'],
    ['http://0.0.0.0:3000/x', undefined, 'http://0.0.0.0:3000/x', undefined],
    ['https://github.com/o/r', 'h1', 'https://github.com/o/r', undefined],
    // a malformed id stays on the pane: it says "host not found" rather than showing this Mac's localhost
    ['http://localhost:3000/', 'bad id', 'http://localhost:3000/', 'bad id'],
  ])('%s from %s', (url, from, target, hostId) => {
    openLinkByClick(url, plain, deps, from)
    expect(deps.openBrowserTab.mock.calls[0]).toEqual(hostId ? [target, hostId] : [target])
  })

  it('an older preload gets no host and the url as written', () => {
    preload({ openBrowserView: vi.fn() })
    openLinkByClick('http://0.0.0.0:3000/x', plain, deps, 'h1')
    expect(deps.openBrowserTab.mock.calls[0]).toEqual(['http://0.0.0.0:3000/x'])
  })

  it.each([{ shiftKey: true, metaKey: false }, { shiftKey: false, metaKey: true }])('Shift / Cmd open the url as written (%o)', (e) => {
    openLinkByClick('http://0.0.0.0:3000/x', e, deps, 'h1')
    expect(deps.openExternal).toHaveBeenCalledWith('http://0.0.0.0:3000/x')
    expect(deps.openBrowserTab).not.toHaveBeenCalled()
  })
})

describe('openLinkByClick', () => {
  const deps = { openBrowserTab: vi.fn(), openExternal: vi.fn() }
  beforeEach(() => { deps.openBrowserTab.mockClear(); deps.openExternal.mockClear() })

  it.each(['https://example.com/a', 'http://example.com', 'HTTP://example.com', 'Https://example.com'])('plain click on %s opens a browser tab', (u) => {
    expect(openLinkByClick(u, plain, deps)).toBe(true)
    expect(deps.openBrowserTab).toHaveBeenCalledWith(u)
    expect(deps.openExternal).not.toHaveBeenCalled()
  })

  it('shift opens the system browser', () => {
    expect(openLinkByClick('https://example.com', { shiftKey: true, metaKey: false }, deps)).toBe(true)
    expect(deps.openExternal).toHaveBeenCalledWith('https://example.com')
    expect(deps.openBrowserTab).not.toHaveBeenCalled()
  })

  it('cmd opens the system browser', () => {
    expect(openLinkByClick('https://example.com', { shiftKey: false, metaKey: true }, deps)).toBe(true)
    expect(deps.openExternal).toHaveBeenCalledWith('https://example.com')
    expect(deps.openBrowserTab).not.toHaveBeenCalled()
  })

  it.each(['mailto:a@b.c', 'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'docs/a.md', '//example.com', ' https://example.com', ''])('%j opens nothing', (u) => {
    expect(openLinkByClick(u, plain, deps)).toBe(false)
    expect(openLinkByClick(u, { shiftKey: true, metaKey: true }, deps)).toBe(false)
    expect(deps.openBrowserTab).not.toHaveBeenCalled()
    expect(deps.openExternal).not.toHaveBeenCalled()
  })
})

describe('appLinkDeps', () => {
  afterEach(() => { delete (window as { electronAPI?: unknown }).electronAPI })

  it('wires openBrowserTab and openExternalUrl to the right sides', () => {
    const openExternalUrl = vi.fn()
    ;(window as { electronAPI?: unknown }).electronAPI = { openExternalUrl }
    appLinkDeps.openBrowserTab('https://a.test')
    appLinkDeps.openExternal('https://b.test')
    expect(openBrowserTab).toHaveBeenCalledWith('https://a.test')
    expect(openExternalUrl).toHaveBeenCalledWith('https://b.test')
    expect(openExternalUrl).not.toHaveBeenCalledWith('https://a.test')
  })

  it('openExternal without electronAPI does not throw', () => {
    expect(() => appLinkDeps.openExternal('https://b.test')).not.toThrow()
  })
})
