import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { watchLists, isCleanAbsolute, reconcileFiles, forgetHost, forgetGone, startEditorWatch, editorWatchOpened, handleFsEvent, MAX_WATCH_PATHS } from './editor-watch'
import { reconcileWithDisk } from './editor-reconcile'
import { useEditorStore } from '../stores/useEditorStore'
import { useHostStore } from '../stores/useHostStore'
import type { WatchedFile } from './fs-backend'
import { useTabStore } from '../stores/useTabStore'
import type { HostEvent } from './host-events'
import type { Tab, PaneContent, PaneLayout } from '../types/tab'

vi.mock('./editor-reconcile', () => ({ reconcileWithDisk: vi.fn(() => Promise.resolve()) }))
const watchMock = vi.hoisted(() => ({ watch: vi.fn() }))
vi.mock('./fs-backend', async (importOriginal) => ({ ...(await importOriginal<typeof import('./fs-backend')>()), getFsBackend: () => watchMock }))
vi.mock('./profile/leader', () => ({ leaderWindowId: () => 'win-1' }))
const leaf = (id: string, content: PaneContent): PaneLayout => ({ type: 'leaf', pane: { id, content } })
const file = (hostId: string, filePath: string): PaneContent => ({ kind: 'editor', source: { type: 'daemon', hostId }, filePath })
const tab = (id: string, layout: PaneLayout): Tab => ({ id, pinned: false, locked: false, createdAt: 0, layout })
const state = (tabs: Tab[], activeTabId: string | null = null) => ({
  tabs: Object.fromEntries(tabs.map((t) => [t.id, t])), tabOrder: tabs.map((t) => t.id), activeTabId,
})

describe('watchLists', () => {
  it('keeps only daemon editor panes, one list per host', () => {
    const lists = watchLists(state([
      tab('t1', leaf('p1', file('hostA', '/a.ts'))),
      tab('t2', leaf('p2', file('hostB', '/b.ts'))),
      tab('t3', leaf('p3', { kind: 'editor', source: { type: 'local' }, filePath: '/c.ts' })),
      tab('t4', leaf('p4', { kind: 'dashboard' })),
    ]))
    expect(Object.fromEntries(lists)).toEqual({ hostA: ['/a.ts'], hostB: ['/b.ts'] })
  })

  it('reads every pane of a split layout', () => {
    const split: PaneLayout = { type: 'split', id: 's', direction: 'h', sizes: [50, 50], children: [leaf('p1', file('hostA', '/a.ts')), leaf('p2', file('hostA', '/b.ts'))] }
    expect(watchLists(state([tab('t1', split)])).get('hostA')).toEqual(['/a.ts', '/b.ts'])
  })

  it('puts the active tab first, the rest in tab order, without duplicates', () => {
    const lists = watchLists(state([
      tab('t1', leaf('p1', file('hostA', '/one'))),
      tab('t2', leaf('p2', file('hostA', '/two'))),
      tab('t3', leaf('p3', file('hostA', '/one'))),
      tab('t4', leaf('p4', file('hostA', '/four'))),
    ], 't4'))
    expect(lists.get('hostA')).toEqual(['/four', '/one', '/two'])
  })

  it('takes at most 200 per host, the active tab first', () => {
    const tabs = Array.from({ length: MAX_WATCH_PATHS + 5 }, (_, i) => tab(`t${i}`, leaf(`p${i}`, file('hostA', `/f${i}`))))
    const list = watchLists(state(tabs, `t${MAX_WATCH_PATHS + 4}`)).get('hostA')!
    expect(list).toHaveLength(MAX_WATCH_PATHS)
    expect(list[0]).toBe(`/f${MAX_WATCH_PATHS + 4}`)
  })

  it('skips a path the daemon would refuse, and a host with nothing left has no list', () => {
    const lists = watchLists(state([
      tab('t1', leaf('p1', file('hostA', 'rel/a.ts'))),
      tab('t2', leaf('p2', file('hostB', '/ok'))),
      tab('t3', leaf('p3', file('hostB', '/a/../b'))),
    ]))
    expect(Object.fromEntries(lists)).toEqual({ hostB: ['/ok'] })
  })
})

describe('isCleanAbsolute', () => {
  it.each(['/', '/a', '/a/b.ts', '/a/.hidden', '/a/..b', '/a b/c'])('accepts %s', (p) => expect(isCleanAbsolute(p)).toBe(true))
  it.each(['', 'a', './a', '/a/', '//a', '/a//b', '/a/./b', '/a/..', '/../a', '/a/../b', '/.'])('refuses %s', (p) => expect(isCleanAbsolute(p)).toBe(false))
})

describe('reconcileFiles', () => {
  const H = 'h1'
  const key = (p: string) => `daemon:${H}:${p}`
  const store = () => useEditorStore.getState()
  const ok = (path: string, stamp: string, mtime = 1): WatchedFile => ({ path, state: 'ok', size: 5, mtime, stamp })
  const open = (p: string, stat?: { size: number; mtime: number; stamp?: string }, readOnly = false) =>
    store().openBuffer(key(p), 'x', { language: 'plaintext', readOnly }, stat)
  const calls = () => vi.mocked(reconcileWithDisk).mock.calls.map((c) => c[0])

  beforeEach(() => {
    store().clearAllBuffers()
    forgetHost(H)
    vi.mocked(reconcileWithDisk).mockClear()
  })

  it('skips settling and error', () => {
    open('/a', { size: 5, mtime: 1, stamp: 's1' })
    reconcileFiles(H, [{ path: '/a', state: 'settling' }, { path: '/a', state: 'error' }])
    expect(calls()).toEqual([])
  })

  it('does nothing for a buffer that is not there or is read-only', () => {
    open('/ro', { size: 5, mtime: 1, stamp: 's1' }, true)
    reconcileFiles(H, [ok('/ro', 's2'), ok('/none', 's2')])
    expect(calls()).toEqual([])
  })

  it('does not reconcile the same disk version, reconciles a different one once', () => {
    open('/a', { size: 5, mtime: 1, stamp: 's1' })
    reconcileFiles(H, [ok('/a', 's1')])
    expect(calls()).toEqual([])
    reconcileFiles(H, [ok('/a', 's2')])
    expect(reconcileWithDisk).toHaveBeenCalledWith(key('/a'), { type: 'daemon', hostId: H }, '/a')
    expect(calls()).toEqual([key('/a')])
  })

  it('missing against a known deletion does not reconcile; missing against a known file does', () => {
    open('/gone', { size: 5, mtime: 1, stamp: 's1' })
    open('/here', { size: 5, mtime: 1, stamp: 's1' })
    store().setConflict(key('/gone'), { kind: 'deleted', dismissed: false })
    reconcileFiles(H, [{ path: '/gone', state: 'missing' }, { path: '/here', state: 'missing' }])
    expect(calls()).toEqual([key('/here')])
  })

  it('a dismissed conflict is compared against the version it is about', () => {
    open('/a', { size: 5, mtime: 1, stamp: 's1' })
    store().setConflict(key('/a'), { kind: 'changed', meta: { size: 5, mtime: 2, stamp: 's2' }, disk: null, dismissed: true, comparing: false })
    reconcileFiles(H, [ok('/a', 's2', 2)])
    expect(calls()).toEqual([])
    reconcileFiles(H, [ok('/a', 's3', 3)])
    expect(calls()).toEqual([key('/a')])
  })

  it('a buffer with no baseline: missing is the same, ok is different', () => {
    open('/n')
    reconcileFiles(H, [{ path: '/n', state: 'missing' }])
    expect(calls()).toEqual([])
    reconcileFiles(H, [ok('/n', 's1')])
    expect(calls()).toEqual([key('/n')])
  })

  it('a baseline without a stamp: three renewals with one stamp call once', () => {
    open('/old', { size: 5, mtime: 1 })
    open('/c', { size: 5, mtime: 1, stamp: 's1' })
    store().setConflict(key('/c'), { kind: 'changed', meta: { size: 5, mtime: 1 }, disk: null, dismissed: false, comparing: false })
    for (let i = 0; i < 3; i++) reconcileFiles(H, [ok('/old', 's9'), ok('/c', 's9')])
    expect(calls()).toEqual([key('/old'), key('/c')])
  })

  it('the same stamp is not asked again after a failed look, until the connection opens again', () => {
    open('/a', { size: 5, mtime: 1, stamp: 's1' })
    reconcileFiles(H, [ok('/a', 's2')])
    reconcileFiles(H, [ok('/a', 's2')])
    expect(calls()).toHaveLength(1)
    forgetHost(H)
    reconcileFiles(H, [ok('/a', 's2')])
    expect(calls()).toHaveLength(2)
  })

  it('a version asked about is asked about again once the baseline has moved on: saved over it, then the disk goes back', () => {
    open('/a', { size: 5, mtime: 1, stamp: 's1' })
    reconcileFiles(H, [ok('/a', 's2')])
    store().setBaseline(key('/a'), { size: 5, mtime: 3, stamp: 's3' })
    reconcileFiles(H, [ok('/a', 's2')])
    reconcileFiles(H, [ok('/a', 's2')])
    expect(calls()).toHaveLength(2)
  })

  it('a file that left the list is forgotten, so it asks again when it comes back', () => {
    open('/a', { size: 5, mtime: 1, stamp: 's1' })
    reconcileFiles(H, [ok('/a', 's2')])
    forgetGone(H, [])
    reconcileFiles(H, [ok('/a', 's2')])
    expect(calls()).toHaveLength(2)
  })
})

describe('the watch requests', () => {
  const watch = watchMock.watch
  let stop: () => void
  const open = (...files: Array<[string, string]>) => useTabStore.setState({
    tabs: Object.fromEntries(files.map(([h, p], i) => [`t${i}`, tab(`t${i}`, leaf(`p${i}`, file(h, p)))])),
    tabOrder: files.map((_, i) => `t${i}`), activeTabId: null,
  })
  const sent = () => watch.mock.calls.map((c) => c as [string, string[]])
  const reply = (files: WatchedFile[] = []) => ({ ttlSeconds: 60, files })

  beforeEach(() => {
    vi.useFakeTimers()
    watch.mockReset()
    watch.mockResolvedValue(reply())
    vi.mocked(reconcileWithDisk).mockClear()
    open()
    forgetHost('h1')
    stop = startEditorWatch()
  })
  afterEach(() => { stop(); open(); vi.useRealTimers() })

  it('sends the list once when it changes, several changes in one turn make one request', async () => {
    open(['h1', '/a'])
    open(['h1', '/a'], ['h1', '/b'])
    await vi.advanceTimersByTimeAsync(0)
    expect(sent()).toEqual([['win-1', ['/a', '/b']]])
    open(['h1', '/a'], ['h1', '/b'])
    await vi.advanceTimersByTimeAsync(0)
    expect(watch).toHaveBeenCalledTimes(1)
  })

  it('renews every 30 seconds', async () => {
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sent()).toEqual([['win-1', ['/a']], ['win-1', ['/a']]])
  })

  it('sends when the connection opens, and sends nothing for an empty list', async () => {
    editorWatchOpened('h1')
    await vi.advanceTimersByTimeAsync(0)
    expect(watch).not.toHaveBeenCalled()
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    editorWatchOpened('h1')
    await vi.advanceTimersByTimeAsync(0)
    expect(watch).toHaveBeenCalledTimes(2)
  })

  it('cancels once with an empty list when the last file goes, then stays quiet', async () => {
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    open()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent()[1]).toEqual(['win-1', []])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(watch).toHaveBeenCalledTimes(2)
  })

  it('keeps one request in flight per host: three triggers meanwhile send one more, with the latest list', async () => {
    let release: (v: ReturnType<typeof reply>) => void = () => {}
    let inFlight = 0
    let maxInFlight = 0
    watch.mockImplementation(() => {
      maxInFlight = Math.max(maxInFlight, ++inFlight)
      return new Promise((r) => { release = (v) => { inFlight--; r(v) } })
    })
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    open(['h1', '/a'], ['h1', '/b'])
    await vi.advanceTimersByTimeAsync(0)
    open(['h1', '/a'], ['h1', '/b'], ['h1', '/c'])
    await vi.advanceTimersByTimeAsync(0)
    editorWatchOpened('h1')
    expect(watch).toHaveBeenCalledTimes(1)
    release(reply())
    await vi.advanceTimersByTimeAsync(0)
    expect(watch).toHaveBeenCalledTimes(2)
    expect(sent()[1]).toEqual(['win-1', ['/a', '/b', '/c']])
    release(reply())
    await vi.advanceTimersByTimeAsync(0)
    expect(watch).toHaveBeenCalledTimes(2)
    expect(maxInFlight).toBe(1)
  })

  it('stops sending to a host that answers null, and tries again when its connection opens', async () => {
    watch.mockResolvedValue(null)
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(90_000)
    expect(watch).toHaveBeenCalledTimes(1)
    editorWatchOpened('h1')
    await vi.advanceTimersByTimeAsync(0)
    expect(watch).toHaveBeenCalledTimes(2)
  })

  it('a null that lands after the connection opened again is not the answer of the daemon behind it now', async () => {
    let release: (v: null) => void = () => {}
    watch.mockImplementationOnce(() => new Promise((r) => { release = r }))
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    editorWatchOpened('h1') // the daemon restarted, perhaps upgraded, before the old one's answer landed
    release(null)
    await vi.advanceTimersByTimeAsync(0)
    expect(watch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(watch).toHaveBeenCalledTimes(3)
  })

  describe('an answer that lands after the host was pointed at another daemon is not that daemon\'s', () => {
    const pointAt = (ip: string) => useHostStore.setState({ hosts: { h1: { id: 'h1', name: 'H', ip, port: 7860, order: 0 } } })
    let release: (v: ReturnType<typeof reply> | null) => void
    beforeEach(async () => {
      pointAt('1.1.1.1')
      useEditorStore.getState().clearAllBuffers()
      useEditorStore.getState().openBuffer('daemon:h1:/a', 'x', { language: 'plaintext' }, { size: 5, mtime: 1, stamp: 's1' })
      watch.mockImplementationOnce(() => new Promise((r) => { release = r }))
      open(['h1', '/a'])
      await vi.advanceTimersByTimeAsync(0)
      pointAt('2.2.2.2')
    })
    afterEach(() => useHostStore.setState({ hosts: {} }))

    it('a null does not stop the sends', async () => {
      release(null)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(watch).toHaveBeenCalledTimes(2)
    })

    it('its files are not compared, and the list does not count as sent', async () => {
      release(reply([changedA]))
      await vi.advanceTimersByTimeAsync(0)
      expect(reconcileWithDisk).not.toHaveBeenCalled()
      useTabStore.setState({ activeTabId: 't0' }) // the same list
      await vi.advanceTimersByTimeAsync(0)
      expect(sent()).toEqual([['win-1', ['/a']], ['win-1', ['/a']]])
    })
  })

  it('a refused or failed request is quiet and the next round sends again', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    watch.mockRejectedValueOnce(Object.assign(new Error('full'), { status: 429 }))
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    watch.mockRejectedValueOnce(new Error('offline'))
    await vi.advanceTimersByTimeAsync(30_000)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(watch).toHaveBeenCalledTimes(3)
    expect(err).not.toHaveBeenCalled()
    err.mockRestore()
  })

  const changedA: WatchedFile = { path: '/a', state: 'ok', size: 5, mtime: 2, stamp: 's2' }
  const openBufferA = () => {
    useEditorStore.getState().clearAllBuffers()
    useEditorStore.getState().openBuffer('daemon:h1:/a', 'x', { language: 'plaintext' }, { size: 5, mtime: 1, stamp: 's1' })
    watch.mockImplementation((_client: string, paths: string[]) => Promise.resolve(reply(paths.includes('/a') ? [changedA] : [])))
  }

  it('a file that left the tabs is forgotten by the next send, so it is looked at again when it is reopened', async () => {
    openBufferA()
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    expect(reconcileWithDisk).toHaveBeenCalledTimes(1)
    open(['h1', '/other'])
    await vi.advanceTimersByTimeAsync(0)
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    expect(reconcileWithDisk).toHaveBeenCalledTimes(2)
  })

  it('a connection that opens again looks once more at a version it already asked about', async () => {
    openBufferA()
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(watch).toHaveBeenCalledTimes(2)
    expect(reconcileWithDisk).toHaveBeenCalledTimes(1)
    editorWatchOpened('h1')
    await vi.advanceTimersByTimeAsync(0)
    expect(reconcileWithDisk).toHaveBeenCalledTimes(2)
  })

  it('a connection that opens while a request is in flight sends the same list once more: the daemon behind it may be a new one', async () => {
    let release: (v: ReturnType<typeof reply>) => void = () => {}
    watch.mockImplementationOnce(() => new Promise((r) => { release = r }))
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    editorWatchOpened('h1')
    release(reply())
    await vi.advanceTimersByTimeAsync(0)
    expect(sent()).toEqual([['win-1', ['/a']], ['win-1', ['/a']]])
  })

  it('a renewal that came due while a request was in flight is sent once it lands', async () => {
    let release: (v: ReturnType<typeof reply>) => void = () => {}
    watch.mockImplementationOnce(() => new Promise((r) => { release = r }))
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(30_000)
    expect(watch).toHaveBeenCalledTimes(1)
    release(reply())
    await vi.advanceTimersByTimeAsync(0)
    expect(sent()).toEqual([['win-1', ['/a']], ['win-1', ['/a']]])
  })

  it('a list that failed is sent again at the next tab change, without waiting for the renewal', async () => {
    watch.mockRejectedValueOnce(new Error('offline'))
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    useTabStore.setState({ activeTabId: 't0' }) // the same list
    await vi.advanceTimersByTimeAsync(0)
    expect(sent()).toEqual([['win-1', ['/a']], ['win-1', ['/a']]])
  })

  it('gives the reply files to the comparison', async () => {
    useEditorStore.getState().openBuffer('daemon:h1:/a', 'x', { language: 'plaintext' }, { size: 1, mtime: 1, stamp: 's1' })
    watch.mockResolvedValue(reply([{ path: '/a', state: 'ok', size: 2, mtime: 2, stamp: 's2' }]))
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.mocked(reconcileWithDisk).mock.calls.map((c) => c[0])).toEqual(['daemon:h1:/a'])
    useEditorStore.getState().clearAllBuffers()
  })

  it('the last file closing while the first request is in flight is cancelled when that request lands', async () => {
    let release: (v: ReturnType<typeof reply>) => void = () => {}
    watch.mockImplementationOnce(() => new Promise((r) => { release = r }))
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    open()
    await vi.advanceTimersByTimeAsync(0)
    expect(watch).toHaveBeenCalledTimes(1)
    release(reply())
    await vi.advanceTimersByTimeAsync(0)
    expect(sent()).toEqual([['win-1', ['/a']], ['win-1', []]])
  })

  it('and is not cancelled when that request failed: nothing was subscribed', async () => {
    let fail: (e: Error) => void = () => {}
    watch.mockImplementationOnce(() => new Promise((_r, reject) => { fail = reject }))
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    open()
    await vi.advanceTimersByTimeAsync(0)
    fail(new Error('offline'))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(watch).toHaveBeenCalledTimes(1)
  })

  it('renews at once when the window is shown again: its timers may have been held back past the lease', async () => {
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(watch).toHaveBeenCalledTimes(1)
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(sent()).toEqual([['win-1', ['/a']], ['win-1', ['/a']]])
    visibility.mockRestore()
  })

  it('a tab change queued just before stopping sends nothing', async () => {
    open(['h1', '/a'])
    stop()
    await vi.advanceTimersByTimeAsync(0)
    expect(watch).not.toHaveBeenCalled()
  })

  it('a request in flight when it stops is not followed by another, and its reply is not compared', async () => {
    useEditorStore.getState().clearAllBuffers()
    useEditorStore.getState().openBuffer('daemon:h1:/a', 'x', { language: 'plaintext' }, { size: 5, mtime: 1, stamp: 's1' })
    let release: (v: ReturnType<typeof reply>) => void = () => {}
    watch.mockImplementationOnce(() => new Promise((r) => { release = r }))
    open(['h1', '/a'])
    await vi.advanceTimersByTimeAsync(0)
    open(['h1', '/a'], ['h1', '/b']) // something to send once it lands
    await vi.advanceTimersByTimeAsync(0)
    stop()
    release(reply([changedA]))
    await vi.advanceTimersByTimeAsync(0)
    expect(watch).toHaveBeenCalledTimes(1)
    expect(reconcileWithDisk).not.toHaveBeenCalled()
  })

  it('stopping removes the timer, the subscription and the visibility listener', async () => {
    const queued = vi.spyOn(globalThis, 'queueMicrotask') // a stopped watch sends nothing either way: what is left behind shows here
    stop()
    expect(vi.getTimerCount()).toBe(0)
    open(['h1', '/a'])
    expect(queued).not.toHaveBeenCalled()
    queued.mockRestore()
    await vi.advanceTimersByTimeAsync(60_000)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(watch).not.toHaveBeenCalled()
  })
})

describe('handleFsEvent', () => {
  const ev = (type: string, value: string) => ({ type, session: '', value }) as HostEvent
  beforeEach(() => {
    useEditorStore.getState().clearAllBuffers()
    forgetHost('h1')
    vi.mocked(reconcileWithDisk).mockClear()
    useEditorStore.getState().openBuffer('daemon:h1:/a', 'x', { language: 'plaintext' }, { size: 1, mtime: 1, stamp: 's1' })
  })

  it('answers false for other events', () => {
    expect(handleFsEvent('h1', ev('sessions', '{}'))).toBe(false)
  })

  it('takes fs.changed, skips malformed files, and drops a malformed whole', () => {
    expect(handleFsEvent('h1', ev('fs.changed', 'nope'))).toBe(true)
    expect(handleFsEvent('h1', ev('fs.changed', '{"files":5}'))).toBe(true)
    expect(reconcileWithDisk).not.toHaveBeenCalled()
    const files = [{ path: 1, state: 'ok' }, { path: '/a', state: 'bogus' }, { path: '/a', state: 'ok', size: 2, mtime: 2, stamp: 's2' }]
    expect(handleFsEvent('h1', ev('fs.changed', JSON.stringify({ files })))).toBe(true)
    expect(vi.mocked(reconcileWithDisk).mock.calls.map((c) => c[0])).toEqual(['daemon:h1:/a'])
  })
})

describe('handleFsEvent hands paths to the tree', () => {
  it('an event path reaches the reloader of the tree that has it expanded', async () => {
    const mem = await import('./file-tree-memory')
    mem.updateTreeMemory('tt', (m) => { m.binding = mem.treeBinding('h1', 's', 'i'); m.rootAbs = '/proj'; m.expanded.add('src') })
    const reload = vi.fn()
    mem.registerTreeReloader('tt', reload)
    handleFsEvent('h1', { type: 'fs.changed', value: JSON.stringify({ files: [{ path: '/proj/src', state: 'ok' }] }) } as HostEvent)
    expect(reload).toHaveBeenCalledWith('src')
    mem.clearAllTreeMemory()
  })
})
