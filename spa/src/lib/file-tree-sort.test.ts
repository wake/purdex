import { describe, it, expect } from 'vitest'
import { sortEntries } from './file-tree-sort'

const e = (name: string, isDir = false) => ({ name, isDir, isSymlink: false, size: 0, mtime: 0 })

describe('sortEntries', () => {
  it('puts folders first and sorts names naturally', () => {
    const out = sortEntries([e('file10'), e('z', true), e('file2'), e('y', true)])
    expect(out.map((x) => x.name)).toEqual(['y', 'z', 'file2', 'file10'])
  })

  it('orders names that differ only by case the same way every time', () => {
    const a = sortEntries([e('a'), e('A')]).map((x) => x.name)
    const b = sortEntries([e('A'), e('a')]).map((x) => x.name)
    expect(a).toEqual(b)
  })

  it('does not mutate its input', () => {
    const input = [e('b'), e('a')]
    sortEntries(input)
    expect(input.map((x) => x.name)).toEqual(['b', 'a'])
  })
})
