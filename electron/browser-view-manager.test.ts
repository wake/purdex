import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { join } from 'node:path'

interface FakeView { options: unknown; webContents: ReturnType<typeof fakeContents>; setBounds: () => void }

const h = vi.hoisted(() => ({
  calls: [] as string[],
  views: [] as unknown[],
  loadError: undefined as unknown,
}))

function fakeContents() {
  let current = ''
  return {
    loadURL: vi.fn((url: string) => { current = url; return h.loadError ? Promise.reject(h.loadError) : Promise.resolve() }),
    getURL: vi.fn(() => current),
    setWindowOpenHandler: vi.fn(), on: vi.fn(), off: vi.fn(), close: vi.fn(),
    isDestroyed: () => false,
    getOSProcessId: () => 1,
    backgroundThrottling: false,
  }
}

vi.mock('electron', () => ({
  WebContentsView: class {
    webContents = fakeContents()
    setBounds = vi.fn()
    constructor(public options: unknown) { h.calls.push('view'); h.views.push(this) }
  },
  BrowserWindow: class {},
  app: { getAppMetrics: () => [] },
  session: {
    fromPartition: (name: string) => ({
      setPermissionRequestHandler: () => h.calls.push(`request-handler ${name}`),
      setPermissionCheckHandler: () => h.calls.push(`check-handler ${name}`),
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
})
