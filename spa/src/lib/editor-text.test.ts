import { describe, it, expect } from 'vitest'
import { decodeText, encodeText } from './editor-text'

const enc = (s: string) => new TextEncoder().encode(s)
const bytes = (...b: number[]) => new Uint8Array(b)

describe('decodeText', () => {
  it('decodes empty and ASCII', () => {
    expect(decodeText(new Uint8Array())).toEqual({ text: '', encoding: 'utf8' })
    expect(decodeText(enc('hello\n'))).toEqual({ text: 'hello\n', encoding: 'utf8' })
  })
  it('decodes CJK', () => {
    expect(decodeText(enc('中文'))).toEqual({ text: '中文', encoding: 'utf8' })
  })
  it('strips a leading BOM and records it', () => {
    expect(decodeText(bytes(0xef, 0xbb, 0xbf, 0x61))).toEqual({ text: 'a', encoding: 'utf8-bom' })
    expect(decodeText(bytes(0xef, 0xbb, 0xbf))).toEqual({ text: '', encoding: 'utf8-bom' })
  })
  it('keeps a U+FEFF that is not at the start', () => {
    expect(decodeText(enc('a\uFEFFb'))).toEqual({ text: 'a\uFEFFb', encoding: 'utf8' })
  })
  it('accepts a literal U+FFFD', () => {
    expect(decodeText(enc('a\uFFFDb'))).toEqual({ text: 'a\uFFFDb', encoding: 'utf8' })
  })
  it('rejects Latin-1, truncated sequences and NUL', () => {
    expect(decodeText(bytes(0x63, 0x61, 0x66, 0xe9))).toBeNull()
    expect(decodeText(bytes(0x61, 0xe4, 0xb8))).toBeNull()
    expect(decodeText(bytes(0x61, 0x00, 0x62))).toBeNull()
  })
})

describe('encodeText', () => {
  it('round-trips valid input byte for byte', () => {
    const cases = [
      new Uint8Array(), enc('abc'), enc('中文\r\n'), bytes(0xef, 0xbb, 0xbf, 0x61), bytes(0xef, 0xbb, 0xbf),
      enc('a\uFEFFb'), enc('a\uFFFDb'),
    ]
    for (const input of cases) {
      const d = decodeText(input)!
      expect(Array.from(encodeText(d.text, d.encoding))).toEqual(Array.from(input))
    }
  })
})
