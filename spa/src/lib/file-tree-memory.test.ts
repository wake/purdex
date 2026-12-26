import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  clearAllTreeMemory, forgetTreeMemory, getTreeMemory, getTreeMemoryVersion, subscribeTreeMemory, updateTreeMemory,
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
