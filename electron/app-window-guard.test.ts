import { describe, it, expect, vi, beforeEach } from 'vitest'

const openExternal = vi.fn()
vi.mock('./browser-view-ipc', () => ({ openAllowedExternalUrl: (u: string) => openExternal(u) }))
// The real isAllowedUrl (the scheme check under test); only electron itself is stubbed so browser-view-manager can load.
vi.mock('electron', () => ({ WebContentsView: class {}, BrowserWindow: class {}, app: {} }))

import { guardAppWindow, isOwnAppNavigation } from './app-window-guard'

const PKG = 'app://./index.html'
const DEV = 'http://100.64.0.2:5174'

describe('isOwnAppNavigation', () => {
  it.each([PKG, `${PKG}#/x`, `${PKG}?a=1`])('packaged: %s is own', (u) => {
    expect(isOwnAppNavigation(u, PKG)).toBe(true)
  })
  it.each(['app://./other.html', 'app://evil/index.html', 'file:///index.html', 'https://example.com/'])(
    'packaged: %s is not own', (u) => { expect(isOwnAppNavigation(u, PKG)).toBe(false) })
  it.each([`${DEV}/`, `${DEV}/?t=1`, `${DEV}/#/x`, `${DEV}/some/route`])('dev: %s is own', (u) => {
    expect(isOwnAppNavigation(u, DEV)).toBe(true)
  })
  it.each(['http://100.64.0.2:5175/', 'https://100.64.0.2:5174/', 'http://evil.com/'])('dev: %s is not own', (u) => {
    expect(isOwnAppNavigation(u, DEV)).toBe(false)
  })
  it('parse failure is false', () => {
    expect(isOwnAppNavigation('not a url', PKG)).toBe(false)
    expect(isOwnAppNavigation(PKG, 'nope')).toBe(false)
  })
})

function setup(appUrl = PKG) {
  let open: (d: { url: string }) => { action: string }
  let nav: (e: { preventDefault: () => void }, url: string) => void
  guardAppWindow({
    setWindowOpenHandler: (h: never) => { open = h },
    on: (ev: string, h: never) => { if (ev === 'will-navigate') nav = h },
  } as never, () => appUrl)
  return { open: open!, nav: nav! }
}

describe('guardAppWindow', () => {
  beforeEach(() => openExternal.mockClear())

  it.each(['http://example.com/a', 'https://example.com/a'])('denies %s and opens it externally', (u) => {
    expect(setup().open({ url: u })).toEqual({ action: 'deny' })
    expect(openExternal).toHaveBeenCalledWith(u)
  })
  it.each(['HTTPS://Example.com/a', '  https://example.com/a  ', 'https://user@example.com/', 'https:\\\\example.com\\a'])(
    'normalizes %j', (u) => {
      expect(setup().open({ url: u })).toEqual({ action: 'deny' })
      expect(openExternal).toHaveBeenCalledTimes(1)
      expect(openExternal.mock.calls[0][0]).toMatch(/^https?:\/\//)
      expect(openExternal.mock.calls[0][0]).toBe(new URL(u).href)
    })
  it.each(['file:///etc/passwd', 'javascript:alert(1)', 'javascript:https://x', 'data:text/html,hi', 'blob:https://x/1', PKG, 'zzz'])(
    'denies %s without opening', (u) => {
      expect(() => setup().open({ url: u })).not.toThrow()
      expect(setup().open({ url: u })).toEqual({ action: 'deny' })
      expect(openExternal).not.toHaveBeenCalled()
    })
  it('will-navigate: own passes, others prevented, never external', () => {
    const { nav } = setup(DEV)
    const ok = { preventDefault: vi.fn() }
    nav(ok, `${DEV}/x`)
    expect(ok.preventDefault).not.toHaveBeenCalled()
    const bad = { preventDefault: vi.fn() }
    nav(bad, 'https://evil.com/')
    expect(bad.preventDefault).toHaveBeenCalled()
    expect(openExternal).not.toHaveBeenCalled()
  })
})
