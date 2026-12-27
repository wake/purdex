// #4111: whatever lands in the draft has a separator behind it, at the very end of the draft too; the caret goes behind that separator.
import { describe, it, expect } from 'vitest'
import { insertAt } from './insertion-anchor'

describe('insertAt at the end of the draft (#4111)', () => {
  it('inline: a space is added behind the text and end is behind it', () => {
    const r = insertAt('hello', 5, '[Image #1]', 'inline')
    expect(r.draft).toBe('hello [Image #1] ')
    expect(r.end).toBe(r.draft.length)
  })
  it('line: a line break is added behind the path and end is behind it', () => {
    const r = insertAt('hello', 5, '/up/a.pdf', 'line')
    expect(r.draft).toBe('hello\n/up/a.pdf\n')
    expect(r.end).toBe(r.draft.length)
  })
  it('an empty draft gets the same: the text and its separator', () => {
    const i = insertAt('', 0, '[Image #1]', 'inline')
    expect(i.draft).toBe('[Image #1] ')
    expect(i.end).toBe(11)
    const l = insertAt('', 0, '/up/a.pdf', 'line')
    expect(l.draft).toBe('/up/a.pdf\n')
    expect(l.end).toBe(10)
  })
  it('a separator that is already behind it is not added twice, end steps over it', () => {
    const i = insertAt('a b', 1, 'X', 'inline')
    expect(i.draft).toBe('a X b')
    expect(i.end).toBe(4)
    const l = insertAt('a\nb', 1, '/p', 'line')
    expect(l.draft).toBe('a\n/p\nb')
    expect(l.end).toBe(5)
  })
  it('inline in front of a line break is the middle of the text: no space is added, end stops behind the token', () => {
    const r = insertAt('a\nb', 1, 'X', 'inline')
    expect(r.draft).toBe('a X\nb')
    expect(r.end).toBe(3)
  })
  it('in the middle of the text nothing changes: a separator on each side', () => {
    const r = insertAt('helloworld', 5, 'X', 'inline')
    expect(r.draft).toBe('hello X world')
    expect(r.end).toBe(8)
  })
})

describe('insertAt with lineFollows (#4188)', () => {
  it('inline puts a line break behind the text and end is behind it', () => {
    const r = insertAt('/p\n', 0, 'X', 'inline', true)
    expect(r.draft).toBe('X\n/p\n')
    expect(r.end).toBe(2)
  })
  it('a line break that is already behind it is not added twice', () => {
    const r = insertAt('\n/p', 0, 'X', 'inline', true)
    expect(r.draft).toBe('X\n/p')
    expect(r.end).toBe(2)
  })
})
