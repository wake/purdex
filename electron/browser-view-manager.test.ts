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
    getTitle: () => '', canGoBack: () => false, canGoForward: () => false, isLoading: () => false,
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
  app: { getAppMetrics: () => h.metrics },
  session: {
    fromPartition: (name: string) => ({
      setPermissionRequestHandler: () => h.calls.push(`request-handler ${name}`),
      setPermissionCheckHandler: () => h.calls.push(`check-handler ${name}`),
      on: (event: string, fn: (...args: unknown[]) => void) => { if (event === 'will-download' && name === 'persist:browser') h.downloads.push(fn) },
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
  return new BrowserViewManager()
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
    const mini = new MiniWindowManager(m)
    mini.open(parent as never, PAGE)
    views()[0].webContents.getURL.mockReturnValue('')
    mini.moveToTab('mini-1')
    expect(parent.webContents.send.mock.calls).toEqual([['browser-view:open-in-tab', PAGE]])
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
})
