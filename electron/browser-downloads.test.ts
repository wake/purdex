import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'

const h = vi.hoisted(() => ({ temp: '', downloads: '', dock: vi.fn(), show: vi.fn() }))

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'temp' ? h.temp : h.downloads),
    dock: { downloadFinished: h.dock },
  },
  BrowserWindow: class {},
  session: {},
  shell: { showItemInFolder: h.show },
}))

import { BrowserDownloads, downloadPane } from './browser-downloads'
import { openedUrls } from './browser-popups'

const URL_ = 'https://a.example/secret/report.pdf?token=hunter2'

type Fn = (event: unknown, state: string) => void

function fakeItem(name = 'report.pdf', url = URL_) {
  const listeners = new Map<string, Fn>()
  const item = {
    path: '',
    total: 0,
    getTotalBytes: () => item.total,
    received: 0,
    getReceivedBytes: () => item.received,
    getFilename: () => name,
    getURL: () => url,
    getURLChain: () => [url],
    setSavePath: vi.fn((path: string) => { item.path = path }),
    on: (event: string, fn: Fn) => { listeners.set(event, fn) },
    once: (event: string, fn: Fn) => { listeners.set(event, (e, state) => { listeners.delete(event); fn(e, state) }) },
    cancel: vi.fn(() => item.emit('done', 'cancelled')),
    emit: (event: string, state: string) => listeners.get(event)?.({}, state),
    /** What Chromium does on success: the file is at the save path, then `done`. */
    complete: (body = 'body') => { writeFileSync(item.path, body); item.emit('done', 'completed') },
  }
  return item
}

const fakeWc = (destroyed = false) => ({ isDestroyed: () => destroyed })

function fakePopup() {
  const popup = {
    destroyed: false,
    url: '',
    isDestroyed: () => popup.destroyed,
    close: vi.fn(),
    webContents: { getURL: () => popup.url, isDestroyed: () => popup.destroyed },
  }
  return popup
}

let root: string
let log: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'purdex-test-'))
  h.temp = root
  h.downloads = mkdtempSync(join(root, 'Downloads-'))
  h.dock.mockReset()
  h.show.mockReset()
  log = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

const GIB = 1024 ** 3

function setup(freeSpace = vi.fn(async (_dir: string) => 2 ** 50)) {
  const view = fakeWc()
  const other = fakeWc()
  const popupWc = fakeWc()
  const popup = fakePopup()
  const changed = vi.fn()
  const downloads = new BrowserDownloads({
    paneOf: (wc) => {
      if (wc === (view as never)) return { paneId: 'p1' }
      if (wc === (other as never)) return { paneId: 'p2' }
      if (wc === (popupWc as never)) return { paneId: 'p1', popup: popup as never }
      return undefined
    },
    changed,
    freeSpace,
  })
  const start = (item = fakeItem(), wc: unknown = view) => {
    const event = { preventDefault: vi.fn() }
    downloads.onWillDownload(event as never, item as never, wc as never)
    return { event, item, refused: event.preventDefault.mock.calls.length > 0 }
  }
  const rows = (paneId = 'p1') => downloads.rows(paneId).map((r) => `${r.state} ${r.name}`)
  /** Waits for `n` rows that have ended. */
  const settled = (n: number) => vi.waitFor(() => expect(downloads.rows('p1').filter((r) => r.state !== 'active')).toHaveLength(n))
  /** Starts until one is refused: how many downloads the pane may still run at once. */
  const free = (wc: unknown = view) => {
    let n = 0
    while (n < 5 && !start(fakeItem(), wc).refused) n++
    return n
  }
  return { view, other, popupWc, popup, changed, downloads, start, rows, settled, free }
}

describe('saving', () => {
  it('writes to a temp folder of its own, then saves into Downloads and bounces the Dock', async () => {
    const t = setup()
    const { item } = t.start()
    expect(item.path.startsWith(join(root, 'purdex-download-'))).toBe(true)
    expect(t.start(fakeItem()).item.path).not.toBe(item.path)
    item.complete()
    await t.settled(1)
    expect(t.rows()).toEqual([expect.stringMatching(/^(done|unmarked) report\.pdf$/), 'active report.pdf'])
    expect(readdirSync(h.downloads)).toEqual(['report.pdf'])
    expect(existsSync(item.path)).toBe(false)
    expect(h.dock.mock.calls).toEqual([[join(h.downloads, 'report.pdf')]])
    expect(t.changed.mock.calls).toEqual([['p1'], ['p1'], ['p1']]) // two starts, one end
  })

  it('names the row after the file it ended up as', async () => {
    writeFileSync(join(h.downloads, 'report.pdf'), 'old')
    const t = setup()
    t.start().item.complete()
    await t.settled(1)
    expect(t.rows()[0]).toContain('report (1).pdf')
  })

  it('cancels an interrupted download, which then shows as failed', async () => {
    const t = setup()
    const { item } = t.start()
    item.emit('updated', 'progressing')
    expect(item.cancel).not.toHaveBeenCalled()
    item.emit('updated', 'interrupted')
    expect(item.cancel).toHaveBeenCalledTimes(1)
    await t.settled(1)
    expect(t.rows()).toEqual(['failed report.pdf'])
    expect(h.dock).not.toHaveBeenCalled()
    expect(log.mock.calls).toEqual([['[browser-download] failed:', 'https://a.example', 'cancelled']])
  })

  it('shows a failed save as failed, under the cleaned name, and removes the temp file', async () => {
    h.downloads = join(root, 'missing')
    const t = setup()
    const { item } = t.start(fakeItem('_.._.zshrc'))
    item.complete()
    await t.settled(1)
    expect(t.rows()).toEqual(['failed zshrc'])
    expect(existsSync(item.path)).toBe(false)
    expect(log.mock.calls).toEqual([['[browser-download] failed:', 'https://a.example', 'ENOENT']])
  })

  it('keeps the file as saved when the Dock call throws', async () => {
    h.dock.mockImplementation(() => { throw new Error('no dock') })
    const t = setup()
    t.start().item.complete()
    await t.settled(1)
    expect(t.rows()[0]).not.toContain('failed')
  })

  it('never logs the file name, the path or the url', async () => {
    h.downloads = join(root, 'missing')
    const t = setup()
    t.start(fakeItem('secret-name.pdf')).item.complete()
    t.start(fakeItem('secret-name.pdf')).item.emit('done', 'interrupted')
    const broken = fakeItem('secret-name.pdf')
    broken.setSavePath.mockImplementation((path: string) => { throw new Error(`cannot write ${path} ${URL_}`) })
    t.start(broken)
    await t.settled(3)
    expect(inspect(log.mock.calls)).not.toMatch(/secret|hunter2|missing|purdex-download/)
  })

  it.each([
    ['blob:https://a.example/1234', 'https://a.example'],
    ['data:text/plain,secret', 'null'],
    ['not a url', 'null'],
  ])('logs a failure of %s without throwing', async (url, origin) => {
    const t = setup()
    t.start(fakeItem('x', url)).item.emit('done', 'cancelled')
    await t.settled(1)
    expect(log.mock.calls).toEqual([['[browser-download] failed:', origin, 'cancelled']])
  })
})

describe('free space', () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const sized = (total: number) => Object.assign(fakeItem(), { total })
  const space = (free: number) => vi.fn(async (_dir: string) => free)
  const NO_SPACE = [['[browser-download] failed:', 'https://a.example', 'ENOSPC']]

  it('cancels at the start what does not fit beside the reserve', async () => {
    const freeSpace = space(GIB + 100)
    const t = setup(freeSpace)
    const { item } = t.start(sized(101))
    expect(item.setSavePath).toHaveBeenCalled()
    writeFileSync(item.path, 'part')
    await t.settled(1)
    expect(freeSpace.mock.calls).toEqual([[join(item.path, '..')]])
    expect(item.cancel).toHaveBeenCalledTimes(1)
    expect(t.rows()).toEqual(['failed report.pdf'])
    expect(existsSync(item.path)).toBe(false)
    expect(log.mock.calls).toEqual(NO_SPACE)
    expect(t.free()).toBe(3)
  })

  it.each([['fits exactly', 100], ['is of unknown size', 0]])('lets run a download that %s', async (_name, total) => {
    const t = setup(space(GIB + 100))
    const { item } = t.start(sized(total))
    item.emit('updated', 'progressing')
    await tick()
    expect(item.cancel).not.toHaveBeenCalled()
  })

  it('does not count what is already on the disk twice', async () => {
    const t = setup(space(GIB + 50))
    const { item } = t.start(Object.assign(sized(100), { received: 50 }))
    await tick()
    expect(item.cancel).not.toHaveBeenCalled()
  })

  it('cancels a running download once less than 1 GiB is free', async () => {
    const t = setup(space(GIB - 1))
    const { item } = t.start()
    item.emit('updated', 'progressing')
    await t.settled(1)
    expect(item.cancel).toHaveBeenCalledTimes(1)
    expect(t.rows()).toEqual(['failed report.pdf'])
    expect(log.mock.calls).toEqual(NO_SPACE)
  })

  it('keeps a running download with exactly 1 GiB free', async () => {
    const freeSpace = space(GIB)
    const t = setup(freeSpace)
    const { item } = t.start()
    item.emit('updated', 'progressing')
    await tick()
    expect(freeSpace).toHaveBeenCalled()
    expect(item.cancel).not.toHaveBeenCalled()
  })

  it('looks at most once a second per download', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const freeSpace = space(2 * GIB)
    const t = setup(freeSpace)
    const { item } = t.start()
    for (let i = 0; i < 3; i++) {
      item.emit('updated', 'progressing')
      await tick()
    }
    expect(freeSpace).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1000)
    item.emit('updated', 'progressing')
    expect(freeSpace).toHaveBeenCalledTimes(2)
  })

  it('does not look again while the last look is still out', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const freeSpace = vi.fn((_dir: string) => new Promise<number>(() => {}))
    const t = setup(freeSpace)
    const { item } = t.start()
    item.emit('updated', 'progressing')
    vi.advanceTimersByTime(5000)
    item.emit('updated', 'progressing')
    expect(freeSpace).toHaveBeenCalledTimes(1)
  })

  it('lets the download finish when the free space cannot be read', async () => {
    const t = setup(vi.fn(async (dir: string): Promise<number> => {
      throw Object.assign(new Error(`statfs '${dir}'`), { code: 'EIO' })
    }))
    const { item } = t.start(sized(100))
    await tick()
    expect(item.cancel).not.toHaveBeenCalled()
    item.complete()
    await t.settled(1)
    expect(t.rows()[0]).not.toContain('failed')
    expect(log.mock.calls).toEqual([['[browser-download] free space unknown:', 'https://a.example', 'EIO']])
  })

  it('ignores an answer that arrives after the download ended', async () => {
    let answer!: (free: number) => void
    const t = setup(vi.fn((_dir: string) => new Promise<number>((resolve) => { answer = resolve })))
    const { item } = t.start(sized(100))
    item.complete()
    answer(0)
    await t.settled(1)
    expect(item.cancel).not.toHaveBeenCalled()
    expect(t.rows()[0]).not.toContain('failed')
  })
})

describe('whose download', () => {
  it('counts a popup download on the pane that opened it', async () => {
    const t = setup()
    t.start(fakeItem(), t.popupWc).item.complete()
    await t.settled(1)
  })

  it.each([['an unknown', fakeWc()], ['no', null], ['an undefined', undefined], ['a destroyed', fakeWc(true)]])(
    'cancels %s webContents and keeps no row', (_name, wc) => {
      const t = setup()
      const { refused, item } = t.start(fakeItem(), wc ?? null)
      expect(refused).toBe(true)
      expect(item.setSavePath).not.toHaveBeenCalled()
      expect(t.rows()).toEqual([])
      expect(t.changed).not.toHaveBeenCalled()
    })

  it('finds a view and a popup among the entries', () => {
    const view = fakeWc()
    const popupWc = fakeWc()
    const popup = fakePopup()
    const entries = [{ paneId: 'p1', view: { webContents: view }, pageWindows: { popupOf: (wc: unknown) => (wc === popupWc ? popup : undefined) } }]
    const find = (wc: unknown) => downloadPane(entries as never, wc as never)
    expect(find(view)).toEqual({ paneId: 'p1' })
    expect(find(popupWc)).toEqual({ paneId: 'p1', popup })
    expect(find(fakeWc())).toBeUndefined()
  })
})

describe('limits', () => {
  it('runs 3 at once per pane, view and popups together', () => {
    const t = setup()
    t.start()
    t.start()
    t.start(fakeItem(), t.popupWc)
    const fourth = t.start()
    expect(fourth.refused).toBe(true)
    expect(fourth.item.setSavePath).not.toHaveBeenCalled()
    expect(t.rows()).toEqual([...Array(3).fill('active report.pdf'), 'failed report.pdf'])
    expect(t.start(fakeItem(), t.other).refused).toBe(false)
  })

  it('gives the slot back when one completes', async () => {
    const t = setup()
    const { item } = t.start()
    t.start()
    t.start()
    item.complete()
    await t.settled(1)
    expect(t.free()).toBe(1)
  })

  it('allows 10 in 10 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const t = setup()
    for (let i = 0; i < 10; i++) {
      const { item, refused } = t.start()
      expect(refused).toBe(false)
      item.emit('done', 'cancelled')
      await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(i + 1))
    }
    expect(t.start().refused).toBe(true)
    expect(t.start(fakeItem(), t.other).refused).toBe(false)
    vi.advanceTimersByTime(10_000)
    expect(t.start().refused).toBe(false)
  })

  it.each([
    ['the temp folder cannot be made', (item: ReturnType<typeof fakeItem>) => { h.temp = join(root, 'missing'); return item }],
    ['setSavePath throws', (item: ReturnType<typeof fakeItem>) => {
      item.setSavePath.mockImplementation(() => { throw new Error('boom') })
      return item
    }],
  ])('cancels and gives the slot back once when %s', (_name, broken) => {
    const t = setup()
    for (let i = 0; i < 3; i++) expect(t.start(broken(fakeItem())).refused).toBe(true)
    expect(t.rows()).toEqual(Array(3).fill('failed report.pdf'))
    h.temp = root
    expect(t.free()).toBe(3)
  })

  it.each([
    ['cancel() ends it at once and the temp file is already gone', (item: ReturnType<typeof fakeItem>) => item.emit('updated', 'interrupted')],
    ['the save fails', (item: ReturnType<typeof fakeItem>) => { h.downloads = join(root, 'missing'); item.complete() }],
    ['the Dock call throws', (item: ReturnType<typeof fakeItem>) => { h.dock.mockImplementation(() => { throw new Error('x') }); item.complete() }],
  ])('gives the slot back exactly once when %s', async (_name, end) => {
    const t = setup()
    const { item } = t.start()
    t.start()
    t.start()
    end(item)
    item.emit('done', 'cancelled')
    await t.settled(1)
    expect(t.free()).toBe(1)
  })
})

describe('rows', () => {
  async function fail(t: ReturnType<typeof setup>, name: string) {
    t.start(fakeItem(name)).item.emit('done', 'cancelled')
    await vi.waitFor(() => expect(t.rows()).toContain(`failed ${name}`))
  }

  it('keeps the newest 3', async () => {
    const t = setup()
    for (const name of ['a', 'b', 'c', 'd']) await fail(t, name)
    expect(t.rows()).toEqual(['failed b', 'failed c', 'failed d'])
    expect(new Set(t.downloads.rows('p1').map((r) => r.id)).size).toBe(3)
    expect(t.changed).toHaveBeenCalledTimes(8) // started and ended, each
  })

  it('forget drops them; a download still running adds none, to it or to a pane rebuilt under the same id', async () => {
    const t = setup()
    await fail(t, 'a')
    const running = t.start().item
    t.downloads.forget('p1')
    expect(t.rows()).toEqual([])
    t.changed.mockClear()
    const next = [t.start().item, t.start().item]
    expect(t.start().refused).toBe(true) // the old one still holds a slot
    running.complete()
    await vi.waitFor(() => expect(h.dock).toHaveBeenCalled())
    expect(t.rows()).toEqual(['active report.pdf', 'active report.pdf', 'failed report.pdf'])
    expect(t.changed).toHaveBeenCalledTimes(3) // the two new ones and the refused one
    expect(t.free()).toBe(1)
    next.forEach((item) => item.emit('done', 'cancelled'))
  })

  it('a forgotten pane adds no row when its download ends, and starts over', async () => {
    const t = setup()
    const { item } = t.start()
    t.downloads.forget('p1')
    t.changed.mockClear()
    item.complete()
    await vi.waitFor(() => expect(h.dock).toHaveBeenCalled())
    expect(t.rows()).toEqual([])
    expect(t.changed).not.toHaveBeenCalled()
    expect(t.free()).toBe(3)
  })

  it('forget of a pane with no downloads does nothing', () => {
    expect(() => setup().downloads.forget('nope')).not.toThrow()
  })
})

describe('a download in progress', () => {
  const ids = (t: ReturnType<typeof setup>) => t.downloads.rows('p1').map((r) => r.id)

  it('has a row from the start, which becomes the result under the same id', async () => {
    const t = setup()
    const { item } = t.start(fakeItem('_.._.zshrc'))
    expect(t.rows()).toEqual(['active zshrc'])
    expect(t.changed.mock.calls).toEqual([['p1']])
    const [id] = ids(t)
    item.complete()
    await t.settled(1)
    expect(ids(t)).toEqual([id])
  })

  it('gives out only id, name and state', async () => {
    const t = setup()
    const { item } = t.start()
    expect(Object.keys(t.downloads.rows('p1')[0])).toEqual(['id', 'name', 'state'])
    item.complete()
    await t.settled(1)
    expect(Object.keys(t.downloads.rows('p1')[0])).toEqual(['id', 'name', 'state'])
    expect(JSON.stringify(t.downloads.rows('p1'))).not.toContain(h.downloads)
  })

  it('is never pushed out: 3 running stay, and the newest 3 that ended', () => {
    const t = setup()
    for (let i = 0; i < 3; i++) t.start(fakeItem(`run${i}`))
    for (let i = 0; i < 4; i++) t.start(fakeItem(`no${i}`))
    expect(t.rows()).toEqual(['active run0', 'active run1', 'active run2', 'failed no1', 'failed no2', 'failed no3'])
  })

  it('pushes out the one that ended first, not the one that started first', async () => {
    const t = setup()
    const slow = t.start(fakeItem('slow')).item
    for (const name of ['a', 'b', 'c']) {
      t.start(fakeItem(name)).item.emit('done', 'cancelled')
      await vi.waitFor(() => expect(t.rows()).toContain(`failed ${name}`))
    }
    slow.emit('done', 'cancelled')
    await vi.waitFor(() => expect(t.rows()).toEqual(['failed slow', 'failed b', 'failed c']))
  })

  it('dismiss cancels it: no row, no file, and the slot comes back once', async () => {
    const t = setup()
    const { item } = t.start()
    t.start()
    t.start()
    writeFileSync(item.path, 'part')
    t.changed.mockClear()
    t.downloads.dismiss('p1', ids(t)[0])
    expect(item.cancel).toHaveBeenCalledTimes(1)
    expect(t.changed.mock.calls).toEqual([['p1']])
    await vi.waitFor(() => expect(log).toHaveBeenCalled())
    expect(existsSync(item.path)).toBe(false)
    expect(t.rows()).toEqual(['active report.pdf', 'active report.pdf'])
    expect(t.free()).toBe(1)
  })

  it('dismiss while it is being saved keeps the file and does not cancel', async () => {
    const t = setup()
    const { item } = t.start()
    item.complete()
    expect(t.rows()).toEqual(['active report.pdf'])
    t.downloads.dismiss('p1', ids(t)[0])
    await vi.waitFor(() => expect(h.dock).toHaveBeenCalled())
    expect(item.cancel).not.toHaveBeenCalled()
    expect(readdirSync(h.downloads)).toEqual(['report.pdf'])
    expect(t.rows()).toEqual([])
    expect(t.free()).toBe(3)
  })

  it('show reveals only a saved file of that pane', async () => {
    const t = setup()
    t.start().item.complete()
    await t.settled(1)
    t.start(fakeItem('no')).item.emit('done', 'cancelled')
    await t.settled(2)
    t.start(fakeItem('running'))
    const [saved, failed, running] = ids(t)
    t.downloads.show('p2', saved)
    t.downloads.show('p1', failed)
    t.downloads.show('p1', running)
    t.downloads.show('p1', 999)
    expect(h.show).not.toHaveBeenCalled()
    t.downloads.show('p1', saved)
    expect(h.show.mock.calls).toEqual([[join(h.downloads, 'report.pdf')]])
  })

  it('dismiss takes any ended row, and only by its own pane', async () => {
    const t = setup()
    t.start().item.complete()
    await t.settled(1)
    t.start().item.emit('done', 'cancelled')
    await t.settled(2)
    const running = t.start().item
    const all = ids(t)
    t.changed.mockClear()
    for (const id of all) t.downloads.dismiss('p2', id)
    t.downloads.dismiss('nope', all[0])
    t.downloads.dismiss('p1', 999)
    expect(ids(t)).toEqual(all)
    expect(running.cancel).not.toHaveBeenCalled()
    expect(t.changed).not.toHaveBeenCalled()
    t.downloads.dismiss('p1', all[0])
    t.downloads.dismiss('p1', all[1])
    expect(t.rows()).toEqual(['active report.pdf'])
  })
})

describe('a pane whose url is the download itself', () => {
  function pane(over: object = {}, pageUrl = '') {
    const window = { isDestroyed: () => false, webContents: { send: vi.fn() } }
    const view = { isDestroyed: () => false, getURL: () => pageUrl }
    const popupWc = fakeWc()
    const popup = fakePopup()
    const entry = {
      paneId: 'p1', view: { webContents: view }, pageWindows: { popupOf: (wc: unknown) => (wc === popupWc ? popup : undefined) },
      window, tabWindow: window, from: URL_, loaded: null, ...over,
    }
    const downloads = new BrowserDownloads({ paneOf: (wc) => downloadPane([entry as never], wc), changed: () => {} })
    const start = (item = fakeItem(), wc: unknown = view) => downloads.onWillDownload({ preventDefault: vi.fn() } as never, item as never, wc as never)
    return { send: window.webContents.send, window, popupWc, start }
  }

  it('tells the window, after the download is set up', () => {
    const t = pane({ from: 'https://A.example:443/secret/report.pdf?token=hunter2' })
    const item = fakeItem()
    t.send.mockImplementation(() => expect(item.path).not.toBe(''))
    t.start(item)
    expect(t.send.mock.calls).toEqual([['browser-view:download-only', 'p1', 'https://A.example:443/secret/report.pdf?token=hunter2']])
  })

  it.each([
    ['the pane has loaded a page', { loaded: { url: URL_, from: URL_ } }, ''],
    ['the view has a page', {}, 'https://a.example/'],
    ['it is a mini window', { tabWindow: {} }, ''],
    ['another url was asked for', { from: 'https://a.example/other' }, ''],
  ])('does not when %s', (_name, over, pageUrl) => {
    const t = pane(over, pageUrl)
    t.start()
    expect(t.send).not.toHaveBeenCalled()
  })

  it('does not for a download reached through a redirect', () => {
    const t = pane()
    t.start(Object.assign(fakeItem(), { getURLChain: () => ['https://a.example/go', URL_] }))
    expect(t.send).not.toHaveBeenCalled()
  })

  it('does not for a popup download', () => {
    const t = pane()
    t.start(fakeItem(), t.popupWc)
    expect(t.send).not.toHaveBeenCalled()
  })

  it('does not for a refused one, and survives a closed window', () => {
    const t = pane()
    const items = [fakeItem(), fakeItem(), fakeItem(), fakeItem()]
    items.forEach((item) => t.start(item))
    expect(t.send).toHaveBeenCalledTimes(3)
    const gone = pane()
    gone.window.isDestroyed = () => true
    const item = fakeItem()
    expect(() => gone.start(item)).not.toThrow()
    expect(gone.send).not.toHaveBeenCalled()
  })
})

describe('the empty popup of a download', () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const opened = (openedAt = URL_) => {
    const t = setup()
    openedUrls.set(t.popup as never, openedAt)
    return t
  }

  it('is closed after will-download returns', async () => {
    const t = opened()
    t.start(fakeItem(), t.popupWc)
    expect(t.popup.close).not.toHaveBeenCalled()
    await tick()
    expect(t.popup.close).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['it has a page', (p: ReturnType<typeof fakePopup>) => { p.url = 'https://a.example/' }, () => {}],
    ['a page loads before setImmediate', () => {}, (p: ReturnType<typeof fakePopup>) => { p.url = 'https://a.example/' }],
    ['it is gone by then', () => {}, (p: ReturnType<typeof fakePopup>) => { p.destroyed = true }],
  ])('stays open when %s', async (_name, before, after) => {
    const t = opened()
    before(t.popup)
    t.start(fakeItem(), t.popupWc)
    after(t.popup)
    await tick()
    expect(t.popup.close).not.toHaveBeenCalled()
  })

  it('stays open when a blank popup downloads some other url', async () => {
    const t = opened('about:blank')
    t.start(fakeItem(), t.popupWc)
    await tick()
    expect(t.popup.close).not.toHaveBeenCalled()
  })
})
