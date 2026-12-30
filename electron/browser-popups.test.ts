import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

type Fn = (...args: unknown[]) => void

const h = vi.hoisted(() => ({ windows: [] as unknown[] }))

function fakeContents() {
  const listeners = new Map<string, Fn>()
  return {
    listeners,
    setWindowOpenHandler: vi.fn(),
    loadURL: vi.fn(() => Promise.resolve()),
    on: (event: string, fn: Fn) => { listeners.set(event, fn) },
    once: (event: string, fn: Fn) => { listeners.set(event, fn) },
  }
}

vi.mock('electron', () => ({
  BrowserWindow: class {
    webContents = fakeContents()
    listeners = new Map<string, Fn>()
    setTitle = vi.fn()
    destroyed = false
    isDestroyed = () => this.destroyed
    on = (event: string, fn: Fn) => { this.listeners.set(event, fn) }
    close = vi.fn(() => this.listeners.get('closed')?.())
    destroy = vi.fn(() => { this.destroyed = true; this.listeners.get('closed')?.() })
    constructor(public options: unknown) { h.windows.push(this) }
  },
  WebContentsView: class {},
  app: {},
  session: {},
}))

import { attachPageWindows, openedUrls } from './browser-popups'

interface FakeWindow {
  options: Record<string, unknown>
  webContents: ReturnType<typeof fakeContents>
  listeners: Map<string, Fn>
  setTitle: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn<() => void>>
  destroy: ReturnType<typeof vi.fn>
}

const URL_ = 'https://a.example/x'
const GUEST = { guest: true }
const PREFS = { sandbox: true }

beforeEach(() => { vi.useFakeTimers(); h.windows.length = 0 })
afterEach(() => { vi.useRealTimers() })

function opened(partition = 'persist:browser') {
  const wc = fakeContents()
  const openTab = vi.fn()
  const page = attachPageWindows(wc as never, openTab, partition)
  const handler = wc.setWindowOpenHandler.mock.calls[0][0]
  const open = (disposition: string, url = URL_, features = '') => handler({ url, disposition, features })
  /** Opens a popup the way Electron does: its own options (800x600 defaults, the page's keys) go to createWindow. */
  const popup = (features = '', url = URL_, guest: unknown = GUEST) => {
    const response = open('new-window', url, features)
    if (response.action !== 'allow') return undefined
    response.createWindow({ width: 800, height: 600, alwaysOnTop: true, frame: false, webPreferences: PREFS, webContents: guest })
    return h.windows.at(-1) as FakeWindow
  }
  return { wc, page, openTab, open, popup }
}

const DENY = { action: 'deny' }

describe('window.open', () => {
  it.each(['foreground-tab', 'background-tab'])('%s opens an app tab and no window', (disposition) => {
    const { open, openTab } = opened()
    expect(open(disposition)).toEqual(DENY)
    expect(openTab.mock.calls).toEqual([[URL_]])
    expect(h.windows).toHaveLength(0)
  })

  it('new-window is allowed and opens no tab', () => {
    const { popup, openTab } = opened()
    expect(popup()).toBeDefined()
    expect(openTab).not.toHaveBeenCalled()
  })

  it('a popup without a guest webContents gets the opener\'s partition', () => {
    const { popup } = opened('persist:browser-host-x')
    expect(popup('', URL_, null)!.options.webPreferences).toMatchObject({ partition: 'persist:browser-host-x' })
  })

  it.each(['default', 'save-to-disk', 'other'])('%s is denied', (disposition) => {
    const { open, openTab } = opened()
    expect(open(disposition)).toEqual(DENY)
    expect(openTab).not.toHaveBeenCalled()
  })

  it.each(['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x'])('denies %s everywhere', (url) => {
    const { open, openTab } = opened()
    for (const d of ['foreground-tab', 'background-tab', 'new-window']) expect(open(d, url)).toEqual(DENY)
    expect(openTab).not.toHaveBeenCalled()
  })

  it('allows about:blank only as a popup', () => {
    const { open, popup, openTab } = opened()
    expect(open('foreground-tab', 'about:blank')).toEqual(DENY)
    expect(openTab).not.toHaveBeenCalled()
    expect(popup('', 'about:blank')).toBeDefined()
  })

  it('opens at most 5 tabs in 10 seconds', () => {
    const { open, openTab } = opened()
    for (let i = 0; i < 6; i++) open('foreground-tab')
    expect(openTab).toHaveBeenCalledTimes(5)
    vi.advanceTimersByTime(10_000)
    open('background-tab')
    expect(openTab).toHaveBeenCalledTimes(6)
  })

  it('counts clicks and window.open separately', () => {
    const a = opened()
    for (let i = 0; i < 6; i++) expect(a.page.allowClick()).toBe(true)
    for (let i = 0; i < 5; i++) a.open('foreground-tab')
    expect(a.openTab).toHaveBeenCalledTimes(5)
    for (let i = 6; i < 30; i++) expect(a.page.allowClick()).toBe(true)

    const b = opened()
    for (let i = 0; i < 6; i++) b.open('foreground-tab')
    for (let i = 0; i < 30; i++) expect(b.page.allowClick()).toBe(true)
  })
})

describe('popups', () => {
  it('takes only the size from the page', () => {
    const { popup } = opened()
    const win = popup('width=640,height=480,alwaysOnTop=yes,frame=no')!
    expect(win.options).toEqual({ width: 640, height: 480, title: 'about:blank', webPreferences: PREFS, webContents: GUEST })
    expect(win.webContents.loadURL).not.toHaveBeenCalled()
  })

  it.each([
    ['', 500, 600],
    ['width=1,height=1', 320, 240],
    ['width=9999,height=9999', 1200, 900],
    ['width=abc, height = 700', 500, 700],
  ])('sizes "%s" as %ix%i', (features, width, height) => {
    expect(opened().popup(features)!.options).toMatchObject({ width, height })
  })

  // Electron would put the page's string where the guest webContents goes.
  it('denies features that name webContents', () => {
    expect(opened().open('new-window', URL_, 'width=500,webContents=1')).toEqual(DENY)
  })

  it('loads the page itself, in the browser session, when Electron hands over no webContents', () => {
    const win = opened().popup('', URL_, null)!
    expect(win.options).toEqual({
      width: 500, height: 600, title: 'about:blank',
      webPreferences: { partition: 'persist:browser', sandbox: true, contextIsolation: true },
    })
    expect(win.webContents.loadURL.mock.calls).toEqual([[URL_]])
  })

  it('allows 3 at once, and another after one closes', () => {
    const { popup, page } = opened()
    expect(page.hasPopup()).toBe(false)
    const first = popup()!
    popup()
    popup()
    expect(page.hasPopup()).toBe(true)
    expect(popup()).toBeUndefined()
    first.close()
    expect(popup()).toBeDefined()
  })

  it('closes its popups when the opening page is destroyed', () => {
    const { wc, popup, page } = opened()
    const win = popup()!
    wc.listeners.get('destroyed')!()
    expect(win.destroy).toHaveBeenCalled()
    expect(page.hasPopup()).toBe(false)
  })

  it('closes even when the page asks to stay', () => {
    const event = { preventDefault: vi.fn() }
    opened().popup()!.webContents.listeners.get('will-prevent-unload')?.(event)
    expect(event.preventDefault).toHaveBeenCalled()
  })

  it('cannot be moved or resized by its page', () => {
    const event = { preventDefault: vi.fn() }
    opened().popup()!.webContents.listeners.get('content-bounds-updated')?.(event)
    expect(event.preventDefault).toHaveBeenCalled()
  })

  it('cannot open windows of its own', () => {
    const win = opened().popup()!
    expect(win.webContents.setWindowOpenHandler.mock.calls[0][0]({ url: URL_ })).toEqual(DENY)
  })

  it.each([[URL_, false], ['http://b.example/', false], ['file:///etc/passwd', true], ['app://./index.html', true], ['about:blank', true]])(
    'navigation and redirect to %s blocked: %s', (to, blocked) => {
      const { listeners } = opened().popup()!.webContents
      const nav = { preventDefault: vi.fn() }
      listeners.get('will-navigate')!(nav, to)
      const redirect = { url: to, isMainFrame: true, preventDefault: vi.fn() }
      listeners.get('will-redirect')!(redirect)
      const sub = { url: to, isMainFrame: false, preventDefault: vi.fn() }
      listeners.get('will-redirect')!(sub)
      expect([nav.preventDefault.mock.calls.length, redirect.preventDefault.mock.calls.length, sub.preventDefault.mock.calls.length])
        .toEqual(blocked ? [1, 1, 0] : [0, 0, 0])
    },
  )

  it('titles the window with the origin, never with what the page says', () => {
    const win = opened().popup()!
    win.webContents.listeners.get('did-navigate')!({}, 'https://b.example:8443/secret?t=1')
    win.webContents.listeners.get('did-navigate')!({}, 'about:blank')
    expect(win.setTitle.mock.calls).toEqual([['https://b.example:8443'], ['about:blank']])
    const event = { preventDefault: vi.fn() }
    win.listeners.get('page-title-updated')!(event)
    expect(event.preventDefault).toHaveBeenCalled()
  })

  it.each([
    ['Cmd-W', {}, true],
    ['Cmd-Shift-W', { shift: true }, false],
    ['W alone', { meta: false }, false],
    ['the key release', { type: 'keyUp' }, false],
  ])('%s closes: %s', (_name, extra, closes) => {
    const win = opened().popup()!
    const event = { preventDefault: vi.fn() }
    win.webContents.listeners.get('before-input-event')!(event, { type: 'keyDown', key: 'w', meta: true, control: false, alt: false, shift: false, ...extra })
    expect([win.close.mock.calls.length, event.preventDefault.mock.calls.length]).toEqual(closes ? [1, 1] : [0, 0])
  })
})

describe('popupOf', () => {
  it('finds its own live popups, and remembers the url each was opened for', () => {
    const { popup, page } = opened()
    const win = popup()!
    expect(page.popupOf(win.webContents as never)).toBe(win)
    expect(openedUrls.get(win as never)).toBe(URL_)
    expect(page.popupOf(fakeContents() as never)).toBeUndefined()
    expect(opened().page.popupOf(win.webContents as never)).toBeUndefined()
  })

  it('skips a destroyed window without reading its webContents', () => {
    const { popup, page } = opened()
    const win = popup()!
    const wc = win.webContents
    Object.assign(win, { destroyed: true })
    Object.defineProperty(win, 'webContents', { get: () => { throw new Error('Object has been destroyed') } })
    expect(page.popupOf(wc as never)).toBeUndefined()
  })
})

describe('allowClick', () => {
  it('refuses the 31st click within 10 seconds, then lets clicks through again', () => {
    const { page } = opened()
    for (let i = 0; i < 30; i++) expect(page.allowClick()).toBe(true)
    expect(page.allowClick()).toBe(false)
    vi.advanceTimersByTime(9_999)
    expect(page.allowClick()).toBe(false)
    vi.advanceTimersByTime(1)
    expect(page.allowClick()).toBe(true)
  })

  it('counts each pane on its own', () => {
    const a = opened().page
    for (let i = 0; i < 31; i++) a.allowClick()
    expect(opened().page.allowClick()).toBe(true)
  })
})
