import { describe, it, expect, vi, beforeEach } from 'vitest'

const created: Array<{
  setWindowOpenHandler: ReturnType<typeof vi.fn>
  on: ReturnType<typeof vi.fn>
  loadURL: ReturnType<typeof vi.fn>
  nav: (e: { preventDefault: () => void }, url: string) => void
  redirect: (e: { url: string; isMainFrame: boolean; preventDefault: () => void }) => void
}> = []

vi.mock('electron', () => {
  class BrowserWindow {
    static fromWebContents = vi.fn()
    webContents: Record<string, unknown>
    loadURL = vi.fn(async () => {})
    on = vi.fn()
    isDestroyed = () => false
    isMinimized = () => false
    show = vi.fn()
    focus = vi.fn()
    constructor() {
      const entry = { setWindowOpenHandler: vi.fn(), on: vi.fn(), loadURL: this.loadURL, nav: (() => {}) as never, redirect: (() => {}) as never }
      const on = vi.fn((ev: string, h: never) => { if (ev === 'will-navigate') entry.nav = h; if (ev === 'will-redirect') entry.redirect = h })
      entry.on = on
      this.webContents = { setWindowOpenHandler: entry.setWindowOpenHandler, on, send: vi.fn() }
      created.push(entry)
      BrowserWindow.last = this
    }
    static last: BrowserWindow
  }
  return { BrowserWindow, app: { on: vi.fn() }, ipcMain: { on: vi.fn(), removeListener: vi.fn() } }
})
vi.mock('./browser-view-ipc', () => ({ openAllowedExternalUrl: vi.fn() }))
vi.mock('./browser-url', () => ({ isAllowedUrl: () => true }))

import { BrowserWindow } from 'electron'
import { WindowManager } from './window-manager'

const DEV = 'http://100.64.0.2:5174'
const PKG = 'app://./index.html'
const blocked = (entry: (typeof created)[number], url: string) => {
  const e = { preventDefault: vi.fn() }
  entry.nav(e, url)
  return e.preventDefault.mock.calls.length > 0
}

describe('WindowManager guards every window', () => {
  beforeEach(() => { created.length = 0 })

  it('createWindow, tear-offs and showOrCreate all register both guards', () => {
    const wm = new WindowManager()
    wm.createWindow()
    wm.handleTearOff('{}')
    wm.handleTearOffWorkspace('{}')
    const wm2 = new WindowManager()
    wm2.showOrCreate()
    expect(created).toHaveLength(4)
    for (const c of created) {
      expect(c.setWindowOpenHandler).toHaveBeenCalledTimes(1)
      expect(c.on.mock.calls.map((x) => x[0])).toContain('will-navigate')
      expect(c.on.mock.calls.map((x) => x[0])).toContain('will-redirect')
    }
  })

  it('will-navigate follows the last URL window-manager loaded', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })))
    const wm = new WindowManager()
    const win = wm.createWindow()
    const c = created[0]
    expect(blocked(c, PKG)).toBe(false)
    expect(blocked(c, DEV + '/')).toBe(true)
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(win)
    await wm.forceLoadSPA(win.webContents, 'dev')
    expect(blocked(c, DEV + '/x')).toBe(false)
    expect(blocked(c, PKG)).toBe(true)
    await wm.forceLoadSPA(win.webContents, 'bundled')
    expect(blocked(c, PKG)).toBe(false)
    expect(blocked(c, DEV + '/')).toBe(true)
  })

  it('a dev load that fails leaves the trust on the page that is still showing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })))
    const wm = new WindowManager()
    const win = wm.createWindow()
    const c = created[0]
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(win)
    vi.mocked(win.loadURL).mockRejectedValueOnce(new Error('ERR_CONNECTION_RESET'))
    await expect(wm.forceLoadSPA(win.webContents, 'dev')).rejects.toThrow()
    expect(blocked(c, PKG)).toBe(false)
    expect(blocked(c, DEV + '/')).toBe(true)
  })

  it('while a load is in flight both the old and the new App URL are trusted; once it lands only the new one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })))
    const wm = new WindowManager()
    const win = wm.createWindow()
    const c = created[0]
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(win)
    let land!: () => void
    vi.mocked(win.loadURL).mockImplementationOnce(() => new Promise<void>((r) => { land = r }))
    const loading = wm.forceLoadSPA(win.webContents, 'dev')
    await vi.waitFor(() => expect(land).toBeTypeOf('function'))
    expect(blocked(c, PKG)).toBe(false)
    const e = { url: DEV + '/', isMainFrame: true, preventDefault: vi.fn() }
    c.redirect(e)
    expect(e.preventDefault).not.toHaveBeenCalled()
    land()
    await loading
    expect(blocked(c, PKG)).toBe(true)
    expect(blocked(c, DEV + '/')).toBe(false)
  })
})

describe('WindowManager tells when the page of a window is gone', () => {
  const setup = () => {
    created.length = 0
    const calls: string[] = []
    const wm = new WindowManager()
    wm.setOnPageGone((win) => { calls.push(win === wins[0] ? 'gone 0' : 'gone 1') })
    const wins = [wm.createWindow(), wm.createWindow()]
    for (const [i, c] of created.entries()) c.loadURL.mockImplementation(async () => { calls.push(`load ${i}`) })
    const emit = (i: number, event: string, ...args: unknown[]) => {
      for (const [name, fn] of created[i].on.mock.calls) if (name === event) fn({}, ...args)
    }
    return { calls, emit }
  }

  // Electron takes the whole App down when a page is loaded from inside this event.
  it('a crash: nothing inside the event; then first the word, then the reload, and only for that window', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { calls, emit } = setup()
    emit(0, 'render-process-gone', { reason: 'crashed' })
    expect(calls).toEqual([])
    await new Promise(setImmediate)
    expect(calls).toEqual(['gone 0', 'load 0'])
  })

  it('a crash of a window that is closed before the reload: nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { calls, emit } = setup()
    const win = (BrowserWindow as never as { last: unknown }).last as { isDestroyed: () => boolean }
    emit(1, 'render-process-gone', { reason: 'crashed' })
    win.isDestroyed = () => true
    await new Promise(setImmediate)
    expect(calls).toEqual([])
  })

  it('a reload: once the next document has taken over', () => {
    const { calls, emit } = setup()
    emit(1, 'did-start-navigation')
    emit(1, 'did-navigate-in-page')
    expect(calls).toEqual([])
    emit(1, 'did-navigate')
    expect(calls).toEqual(['gone 1'])
  })

  it('a reload that failed: the error page has taken over; a cancelled one or a frame has not', () => {
    const { calls, emit } = setup()
    emit(0, 'did-fail-provisional-load', -3, 'ERR_ABORTED', 'http://a.test/', true)
    emit(0, 'did-fail-provisional-load', -102, 'ERR_CONNECTION_REFUSED', 'http://a.test/', false)
    expect(calls).toEqual([])
    emit(0, 'did-fail-provisional-load', -102, 'ERR_CONNECTION_REFUSED', 'http://a.test/', true)
    expect(calls).toEqual(['gone 0'])
  })
})
