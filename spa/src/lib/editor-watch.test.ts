import { describe, it, expect } from 'vitest'
import { watchLists, isCleanAbsolute, MAX_WATCH_PATHS } from './editor-watch'
import type { Tab, PaneContent, PaneLayout } from '../types/tab'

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
