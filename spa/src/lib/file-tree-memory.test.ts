import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  removePathUnder, renamePathUnder, treeBinding, clearAllTreeMemory, forgetTreeMemory, treeMemoryBelongs, getTreeMemory, getTreeMemoryVersion, subscribeTreeMemory, updateTreeMemory,
} from './file-tree-memory'

beforeEach(() => clearAllTreeMemory())

describe('file-tree-memory', () => {
  it('is empty until first use, keeps changes, and keys by tree id', () => {
    expect(getTreeMemory('a')).toBeUndefined()
    updateTreeMemory('a', (m) => { m.selected = 'x'; m.expanded.add('src') })
    expect(getTreeMemory('a')?.selected).toBe('x')
    expect(getTreeMemory('a')?.expanded.has('src')).toBe(true)
    expect(getTreeMemory('b')).toBeUndefined()
  })

  it('notifies subscribers on change and forget, but not for a silent change', () => {
    const l = vi.fn()
    const off = subscribeTreeMemory(l)
    const v0 = getTreeMemoryVersion()
    updateTreeMemory('a', (m) => { m.scrollTop = 5 })
    expect(l).toHaveBeenCalledTimes(1)
    updateTreeMemory('a', (m) => { m.scrollTop = 6 }, false)
    expect(l).toHaveBeenCalledTimes(1)
    forgetTreeMemory('a')
    expect(l).toHaveBeenCalledTimes(2)
    expect(getTreeMemory('a')).toBeUndefined()
    expect(getTreeMemoryVersion()).toBeGreaterThan(v0)
    off()
    updateTreeMemory('a', () => {})
    expect(l).toHaveBeenCalledTimes(2)
  })
})

describe('treeMemoryBelongs', () => {
  const mem = (binding: string) => updateTreeMemory('b', (m) => { m.binding = binding })
  it('is true only for the host and session the memory was listed for', () => {
    const m = mem(treeBinding('h1', 's1', 'i'))
    expect(treeMemoryBelongs(m, 'h1', 's1', 'i')).toBe(true)
    expect(treeMemoryBelongs(m, 'h2', 's1', 'i')).toBe(false)
    expect(treeMemoryBelongs(m, 'h1', 's2', 'i')).toBe(false)
  })
  it('another tmux generation of the same code is another session; a memory from before the generation was known belongs to any', () => {
    expect(treeMemoryBelongs(mem(treeBinding('h1', 's1', 'i')), 'h1', 's1', 'j')).toBe(false)
    expect(treeMemoryBelongs(mem(treeBinding('h1', 's1', 'i')), 'h1', 's1', '')).toBe(false)
    expect(treeMemoryBelongs(mem(treeBinding('h1', 's1', '')), 'h1', 's1', 'j')).toBe(true)
  })
  it('is false for no memory, and a fresh memory (empty binding) belongs to nobody', () => {
    expect(treeMemoryBelongs(undefined, 'h1', 's1', 'i')).toBe(false)
    expect(treeMemoryBelongs(mem(''), 'h1', 's1', 'i')).toBe(false)
  })
})

describe('renamePathUnder', () => {
  it('keeps when each moved folder was expanded', () => {
    const m = updateTreeMemory('ro', (x) => { x.expanded = new Set(['a', 'a/sub']); x.openedAt = new Map([['a', 3], ['a/sub', 5], ['b', 1]]) })
    renamePathUnder(m, 'a', 'z')
    expect(Object.fromEntries(m.openedAt)).toEqual({ z: 3, 'z/sub': 5, b: 1 })
  })

  it('drops the listings on their way under the old path, so a late one is not written back', () => {
    const m = updateTreeMemory('rl', (x) => { x.loads = new Map([['a', 1], ['a/sub', 2], ['ab', 3]]) })
    renamePathUnder(m, 'a', 'z')
    expect([...m.loads.keys()]).toEqual(['ab'])
  })

  it('moves expanded folders, listed levels and the selection under the renamed folder, not a sibling with the same prefix', () => {
    const m = updateTreeMemory('rn', (x) => {
      x.expanded = new Set(['a', 'a/sub', 'ab'])
      x.children = new Map([['a', { entries: [], truncated: false }], ['a/sub', { entries: [], truncated: false }], ['ab', { entries: [], truncated: false }]])
      x.selected = 'a/sub/f.txt'
    })
    renamePathUnder(m, 'a', 'z')
    expect([...m.expanded].sort()).toEqual(['ab', 'z', 'z/sub'])
    expect([...m.children.keys()].sort()).toEqual(['ab', 'z', 'z/sub'])
    expect(m.selected).toBe('z/sub/f.txt')
    m.selected = 'ab/x'
    renamePathUnder(m, 'a', 'q')
    expect(m.selected).toBe('ab/x')
  })
})

describe('removePathUnder', () => {
  it('drops a new-file box inside the deleted folder and a rename of anything under it, not a sibling with the same prefix', () => {
    const m = updateTreeMemory('rm', (x) => { x.draft = { parent: 'a/sub', kind: 'file', name: 'n' }; x.renaming = { path: 'a/f.txt', name: 'g.txt' } })
    removePathUnder(m, 'a')
    expect(m.draft).toBeNull()
    expect(m.renaming).toBeNull()
    const k = updateTreeMemory('rk', (x) => { x.draft = { parent: 'ab', kind: 'dir', name: 'n' }; x.renaming = { path: 'ab/f.txt', name: 'g' } })
    removePathUnder(k, 'a')
    expect(k.draft).not.toBeNull()
    expect(k.renaming).not.toBeNull()
  })
})
