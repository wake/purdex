import { describe, it, expect } from 'vitest'
import { MAX_PROMPT_BYTES, planSend, utf8Bytes } from '../conversations/send-plan'
import { buildBatches, fits, splitBatches, WORDING, type ReviewItem } from './review-message'

const it1 = (path: string, line: number, lineText: string, body: string, id = `${path}:${line}`): ReviewItem => ({ id, path, line, lineText, body })
const LIMIT = MAX_PROMPT_BYTES - 1

describe('a single message', () => {
  it('is the spec\'s example, word for word, sorted by path and line', () => {
    const r = buildBatches([
      it1('spa/src/foo.ts', 42, 'const x = 1', '這裡要處理 null'),
      it1('internal/a.go', 10, 'return err', '包一層說明'),
    ])
    expect(r).toEqual([{
      text: '請依下列行內評論修改，不要 commit。\n\ninternal/a.go:10\n> return err\n包一層說明\n\nspa/src/foo.ts:42\n> const x = 1\n這裡要處理 null',
      ids: ['internal/a.go:10', 'spa/src/foo.ts:42'],
    }])
  })

  it('keeps the given order for the same path and line, and sorts lines as numbers', () => {
    const r = buildBatches([it1('a', 10, 'x', 'ten'), it1('a', 9, 'x', 'nine'), it1('a', 9, 'x', 'nine again', 'second')])
    expect(r[0].ids).toEqual(['a:9', 'second', 'a:10'])
  })

  it('quotes at most 120 characters without splitting an emoji', () => {
    const r = buildBatches([it1('a', 1, '😀'.repeat(130), 'b')])
    expect(r[0].text).toContain(`> ${'😀'.repeat(120)}\nb`)
    expect(r[0].text).not.toContain('😀'.repeat(121))
  })

  it('nothing in, nothing out', () => expect(buildBatches([])).toEqual([]))
})

/** Items of one known size: a body of `n` ASCII bytes. */
const big = (n: number, at: number, id?: string) => it1('f', at, 'q', 'x'.repeat(n), id)

describe('the limit', () => {
  it('exactly the limit is one message; one byte more is split', () => {
    const base = utf8Bytes(buildBatches([big(0, 1), big(0, 2)])[0].text)
    const pad = LIMIT - base // spread over two bodies
    const fitOne = buildBatches([big(pad - 1000, 1), big(1000, 2)])
    expect(fitOne).toHaveLength(1)
    expect(utf8Bytes(fitOne[0].text)).toBe(LIMIT)
    expect(buildBatches([big(pad - 999, 1), big(1000, 2)]).length).toBe(2)
  })

  it('counts Chinese and emoji by their UTF-8 bytes', () => {
    // 1330 CJK chars = 3990 bytes: with the header and the quote it is over, and 1200 of them is under
    expect(buildBatches([it1('a', 1, 'q', '中'.repeat(1330))].concat(it1('b', 1, 'q', 'x')))).toHaveLength(2)
    expect(buildBatches([it1('a', 1, 'q', '中'.repeat(1200))])).toHaveLength(1)
    expect(buildBatches([it1('a', 1, 'q', '😀'.repeat(990)), it1('b', 1, 'q', 'x')])).toHaveLength(2) // 3960 bytes + the rest
  })
})

describe('split messages', () => {
  const items = [big(1500, 1, 'a'), big(1500, 2, 'b'), big(1500, 3, 'c')]
  const head = (k: number, n: number) => `行內評論第 ${k} 則，共 ${n} 則。`
  const txt = (i: ReviewItem) => `f:${i.line}\n> q\n${i.body}`

  it('two messages: the first only numbered and asking to wait, the last with the instruction at its end', () => {
    const r = buildBatches([big(2500, 1, 'a'), big(2000, 2, 'b')])
    expect(r.map((b) => b.ids)).toEqual([['a'], ['b']])
    expect(r[0].text).toBe(`${head(1, 2)}還有後續，先不要動手。\n\n${txt(big(2500, 1))}`)
    expect(r[1].text).toBe(`${head(2, 2)}\n\n${txt(big(2000, 2))}\n\n請依上列評論修改，不要 commit。`)
  })

  it('three messages, whole comments only, in order', () => {
    const r = buildBatches([big(2000, 1, 'a'), big(2000, 2, 'b'), big(2000, 3, 'c')])
    expect(r.map((b) => b.ids)).toEqual([['a'], ['b'], ['c']])
    expect(r[1].text.startsWith(`${head(2, 3)}還有後續，先不要動手。\n\n`)).toBe(true)
    expect(r[2].text.startsWith(`${head(3, 3)}\n\n`)).toBe(true)
    expect(r[2].text.endsWith('\n\n請依上列評論修改，不要 commit。')).toBe(true)
  })

  it('packs several comments into a message while they fit', () => {
    const r = buildBatches(items)
    expect(r.map((b) => b.ids)).toEqual([['a', 'b'], ['c']])
    expect(r.map((b) => b.text.split('\n')[0])).toEqual([`${head(1, 2)}還有後續，先不要動手。`, head(2, 2)]) // counts the messages, not the comments
  })

  it('every message passes planSend unchanged, and each comment is in exactly one', () => {
    const many = Array.from({ length: 23 }, (_, n) => it1(`p${n % 4}`, n, '中文引用 😀', '評論'.repeat(100 + n * 20), `i${n}`))
    const r = buildBatches(many)
    expect(r.length).toBeGreaterThan(2)
    for (const b of r) expect(planSend(b.text)).toEqual({ ok: true, text: b.text })
    expect(r.flatMap((b) => b.ids).sort()).toEqual(many.map((m) => m.id).sort())
  })

  it('anything `fits` accepts never makes a message over the limit', () => {
    for (let n = 3000; n < 4000; n += 37) {
      const c = it1('some/long/path/to/a/file.ts', 12345, '中'.repeat(120), '評'.repeat(Math.floor(n / 3)))
      if (!fits(c)) continue
      for (const batch of buildBatches([{ ...c, id: 'x' }, it1('z', 1, 'q', 'tail', 'y'), it1('z', 2, 'q', 'tail', 'w')])) expect(utf8Bytes(batch.text)).toBeLessThanOrEqual(LIMIT)
    }
  })
})

describe('fits', () => {
  it('refuses a comment that cannot go out alone, and accepts a short one', () => {
    expect(fits({ path: 'a', line: 1, lineText: 'q', body: 'short' })).toBe(true)
    expect(fits({ path: 'a', line: 1, lineText: 'q', body: 'x'.repeat(4000) })).toBe(false)
  })
  it('is decided by the longest wording', () => {
    expect(WORDING.part(1, 2)).toContain('先不要動手')
  })
})

describe('splitBatches', () => {
  const W = { single: 'S', part: (k: number, n: number) => `P${k}/${n}`, lastPart: (n: number) => `L${n}`, lastFooter: 'F' }
  it('one message without numbering or footer when the parts fit', () => {
    expect(splitBatches(['a', 'b'], W)).toEqual([{ text: 'S\n\na\n\nb', count: 2 }])
  })
  it('splits between parts, numbers every message, and asks for the work only in the last', () => {
    const big = 'x'.repeat(1500)
    const r = splitBatches([big, big, big], W)
    expect(r.map((b) => b.count)).toEqual([2, 1])
    expect(r[0].text.startsWith('P1/2\n\n')).toBe(true)
    expect(r[1].text).toBe(`L2\n\n${big}\n\nF`)
  })
  it('no parts, no messages', () => { expect(splitBatches([], W)).toEqual([]) })
})
