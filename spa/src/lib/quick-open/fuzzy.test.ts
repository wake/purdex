import { describe, it, expect } from 'vitest'
import { rankFiles } from './fuzzy'

const paths = (r: { path: string }[]) => r.map((x) => x.path)

describe('hit indexes', () => {
  it('are UTF-16 offsets into the original string even when lowercasing changes its length', () => {
    expect(rankFiles(['İx.ts'], 'x')[0].hits).toEqual([1])
  })
  it('match a query letter whose lower case is longer (İ → i̇)', () => {
    expect(rankFiles(['aİb.ts'], 'İb')[0]?.hits).toEqual([1, 2])
  })
  it('match İ in the query against its decomposed lower case in the path', () => {
    expect(rankFiles(['ai\u0307b.ts'], 'İb')[0]?.hits).toEqual([1, 2, 3])
  })
  it('lowercase the query by the same per-character rule as the path (final sigma)', () => {
    expect(rankFiles(['ΟΣ'], 'ΟΣ')[0]?.hits).toEqual([0, 1])
  })
  it('treat both lower-case sigmas as the same letter, either way round', () => {
    expect(rankFiles(['ος'], 'ΟΣ')[0]?.hits).toEqual([0, 1])
    expect(rankFiles(['ΟΣ'], 'ος')[0]?.hits).toEqual([0, 1])
    expect(rankFiles(['οσ'], 'ος')[0]?.hits).toEqual([0, 1])
  })
  it('match ß and ẞ either way round', () => {
    expect(rankFiles(['ß.md'], 'ẞ')[0]?.hits).toEqual([0])
    expect(rankFiles(['ẞ.md'], 'ß')[0]?.hits).toEqual([0])
  })
  it('count an emoji as two units', () => {
    expect(rankFiles(['😀/ab.ts'], 'ab')[0].hits).toEqual([3, 4])
  })
})

describe('rankFiles', () => {
  it('matches subsequences, case-insensitively, and drops the rest', () => {
    expect(paths(rankFiles(['src/FooBar.ts', 'README.md'], 'fbr'))).toEqual(['src/FooBar.ts'])
  })
  it('prefers a filename hit over a folder hit', () => {
    expect(paths(rankFiles(['bar/foo.ts', 'src/foo/bar.ts'], 'foo'))[0]).toBe('bar/foo.ts')
    expect(paths(rankFiles(['src/foo/bar.ts', 'bar/foo.ts'], 'foo'))[0]).toBe('bar/foo.ts')
  })
  it('prefers consecutive hits and segment starts', () => {
    expect(paths(rankFiles(['a/xaxbxc.ts', 'a/abc.ts'], 'abc'))[0]).toBe('a/abc.ts')
    expect(paths(rankFiles(['a/zzabc.ts', 'a/zz-abc.ts'], 'abc'))[0]).toBe('a/zz-abc.ts')
  })
  it('scores a filename hit above a folder-only hit even when the fallback order matches', () => {
    expect(paths(rankFiles(['f/b/z', 'f/zz/b.ts'], 'fb'))[0]).toBe('f/zz/b.ts')
  })
  it('scores consecutive hits above scattered ones when nothing else differs', () => {
    expect(paths(rankFiles(['x/zbxc.ts', 'x/zbcqqqqq.ts'], 'bc'))[0]).toBe('x/zbcqqqqq.ts')
  })
  it('prefers shorter paths on a tie', () => {
    expect(paths(rankFiles(['a/b/c/x.ts', 'x.ts'], 'x'))[0]).toBe('x.ts')
  })
  it('empty query returns the first limit entries in order', () => {
    expect(paths(rankFiles(['c', 'a', 'b'], '  ', 2))).toEqual(['c', 'a'])
  })
  it('limits results', () => {
    expect(rankFiles(['a1', 'a2', 'a3'], 'a', 2)).toHaveLength(2)
  })
  it('reports hit positions', () => {
    expect(rankFiles(['src/foo.ts'], 'sf')[0].hits).toEqual([0, 4])
  })
})
