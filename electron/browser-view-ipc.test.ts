import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

type Fn = (event: unknown, ...args: unknown[]) => unknown

const h = vi.hoisted(() => ({
  handlers: new Map<string, Fn>(),
  listeners: new Map<string, Fn>(),
  owners: new Map<unknown, unknown>(),
  defaultSession: {},
  openExternal: vi.fn(),
  showBrowserMenu: vi.fn(),
  sender: undefined as unknown, // the window the last sender resolved to
  find: vi.fn(),
  findClose: vi.fn(),
  show: vi.fn(),
  dismiss: vi.fn(),
  pickStart: vi.fn(),
  pickStop: vi.fn(),
  copy: () => {},
  writeText: vi.fn(),
  focusPage: vi.fn(), leavePage: vi.fn(),
  focusApp: vi.fn(),
  // Closed at once.
  popup: vi.fn(({ callback }: { window: unknown; callback: () => void }) => callback()),
}))

vi.mock('electron', () => ({
  Menu: { buildFromTemplate: (items: { click?: () => void }[]) => { h.copy = items.at(-1)!.click!; return { popup: h.popup } } },
  clipboard: { writeText: h.writeText },
  ipcMain: {
    handle: (channel: string, fn: Fn) => h.handlers.set(channel, fn),
    on: (channel: string, fn: Fn) => h.listeners.set(channel, fn),
  },
  BrowserWindow: { fromWebContents: (wc: unknown) => (h.sender = h.owners.get(wc) ?? null) },
  session: { defaultSession: h.defaultSession },
  shell: { openExternal: h.openExternal },
  WebContentsView: class {},
  app: {},
}))

vi.mock('./browser-view-menu', () => ({ showBrowserMenu: h.showBrowserMenu }))
vi.mock('./browser-focus', () => ({ focusPage: h.focusPage, leavePage: h.leavePage, focusApp: h.focusApp }))

import { registerBrowserViewIpc, openAllowedExternalUrl } from './browser-view-ipc'
import { attachPick } from './browser-pick'

const contents = (session: unknown = h.defaultSession) => ({ session, mainFrame: {} as object | null, send: vi.fn(), isDestroyed: () => false })
type Contents = ReturnType<typeof contents>
const windowOf = (wc: Contents) => {
  const win = { webContents: wc }
  h.owners.set(wc, win)
  return win
}
const from = (sender: Contents, senderFrame: object | null = sender.mainFrame) => ({ sender, senderFrame })

const manager = {
  open: vi.fn(), background: vi.fn(), navigate: vi.fn(), resize: vi.fn(), goBack: vi.fn(), goForward: vi.fn(),
  reload: vi.fn(), stop: vi.fn(), print: vi.fn(), destroy: vi.fn(), pushStateNow: vi.fn(),
  getEntryByWebContents: vi.fn(), openTab: vi.fn(),
  downloads: { show: h.show, dismiss: h.dismiss },
  // By default a tab's pane living in whichever window is asking.
  getEntry: vi.fn((paneId: string): object | undefined => (paneId === 'unknown' ? undefined : {
    paneId,
    get window() { return h.sender },
    get tabWindow() { return h.sender },
    find: { find: h.find, close: h.findClose },
    pick: { start: h.pickStart, stop: h.pickStop },
  })),
}
const mini = { open: vi.fn(), moveToTab: vi.fn(), moved: vi.fn() }

const URL_OK = 'https://a.example/x'
const MAX_URL = 'https://a.example/'.padEnd(2 * 1024 * 1024, 'x')
const BOUNDS = JSON.stringify({ x: -0.4, y: 2.6, width: 0, height: 300.2 })

// channel, valid arguments, the effect they have
const CHANNELS: [string, unknown[], ReturnType<typeof vi.fn>][] = [
  ['browser-view:open', [URL_OK, 'p1'], manager.open],
  ['browser-view:close', ['p1'], manager.background],
  ['browser-view:navigate', ['p1', URL_OK], manager.navigate],
  ['browser-view:resize', ['p1', BOUNDS], manager.resize],
  ['browser-view:go-back', ['p1'], manager.goBack],
  ['browser-view:go-forward', ['p1'], manager.goForward],
  ['browser-view:reload', ['p1'], manager.reload],
  ['browser-view:stop', ['p1'], manager.stop],
  ['browser-view:print', ['p1'], manager.print],
  ['browser-view:destroy', ['p1'], manager.destroy],
  ['browser-view:open-mini-window', [URL_OK], mini.open],
  ['browser-view:move-to-tab', ['p1'], mini.moveToTab],
  ['shell:open-external', [URL_OK], h.openExternal],
  ['browser-view:request-state', ['p1'], manager.pushStateNow],
  ['browser-view:menu', ['p1'], h.showBrowserMenu],
  ['browser-view:find', ['p1', 'needle', true], h.find],
  ['browser-view:find-close', ['p1'], h.findClose],
  ['browser-view:download-show', ['p1', 7], h.show],
  ['browser-view:download-dismiss', ['p1', 7], h.dismiss],
  ['browser-view:pick', ['p1', true], h.pickStart],
  ['browser-view:pick-target', ['p1', [], { label: 'Copy', text: 'x' }], h.popup],
  ['browser-view:focus', ['p1', true], h.focusPage],
]

const appPage = contents()
const appWin = windowOf(appPage)
const invoke = (channel: string, args: unknown[], event = from(appPage)) => h.handlers.get(channel)!(event, ...args)

beforeEach(() => {
  vi.clearAllMocks()
  h.handlers.clear()
  h.listeners.clear()
  registerBrowserViewIpc(manager as never, mini as never)
})
afterEach(() => vi.restoreAllMocks())

describe('sender check', () => {
  it('registers exactly these channels', () => {
    expect([...h.handlers.keys()].sort()).toEqual(CHANNELS.map(([c]) => c).sort())
    expect([...h.listeners.keys()]).toEqual(['browser-view:moved-to-tab', 'browser-view:link-click', 'browser-view:picked'])
  })

  it("the answer to a move counts only from an App window's top frame, as an id and a yes or no", () => {
    const answer = (event: unknown, ...args: unknown[]) => h.listeners.get('browser-view:moved-to-tab')!(event, ...args)
    answer(from(appPage, {}), 'id', true) // a sub-frame
    answer(from(appPage, null), 'id', true)
    answer(from(contents()), 'id', true) // no window
    for (const args of [[], ['id'], ['id', 1], [7, true], [{ id: 'id' }, true], ['x'.repeat(65), true]]) answer(from(appPage), ...args)
    expect(mini.moved).not.toHaveBeenCalled()
    answer(from(appPage), 'id', false)
    expect(mini.moved.mock.calls).toEqual([[appPage, 'id', false]])
  })

  const guest = (session: unknown) => {
    const wc = contents(session)
    h.owners.set(wc, appWin) // a view's webContents resolves to its host window
    return from(wc)
  }
  const popup = contents({})
  windowOf(popup)
  const gone = contents()
  windowOf(gone)
  gone.mainFrame = null

  const REJECTED: [string, () => ReturnType<typeof from>][] = [
    ['a persist:browser guest view', () => guest({})],
    ['a default-session guest view', () => guest(h.defaultSession)],
    ['a window opened by a guest', () => from(popup)],
    ['a sub-frame of the App page', () => from(appPage, {})],
    ['a null senderFrame', () => from(appPage, null)],
    ['a null senderFrame after the main frame is gone', () => from(gone, null)],
  ]

  describe.each(CHANNELS)('%s', (channel, args, effect) => {
    it('acts for the top page of an App window', async () => {
      const miniPage = contents()
      windowOf(miniPage)
      await invoke(channel, args)
      await invoke(channel, args, from(miniPage))
      expect(effect).toHaveBeenCalledTimes(2)
    })

    it.each(REJECTED)('ignores %s', (_name, event) => {
      expect(invoke(channel, args, event())).toBeUndefined()
      expect(effect).not.toHaveBeenCalled()
    })
  })
})

describe('arguments', () => {
  const BAD_ID = [undefined, 5, '', 'a'.repeat(129)]
  const BAD_URL = [undefined, 5, [URL_OK], `${MAX_URL}x`, 'file:///etc/passwd', 'javascript:alert(1)']
  const BAD_BOUNDS = [
    undefined, 5, 'not json', 'null', '{}',
    '{"x":"1","y":0,"width":1,"height":1}', '{"x":0,"y":null,"width":1,"height":1}',
    '{"x":0,"y":0,"width":1e999,"height":1}', '{"x":0,"y":0,"width":1}',
  ]
  const BAD_TEXT = [undefined, 5, ['needle'], 'x'.repeat(1001)]
  const BAD_FLAG = [undefined, 1, 'true', null]
  const BAD_DOWNLOAD = [undefined, '7', 7.5, null, [7]]
  const cases = CHANNELS.flatMap(([channel, args, effect]) => args.flatMap((good, i) => {
    const bad = good === 7 ? BAD_DOWNLOAD : good === 'p1' ? BAD_ID : good === URL_OK ? BAD_URL : good === 'needle' ? BAD_TEXT : good === true ? BAD_FLAG : BAD_BOUNDS
    return bad.map((value) => [channel, i, String(JSON.stringify(value)).slice(0, 60), args.toSpliced(i, 1, value), effect] as const)
  }))

  it.each(cases)('%s ignores argument %i = %s', async (channel, _i, _value, args, effect) => {
    await invoke(channel, args)
    expect(effect).not.toHaveBeenCalled()
  })

  it('accepts the longest paneId and URL', () => {
    invoke('browser-view:navigate', ['a'.repeat(128), MAX_URL])
    expect(manager.navigate).toHaveBeenCalledWith('a'.repeat(128), MAX_URL, undefined)
  })

  it('rounds and clamps the bounds string the preload sends', () => {
    invoke('browser-view:resize', ['p1', BOUNDS])
    expect(manager.resize.mock.calls).toEqual([['p1', { x: 0, y: 3, width: 1, height: 300 }]])
  })

  it('opens views and mini windows in the sending window', () => {
    invoke('browser-view:open', [URL_OK, 'p1'])
    invoke('browser-view:open-mini-window', [URL_OK])
    expect(manager.open).toHaveBeenCalledWith(appWin, URL_OK, 'p1', appWin, undefined, undefined)
    expect(mini.open).toHaveBeenCalledWith(appWin, URL_OK)
  })
})

describe('the content url', () => {
  it('goes along with open and navigate', () => {
    invoke('browser-view:open', [URL_OK, 'p1', 'https://content.example/'])
    invoke('browser-view:navigate', ['p1', URL_OK, 'https://content.example/'])
    expect(manager.open).toHaveBeenCalledWith(appWin, URL_OK, 'p1', appWin, 'https://content.example/', undefined)
    expect(manager.navigate).toHaveBeenCalledWith('p1', URL_OK, 'https://content.example/')
  })

  it.each([[7], [null], ['file:///etc/hosts']])('refuses %j', (from) => {
    invoke('browser-view:open', [URL_OK, 'p1', from])
    invoke('browser-view:navigate', ['p1', URL_OK, from])
    expect(manager.open).not.toHaveBeenCalled()
    expect(manager.navigate).not.toHaveBeenCalled()
  })
})

describe('the host id', () => {
  it('goes along with open', () => {
    invoke('browser-view:open', [URL_OK, 'p1', undefined, 'host-1_A'])
    expect(manager.open).toHaveBeenCalledWith(appWin, URL_OK, 'p1', appWin, undefined, 'host-1_A')
  })

  // Taken for "no host", a bad one would open the Mac's own localhost.
  it.each([[null], [''], ['name:abc'], [7], ['a'.repeat(129)]])('refuses the whole open for %j', (hostId) => {
    invoke('browser-view:open', [URL_OK, 'p1', undefined, hostId])
    expect(manager.open).not.toHaveBeenCalled()
  })
})

describe('destroy', () => {
  it('names the sending window, so only its own view goes', () => {
    invoke('browser-view:destroy', ['p1'])
    expect(manager.destroy.mock.calls).toEqual([['p1', appWin]])
    expect(h.leavePage.mock.invocationCallOrder[0]).toBeLessThan(manager.destroy.mock.invocationCallOrder[0])
  })

  it.each([['another window\'s view', { window: {} }], ['a discarded view', undefined]])('moves no keyboard for %s', (_name, entry) => {
    manager.getEntry.mockReturnValueOnce(entry)
    invoke('browser-view:destroy', ['p1'])
    expect(h.leavePage).not.toHaveBeenCalled()
    expect(manager.destroy).toHaveBeenCalledTimes(1)
  })
})

describe('menu', () => {
  const at = { x: 1, y: 2 }
  const labels = { copyUrl: 'c' }

  it('shows it for the pane, in the sending window, opening urls the guarded way', () => {
    invoke('browser-view:menu', ['p1', at, labels])
    expect(h.showBrowserMenu.mock.calls).toEqual([[manager.getEntry.mock.results[0].value, appWin, at, labels, mini, openAllowedExternalUrl]])
  })

  it('does nothing for an unknown pane', () => {
    invoke('browser-view:menu', ['unknown', at, labels])
    expect(h.showBrowserMenu).not.toHaveBeenCalled()
  })
})

describe('focus', () => {
  it('goes to the page on true, to the App on false, nowhere on anything else', () => {
    invoke('browser-view:focus', ['p1', true])
    expect([h.focusPage.mock.calls.length, h.focusApp.mock.calls.length]).toEqual([1, 0])
    invoke('browser-view:focus', ['p1', false])
    expect([h.focusPage.mock.calls.length, h.focusApp.mock.calls.length]).toEqual([1, 1])
    for (const value of [undefined, 1, 'true', null]) invoke('browser-view:focus', ['p1', value])
    expect([h.focusPage.mock.calls.length, h.focusApp.mock.calls.length]).toEqual([1, 1])
  })

  it.each([
    ['another window\'s pane', { window: {}, tabWindow: {} }],
    ['a mini window\'s pane', { window: appWin, tabWindow: {} }],
    ['an unknown pane', undefined],
  ])('ignores %s', (_name, entry) => {
    manager.getEntry.mockReturnValueOnce(entry).mockReturnValueOnce(entry)
    invoke('browser-view:focus', ['p1', true])
    invoke('browser-view:focus', ['p1', false])
    expect(h.focusPage).not.toHaveBeenCalled()
    expect(h.focusApp).not.toHaveBeenCalled()
  })
})

describe('find', () => {
  it('passes the text and direction on, the empty and the longest text included', () => {
    invoke('browser-view:find', ['p1', '', false])
    invoke('browser-view:find', ['p1', 'x'.repeat(1000), true])
    expect(h.find.mock.calls).toEqual([['', false], ['x'.repeat(1000), true]])
  })

  const otherWin = {}
  it.each([
    ['another window\'s pane', { window: otherWin, tabWindow: otherWin }],
    ['a mini window\'s pane', { window: appWin, tabWindow: {} }],
  ])('the find and pick channels ignore %s', (_name, entry) => {
    const own = { ...entry, find: { find: h.find, close: h.findClose }, pick: { start: h.pickStart } }
    manager.getEntry.mockReturnValueOnce(own).mockReturnValueOnce(own).mockReturnValueOnce(own).mockReturnValueOnce(own)
    expect(invoke('browser-view:pick-target', ['p1', [], { label: 'Copy', text: 'x' }])).toBeNull()
    invoke('browser-view:pick', ['p1', true])
    invoke('browser-view:find', ['p1', 'needle', true])
    invoke('browser-view:find-close', ['p1'])
    expect(manager.getEntry).toHaveBeenCalledTimes(4)
    expect(h.popup).not.toHaveBeenCalled()
    expect(h.find).not.toHaveBeenCalled()
    expect(h.findClose).not.toHaveBeenCalled()
    expect(h.pickStart).not.toHaveBeenCalled()
  })

  it('asks where a pick goes in the window showing the pane, and waits for the answer', async () => {
    const answer = invoke('browser-view:pick-target', ['p1', [{ id: 'p2', label: 'Two' }], { label: 'Copy', text: 'x' }])
    expect(h.popup.mock.calls[0][0].window).toBe(appWin)
    expect(await answer).toBeNull()
  })

  it('copies a pick only while the same pane is there, in the same window', () => {
    const own = { paneId: 'p1', window: appWin as object, tabWindow: appWin as object }
    const open = () => { manager.getEntry.mockReturnValueOnce(own as never); void invoke('browser-view:pick-target', ['p1', [], { label: 'Copy', text: 'x' }]) }
    open()
    manager.getEntry.mockReturnValueOnce(own as never)
    h.copy()
    expect(h.writeText.mock.calls).toEqual([['x']])
    open()
    manager.getEntry.mockReturnValueOnce({ ...own } as never)
    h.copy()
    open()
    own.window = {}
    manager.getEntry.mockReturnValueOnce(own as never)
    h.copy()
    expect(h.writeText).toHaveBeenCalledTimes(1)
  })

  it('stops a pick on false', () => {
    invoke('browser-view:pick', ['p1', false])
    expect(h.pickStop).toHaveBeenCalled()
  })
})

// With the real pick state, so that what a hostile page sends meets every check there is.
describe('picked', () => {
  const element = { tag: 'button', selector: '#a', name: '', text: 'Save', width: 1, height: 2, outline: ['<button>'], truncated: false }
  const guestView = () => {
    const wc = {
      ...contents({}),
      on: vi.fn(),
      focus: vi.fn(),
      getZoomFactor: () => 1,
      getURL: vi.fn(() => 'https://u:p@site.example/path?token=1#x'),
    }
    const host = { ...contents(), focus: vi.fn() }
    const window = { webContents: host, isDestroyed: vi.fn(() => false), isFocused: vi.fn(() => true) }
    const pick = attachPick(wc as never, { canStart: () => true, changed: () => {}, origin: () => ({ x: 0, y: 0 }) })
    const click = () => {
      const mouse = wc.on.mock.calls.find(([event]) => event === 'before-mouse-event')![1]
      for (const type of ['mouseDown', 'mouseUp']) mouse({ preventDefault: () => {} }, { type, button: 'left' })
    }
    const entry = { paneId: 'p9', hostId: 'host-1' as string | undefined, state: 'active', window, pick }
    manager.getEntryByWebContents.mockImplementation((sender) => (sender === wc ? entry : undefined))
    const answer = (data: unknown, sender: Contents = wc, frame: object | null = wc.mainFrame) =>
      h.listeners.get('browser-view:picked')!(from(sender, frame), data)
    pick.start()
    click()
    return { wc, host, window, entry, pick, answer, click }
  }
  const good = { id: 1, picked: element }

  it('focuses the App page, then hands it the element, once, with main\'s own page and host', () => {
    const { host, answer } = guestView()
    answer({ ...good, page: 'https://evil.example/', hostId: 'evil', picked: { ...element, page: 'x', hostId: 'evil' } })
    answer(good)
    expect(host.send.mock.calls).toEqual([['browser-view:picked', 'p9', { page: 'https://site.example/path', hostId: 'host-1', element }]])
    expect(host.focus.mock.invocationCallOrder[0]).toBeLessThan(host.send.mock.invocationCallOrder[0])
  })

  it.each([
    ['an unregistered sender', (v: ReturnType<typeof guestView>) => v.answer(good, contents({}))],
    ['a null senderFrame', (v) => v.answer(good, v.wc, null)],
    ['a sub-frame', (v) => v.answer(good, v.wc, {})],
    ['the id of an earlier pick', (v) => { v.pick.stop(); v.pick.start(); v.click(); v.answer(good) }],
    ['an answer before any click', (v) => { v.pick.stop(); v.pick.start(); v.answer({ ...good, id: 2 }) }],
    ['an answer after a cancel', (v) => { v.pick.stop(); v.answer(good) }],
    ['a view in the background', (v) => { v.entry.state = 'background'; v.answer(good) }],
    ['a page that is not http(s)', (v) => { v.wc.getURL.mockReturnValue('file:///etc/passwd'); v.answer(good) }],
    ['a destroyed window', (v) => { v.window.isDestroyed.mockReturnValue(true); v.answer(good) }],
    ['a destroyed App page', (v) => { v.host.isDestroyed = () => true; v.answer(good) }],
    ['wrong types', (v) => v.answer({ id: 1, picked: { ...element, text: ['Save'] } })],
    ['__proto__ for an element', (v) => v.answer(JSON.parse('{"id":1,"picked":{"__proto__":{"polluted":1}}}'))],
  ] as [string, (v: ReturnType<typeof guestView>) => void][])('forwards nothing for %s, and logs nothing of the page\'s', (_name, run) => {
    const logs = (['log', 'info', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}))
    const view = guestView()
    expect(() => run(view)).not.toThrow()
    expect(view.host.send).not.toHaveBeenCalled()
    expect(view.host.focus).not.toHaveBeenCalled()
    expect(JSON.stringify(logs.flatMap((log) => log.mock.calls))).not.toMatch(/Save|button|site\.example|passwd/)
  })

  it('does not take the focus from another window', () => {
    const { host, window, answer } = guestView()
    window.isFocused.mockReturnValue(false)
    answer(good)
    expect(host.focus).not.toHaveBeenCalled()
    expect(host.send).toHaveBeenCalledTimes(1)
  })

  it('cuts oversized fields and forwards exactly the known keys', () => {
    const { host, answer } = guestView()
    const hostile = JSON.parse('{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}}}')
    answer({ id: 1, picked: Object.assign(hostile, element, { text: 'x'.repeat(100_000), outline: Array(1000).fill('y'.repeat(1000)) }) })
    const sent = host.send.mock.calls[0][2].element
    expect(Object.keys(sent).sort()).toEqual(Object.keys(element).sort())
    expect([sent.text.length, sent.outline.length, sent.outline[0].length, sent.truncated]).toEqual([500, 30, 160, true])
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.getPrototypeOf(sent)).toBe(Object.prototype)
  })
})

describe('downloads', () => {
  it('passes the pane and the id on', () => {
    invoke('browser-view:download-show', ['p1', 7])
    invoke('browser-view:download-dismiss', ['p1', 8])
    expect(h.show.mock.calls).toEqual([['p1', 7]])
    expect(h.dismiss.mock.calls).toEqual([['p1', 8]])
  })

  it.each([
    ['another window\'s pane', { paneId: 'p1', window: {} }],
    ['an unknown pane', undefined],
  ])('both channels ignore %s', (_name, entry) => {
    manager.getEntry.mockReturnValueOnce(entry).mockReturnValueOnce(entry)
    invoke('browser-view:download-show', ['p1', 7])
    invoke('browser-view:download-dismiss', ['p1', 7])
    expect(manager.getEntry).toHaveBeenCalledTimes(2)
    expect(h.show).not.toHaveBeenCalled()
    expect(h.dismiss).not.toHaveBeenCalled()
  })
})

describe('link-click', () => {
  const guestPage = contents({})
  const host = contents()
  const entry = { window: { webContents: host }, pageWindows: { allowClick: vi.fn() } }
  const click = (data: unknown, sender: Contents = guestPage) => h.listeners.get('browser-view:link-click')!(from(sender), data)
  const acted = () => manager.openTab.mock.calls.length + h.openExternal.mock.calls.length

  beforeEach(() => {
    manager.getEntryByWebContents.mockImplementation((wc) => (wc === guestPage ? entry : undefined))
    entry.pageWindows.allowClick.mockReturnValue(true)
  })

  it('sends Shift-click to the OS browser', () => {
    click({ url: URL_OK, shiftKey: true, targetBlank: false })
    expect(h.openExternal.mock.calls).toEqual([[URL_OK]])
    expect(manager.openTab).not.toHaveBeenCalled()
  })

  it('opens a _blank link as a tab', () => {
    click({ url: URL_OK, shiftKey: false, targetBlank: true })
    expect(manager.openTab.mock.calls).toEqual([[entry, URL_OK]])
    expect(h.openExternal).not.toHaveBeenCalled()
  })

  it.each([false, true])('does nothing once the pane is over its click limit (shiftKey %s)', (shiftKey) => {
    entry.pageWindows.allowClick.mockReturnValue(false)
    click({ url: URL_OK, shiftKey })
    expect(acted()).toBe(0)
  })

  it.each([
    ['an unregistered sender', { url: URL_OK, shiftKey: false }, contents({})],
    ['the main window', { url: URL_OK, shiftKey: false }, appPage],
    ['a null payload', null, guestPage],
    ['a string payload', URL_OK, guestPage],
    ['a non-string url', { url: [URL_OK], shiftKey: false }, guestPage],
    ['an over-long url', { url: `${MAX_URL}x`, shiftKey: false }, guestPage],
    ['a file: url', { url: 'file:///etc/passwd', shiftKey: true }, guestPage],
    ['a javascript: url', { url: 'javascript:alert(1)', shiftKey: false }, guestPage],
    ['a non-boolean shiftKey', { url: URL_OK, shiftKey: 'yes' }, guestPage],
  ])('ignores %s', (_name, data, sender) => {
    expect(() => click(data, sender)).not.toThrow()
    expect(acted()).toBe(0)
  })
})

describe('openAllowedExternalUrl failure', () => {
  const url = 'https://a.example/secret?token=1#frag'

  it.each([
    ['its code', { code: 'ENOENT' }, 'ENOENT'],
    ['unknown for a plain Error', {}, 'unknown'],
  ])('resolves and logs prefix, origin and %s', async (_name, extra, code) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.openExternal.mockRejectedValueOnce(Object.assign(new Error(`cannot open ${url}`), extra))
    await expect(openAllowedExternalUrl(url)).resolves.toBeUndefined()
    expect(log.mock.calls).toEqual([['[browser-view] shell.openExternal failed:', 'https://a.example', code]])
  })
})
