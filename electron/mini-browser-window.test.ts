import { describe, it, expect, vi, beforeEach } from 'vitest'

type Handlers = Record<string, (...a: never[]) => void>
let focusWindow: (win: unknown) => void = () => {}
const wins: Array<{ wc: { setWindowOpenHandler: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> }; h: Handlers; winH: Handlers; open?: (d: { url: string }) => { action: string }; loadURL: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = []

vi.mock('electron', () => {
  class BrowserWindow {
    webContents: unknown
    loadURL = vi.fn()
    close = vi.fn()
    isDestroyed = () => false
    on: ReturnType<typeof vi.fn>
    constructor() {
      const entry = { h: {} as Handlers, winH: {} as Handlers, loadURL: this.loadURL, close: this.close } as (typeof wins)[number]
      entry.wc = {
        setWindowOpenHandler: vi.fn((f) => { entry.open = f }),
        on: vi.fn((ev: string, f: never) => { entry.h[ev] = f }),
        send: vi.fn(),
      }
      this.webContents = entry.wc
      this.on = vi.fn((ev: string, f: never) => { entry.winH[ev] = f })
      wins.push(entry)
    }
  }
  return { BrowserWindow, WebContentsView: class {},
    app: { on: (ev: string, f: (e: unknown, win: unknown) => void) => { if (ev === 'browser-window-focus') focusWindow = (win) => f({}, win) } },
  }
})
const openExternal = vi.fn()
vi.mock('./browser-view-ipc', () => ({ openAllowedExternalUrl: (u: string) => openExternal(u) }))

import { BrowserWindow } from 'electron'
import { MiniWindowManager } from './mini-browser-window'

const views = () => ({ open: vi.fn(), destroy: vi.fn(), getCurrentState: vi.fn(() => ({ url: 'https://example.com/a' })) })
const parent = () => new BrowserWindow() as unknown as BrowserWindow

describe('MiniWindowManager guards its window', () => {
  beforeEach(() => { wins.length = 0; openExternal.mockClear() })

  it('the mini window registers the window open handler, will-navigate and will-redirect', () => {
    new MiniWindowManager(views() as never, () => []).open(parent(), 'https://example.com/')
    const mini = wins[1]
    expect(mini.wc.setWindowOpenHandler).toHaveBeenCalledTimes(1)
    expect(Object.keys(mini.h)).toEqual(expect.arrayContaining(['will-navigate', 'will-redirect']))
  })

  it('trusts only its own mini-browser.html: the main SPA page and outside URLs are blocked', () => {
    new MiniWindowManager(views() as never, () => []).open(parent(), 'https://example.com/')
    const mini = wins[1]
    const nav = (url: string) => { const e = { preventDefault: vi.fn() }; (mini.h['will-navigate'] as never as (e: unknown, u: string) => void)(e, url); return e.preventDefault.mock.calls.length > 0 }
    const redir = (url: string) => { const e = { url, isMainFrame: true, preventDefault: vi.fn() }; (mini.h['will-redirect'] as never as (e: unknown) => void)(e); return e.preventDefault.mock.calls.length > 0 }
    expect(nav('app://./mini-browser.html?paneId=mini-9')).toBe(false)
    expect(nav('app://./index.html')).toBe(true)
    expect(nav('https://example.com/')).toBe(true)
    expect(nav('file:///etc/passwd')).toBe(true)
    expect(redir('https://example.com/')).toBe(true)
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('its "open in external browser" window.open goes to the OS browser and opens no window', () => {
    new MiniWindowManager(views() as never, () => []).open(parent(), 'https://example.com/')
    expect(wins[1].open!({ url: 'https://example.com/a' })).toEqual({ action: 'deny' })
    expect(openExternal).toHaveBeenCalledWith('https://example.com/a')
    expect(wins).toHaveLength(2)
  })

  it('still loads its page, moves to a tab and cleans up on close', () => {
    const v = views()
    const p = parent()
    const m = new MiniWindowManager(v as never, () => [p])
    m.open(p, 'https://example.com/')
    const mini = wins[1]
    // The fourth argument is where the page's tabs go: the mini window has no tab strip.
    expect(v.open).toHaveBeenCalledWith(expect.anything(), 'https://example.com/', 'mini-1', p, undefined, undefined)
    expect(mini.loadURL).toHaveBeenCalledWith('app://./mini-browser.html?paneId=mini-1')
    m.moveToTab('mini-1')
    expect(wins[0].wc.send).toHaveBeenCalledWith('browser-view:open-in-tab', 'https://example.com/a')
    expect(mini.close).toHaveBeenCalled()
    mini.winH['closed']()
    expect(v.destroy).toHaveBeenCalledWith('mini-1', v.open.mock.calls[0][0])
  })
  // #4405: there is no tab to continue in, so closing would lose the page.
  it.each([
    ['is gone', (p: { isDestroyed: () => boolean }) => { p.isDestroyed = () => true }],
    ['cannot be reached', () => { wins[0].wc.send.mockImplementation(() => { throw new Error('gone') }) }],
  ])('stays open when the parent window %s', (_name, lose) => {
    const p = parent()
    const m = new MiniWindowManager(views() as never, () => [p].filter((w) => !w.isDestroyed()))
    m.open(p, 'https://example.com/')
    lose(p)
    expect(() => m.moveToTab('mini-1')).not.toThrow()
    expect(wins[1].close).not.toHaveBeenCalled()
  })

  // #4490: a reload or an error page. Sent there the page would be lost, and another window is not where it came from.
  it('stays open while the parent is not ready, and goes to no other window', () => {
    const p = parent()
    const other = parent()
    let mains = [other]
    const m = new MiniWindowManager(views() as never, () => mains)
    m.open(p, 'https://example.com/')
    focusWindow(other)
    m.moveToTab('mini-1')
    expect(wins[0].wc.send).not.toHaveBeenCalled()
    expect(wins[1].wc.send).not.toHaveBeenCalled()
    expect(wins[2].close).not.toHaveBeenCalled()
    mains = [p, other]
    m.moveToTab('mini-1')
    expect(wins[0].wc.send).toHaveBeenCalledTimes(1)
    expect(wins[2].close).toHaveBeenCalled()
  })

  describe('once the parent window is gone', () => {
    const URL_A = 'https://example.com/a'
    /** A mini window whose parent has closed; `mains` are the main windows open by then. */
    function orphan(count: number, hostId?: string) {
      let mains: BrowserWindow[] = []
      const p = parent()
      const m = new MiniWindowManager(views() as never, () => mains)
      m.open(p, 'https://example.com/', hostId)
      const mini = wins[1]
      const opened = Array.from({ length: count }, () => ({ win: parent(), sent: wins.at(-1)!.wc.send }))
      mains = opened.map(({ win }) => win)
      p.isDestroyed = () => true
      return { m, mini, opened, close: (i: number) => { opened[i].win.isDestroyed = () => true; mains = mains.filter((w) => w !== opened[i].win) }, ready: (...now: number[]) => { mains = now.map((i) => opened[i].win) } }
    }

    it('moves to the main window focused last, with its host, and closes', () => {
      const { m, mini, opened } = orphan(3, 'hostA')
      focusWindow(opened[0].win)
      focusWindow(opened[1].win)
      focusWindow({ isDestroyed: () => false }) // the mini window itself: clicking its button focuses it
      m.moveToTab('mini-1')
      expect(opened[1].sent).toHaveBeenCalledWith('browser-view:open-in-tab', URL_A, 'hostA')
      expect(opened[0].sent).not.toHaveBeenCalled()
      expect(opened[2].sent).not.toHaveBeenCalled()
      expect(mini.close).toHaveBeenCalled()
    })

    it('passes over a focused one that has closed since', () => {
      const { m, opened, close } = orphan(2)
      focusWindow(opened[0].win)
      focusWindow(opened[1].win)
      close(1)
      m.moveToTab('mini-1')
      expect(opened[0].sent).toHaveBeenCalledWith('browser-view:open-in-tab', URL_A)
      expect(opened[1].sent).not.toHaveBeenCalled()
    })

    it('passes over one that is not ready, and stays open when that is the only one', () => {
      const { m, mini, opened, ready } = orphan(2)
      focusWindow(opened[0].win)
      focusWindow(opened[1].win)
      ready()
      m.moveToTab('mini-1')
      expect(mini.close).not.toHaveBeenCalled()
      ready(0)
      m.moveToTab('mini-1')
      expect(opened[0].sent).toHaveBeenCalledWith('browser-view:open-in-tab', URL_A)
      expect(opened[1].sent).not.toHaveBeenCalled()
    })

    it('takes a main window that was never focused', () => {
      const { m, mini, opened } = orphan(1)
      m.moveToTab('mini-1')
      expect(opened[0].sent).toHaveBeenCalledWith('browser-view:open-in-tab', URL_A)
      expect(mini.close).toHaveBeenCalled()
    })
  })

  it('goes to the parent while that is open, whichever window was focused last', () => {
    const p = parent()
    const other = parent()
    const m = new MiniWindowManager(views() as never, () => [p, other])
    m.open(p, 'https://example.com/')
    focusWindow(other)
    m.moveToTab('mini-1')
    expect(wins[0].wc.send).toHaveBeenCalled()
    expect(wins[1].wc.send).not.toHaveBeenCalled()
  })
})
