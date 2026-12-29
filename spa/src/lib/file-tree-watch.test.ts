import { describe, it, expect, vi, beforeEach } from 'vitest'
import { clearAllTreeMemory, expandLevel, getTreeMemory, updateTreeMemory, treeBinding, watchedDirsByHost, registerTreeReloader, notifyTreeDirsChanged } from './file-tree-memory'
import { watchLists, MAX_WATCH_PATHS } from './editor-watch'
import type { Tab, PaneContent } from '../types/tab'

const tree = (id: string, host: string, rootAbs: string, expanded: string[]) =>
  updateTreeMemory(id, (m) => { m.binding = treeBinding(host, 's', 'i'); m.rootAbs = rootAbs; expanded.forEach((p) => m.expanded.add(p)) })
const file = (hostId: string, filePath: string): PaneContent => ({ kind: 'editor', source: { type: 'daemon', hostId }, filePath })
const tab = (i: number, filePath: string): Tab => ({ id: `t${i}`, pinned: false, locked: false, createdAt: 0, layout: { type: 'leaf', pane: { id: `p${i}`, content: file('h1', filePath) } } })
const state = (tabs: Tab[]) => ({ tabs: Object.fromEntries(tabs.map((t) => [t.id, t])), tabOrder: tabs.map((t) => t.id), activeTabId: null })

beforeEach(() => clearAllTreeMemory())

describe('watchedDirsByHost', () => {
  it('lists the root and the expanded folders as absolute paths, most recently expanded first after the root', () => {
    tree('a', 'h1', '/proj', ['src', 'docs'])
    expect(watchedDirsByHost().get('h1')).toEqual(['/proj', '/proj/docs', '/proj/src'])
  })
  it('groups by host and ignores trees that have no root yet', () => {
    tree('a', 'h1', '/p1', [])
    tree('b', 'h2', '/p2', [])
    updateTreeMemory('c', (m) => { m.binding = treeBinding('h3', 's', 'i') })
    expect(Object.fromEntries(watchedDirsByHost())).toEqual({ h1: ['/p1'], h2: ['/p2'] })
  })
  it('every tree of a host gets its root in before any expanded folder, so one big tree cannot crowd out another', () => {
    tree('a', 'h1', '/pa', Array.from({ length: 250 }, (_, i) => `d${i}`))
    tree('b', 'h1', '/pb', ['x'])
    const dirs = watchedDirsByHost().get('h1')!
    expect(dirs.slice(0, 2)).toEqual(['/pa', '/pb'])
  })
  it('expanded folders of all the host\'s trees go by when they were expanded, newest first', () => {
    tree('a', 'h1', '/pa', [])
    tree('b', 'h1', '/pb', [])
    updateTreeMemory('a', (m) => { for (let i = 0; i < 250; i++) expandLevel(m, `d${i}`) })
    updateTreeMemory('b', (m) => expandLevel(m, 'x'))
    updateTreeMemory('a', (m) => expandLevel(m, 'late'))
    expect(watchedDirsByHost().get('h1')!.slice(0, 5)).toEqual(['/pa', '/pb', '/pa/late', '/pb/x', '/pa/d249'])
  })
})

describe('watchLists with folders', () => {
  it('puts editor files first and folders after', () => {
    tree('a', 'h1', '/proj', ['src'])
    expect(watchLists(state([tab(0, '/proj/a.ts')])).get('h1')).toEqual(['/proj/a.ts', '/proj', '/proj/src'])
  })
  it('199 editor files + 5 folders -> only 1 folder fits under the cap', () => {
    tree('a', 'h1', '/proj', ['d1', 'd2', 'd3', 'd4'])
    const tabs = Array.from({ length: MAX_WATCH_PATHS - 1 }, (_, i) => tab(i, `/f${i}`))
    const list = watchLists(state(tabs)).get('h1')!
    expect(list).toHaveLength(MAX_WATCH_PATHS)
    expect(list.slice(0, MAX_WATCH_PATHS - 1)).toEqual(tabs.map((_, i) => `/f${i}`))
    expect(list[MAX_WATCH_PATHS - 1]).toBe('/proj')
  })
  it('a host with folders only still gets a list', () => {
    tree('a', 'h2', '/p2', [])
    expect(watchLists(state([])).get('h2')).toEqual(['/p2'])
  })
})

describe('notifyTreeDirsChanged', () => {
  it('asks only the expanded levels whose path changed, on the same host', () => {
    tree('a', 'h1', '/proj', ['src', 'docs'])
    tree('b', 'h2', '/proj', ['src'])
    const a = vi.fn(); const b = vi.fn()
    registerTreeReloader('a', a); registerTreeReloader('b', b)
    notifyTreeDirsChanged('h1', ['/proj/src', '/proj/collapsed', '/proj/src/deep'])
    expect(a.mock.calls).toEqual([['src']])
    expect(b).not.toHaveBeenCalled()
    notifyTreeDirsChanged('h1', ['/proj'])
    expect(a).toHaveBeenLastCalledWith('')
  })

  it('a tree that is not mounted forgets the changed levels, so they are listed again when it comes back', () => {
    tree('c', 'h1', '/proj', ['src', 'docs'])
    updateTreeMemory('c', (m) => { for (const p of ['', 'src', 'docs']) m.children.set(p, { entries: [], truncated: false }) })
    notifyTreeDirsChanged('h1', ['/proj/src'])
    expect([...getTreeMemory('c')!.children.keys()].sort()).toEqual(['', 'docs'])
    expect(getTreeMemory('c')!.expanded.has('src')).toBe(true)
  })

  it('a tree that is not mounted also drops the listing on its way for a changed level, so it cannot write the old contents back', () => {
    tree('d', 'h1', '/proj', ['src'])
    updateTreeMemory('d', (m) => { m.loads.set('src', 7) })
    notifyTreeDirsChanged('h1', ['/proj/src'])
    expect(getTreeMemory('d')!.loads.has('src')).toBe(false)
  })
})

