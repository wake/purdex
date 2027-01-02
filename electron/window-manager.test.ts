import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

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
      this.webContents = { setWindowOpenHandler: entry.setWindowOpenHandler, on, send: vi.fn(), isCrashed: () => false }
      created.push(entry)
      BrowserWindow.last = this
    }
    static last: BrowserWindow
  }
  return { BrowserWindow, app: { on: vi.fn(), quit: vi.fn(), getLocale: () => 'en-US', getPreferredSystemLanguages: vi.fn(() => ['zh-Hant-TW', 'en-TW']) }, ipcMain: { on: vi.fn(), removeListener: vi.fn() } }
})
vi.mock('./browser-view-ipc', () => ({ openAllowedExternalUrl: vi.fn() }))
vi.mock('./browser-url', () => ({ isAllowedUrl: () => true }))

import { BrowserWindow, app } from 'electron'
import { WindowManager } from './window-manager'

const noDialog = { showMessageBox: vi.fn() }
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
    const wm = new WindowManager(noDialog)
    wm.createWindow()
    wm.handleTearOff('{}')
    wm.handleTearOffWorkspace('{}')
    const wm2 = new WindowManager(noDialog)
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
    const wm = new WindowManager(noDialog)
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
    const wm = new WindowManager(noDialog)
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
    const wm = new WindowManager(noDialog)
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
    const wm = new WindowManager(noDialog)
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

describe('WindowManager stops reloading a page that keeps crashing', () => {
  const LABELS = { message: '畫面停止運作', buttons: ['重新載入', '結束 Purdex'] }
  const setup = () => {
    created.length = 0
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(app.quit).mockClear()
    const answers: Array<(response: number) => void> = []
    const showMessageBox = vi.fn((_win: unknown, _options: object) => new Promise<{ response: number }>((r) => { answers.push((response) => r({ response })) }))
    const wm = new WindowManager({ showMessageBox } as never)
    const wins = [wm.createWindow(), wm.createWindow()]
    const loads = (i = 0) => created[i].loadURL.mock.calls.length - 1 // but the first
    const emit = (event: string, i = 0, ...args: unknown[]) => { for (const [name, fn] of created[i].on.mock.calls) if (name === event) fn({}, ...args) }
    // A page takes over as soon as it is asked for, or `slow` ms later.
    const nav = { slow: 0 }
    for (const [i, c] of created.entries()) {
      emit('did-navigate', i)
      c.loadURL.mockImplementation(async () => { if (nav.slow) setTimeout(() => emit('did-navigate', i), nav.slow); else emit('did-navigate', i) })
    }
    /** Crashes `after` ms from now. */
    const crash = async (after = 0, i = 0) => {
      await vi.advanceTimersByTimeAsync(after)
      emit('render-process-gone', i, { reason: 'crashed' })
      await vi.advanceTimersByTimeAsync(1)
    }
    const answer = async (response: number) => { answers.shift()!(response); await vi.advanceTimersByTimeAsync(0) }
    return { wins, loads, emit, crash, answer, showMessageBox, nav }
  }
  afterEach(() => { vi.useRealTimers() })

  it('the third crash in a row, each soon after a load: asks on that window, and does not reload', async () => {
    const { wins, loads, crash, showMessageBox } = setup()
    await crash()
    await crash()
    expect([loads(), showMessageBox.mock.calls.length]).toEqual([2, 0])
    await crash()
    expect([loads(), loads(1)]).toEqual([2, 0])
    expect(showMessageBox.mock.calls).toEqual([[wins[0], expect.objectContaining(LABELS)]])
  })

  it('a page that lasted ten seconds starts the count over; one that did not, does not', async () => {
    const { loads, crash, showMessageBox } = setup()
    for (let i = 0; i < 4; i++) await crash(10_000)
    expect([loads(), showMessageBox.mock.calls.length]).toEqual([4, 0])
    for (let i = 0; i < 3; i++) await crash(9_900)
    expect([loads(), showMessageBox.mock.calls.length]).toEqual([6, 1])
  })

  it('a reload by the user: the page before it that lasted starts the count over, and the new one has its own ten seconds', async () => {
    const { loads, crash, emit, showMessageBox } = setup()
    await crash(); await crash()
    await vi.advanceTimersByTimeAsync(20_000)
    emit('did-navigate')
    await crash(5000); await crash()
    expect([loads(), showMessageBox.mock.calls.length]).toEqual([4, 0])
    emit('did-navigate')
    await crash(5000)
    expect(showMessageBox).toHaveBeenCalledTimes(1)
  })

  it('the time a page took to load is not time it lasted', async () => {
    const { crash, nav, showMessageBox } = setup()
    nav.slow = 15_000
    await crash(); await crash(15_100); await crash(15_100)
    expect(showMessageBox).toHaveBeenCalledTimes(1)
  })

  it('a page that never came up counts, however long it took', async () => {
    const { crash, nav, showMessageBox } = setup()
    nav.slow = 60_000
    await crash(); await crash(15_000); await crash(15_000)
    expect(showMessageBox).toHaveBeenCalledTimes(1)
  })

  it('the clock of the Mac set back does not make a page that lasted look short-lived', async () => {
    const { crash, showMessageBox } = setup()
    await crash(); await crash()
    await vi.advanceTimersByTimeAsync(20_000)
    vi.setSystemTime(0)
    await crash()
    expect(showMessageBox).not.toHaveBeenCalled()
  })

  it('a question that could not be asked: the next crash is dealt with again', async () => {
    const { loads, crash, showMessageBox } = setup()
    showMessageBox.mockRejectedValueOnce(new Error('no'))
    for (let i = 0; i < 3; i++) await crash()
    expect([loads(), showMessageBox.mock.calls.length]).toEqual([2, 1])
    await crash()
    expect(showMessageBox).toHaveBeenCalledTimes(2)
  })

  it('a window whose page is gone takes nothing in: not offered, and a workspace stays where it was', () => {
    created.length = 0
    const wm = new WindowManager(noDialog)
    const [a, b] = [wm.createWindow(), wm.createWindow()]
    for (const w of [a, b]) Object.assign(w, { getTitle: () => 'w' })
    const ids = wm.getAll().map((w) => w.id)
    expect(wm.handleMergeWorkspace('{}', ids[1])).toBe(true)
    b.webContents.isCrashed = () => true
    expect(wm.getAll().map((w) => w.id)).toEqual([ids[0]])
    vi.mocked(b.webContents.send).mockClear()
    expect(wm.handleMergeWorkspace('{}', ids[1])).toBe(false)
    expect(b.webContents.send).not.toHaveBeenCalled()
  })

  it('each window has its own count', async () => {
    const { crash, showMessageBox } = setup()
    await crash(); await crash(); await crash(0, 1); await crash(0, 1)
    expect(showMessageBox).not.toHaveBeenCalled()
  })

  it('asks once: a crash while it is open neither asks again nor reloads', async () => {
    const { loads, crash, showMessageBox } = setup()
    for (let i = 0; i < 3; i++) await crash()
    await crash(); await crash(20_000)
    expect([loads(), showMessageBox.mock.calls.length]).toEqual([2, 1])
  })

  it('Reload loads once more and starts the count over', async () => {
    const { loads, crash, answer, showMessageBox } = setup()
    for (let i = 0; i < 3; i++) await crash()
    await answer(0)
    expect(loads()).toBe(3)
    expect(app.quit).not.toHaveBeenCalled()
    await crash(); await crash()
    expect([loads(), showMessageBox.mock.calls.length]).toEqual([5, 1])
    await crash()
    expect(showMessageBox).toHaveBeenCalledTimes(2)
  })

  it('Quit quits, and does not reload', async () => {
    const { loads, crash, answer } = setup()
    for (let i = 0; i < 3; i++) await crash()
    await answer(1)
    expect(app.quit).toHaveBeenCalledTimes(1)
    expect(loads()).toBe(2)
  })

  it.each([0, 1])('a window closed while it asks: answer %i does nothing, and Escape is never Quit', async (response) => {
    const { wins, loads, crash, answer, showMessageBox } = setup()
    for (let i = 0; i < 3; i++) await crash()
    wins[0].isDestroyed = () => true
    await answer(response)
    expect(loads()).toBe(2)
    expect(app.quit).not.toHaveBeenCalled()
    expect(showMessageBox.mock.calls[0][1]).toMatchObject({ defaultId: 0, cancelId: 0 })
  })

  it('a window closed before it could ask: nothing', async () => {
    const { wins, emit, crash, showMessageBox } = setup()
    await crash(); await crash()
    emit('render-process-gone', 0, { reason: 'crashed' })
    wins[0].isDestroyed = () => true
    await vi.advanceTimersByTimeAsync(1)
    expect(showMessageBox).not.toHaveBeenCalled()
  })

  it('speaks English unless the system speaks Chinese', async () => {
    vi.mocked(app.getPreferredSystemLanguages).mockReturnValueOnce(['fr-FR', 'zh-Hant-TW'])
    const { crash, showMessageBox } = setup()
    for (let i = 0; i < 3; i++) await crash()
    expect(showMessageBox.mock.calls[0][1]).toMatchObject({ message: 'Page crashed', buttons: ['Reload', 'Quit Purdex'] })
  })
})
