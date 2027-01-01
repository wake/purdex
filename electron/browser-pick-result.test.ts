import { describe, it, expect } from 'vitest'
import { PICK_LIMITS, pageAddress, readPicked } from './browser-pick-result'

const GOOD = {
  tag: 'button', selector: 'main > button', name: 'Save', text: 'Save',
  width: 120, height: 32, outline: ['<button>', '  <svg>'], truncated: false,
}
const over = (n: number) => 'x'.repeat(n + 1)

describe('readPicked', () => {
  it('builds its own object from the known fields only', () => {
    const data = JSON.parse(`{"__proto__":{"polluted":1},"constructor":7,"page":"p","hostId":"h",${JSON.stringify(GOOD).slice(1)}`)
    const got = readPicked(data)!
    expect(got).toStrictEqual(GOOD)
    expect(got.outline).not.toBe(data.outline)
  })

  it.each(['tag', 'name', 'text'] as const)('cuts %s to its limit', (key) => {
    const got = readPicked({ ...GOOD, [key]: over(PICK_LIMITS[key]) })!
    expect(got[key]).toHaveLength(PICK_LIMITS[key])
    expect(got.truncated).toBe(true)
  })

  it('does not call what an array brought along', () => {
    const outline = Object.assign(['<a>'], { slice: 1, every: 1, map: 1, forEach: 1, [Symbol.iterator]: 1 })
    let got: ReturnType<typeof readPicked> = null
    expect(() => { got = readPicked({ ...GOOD, outline }) }).not.toThrow()
    expect(got).toMatchObject({ outline: ['<a>'] })
  })

  it('drops an over-long selector whole, and cuts the outline both ways', () => {
    expect(readPicked({ ...GOOD, selector: over(PICK_LIMITS.selector) })).toMatchObject({ selector: '', truncated: true })
    expect(readPicked({ ...GOOD, outline: Array(31).fill('<a>') })).toMatchObject({ outline: Array(30).fill('<a>'), truncated: true })
    expect(readPicked({ ...GOOD, outline: [over(160)] })).toMatchObject({ outline: ['x'.repeat(160)], truncated: true })
  })

  it('never leaves half a surrogate pair', () => {
    expect(readPicked({ ...GOOD, tag: `${'x'.repeat(39)}😀` })!.tag).toBe('x'.repeat(39))
  })

  it.each<[string, unknown]>([
    ['null', null],
    ['a string', 'button'],
    ['an array', [GOOD]],
    ['a missing field', { ...GOOD, name: undefined }],
    ['a number for a string', { ...GOOD, text: 1 }],
    ['an object for a string', { ...GOOD, selector: { toString: null } }],
    ['a non-string line behind its own methods', { ...GOOD, outline: Object.assign([2], { slice: 1, every: 1, map: 1, [Symbol.iterator]: 1 }) }],
    ['a string outline', { ...GOOD, outline: '<a>' }],
    ['a non-string line', { ...GOOD, outline: ['<a>', 2] }],
    ['a sparse outline', { ...GOOD, outline: new Array(4_000_000_000) }],
    ['a string flag', { ...GOOD, truncated: 'no' }],
    ...[NaN, -1, Infinity, 10.5, '1'].map((width) => [`width ${width}`, { ...GOOD, width }] as [string, unknown]),
    ['a bad height', { ...GOOD, height: null }],
  ])('refuses %s', (_what, data) => {
    expect(readPicked(data)).toBeNull()
  })
})

describe('pageAddress', () => {
  it('keeps origin and path only', () => {
    expect(pageAddress('http://u:p@localhost:3000/a?t=1#x')).toBe('http://localhost:3000/a')
    expect(pageAddress(`https://a.example/${over(300)}`)).toHaveLength(300)
  })

  it.each(['file:///etc/hosts', 'data:text/html,x', 'about:blank', ''])('has none for %j', (url) => {
    expect(pageAddress(url)).toBeNull()
  })
})
