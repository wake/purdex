import { describe, it, expect } from 'vitest'
import type { ReviewComment } from '../../stores/useReviewCommentsStore'
import { placeComments } from './comment-place'

const c = (line: number, lineText: string, id = `c${line}`): ReviewComment => ({ id, path: 'a.go', line, lineText, body: 'b' })
const where = (r: ReturnType<typeof placeComments>) => Object.fromEntries([...r.at].map(([l, cs]) => [l, cs.map((x) => x.id)]))

describe('placeComments', () => {
  it('leaves a comment whose line still holds its text', () => {
    const r = placeComments([c(2, 'b')], 'a\nb\nc')
    expect(where(r)).toEqual({ 2: ['c2'] })
    expect(r.lost).toEqual([])
  })

  it('moves it down or up to the line with its text', () => {
    expect(where(placeComments([c(2, 'b')], 'x\ny\na\nb'))).toEqual({ 4: ['c2'] })
    expect(where(placeComments([c(4, 'b')], 'b\ny\nz\nw'))).toEqual({ 1: ['c4'] })
  })

  it('takes the nearer of two candidates, and the earlier one on a tie', () => {
    expect(where(placeComments([c(5, 'b')], 'b\nx\nx\nx\nx\nx\nb\nb'))).toEqual({ 7: ['c5'] })
    expect(where(placeComments([c(3, 'b')], 'b\nx\nx\nx\nb'))).toEqual({ 1: ['c3'] })
  })

  it('is lost when no line has the text', () => {
    const r = placeComments([c(2, 'gone')], 'a\nb')
    expect(r.at.size).toBe(0)
    expect(r.lost.map((x) => x.id)).toEqual(['c2'])
  })

  it('a blank line is only found at its own number', () => {
    expect(where(placeComments([c(2, '')], 'a\n\nc'))).toEqual({ 2: ['c2'] })
    const r = placeComments([c(2, '  ')], 'a\nb\n\n')
    expect(r.lost.map((x) => x.id)).toEqual(['c2'])
  })

  it('reads CRLF files', () => {
    expect(where(placeComments([c(1, 'a')], 'x\r\na\r\nb'))).toEqual({ 2: ['c1'] })
  })

  it('a line number past the end of the file still looks for the text', () => {
    expect(where(placeComments([c(99, 'b')], 'a\nb'))).toEqual({ 2: ['c99'] })
    expect(placeComments([c(99, 'zzz')], 'a\nb').lost).toHaveLength(1)
  })

  it('keeps several comments of one line in order', () => {
    expect(where(placeComments([c(2, 'b', 'x'), c(2, 'b', 'y')], 'a\nb'))).toEqual({ 2: ['x', 'y'] })
  })
})
