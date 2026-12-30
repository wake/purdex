import { describe, it, expect, vi, beforeEach } from 'vitest'

interface Item { label?: string; type?: string; click?: () => void }

const h = vi.hoisted(() => ({
  template: [] as unknown[],
  popup: vi.fn(),
  writeText: vi.fn(),
}))

vi.mock('electron', () => ({
  Menu: { buildFromTemplate: (template: unknown[]) => { h.template = template; return { popup: h.popup } } },
  clipboard: { writeText: h.writeText },
  WebContentsView: class {},
  BrowserWindow: class {},
  app: {},
  session: {},
}))

import { showBrowserMenu } from './browser-view-menu'

const fakeWin = () => ({ getContentBounds: () => ({ x: 100, y: 200, width: 800, height: 600 }) })
const wc = { getURL: vi.fn(), isDestroyed: vi.fn(), openDevTools: vi.fn() }
const mini = { open: vi.fn(), moveToTab: vi.fn() }
const openExternal = vi.fn(async () => {})
const win = fakeWin()
const entry = (tabWindow: object = win) => ({ paneId: 'p1', url: 'https://asked.example/', window: win, tabWindow, view: { webContents: wc } })
const inMini = () => entry(fakeWin())

const show = (e: object = entry(), at: unknown = { x: 10, y: 20 }, labels?: unknown, sender: object = win) =>
  showBrowserMenu(e as never, sender as never, at, labels, mini as never, openExternal)
const items = () => h.template as Item[]
const shape = () => items().map((i) => i.label ?? i.type)
const click = (label: string) => items().find((i) => i.label === label)!.click!()
const effects = () => [openExternal, h.writeText, mini.open, mini.moveToTab, wc.openDevTools].reduce((n, f) => n + f.mock.calls.length, 0)

beforeEach(() => {
  vi.clearAllMocks()
  h.template = []
  wc.getURL.mockReturnValue('https://now.example/')
  wc.isDestroyed.mockReturnValue(false)
})

describe('items', () => {
  it('in a tab', () => {
    show()
    expect(shape()).toEqual(['Open in browser', 'Copy URL', 'Open in mini browser', 'separator', 'Developer Tools'])
  })

  it('in a mini window', () => {
    show(inMini())
    expect(shape()).toEqual(['Open in browser', 'Copy URL', 'Open in main window', 'separator', 'Developer Tools'])
  })

  const GIVEN = { openExternal: 'a', copyUrl: 'b', popOut: 'c', moveToTab: 'd', devTools: 'e'.repeat(200) }

  it('takes the labels of the page', () => {
    show(entry(), { x: 0, y: 0 }, GIVEN)
    expect(shape()).toEqual(['a', 'b', 'c', 'separator', GIVEN.devTools])
    show(inMini(), { x: 0, y: 0 }, GIVEN)
    expect(shape()[2]).toBe('d')
  })

  it.each([
    ['missing', undefined], ['null', null], ['not an object', 'labels'],
    ['empty strings', { openExternal: '', copyUrl: '', popOut: '', devTools: '' }],
    ['too long', { openExternal: 'x'.repeat(201), copyUrl: 'x'.repeat(201), popOut: 'x'.repeat(201), devTools: 'x'.repeat(201) }],
    ['not strings', { openExternal: 1, copyUrl: null, popOut: ['c'], devTools: {} }],
  ])('falls back to English when the labels are %s', (_name, labels) => {
    show(entry(), { x: 0, y: 0 }, labels)
    expect(shape()).toEqual(['Open in browser', 'Copy URL', 'Open in mini browser', 'separator', 'Developer Tools'])
  })
})

describe('actions use the url at the time of the click', () => {
  const LATER = 'https://later.example/'
  const open = (e: object = entry()) => { show(e); wc.getURL.mockReturnValue(LATER) }

  it('opens it in the OS browser', () => {
    open()
    click('Open in browser')
    expect(openExternal.mock.calls).toEqual([[LATER]])
    expect(effects()).toBe(1)
  })

  it('copies it', () => {
    open()
    click('Copy URL')
    expect(h.writeText.mock.calls).toEqual([[LATER]])
    expect(effects()).toBe(1)
  })

  it('pops it out into a mini window of this window', () => {
    open()
    click('Open in mini browser')
    expect(mini.open.mock.calls).toEqual([[win, LATER, undefined]])
    expect(effects()).toBe(1)
  })

  it('moves the mini window pane to a tab', () => {
    open(inMini())
    click('Open in main window')
    expect(mini.moveToTab.mock.calls).toEqual([['p1']])
    expect(effects()).toBe(1)
  })

  it('opens DevTools detached', () => {
    open()
    click('Developer Tools')
    expect(wc.openDevTools.mock.calls).toEqual([[{ mode: 'detach' }]])
    expect(effects()).toBe(1)
  })

  it('uses the asked url while nothing has committed', () => {
    show()
    wc.getURL.mockReturnValue('')
    click('Copy URL')
    expect(h.writeText.mock.calls).toEqual([['https://asked.example/']])
  })

  it.each(['Open in browser', 'Open in mini browser'])('%s refuses a url that is not http(s)', (label) => {
    show()
    wc.getURL.mockReturnValue('file:///etc/passwd')
    click(label)
    expect(effects()).toBe(0)
  })

  it.each([
    ['destroyed', () => { wc.isDestroyed.mockReturnValue(true) }, entry()],
    ['gone from the view', () => {}, { ...entry(), view: {} }],
  ])('does nothing, without throwing, once the webContents is %s', (_name, destroy, e) => {
    show(e)
    destroy()
    for (const item of items()) expect(() => item.click?.()).not.toThrow()
    expect(effects()).toBe(0)
  })
})

describe('popup', () => {
  it.each([
    [{ x: 10.4, y: 20.6 }, { x: 10, y: 21 }],
    [{ x: -5, y: -0.4 }, { x: 0, y: 0 }],
    [{ x: 5000, y: 5000 }, { x: 800, y: 600 }],
  ])('at %j pops at %j', (at, expected) => {
    show(entry(), at)
    expect(h.popup.mock.calls).toEqual([[{ window: win, ...expected }]])
  })

  it.each([
    undefined, null, 5, {}, { x: 1 }, { x: '1', y: 1 }, { x: NaN, y: 1 }, { x: 1, y: Infinity },
  ])('does not pop at %j', (at) => {
    expect(() => show(entry(), at ?? null)).not.toThrow()
    expect(h.popup).not.toHaveBeenCalled()
  })

  it('does not pop for a pane of another window', () => {
    show(entry(), { x: 1, y: 1 }, undefined, fakeWin())
    expect(h.popup).not.toHaveBeenCalled()
  })
})
