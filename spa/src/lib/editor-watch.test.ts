import { describe, it, expect, vi, beforeEach } from 'vitest'
import { watchLists, isCleanAbsolute, reconcileFiles, forgetHost, forgetGone, MAX_WATCH_PATHS } from './editor-watch'
import { reconcileWithDisk } from './editor-reconcile'
import { useEditorStore } from '../stores/useEditorStore'
import type { WatchedFile } from './fs-backend'
import type { Tab, PaneContent, PaneLayout } from '../types/tab'

vi.mock('./editor-reconcile', () => ({ reconcileWithDisk: vi.fn(() => Promise.resolve()) }))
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

  it('a file that left the list is forgotten, so it asks again when it comes back', () => {
    open('/a', { size: 5, mtime: 1, stamp: 's1' })
    reconcileFiles(H, [ok('/a', 's2')])
    forgetGone(H, [])
    reconcileFiles(H, [ok('/a', 's2')])
    expect(calls()).toHaveLength(2)
  })
})
