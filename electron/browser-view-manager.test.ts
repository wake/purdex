import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { join } from 'node:path'

interface FakeView { options: unknown; webContents: ReturnType<typeof fakeContents>; setBounds: () => void; setVisible: ReturnType<typeof vi.fn> }

const h = vi.hoisted(() => ({
  calls: [] as string[],
  views: [] as unknown[],
  popups: [] as { listeners: Map<string, () => void> }[],
  loadError: undefined as unknown,
  metrics: [] as unknown[],
  downloads: [] as ((...args: unknown[]) => void)[],
  hostDownloads: [] as ((...args: unknown[]) => void)[],
  template: [] as { label?: string; enabled?: boolean; click?: () => void }[],
  openExternal: vi.fn(),
  hosts: { prepare: vi.fn(), reasonOf: vi.fn() },
}))

function fakeContents() {
  let current = ''
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  return {
    loadURL: vi.fn((url: string) => { current = url; return h.loadError ? Promise.reject(h.loadError) : Promise.resolve() }),
    getURL: vi.fn(() => current),
    setWindowOpenHandler: vi.fn(), close: vi.fn(), once: vi.fn(),
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => { listeners.set(event, (listeners.get(event) ?? new Set()).add(fn)) }),
    off: vi.fn((event: string, fn: (...args: unknown[]) => void) => { listeners.get(event)?.delete(fn) }),
    emit: (event: string, ...args: unknown[]) => listeners.get(event)?.forEach((fn) => fn(...args)),
    getTitle: () => '', canGoBack: vi.fn(() => false), canGoForward: vi.fn(() => false), isLoading: () => false,
    stop: vi.fn(), goBack: vi.fn(), goForward: vi.fn(), reload: vi.fn(), send: vi.fn(),
    isDestroyed: () => false,
    getOSProcessId: () => 1,
    findInPage: vi.fn(() => 1), stopFindInPage: vi.fn(), focus: vi.fn(),
    backgroundThrottling: false,
  }
}

vi.mock('electron', () => ({
  WebContentsView: class {
    webContents = fakeContents()
    setBounds = vi.fn()
    getBounds = () => ({ x: 0, y: 0, width: 0, height: 0 })
    setVisible = vi.fn()
    constructor(public options: unknown) { h.calls.push('view'); h.views.push(this) }
  },
  BrowserWindow: class { // popups and mini windows
    webContents = fakeContents()
    listeners = new Map<string, () => void>()
    on = (event: string, fn: () => void) => { this.listeners.set(event, fn) }
    setTitle = vi.fn()
    contentView = { addChildView: vi.fn(), removeChildView: vi.fn() }
    loadURL = vi.fn()
    close = vi.fn()
    isFocused = () => false
    isDestroyed = () => false
    constructor() { h.popups.push(this) }
  },
  app: { getAppMetrics: () => h.metrics, on: vi.fn() },
  Menu: { buildFromTemplate: (template: typeof h.template) => { h.template = template; return { popup: vi.fn() } } },
  clipboard: {},
  session: {
    fromPartition: (name: string) => ({
      setPermissionRequestHandler: () => h.calls.push(`request-handler ${name}`),
      setPermissionCheckHandler: () => h.calls.push(`check-handler ${name}`),
      on: (event: string, fn: (...args: unknown[]) => void) => { if (event === 'will-download') (name === 'persist:browser' ? h.downloads : h.hostDownloads).push(fn) },
    }),
  },
}))

const win = () => ({
  contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  isDestroyed: () => false,
  isFocused: () => false,
  webContents: { isDestroyed: () => false, send: vi.fn(), focus: vi.fn() },
}) as never
const views = () => h.views as FakeView[]

async function newManager() {
  const { BrowserViewManager } = await import('./browser-view-manager')
  return new BrowserViewManager(h.hosts)
}

const PAGE = 'https://a.example:8443/secret/path?token=1#frag'

describe('BrowserViewManager', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    h.calls.length = 0
    h.views.length = 0
    h.popups.length = 0
    h.downloads.length = 0
    h.hostDownloads.length = 0
    h.hosts.prepare.mockReset().mockResolvedValue({ ok: true })
    h.hosts.reasonOf.mockReset()
    h.metrics = []
    h.loadError = undefined
  })
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it('creates the view in persist:browser, with the permission handlers already installed', async () => {
    const m = await newManager()
    m.open(win(), PAGE, 'p1')
    expect(h.calls).toEqual(['request-handler persist:browser', 'check-handler persist:browser', 'view'])
    expect(views()[0].options).toEqual({
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
        preload: join(__dirname, '../preload/browserViewPreload.js'),
        partition: 'persist:browser',
      },
    })
  })

  it('reopening a discarded pane loads the snapshot URL', async () => {
    const m = await newManager()
    const w = win()
    m.open(w, 'https://a.example/', 'p1')
    views()[0].webContents.getURL.mockReturnValue('https://a.example/later')
    views()[0].webContents.emit('did-navigate')
    m.background('p1')
    vi.advanceTimersByTime(5 * 60 * 1000)
    m.open(w, 'https://a.example/', 'p1')
    expect(views()).toHaveLength(2)
    expect(views()[1].webContents.loadURL.mock.calls).toEqual([['https://a.example/later']])
  })

  it.each([
    ['a string code', { code: 'ERR_NAME_NOT_RESOLVED', errno: -105 }, 'ERR_NAME_NOT_RESOLVED'],
    ['a numeric code', { code: -105 }, -105],
    ['no code', {}, 'unknown'],
    ['a non-scalar code', { code: { url: PAGE } }, 'unknown'],
  ])('logs only prefix, origin and code when loadURL rejects with %s', async (_name, extra, code) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const m = await newManager()
    h.loadError = Object.assign(new Error(`failed loading ${PAGE}`), extra)
    m.open(win(), PAGE, 'p1')
    m.navigate('p1', PAGE)
    await vi.advanceTimersByTimeAsync(0)
    const line = ['[browser-view] loadURL failed:', 'https://a.example:8443', code]
    expect(log.mock.calls).toEqual([line, line])
  })

  it.each([{ code: 'ERR_ABORTED', errno: -3 }, { code: -3 }])('stays quiet when a newer navigation aborts the load (%o)', async (extra) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const m = await newManager()
    h.loadError = Object.assign(new Error('aborted'), extra)
    m.open(win(), PAGE, 'p1')
    await vi.advanceTimersByTimeAsync(0)
    expect(log).not.toHaveBeenCalled()
  })

  it('getEntry and getCurrentState fall back to the asked url until the first page commits', async () => {
    const m = await newManager()
    m.open(win(), PAGE, 'p1')
    views()[0].webContents.getURL.mockReturnValue('')
    expect(m.getEntry('p1')?.paneId).toBe('p1')
    expect(m.getEntry('nope')).toBeUndefined()
    expect(m.getCurrentState('p1')?.url).toBe(PAGE)
    views()[0].webContents.getURL.mockReturnValue('https://a.example/later')
    expect(m.getCurrentState('p1')?.url).toBe('https://a.example/later')
  })

  it('a mini window whose first page has not committed moves to a tab with the asked url', async () => {
    const { MiniWindowManager } = await import('./mini-browser-window')
    const m = await newManager()
    const parent = win() as { webContents: { send: ReturnType<typeof vi.fn> } }
    const mini = new MiniWindowManager(m, () => [parent as never], () => 1)
    mini.open(parent as never, PAGE)
    views()[0].webContents.getURL.mockReturnValue('')
    mini.moveToTab('mini-1')
    expect(parent.webContents.send.mock.calls).toEqual([['browser-view:open-in-tab', PAGE, undefined, expect.any(String)]])
  })

  describe('open in tab', () => {
    const tabHost = (destroyed = false) => ({ isDestroyed: () => destroyed, webContents: { send: vi.fn() } })

    it.each([['the owning window by default', false], ['the tab window when one is given', true]])('sends to %s', async (_name, given) => {
      const m = await newManager()
      const own = win() as unknown as ReturnType<typeof tabHost>
      const parent = tabHost()
      m.open(own as never, PAGE, 'p1', given ? parent as never : undefined)
      m.openTab(m.getEntryByWebContents(views()[0].webContents as never)!, 'https://b.example/')
      expect((given ? parent : own).webContents.send.mock.calls).toEqual([['browser-view:open-in-tab', 'https://b.example/']])
      expect((given ? own : parent).webContents.send).not.toHaveBeenCalled()
    })

    it('opens in the pane itself once the tab window is gone', async () => {
      const m = await newManager()
      const parent = tabHost(true)
      m.open(win(), PAGE, 'p1', parent as never)
      m.openTab(m.getEntryByWebContents(views()[0].webContents as never)!, 'https://b.example/')
      expect(parent.webContents.send).not.toHaveBeenCalled()
      expect(views()[0].webContents.loadURL).toHaveBeenLastCalledWith('https://b.example/')
    })
  })

  it('a page opening a tab itself reaches the tab window', async () => {
    const m = await newManager()
    const parent = { isDestroyed: () => false, webContents: { send: vi.fn() } }
    m.open(win(), PAGE, 'p1', parent as never)
    views()[0].webContents.setWindowOpenHandler.mock.calls[0][0]({ url: 'https://b.example/', disposition: 'foreground-tab', features: '' })
    expect(parent.webContents.send.mock.calls).toEqual([['browser-view:open-in-tab', 'https://b.example/']])
  })

  // Discarding a view closes its popups, e.g. halfway through an OAuth flow.
  describe('a pane with a popup open is not discarded', () => {
    const openPanes = async (ids: string[]) => {
      const m = await newManager()
      for (const id of ids) {
        m.open(win(), PAGE, id)
        vi.advanceTimersByTime(1) // distinct lastActiveAt
      }
      const handler = views()[0].webContents.setWindowOpenHandler.mock.calls[0][0]
      handler({ url: PAGE, disposition: 'new-window', features: '' }).createWindow({ webContents: {} })
      return m
    }
    const discarded = (m: Awaited<ReturnType<typeof newManager>>) =>
      m.getMetrics().filter((t) => t.state === 'discarded').map((t) => t.paneId)

    it('when idle; the timer starts over', async () => {
      const m = await openPanes(['p1'])
      m.background('p1')
      vi.advanceTimersByTime(5 * 60 * 1000)
      expect(discarded(m)).toEqual([])
      h.popups[0].listeners.get('closed')!()
      vi.advanceTimersByTime(5 * 60 * 1000)
      expect(discarded(m)).toEqual(['p1'])
    })

    it('over the background count; the next oldest goes instead', async () => {
      const m = await openPanes(['p1', 'p2', 'p3', 'p4'])
      for (const id of ['p1', 'p2', 'p3', 'p4']) m.background(id)
      expect(discarded(m)).toEqual(['p2'])
    })

    it('over the memory limit; the next oldest goes instead', async () => {
      const m = await openPanes(['p1', 'p2'])
      m.background('p1')
      m.background('p2')
      h.metrics = [{ pid: 1, memory: { workingSetSize: 600 * 1024 } }]
      vi.advanceTimersByTime(30_000)
      expect(discarded(m)).toEqual(['p2'])
    })
  })

  describe('destroy', () => {
    const discard = (m: Awaited<ReturnType<typeof newManager>>) => {
      m.background('p1')
      vi.advanceTimersByTime(5 * 60 * 1000)
    }

    it('destroys a view of the sending window', async () => {
      const m = await newManager()
      const w = win()
      m.open(w, PAGE, 'p1')
      m.destroy('p1', w)
      expect(views()[0].webContents.close).toHaveBeenCalled()
      expect(m.getMetrics()).toEqual([])
    })

    // A workspace moved to another window keeps its pane ids, and the old window removes it last.
    it('leaves a view and a snapshot of another window alone', async () => {
      const m = await newManager()
      const w = win()
      m.open(w, PAGE, 'p1')
      m.destroy('p1', win())
      expect(views()[0].webContents.close).not.toHaveBeenCalled()
      expect(m.getMetrics()).toHaveLength(1)
      discard(m)
      m.destroy('p1', win())
      expect(m.getMetrics()).toMatchObject([{ paneId: 'p1', state: 'discarded' }])
    })

    it('drops the snapshot of a discarded pane, so the id starts over', async () => {
      const m = await newManager()
      const w = win()
      m.open(w, PAGE, 'p1')
      views()[0].webContents.getURL.mockReturnValue('https://a.example/later')
      discard(m)
      m.destroy('p1', w)
      expect(m.getMetrics()).toEqual([])
      m.open(w, 'https://b.example/', 'p1')
      expect(views()[1].webContents.loadURL.mock.calls).toEqual([['https://b.example/']])
    })

    it('a closed window takes its snapshots along', async () => {
      const m = await newManager()
      const w = win()
      m.open(w, PAGE, 'p1')
      discard(m)
      m.cleanupForWindow(win())
      expect(m.getMetrics()).toHaveLength(1)
      m.cleanupForWindow(w)
      expect(m.getMetrics()).toEqual([])
    })
  })

  describe('the App page of a window is gone (a crash, a reload)', () => {
    const OFF = { x: -10000, y: -10000, width: 1, height: 1 }
    const placed = (i: number) => vi.mocked(views()[i].setBounds as never as ReturnType<typeof vi.fn>).mock.lastCall?.[0]

    it('its pages leave the screen without being closed; those of another window and of a mini window stay', async () => {
      const m = await newManager()
      const [w, other, mini] = [win(), win(), win()]
      m.open(w, PAGE, 'p1')
      m.open(w, PAGE, 'p2')
      m.open(other, PAGE, 'p3')
      m.open(mini, PAGE, 'mini', w)
      for (const id of ['p1', 'p2', 'p3', 'mini']) m.resize(id, { x: 10, y: 20, width: 300, height: 200 })
      m.backgroundForWindow(w)
      expect([0, 1, 2, 3].map(placed)).toEqual([OFF, OFF, { x: 10, y: 20, width: 300, height: 200 }, { x: 10, y: 20, width: 300, height: 200 }])
      expect(['p1', 'p2', 'p3', 'mini'].map((id) => m.getEntry(id)?.state)).toEqual(['background', 'background', 'active', 'active'])
      for (const v of views()) expect(v.webContents.close).not.toHaveBeenCalled()
    })

    it('the next page gets the same view back, and it is not loaded again', async () => {
      const m = await newManager()
      const w = win()
      m.open(w, PAGE, 'p1', undefined, PAGE)
      m.backgroundForWindow(w)
      m.open(w, PAGE, 'p1', undefined, PAGE)
      expect(m.getEntry('p1')?.state).toBe('active')
      expect(views()).toHaveLength(1)
      expect(views()[0].webContents.loadURL).toHaveBeenCalledTimes(1)
    })

    it('over the background count none is dropped: the next page takes back what it shows, and the count holds again after', async () => {
      const m = await newManager()
      const w = win()
      const ids = ['p1', 'p2', 'p3', 'p4', 'p5']
      for (const id of ids) { m.open(w, PAGE, id); vi.advanceTimersByTime(1000) }
      m.backgroundForWindow(w)
      expect(ids.filter((id) => m.getEntry(id))).toEqual(ids)
      for (const id of ids.slice(0, 4)) m.open(w, PAGE, id)
      expect(views()).toHaveLength(5)
      vi.advanceTimersByTime(30_000) // what the next page did not ask for is no longer waited for
      for (const id of ids.slice(0, 3)) m.background(id)
      expect(ids.filter((id) => m.getEntry(id))).toHaveLength(4)
    })

    it('until the next page had its time, neither another window nor the memory check drops one; after it they do', async () => {
      const m = await newManager()
      const [w, other] = [win(), win()]
      const ids = ['p1', 'p2', 'p3', 'p4']
      for (const id of ids) m.open(w, PAGE, id)
      m.open(other, PAGE, 'o1')
      vi.advanceTimersByTime(29_000)
      h.metrics = [{ pid: 1, memory: { workingSetSize: 600 * 1024 } }]
      m.backgroundForWindow(w)
      m.background('o1')
      expect(ids.filter((id) => m.getEntry(id))).toEqual(ids)
      m.open(other, PAGE, 'o1')
      vi.advanceTimersByTime(1000) // the memory check
      expect(ids.filter((id) => m.getEntry(id))).toEqual(ids)
      vi.advanceTimersByTime(30_000) // the next one
      expect(ids.filter((id) => m.getEntry(id))).toHaveLength(3)
    })

    it('one the next page took back is like any other again: the count holds at once', async () => {
      const m = await newManager()
      const w = win()
      const ids = ['p1', 'p2', 'p3', 'p4']
      for (const id of ids) m.open(w, PAGE, id)
      m.backgroundForWindow(w)
      for (const id of ids) m.open(w, PAGE, id)
      for (const id of ids) m.background(id)
      expect(ids.filter((id) => m.getEntry(id))).toHaveLength(3)
    })

    it('gives the keyboard back to the App, and a second time does nothing', async () => {
      const m = await newManager()
      const w = { ...(win() as object), isFocused: () => true } as never as { webContents: { focus: ReturnType<typeof vi.fn> } }
      m.open(w as never, PAGE, 'p1')
      m.backgroundForWindow(w as never)
      expect(w.webContents.focus).toHaveBeenCalledTimes(1)
      m.backgroundForWindow(w as never)
      expect(w.webContents.focus).toHaveBeenCalledTimes(1)
    })
  })

  // No app.getPath in this mock, so every download fails at once and leaves a row.
  describe('downloads', () => {
    const download = (wc: unknown) => {
      const event = { preventDefault: vi.fn() }
      const item = { getFilename: () => 'a.pdf', getURL: () => PAGE, getURLChain: () => [PAGE] }
      h.downloads[0](event, item, wc)
      return event.preventDefault
    }
    async function opened() {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const m = await newManager()
      const w = win()
      m.open(w, PAGE, 'p1')
      return { m, w, wc: views()[0].webContents, rows: () => m.downloads.rows('p1').length }
    }

    it('listens once on persist:browser, however many views open', async () => {
      const { m, w } = await opened()
      m.open(w, PAGE, 'p2')
      expect(h.downloads).toHaveLength(1)
    })

    it('takes a download of a view and of its popup, and nobody else\'s', async () => {
      const { wc, rows } = await opened()
      download(wc)
      const handler = wc.setWindowOpenHandler.mock.calls[0][0]
      const popupWc = handler({ url: PAGE, disposition: 'new-window', features: '' }).createWindow({ webContents: {} })
      download(popupWc)
      expect(rows()).toBe(2)
      expect(download(fakeContents())).toHaveBeenCalled()
      expect(rows()).toBe(2)
    })

    it('destroy forgets the rows only for the window that has the pane; discarding keeps them', async () => {
      const { m, w, wc, rows } = await opened()
      download(wc)
      m.destroy('p1', win())
      expect(rows()).toBe(1)
      m.background('p1')
      vi.advanceTimersByTime(5 * 60 * 1000)
      expect(m.getMetrics()).toMatchObject([{ state: 'discarded' }])
      m.destroy('p1', win())
      expect(rows()).toBe(1)
      m.destroy('p1', w)
      expect(rows()).toBe(0)
    })

    it('discarding and rebuilding the pane does not reset its count of starts', async () => {
      const { m, w, wc } = await opened()
      for (let i = 0; i < 10; i++) download(wc)
      // A fourth background view discards the oldest at once, inside the limit's 10 seconds.
      for (const id of ['p1', 'p2', 'p3', 'p4']) {
        m.open(w, PAGE, id)
        m.background(id)
      }
      expect(m.getMetrics()).toContainEqual(expect.objectContaining({ paneId: 'p1', state: 'discarded' }))
      m.open(w, PAGE, 'p1')
      const logged = vi.mocked(console.error).mock.calls.length
      // Over the limit is refused without a log; a start that was allowed fails here and logs.
      expect(download(views().at(-1)!.webContents)).toHaveBeenCalled()
      expect(vi.mocked(console.error).mock.calls).toHaveLength(logged)
    })

    it('pushes the rows to the window, also for a view rebuilt after a discard', async () => {
      const { m, w, wc } = await opened()
      const send = (w as unknown as { webContents: { send: ReturnType<typeof vi.fn> } }).webContents.send
      const sent = () => send.mock.calls.filter(([channel]) => channel === 'browser-view:state-update').at(-1)?.[2].downloads
      download(wc)
      expect(sent()).toEqual([{ id: 1, name: 'a.pdf', state: 'failed' }])
      m.background('p1')
      vi.advanceTimersByTime(5 * 60 * 1000)
      m.open(w, PAGE, 'p1')
      send.mockClear()
      views()[1].webContents.emit('did-start-loading')
      expect(sent()).toEqual([{ id: 1, name: 'a.pdf', state: 'failed' }])
    })

    it('says a pane is only a download each time it is asked, until the pane goes elsewhere', async () => {
      const { m, w } = await opened()
      const send = (w as unknown as { webContents: { send: ReturnType<typeof vi.fn> } }).webContents.send
      const said = () => { m.pushStateNow('p1'); return send.mock.calls.at(-1)?.[2].downloadOnly }
      expect(said()).toBeUndefined()
      m.getEntry('p1')!.downloadOnly = PAGE
      expect([said(), said()]).toEqual([PAGE, PAGE])
      m.navigate('p1', 'https://example.org/')
      expect(said()).toBeUndefined()
    })

    it('a download that ends after the page is gone pushes nothing and does not throw', async () => {
      const { m, w, rows } = await opened()
      const send = (w as unknown as { webContents: { send: ReturnType<typeof vi.fn> } }).webContents.send
      expect(rows()).toBe(0)
      send.mockClear()
      // What Electron leaves of a view whose webContents is destroyed.
      Object.defineProperty(m.getEntry('p1')!.view, 'webContents', { value: undefined, configurable: true })
      expect(() => m.pushStateNow('p1')).not.toThrow()
      expect(send).not.toHaveBeenCalled()
    })

    it('destroy of a live view forgets the rows', async () => {
      const { m, w, wc, rows } = await opened()
      download(wc)
      m.destroy('p1', w)
      expect(rows()).toBe(0)
    })

    it.each(['live', 'discarded'])('closing the window forgets the rows of its %s panes only', async (state) => {
      const { m, w, wc, rows } = await opened()
      download(wc)
      if (state === 'discarded') {
        m.background('p1')
        vi.advanceTimersByTime(5 * 60 * 1000)
      }
      expect(m.getMetrics()).toMatchObject([{ state: state === 'live' ? 'active' : state }])
      m.cleanupForWindow(win())
      expect(rows()).toBe(1)
      m.cleanupForWindow(w)
      expect(rows()).toBe(0)
    })
  })

  describe('loaded', () => {
    async function opened() {
      const m = await newManager()
      const w = win() as unknown as { webContents: { send: ReturnType<typeof vi.fn> } }
      m.open(w as never, PAGE, 'p1')
      const { emit, getURL } = views()[0].webContents
      const last = () => {
        m.pushStateNow('p1')
        return (w.webContents.send.mock.calls.at(-1)![2] as { loaded: { url: string } | null }).loaded?.url ?? null
      }
      const at = (url: string) => getURL.mockReturnValue(url)
      return { m, w, emit, at, last }
    }

    it('is null until something has loaded, also when the first load fails', async () => {
      const { emit, last } = await opened()
      expect(last()).toBeNull()
      emit('did-start-loading')
      emit('did-fail-load', {}, -102, 'ERR', PAGE, true)
      emit('did-stop-loading')
      expect(last()).toBeNull()
    })

    it('keeps the last successful one through a later failure', async () => {
      const { emit, at, last } = await opened()
      at('https://a.example/ok')
      emit('did-navigate')
      at('https://a.example/broken')
      emit('did-fail-load', {}, -102, 'ERR', 'https://a.example/broken', true)
      emit('did-stop-loading')
      expect(last()).toBe('https://a.example/ok')
    })

    it('follows in-page navigation of the main frame only', async () => {
      const { emit, at, last } = await opened()
      at('https://a.example/')
      emit('did-navigate')
      at('https://a.example/#one')
      emit('did-navigate-in-page', {}, 'https://a.example/#one', true)
      expect(last()).toBe('https://a.example/#one')
      at('https://a.example/#other')
      emit('did-navigate-in-page', {}, 'https://frame.example/', false)
      expect(last()).toBe('https://a.example/#one')
    })

    it('is null again for a discarded pane that has not loaded yet', async () => {
      const { m, w, emit, at } = await opened()
      at('https://a.example/ok')
      emit('did-navigate')
      m.background('p1')
      vi.advanceTimersByTime(5 * 60 * 1000)
      m.open(w as never, PAGE, 'p1')
      m.pushStateNow('p1')
      expect(w.webContents.send.mock.calls.at(-1)![2]).toMatchObject({ loaded: null })
    })

    // Told apart by the content url main knew at the time, so a late page of A is never taken for B's.
    it('names the content url each page was loaded for', async () => {
      const { m, w, emit, at } = await opened()
      const loaded = () => { m.pushStateNow('p1'); return (w.webContents.send.mock.calls.at(-1)![2] as { loaded: unknown }).loaded }
      at('https://a.example/later')
      emit('did-navigate')
      expect(loaded()).toEqual({ url: 'https://a.example/later', from: PAGE })
      m.navigate('p1', 'https://typed.example/')
      at('https://typed.example/')
      emit('did-navigate')
      expect(loaded()).toEqual({ url: 'https://typed.example/', from: PAGE }) // typed by the user: still this content's page
      m.navigate('p1', 'https://b.example/', 'https://b.example/')
      expect(loaded()).toMatchObject({ from: PAGE })
      emit('did-navigate')
      expect(loaded()).toMatchObject({ from: 'https://b.example/' })
    })

    it('reopening with another content url leaves the kept page; with the same one it does not', async () => {
      const { m, w } = await opened()
      const { loadURL } = views()[0].webContents
      m.open(w as never, 'https://a.example/later', 'p1', w as never, PAGE)
      expect(loadURL).toHaveBeenCalledTimes(1)
      m.open(w as never, 'https://b.example/', 'p1', w as never, 'https://b.example/')
      expect(loadURL.mock.calls.at(-1)).toEqual(['https://b.example/'])
    })

    it('an older SPA names no content url: what was kept is shown as it is', async () => {
      const { m, w, emit, at } = await opened()
      m.navigate('p1', 'https://b.example/')
      at('https://b.example/landed')
      emit('did-navigate')
      m.open(w as never, 'https://b.example/', 'p1')
      expect(views()[0].webContents.loadURL).toHaveBeenCalledTimes(2)
      m.background('p1')
      vi.advanceTimersByTime(5 * 60 * 1000)
      m.open(w as never, 'https://b.example/', 'p1')
      expect(views()[1].webContents.loadURL.mock.calls).toEqual([['https://b.example/landed']])
    })

    // A 204 leaves the old document in place, still running.
    it('content swapped to a url that never commits: the old page keeps its own content url, and is not what comes back', async () => {
      const { m, w, emit, at } = await opened()
      at('https://a.example/ok')
      emit('did-navigate')
      m.navigate('p1', 'https://b.example/', 'https://b.example/')
      at('https://a.example/ok#tick')
      emit('did-navigate-in-page', {}, 'https://a.example/ok#tick', true)
      m.pushStateNow('p1')
      expect(w.webContents.send.mock.calls.at(-1)![2]).toMatchObject({ loaded: { url: 'https://a.example/ok#tick', from: PAGE } })
      m.background('p1')
      vi.advanceTimersByTime(5 * 60 * 1000)
      m.open(w as never, 'https://b.example/', 'p1', w as never, 'https://b.example/')
      expect(views()[1].webContents.loadURL.mock.calls).toEqual([['https://b.example/']])
    })

    // Routers often write the same url twice, and by then the page's own url is the one asked for.
    it('an old page that takes the url of the swapped content by itself stays its own content\'s', async () => {
      const { m, w, emit, at } = await opened()
      const loaded = () => { m.pushStateNow('p1'); return (w.webContents.send.mock.calls.at(-1)![2] as { loaded: unknown }).loaded }
      at('https://a.example/ok')
      emit('did-navigate')
      m.navigate('p1', 'https://a.example/next', 'https://a.example/next')
      at('https://a.example/next')
      for (let i = 0; i < 2; i++) {
        emit('did-navigate-in-page', {}, 'https://a.example/next', true)
        expect(loaded()).toEqual({ url: 'https://a.example/next', from: PAGE })
      }
    })

    it.each([
      ['no fragment: asked of the server again', 'https://a.example/ok', false],
      ['a fragment of another page', 'https://a.example/other#one', false],
      ['a fragment, but an error page on show', 'https://a.example/ok#two', true],
    ])('a swap is not taken as loaded before it commits: %s', async (_name, url, failed) => {
      const { m, w, emit, at } = await opened()
      at('https://a.example/ok#one')
      emit('did-navigate')
      if (failed) emit('did-fail-load', {}, -102, 'ERR', 'https://a.example/broken', true)
      m.navigate('p1', url, url)
      m.pushStateNow('p1')
      expect(w.webContents.send.mock.calls.at(-1)![2]).toMatchObject({ loaded: { url: 'https://a.example/ok#one', from: PAGE } })
    })

    // Same document, so did-navigate never fires; the url asked for is written without its trailing slash.
    it('content swapped to another fragment of the page: the page is the new content\'s', async () => {
      const { m, w, emit, at } = await opened()
      at('https://a.example/#one')
      emit('did-navigate')
      m.navigate('p1', 'https://a.example#two', 'https://a.example#two')
      at('https://a.example/#two')
      emit('did-navigate-in-page', {}, 'https://a.example/#two', true)
      m.pushStateNow('p1')
      expect(w.webContents.send.mock.calls.at(-1)![2]).toMatchObject({ loaded: { url: 'https://a.example/#two', from: 'https://a.example#two' } })
      at('https://a.example/#later')
      emit('did-navigate-in-page', {}, 'https://a.example/#later', true)
      m.pushStateNow('p1')
      expect(w.webContents.send.mock.calls.at(-1)![2]).toMatchObject({ loaded: { url: 'https://a.example/#later', from: 'https://a.example#two' } })
    })

    it('a snapshot reopened without a content url keeps the one it had', async () => {
      const { m, w, emit, at } = await opened()
      at('https://a.example/later')
      emit('did-navigate')
      m.background('p1')
      vi.advanceTimersByTime(5 * 60 * 1000)
      m.open(w as never, 'https://a.example/later', 'p1')
      views()[1].webContents.emit('did-navigate')
      m.pushStateNow('p1')
      expect(w.webContents.send.mock.calls.at(-1)![2]).toMatchObject({ loaded: { from: PAGE } })
    })

    it('a snapshot of another content url is not used', async () => {
      const { m, w } = await opened()
      m.background('p1')
      vi.advanceTimersByTime(5 * 60 * 1000)
      m.open(w as never, 'https://b.example/', 'p1', w as never, 'https://b.example/')
      expect(views()[1].webContents.loadURL.mock.calls).toEqual([['https://b.example/']])
    })
  })

  // #4465: the content is B, but the page that commits is one of A's.
  describe.each([['a pane without a host', undefined], ['a host pane', 'hostA']])('content swapped, then not waited for: %s', (_kind, hostId) => {
    const A = 'http://localhost:3000/'
    const B = 'http://localhost:4000/'
    const flush = () => vi.advanceTimersByTimeAsync(0)
    async function swapped() {
      const m = await newManager()
      const w = win() as unknown as { webContents: { send: ReturnType<typeof vi.fn> } }
      m.open(w as never, A, 'p1', w as never, A, hostId)
      await flush()
      const wc = views()[0].webContents
      wc.canGoBack.mockReturnValue(true)
      wc.canGoForward.mockReturnValue(true)
      const commit = (url: string) => { wc.getURL.mockReturnValue(url); wc.emit('did-navigate') }
      commit(A)
      let reject: (err: unknown) => void = () => {}
      wc.loadURL.mockImplementationOnce(() => new Promise<void>((_resolve, no) => { reject = no }))
      m.navigate('p1', B, B)
      await flush()
      expect(wc.loadURL).toHaveBeenLastCalledWith(B)
      return {
        m, commit,
        // As Electron does: always before the page that took over commits.
        ends: async (errno: number) => { reject({ errno }); await flush() },
        fails: async () => { wc.emit('did-fail-load', {}, -102, 'ERR', B, true); reject({ errno: -102 }); await flush() },
        loaded: () => { m.pushStateNow('p1'); return (w.webContents.send.mock.calls.at(-1)![2] as { loaded: unknown }).loaded },
      }
    }
    type Swapped = Awaited<ReturnType<typeof swapped>>

    it.each<[string, (s: Swapped) => unknown]>([
      ['back', ({ m, ends }) => { m.goBack('p1'); return ends(-3) }],
      ['forward', ({ m, ends }) => { m.goForward('p1'); return ends(-3) }],
      ['stop, then reload', async ({ m, ends }) => { m.stop('p1'); m.reload('p1'); await ends(-2) }],
      ['reload', ({ m, ends }) => { m.reload('p1'); return ends(-3) }],
      ['a link of the old page', ({ ends }) => ends(-3)],
      ['a 204, then a link of the old page', ({ ends }) => ends(-2)],
      ['a failure, then back', async ({ m, fails }) => { await fails(); m.goBack('p1') }],
    ])('%s: the page stays the old content\'s', async (_name, act) => {
      const s = await swapped()
      await act(s)
      s.commit(`${A}old`)
      expect(s.loaded()).toEqual({ url: `${A}old`, from: A })
    })

    it('a failure, then a retry: the page is the new content\'s', async () => {
      const s = await swapped()
      await s.fails()
      s.m.reload('p1')
      s.commit(B)
      expect(s.loaded()).toEqual({ url: B, from: B })
    })

    it.each<[string, (s: Swapped) => void]>([
      ['a stop', ({ m }) => m.stop('p1')],
      ['a retry that is stopped', ({ m }) => { m.reload('p1'); m.stop('p1') }],
    ])('a failure, then %s, then a retry: the page is the new content\'s', async (_name, act) => {
      const s = await swapped()
      await s.fails()
      act(s)
      s.m.reload('p1')
      s.commit(B)
      expect(s.loaded()).toEqual({ url: B, from: B })
    })

    it('a failure, then another content stopped, then a retry: the page is not that other content\'s', async () => {
      const s = await swapped()
      await s.fails()
      s.m.navigate('p1', `${B}2`, `${B}2`)
      await flush()
      s.m.stop('p1')
      s.m.reload('p1')
      s.commit(B)
      expect(s.loaded()).toEqual({ url: B, from: B })
    })

    it('an address typed afterwards is the new content\'s', async () => {
      const s = await swapped()
      s.m.goBack('p1')
      await s.ends(-3)
      s.commit(A)
      s.m.navigate('p1', `${B}typed`)
      await flush()
      s.commit(`${B}typed`)
      expect(s.loaded()).toEqual({ url: `${B}typed`, from: B })
    })

    it('a second swap is not undone by the end of the first', async () => {
      const s = await swapped()
      s.m.navigate('p1', `${B}2`, `${B}2`)
      await flush()
      await s.ends(-3)
      s.commit(`${B}2`)
      expect(s.loaded()).toEqual({ url: `${B}2`, from: `${B}2` })
    })
  })

  describe('find', () => {
    const cmdF = () => {
      const event = { preventDefault: vi.fn() }
      views().at(-1)!.webContents.emit('before-input-event', event, { type: 'keyDown', meta: true, key: 'f', code: 'KeyF' })
      return event.preventDefault
    }

    it('pushes the result with the view state', async () => {
      const m = await newManager()
      const w = win() as unknown as { webContents: { send: ReturnType<typeof vi.fn> } }
      m.open(w as never, PAGE, 'p1')
      const sent = () => (w.webContents.send.mock.calls.at(-1)![2] as { find: unknown }).find
      m.pushStateNow('p1')
      expect(sent()).toBeNull()
      m.getEntry('p1')!.find.find('a', true)
      views()[0].webContents.emit('found-in-page', {}, { requestId: 1, activeMatchOrdinal: 2, matches: 3 })
      expect(sent()).toEqual({ active: 2, matches: 3 })
      m.getEntry('p1')!.find.find('', true)
      expect(sent()).toBeNull()
    })

    it('tells the App when the keyboard goes to the page, until the view is gone', async () => {
      const m = await newManager()
      const w = win() as unknown as { webContents: { send: ReturnType<typeof vi.fn> } }
      m.open(w as never, PAGE, 'p1')
      const { emit } = views()[0].webContents
      emit('focus')
      expect(w.webContents.send.mock.calls).toEqual([['browser-view:focused', 'p1']])
      m.destroy('p1', w as never)
      emit('focus')
      expect(w.webContents.send).toHaveBeenCalledTimes(1)
    })

    it('asks the owning page for its find bar on Cmd-F', async () => {
      const m = await newManager()
      const w = win() as unknown as { webContents: { send: ReturnType<typeof vi.fn>; focus: ReturnType<typeof vi.fn> } }
      m.open(w as never, PAGE, 'p1')
      expect(cmdF()).toHaveBeenCalled()
      expect(w.webContents.focus).toHaveBeenCalled()
      expect(w.webContents.send.mock.calls).toEqual([['browser-view:find-requested', 'p1']])
    })

    it('leaves Cmd-F to the page in a mini window', async () => {
      const m = await newManager()
      const w = win() as unknown as { webContents: { send: ReturnType<typeof vi.fn> } }
      m.open(w as never, PAGE, 'mini-1', win())
      expect(cmdF()).not.toHaveBeenCalled()
      expect(w.webContents.send).not.toHaveBeenCalled()
    })
  })

  describe('load errors', () => {
    const URL_ = 'http://localhost:1/'
    const ERR = { code: -102, url: URL_ }

    async function opened() {
      const m = await newManager()
      const w = win() as unknown as { webContents: { send: ReturnType<typeof vi.fn> } }
      m.open(w as never, URL_, 'p1')
      const view = views()[0]
      const { emit } = view.webContents
      const fail = (code: number, isMainFrame = true) => emit('did-fail-load', {}, code, 'ERR', URL_, isMainFrame)
      const sent = () => w.webContents.send.mock.calls.map((c) => (c[2] as { error: unknown }).error)
      return { m, w, view, emit, fail, sent }
    }

    it('sends error: null while nothing has failed', async () => {
      const { emit, sent } = await opened()
      emit('did-start-loading')
      expect(sent()).toEqual([null])
    })

    it('a main-frame failure is pushed once and hides the view', async () => {
      const { view, fail, sent } = await opened()
      fail(-102)
      expect(sent()).toEqual([ERR])
      expect(view.setVisible.mock.calls).toEqual([[false]])
    })

    it.each([['an aborted load', -3, true], ['a subframe failure', -102, false]])('ignores %s', async (_name, code, isMainFrame) => {
      const { view, fail, sent } = await opened()
      fail(code, isMainFrame)
      expect(sent()).toEqual([])
      expect(view.setVisible).not.toHaveBeenCalled()
    })

    it('a load that starts and stops without navigating keeps the error', async () => {
      const { view, emit, fail, sent } = await opened()
      fail(-102)
      emit('did-start-loading')
      emit('did-stop-loading')
      expect(sent()).toEqual([ERR, ERR, ERR])
      expect(view.setVisible.mock.calls).toEqual([[false]])
    })

    it('a navigation clears the error and shows the view', async () => {
      const { view, emit, fail, sent } = await opened()
      fail(-102)
      emit('did-navigate')
      expect(sent()).toEqual([ERR, null])
      expect(view.setVisible.mock.calls).toEqual([[false], [true]])
    })

    it('a backgrounded and reopened pane still reports the error', async () => {
      const { m, fail, sent } = await opened()
      fail(-102)
      m.background('p1')
      m.open(win(), URL_, 'p1')
      m.pushStateNow('p1')
      expect(sent()).toEqual([ERR, ERR])
    })

    // A reload that answers 204 fires neither did-fail-load nor did-navigate, so the error has to survive the discard.
    it('a discarded pane comes back with its error, and retry loads the failed url', async () => {
      const { m, fail, sent } = await opened()
      fail(-102)
      m.background('p1')
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
      const w = win() as unknown as { webContents: { send: ReturnType<typeof vi.fn> } }
      m.open(w as never, URL_, 'p1')
      const view = views()[1]
      expect(view.setVisible.mock.calls).toEqual([[false]])
      m.pushStateNow('p1')
      expect(w.webContents.send.mock.calls[0][2]).toMatchObject({ error: ERR })
      expect(sent()).toEqual([ERR])

      view.webContents.getURL.mockReturnValue('') // nothing has committed: reload() would do nothing
      m.reload('p1')
      expect(view.webContents.loadURL.mock.calls).toEqual([[URL_], [URL_]])
      view.webContents.emit('did-navigate')
      expect(view.setVisible).toHaveBeenLastCalledWith(true)
    })

    it('destroy removes every listener it added', async () => {
      const { m, w, emit, fail, sent } = await opened()
      m.destroy('p1', w as never)
      fail(-102)
      emit('did-navigate')
      expect(sent()).toEqual([])
    })
  })

  describe('host pane', () => {
    const DEV = 'http://localhost:3000/'
    const DEV2 = 'http://localhost:4000/'
    const flush = () => vi.advanceTimersByTimeAsync(0)
    const loads = (i = 0) => views()[i].webContents.loadURL.mock.calls.map(([url]) => url)
    type Sends = { webContents: { send: ReturnType<typeof vi.fn> } }
    /** Every prepare() from here on waits to be answered, in the order asked. */
    function held() {
      const answers: ((result: unknown) => void)[] = []
      h.hosts.prepare.mockImplementation(() => new Promise((resolve) => answers.push(resolve)))
      return async (i: number, result: unknown = { ok: true }) => { answers[i](result); await flush() }
    }
    async function opened(url = DEV, hostId = 'hostA') {
      const m = await newManager()
      const w = win() as unknown as Sends
      const open = (to = url, host: string | undefined = hostId) => m.open(w as never, to, 'p1', w as never, undefined, host || undefined)
      open()
      const view = views()[0]
      const state = () => { m.pushStateNow('p1'); return w.webContents.send.mock.calls.at(-1)![2] as Record<string, unknown> }
      const discard = () => { m.background('p1'); vi.advanceTimersByTime(5 * 60 * 1000) }
      return { m, w, open, view, wc: view.webContents, emit: view.webContents.emit, state, discard }
    }

    it.each([DEV, PAGE])('loads %s only once the host is ready, in the host\'s own session', async (url) => {
      const answer = held()
      const { view, state } = await opened(url)
      const { hostPartition } = await import('./browser-host-session')
      const partition = hostPartition('hostA')
      expect(view.options).toMatchObject({ webPreferences: { partition } })
      expect(h.calls).toEqual([`request-handler ${partition}`, `check-handler ${partition}`, 'view'])
      expect(h.hosts.prepare.mock.calls).toEqual([['hostA']])
      expect(loads()).toEqual([])
      expect(state()).toMatchObject({ isLoading: true })
      await answer(0)
      expect(loads()).toEqual([url])
      expect(state()).toMatchObject({ isLoading: false, error: null })
    })

    // Lead's condition: never a direct connection, nor persist:browser, after a refusal.
    it.each([['port-closed', -102], ['host-offline', -2], ['unauthorized', -2], ['unsupported', -2], ['host-missing', -2], ['other', -2], ['rejected', -2]])(
      'never loads when prepare says %s, and retry asks again', async (reason, code) => {
        if (reason === 'rejected') h.hosts.prepare.mockRejectedValue(new Error('x'))
        else h.hosts.prepare.mockResolvedValue({ ok: false, reason })
        const { m, wc, view, state } = await opened(PAGE)
        await flush()
        const error = { code, url: PAGE, reason: reason === 'rejected' ? 'other' : reason }
        expect(state()).toMatchObject({ error, isLoading: false })
        expect(view.setVisible).toHaveBeenLastCalledWith(false)
        m.navigate('p1', DEV)
        await flush()
        m.reload('p1')
        await flush()
        expect(h.hosts.prepare).toHaveBeenCalledTimes(3)
        expect(loads()).toEqual([])
        expect(wc.reload).not.toHaveBeenCalled()
      })

    it('retry loads the url that failed, not the page still in the view', async () => {
      const { m, wc, state, emit } = await opened()
      await flush()
      emit('did-navigate')
      h.hosts.prepare.mockResolvedValueOnce({ ok: false, reason: 'port-closed' })
      m.navigate('p1', DEV2)
      await flush()
      m.reload('p1')
      await flush()
      expect(loads()).toEqual([DEV, DEV2])
      expect(wc.reload).not.toHaveBeenCalled()
      expect(state().error).toMatchObject({ url: DEV2 })
      emit('did-navigate')
      m.reload('p1')
      expect(wc.reload).toHaveBeenCalledTimes(1)
    })

    type Opened = Awaited<ReturnType<typeof opened>>
    const back = ({ m, wc }: Opened) => { wc.canGoBack.mockReturnValue(true); m.goBack('p1') }
    const forward = ({ m, wc }: Opened) => { wc.canGoForward.mockReturnValue(true); m.goForward('p1') }
    it.each<[string, (o: Opened) => void]>([
      ['stop', ({ m }) => m.stop('p1')],
      ['going back', back],
      ['going forward', forward],
      ['closing the pane', ({ m, w }) => m.destroy('p1', w as never)],
      ['closing the window', ({ m, w }) => m.cleanupForWindow(w as never)],
      ['quitting', ({ m }) => m.destroyAll()],
      ['discarding', ({ discard }) => discard()],
    ])('%s drops the load being waited for', async (_name, act) => {
      const answer = held()
      const o = await opened()
      act(o)
      await answer(0)
      await answer(0, { ok: false, reason: 'other' })
      expect(loads()).toEqual([])
      expect(o.view.setVisible).not.toHaveBeenCalled()
    })

    it.each<[string, (o: Opened) => void, string]>([
      ['two navigations', ({ m }) => m.navigate('p1', DEV2), DEV2],
      ['stop then navigate', ({ m }) => { m.stop('p1'); m.navigate('p1', DEV2) }, DEV2],
      ['stop then reload', ({ m }) => { m.stop('p1'); m.reload('p1') }, DEV],
      ['reload while waiting', ({ m }) => m.reload('p1'), DEV],
    ])('%s: only the last intent loads or fails', async (_name, act, url) => {
      const answer = held()
      const o = await opened()
      act(o)
      await answer(0, { ok: false, reason: 'other' })
      expect(o.state()).toMatchObject({ error: null, isLoading: true })
      await answer(1)
      expect(loads()).toEqual([url])
    })

    it('reads 0.0.0.0 as the host\'s localhost when a view opens, from a snapshot too, but not without a host', async () => {
      const ANY = 'http://0.0.0.0:3000/'
      const { wc, emit, open, discard } = await opened(ANY)
      await flush()
      expect(loads()).toEqual([DEV])
      wc.getURL.mockReturnValue(ANY) // the page sent itself there
      emit('did-navigate')
      discard()
      open()
      await flush()
      expect(loads(1)).toEqual([DEV])
      h.views.length = 0
      await opened(ANY, '')
      expect(loads()).toEqual([ANY])
    })

    it('a later url that never commits does not take over the failure shown, and is what retry asks for', async () => {
      h.hosts.prepare.mockResolvedValueOnce({ ok: false, reason: 'port-closed' })
      const { m, open, state, discard } = await opened()
      await flush()
      m.navigate('p1', DEV2) // answers 204: no commit, no failure
      await flush()
      expect(state().error).toMatchObject({ url: DEV, code: -102, reason: 'port-closed' })
      m.reload('p1')
      await flush()
      discard()
      open()
      await flush()
      expect([loads(0), loads(1)]).toEqual([[DEV2, DEV2], [DEV2]])
    })

    it('an earlier failure clears when the fragment asked for moves the page still in the view, and only then', async () => {
      const { m, view, state, emit } = await opened()
      await flush()
      emit('did-navigate')
      h.hosts.prepare.mockResolvedValueOnce({ ok: false, reason: 'port-closed' })
      m.navigate('p1', DEV2, DEV2)
      await flush()
      emit('did-navigate-in-page', {}, `${DEV}#own`, true)
      m.navigate('p1', `${DEV}#section`, `${DEV}#section`)
      await flush()
      emit('did-navigate-in-page', {}, `${DEV}#other`, true)
      expect(state().error).toMatchObject({ url: DEV2 })
      expect(view.setVisible).toHaveBeenLastCalledWith(false)
      emit('did-navigate-in-page', {}, `${DEV}#section`, true)
      expect(state()).toMatchObject({ error: null, loaded: { url: `${DEV}#section`, from: `${DEV}#section` } })
      expect(view.setVisible).toHaveBeenLastCalledWith(true)
    })

    it('a fragment asked for on the proxy\'s refusal page asks the host again, and one it takes itself does nothing', async () => {
      const { m, wc, view, state, emit } = await opened()
      await flush()
      emit('did-navigate')
      const { loaded } = state()
      h.hosts.reasonOf.mockReturnValueOnce('port-closed')
      emit('did-navigate')
      emit('did-navigate-in-page', {}, `${DEV}#own`, true)
      expect(wc.reload).not.toHaveBeenCalled()
      m.navigate('p1', `${DEV}#a`)
      await flush()
      emit('did-navigate-in-page', {}, `${DEV}#a`, true)
      expect(wc.reload).toHaveBeenCalledTimes(1)
      expect(state()).toMatchObject({ error: { reason: 'port-closed' }, loaded })
      expect(view.setVisible).toHaveBeenLastCalledWith(false)
    })

    it('an older failure with the same code does not make a 204 pass for a failure', async () => {
      const { m, wc, state, emit } = await opened()
      await flush()
      wc.getURL.mockReturnValue(DEV)
      emit('did-navigate')
      h.hosts.prepare.mockResolvedValueOnce({ ok: false, reason: 'other' })
      m.navigate('p1', DEV2, DEV2)
      await flush()
      wc.loadURL.mockRejectedValueOnce({ errno: -2 })
      m.navigate('p1', `${DEV2}c`, `${DEV2}c`)
      await flush()
      wc.getURL.mockReturnValue(`${DEV}next`)
      emit('did-navigate')
      expect(state().loaded).toEqual({ url: `${DEV}next`, from: DEV })
    })

    describe('content swapped, then back to an old page the host refuses', () => {
      async function refusedOld() {
        const o = await opened()
        await flush()
        o.wc.getURL.mockReturnValue(DEV)
        o.emit('did-navigate')
        o.m.navigate('p1', DEV2, DEV2)
        await flush()
        back(o)
        h.hosts.reasonOf.mockReturnValueOnce('port-closed')
        o.emit('did-navigate')
        expect(o.state().error).toMatchObject({ url: DEV })
        return o
      }

      it.each<[string, (o: Opened) => void]>([
        ['a retry', () => {}],
        ['a retry while one waits', ({ m }) => m.reload('p1')],
        ['a retry after a stopped one', ({ m }) => { m.reload('p1'); m.stop('p1') }],
      ])('%s: the page stays the old content\'s', async (_name, act) => {
        const o = await refusedOld()
        act(o)
        o.m.reload('p1')
        await flush()
        expect(loads().at(-1)).toBe(DEV)
        o.emit('did-navigate')
        expect(o.state().loaded).toEqual({ url: DEV, from: DEV })
      })

      it('discarded while the content is asked for again, that failure does not come back as the content\'s', async () => {
        const o = await refusedOld()
        const answer = held()
        o.m.navigate('p1', DEV2)
        o.discard()
        o.open(DEV2)
        expect(o.state().error).toBeNull()
        o.m.stop('p1')
        views()[1].webContents.getURL.mockReturnValue('')
        o.m.reload('p1')
        await answer(2)
        expect(loads(1)).toEqual([DEV2])
      })

      it('a retry of a url with a fragment, which only moves within the refusal: the page that then comes stays the old content\'s', async () => {
        const o = await refusedOld()
        const url = `${DEV}#a`
        o.wc.getURL.mockReturnValue(url)
        h.hosts.reasonOf.mockReturnValueOnce('port-closed')
        o.emit('did-navigate')
        let reject: (err: unknown) => void = () => {}
        o.wc.loadURL.mockImplementationOnce(() => new Promise<void>((_resolve, no) => { reject = no }))
        o.m.reload('p1')
        await flush()
        o.emit('did-navigate-in-page', {}, url, true)
        expect(o.wc.reload).toHaveBeenCalledTimes(1)
        reject({ errno: -3 })
        await flush()
        o.emit('did-navigate')
        expect(o.state().loaded).toEqual({ url, from: DEV })
      })

      it('discarded and reopened, it shows the content, not that failure', async () => {
        const o = await refusedOld()
        o.discard()
        o.open(DEV2)
        await flush()
        expect(loads(1)).toEqual([DEV2])
        o.m.pushStateNow('p1')
        expect(o.state().error).toBeNull()
      })
    })

    // Electron ends that load as replaced once the document is asked for again.
    it.each([['nothing before it', false], ['another content\'s page before it', true]])('the page that then comes is the content\'s, with %s', async (_name, before) => {
      const { m, wc, state, emit } = await opened()
      await flush()
      if (before) emit('did-navigate')
      h.hosts.reasonOf.mockReturnValueOnce('port-closed')
      if (before) m.navigate('p1', DEV2, DEV2)
      await flush()
      wc.getURL.mockReturnValue(DEV2)
      emit('did-navigate')
      let reject: (err: unknown) => void = () => {}
      wc.loadURL.mockImplementationOnce(() => new Promise<void>((_resolve, no) => { reject = no }))
      m.navigate('p1', `${DEV2}#a`, `${DEV2}#a`)
      await flush()
      emit('did-navigate-in-page', {}, `${DEV2}#a`, true)
      expect(wc.reload).toHaveBeenCalledTimes(1)
      reject({ errno: -3 })
      await flush()
      emit('did-navigate')
      expect(state().loaded).toMatchObject({ from: `${DEV2}#a` })
    })

    it('discarding while waiting keeps the new target and the host', async () => {
      const answer = held()
      const { m, open, discard } = await opened()
      await answer(0)
      m.navigate('p1', DEV2)
      discard()
      open()
      await answer(1)
      await answer(2)
      expect(loads(0)).toEqual([DEV])
      expect(loads(1)).toEqual([DEV2])
      expect(views()[1].options).toEqual(views()[0].options)
    })

    it('stops the running load first, and a page committing during the wait stays the old content\'s', async () => {
      const answer = held()
      const { m, wc, state, emit } = await opened()
      emit('did-navigate')
      expect(state().loaded).toBeNull()
      emit('did-navigate-in-page', {}, DEV, true)
      expect(state().loaded).toBeNull()
      await answer(0)
      emit('did-navigate')
      wc.stop.mockClear()
      m.navigate('p1', DEV2, DEV2)
      expect(wc.stop).toHaveBeenCalledTimes(1)
      emit('did-navigate')
      expect(state().loaded).toMatchObject({ from: DEV })
    })

    it('the url asked for is what leaves the pane while it waits or has failed', async () => {
      const answer = held()
      const { MiniWindowManager } = await import('./mini-browser-window')
      const { showBrowserMenu } = await import('./browser-view-menu')
      const { m, w, emit } = await opened()
      await answer(0)
      emit('did-navigate')
      const entry = m.getEntry('p1')!
      m.navigate('p1', DEV2)
      const mini = { open: vi.fn(), moveToTab: vi.fn() }
      entry.window = entry.tabWindow = { ...(w as object), getContentBounds: () => ({ width: 9, height: 9 }) } as never
      showBrowserMenu(entry, entry.window, { x: 1, y: 1 }, undefined, mini as never, h.openExternal)
      h.template.find((i) => i.label === 'Open in mini browser')!.click!()
      expect(mini.open.mock.calls).toEqual([[entry.window, DEV2, 'hostA']])
      expect(m.getCurrentState('p1')?.url).toBe(DEV2)
      await answer(1, { ok: false, reason: 'other' })
      expect(m.getCurrentState('p1')?.url).toBe(DEV2)

      const parent = win() as unknown as Sends
      const minis = new MiniWindowManager(m, () => [parent as never], () => 1)
      minis.open(parent as never, DEV, 'hostA')
      expect(m.getEntry('mini-1')?.hostId).toBe('hostA')
      minis.moveToTab('mini-1')
      expect(parent.webContents.send.mock.calls).toEqual([['browser-view:open-in-tab', DEV, 'hostA', expect.any(String)]])
    })

    it('the system browser is off for a loopback page, also if it became one after the menu opened', async () => {
      const { showBrowserMenu } = await import('./browser-view-menu')
      const { m, wc } = await opened(PAGE)
      await flush()
      const window = { getContentBounds: () => ({ width: 9, height: 9 }) }
      const entry = m.getEntry('p1')!
      entry.window = window as never
      const item = () => {
        showBrowserMenu(entry, window as never, { x: 1, y: 1 }, undefined, {} as never, h.openExternal)
        return h.template[0]
      }
      const external = item()
      expect(external.enabled).toBe(true)
      wc.getURL.mockReturnValue(DEV)
      external.click!()
      expect(h.openExternal).not.toHaveBeenCalled()
      expect(item().enabled).toBe(false)
    })

    it('refuses https loopback without asking the host or loading', async () => {
      const { m, view, state } = await opened('https://localhost:8443/')
      const error = { code: -2, url: 'https://localhost:8443/', reason: 'https-loopback' }
      expect(state()).toMatchObject({ error, isLoading: false })
      m.reload('p1')
      await flush()
      expect(h.hosts.prepare).not.toHaveBeenCalled()
      expect(loads()).toEqual([])
      expect(view.setVisible).toHaveBeenLastCalledWith(false)
    })

    it('reports a redirect into https loopback the same way', async () => {
      const { state, emit } = await opened()
      emit('did-fail-load', {}, -111, 'ERR', 'https://localhost/', true)
      expect(state().error).toEqual({ code: -2, url: 'https://localhost/', reason: 'https-loopback' })
    })

    it('shows the proxy\'s 502 as an error, and a dev server\'s own 502 as a page', async () => {
      const { view, state, emit } = await opened()
      await flush()
      h.hosts.reasonOf.mockReturnValueOnce('port-closed')
      emit('did-navigate', {}, DEV, 502, 'proxy words')
      expect(h.hosts.reasonOf).toHaveBeenCalledWith('hostA', 'proxy words')
      expect(state()).toMatchObject({ error: { code: -102, url: DEV, reason: 'port-closed' }, loaded: null })
      expect(view.setVisible).toHaveBeenLastCalledWith(false)
      emit('did-navigate', {}, DEV, 502, 'Bad Gateway')
      expect(state()).toMatchObject({ error: null, loaded: { url: DEV } })
      expect(view.setVisible).toHaveBeenLastCalledWith(true)
    })

    it.each([['another host', 'hostB'], ['no host', '']])('reopened with %s, the old view or snapshot is not reused', async (_name, host) => {
      const { open, wc, discard, m } = await opened()
      await flush()
      open(DEV, host)
      await flush()
      expect(wc.close).toHaveBeenCalled()
      expect(loads(1)).toEqual([DEV])
      discard()
      views()[1].webContents.getURL.mockReturnValue(DEV2)
      open(PAGE, 'hostA')
      await flush()
      expect(loads(2)).toEqual([PAGE])
      expect(m.getEntry('p1')?.hostId).toBe('hostA')
    })

    it('a page\'s new tab keeps the host for loopback only', async () => {
      const { m, w } = await opened()
      const entry = m.getEntry('p1')!
      m.openTab(entry, DEV2)
      m.openTab(entry, PAGE)
      expect(w.webContents.send.mock.calls.filter(([c]) => c === 'browser-view:open-in-tab')).toEqual([
        ['browser-view:open-in-tab', DEV2, 'hostA'], ['browser-view:open-in-tab', PAGE],
      ])
    })

    it.each([['its host\'s localhost in a host pane', 'hostA', 'http://localhost:3000/a'], ['as written in any other', '', 'http://0.0.0.0:3000/a']])(
      '0.0.0.0 in a new tab or the address bar is %s', async (_name, host, url) => {
        const { m, w } = await opened(PAGE, host)
        const tab = { isDestroyed: () => false, webContents: { send: vi.fn() } }
        const entry = m.getEntry('p1')!
        entry.tabWindow = tab as never
        m.openTab(entry, 'http://0.0.0.0:3000/a')
        expect(tab.webContents.send.mock.calls).toEqual([['browser-view:open-in-tab', url, ...(host ? [host] : [])]])
        m.navigate('p1', 'http://0.0.0.0:3000/a')
        await flush()
        expect(loads().at(-1)).toBe(url)
        expect(entry.url).toBe(url)
        tab.isDestroyed = () => true
        entry.url = ''
        m.openTab(entry, 'http://0.0.0.0:3000/a')
        expect(entry.url).toBe(url)
        expect(w.webContents.send).not.toHaveBeenCalledWith('browser-view:open-in-tab', expect.anything())
      })

    it('takes downloads like any pane', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const { m, wc } = await opened()
      const item = { getFilename: () => 'a.pdf', getURL: () => DEV, getURLChain: () => [DEV] }
      h.hostDownloads[0]({ preventDefault: vi.fn() }, item, wc)
      expect(m.downloads.rows('p1')).toHaveLength(1)
    })

    it('a pane without a host never asks about one', async () => {
      const { m, emit } = await opened(DEV, '')
      const entry = m.getEntry('p1')!
      m.navigate('p1', 'https://localhost/')
      m.reload('p1')
      emit('did-navigate', {}, DEV, 502, 'x')
      emit('did-fail-load', {}, -102, 'ERR', 'https://localhost/', true)
      expect(entry.error).toEqual({ code: -102, url: 'https://localhost/' })
      expect(h.hosts.prepare).not.toHaveBeenCalled()
      expect(h.hosts.reasonOf).not.toHaveBeenCalled()
    })
  })

  describe('picking ends when the view can no longer be picked from', () => {
    const PICKED_PAGE = 'https://a.example/'
    async function picking() {
      const m = await newManager()
      const w = win()
      m.open(w, PICKED_PAGE, 'p1')
      const wc = views().at(-1)!.webContents
      const pick = m.getEntry('p1')!.pick
      expect(pick.start()).toBe(true)
      return { m, w, wc, pick }
    }

    it.each([
      ['the view goes to the background', (s: Awaited<ReturnType<typeof picking>>) => s.m.background('p1')],
      ['the view is destroyed', (s: Awaited<ReturnType<typeof picking>>) => s.m.destroy('p1', s.w)],
      ['a load fails', (s: Awaited<ReturnType<typeof picking>>) => s.wc.emit('did-fail-load', {}, -105, '', PICKED_PAGE, true)],
    ])('%s', async (_what, happen) => {
      const s = await picking()
      happen(s)
      expect(s.pick.active).toBe(false)
      expect(s.wc.send.mock.calls.at(-1)).toEqual(['browser-view:pick-stop'])
    })

    it('says when a pick can start: not while a host is waited for, nor on a failed page', async () => {
      const m = await newManager()
      const w = win()
      const { send } = (w as unknown as { webContents: { send: ReturnType<typeof vi.fn> } }).webContents
      const pickable = () => send.mock.calls.filter(([channel]) => channel === 'browser-view:state-update').at(-1)?.[2].pickable
      m.open(w, 'http://localhost:3000/', 'p1', undefined, undefined, 'hostA')
      await vi.advanceTimersByTimeAsync(0)
      m.pushStateNow('p1')
      expect(pickable()).toBe(true)
      h.hosts.prepare.mockReturnValue(new Promise(() => {}))
      m.navigate('p1', 'http://localhost:3001/')
      expect(pickable()).toBe(false)
      m.stop('p1')
      expect(pickable()).toBe(true)
      views().at(-1)!.webContents.emit('did-fail-load', {}, -105, '', 'http://localhost:3000/', true)
      expect(pickable()).toBe(false)
    })

    // No loadURL is ever called, so no navigation event says it.
    it('a host that cannot be prepared', async () => {
      h.hosts.prepare.mockResolvedValue({ ok: false, reason: 'no-host' })
      const m = await newManager()
      m.open(win(), 'http://localhost:3000/', 'p1', undefined, undefined, 'hostA')
      const pick = m.getEntry('p1')!.pick
      expect(pick.start()).toBe(false)
      await vi.advanceTimersByTimeAsync(0)
      expect(m.getEntry('p1')!.error).toBeTruthy()
      expect(pick.start()).toBe(false)
    })
  })
})
