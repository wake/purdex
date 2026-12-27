import { describe, expect, it } from 'vitest'
import { restoreLineEndings, toSingleEol } from './editor-eol'

const EOL_RE = /\r\n|\r|\n/g

const MIXED = 'a\r\nb\nc\rd\r\ne\n'

describe('toSingleEol', () => {
  it('turns CRLF, lone CR and LF into the one ending', () => {
    expect(toSingleEol(MIXED, '\n')).toBe('a\nb\nc\nd\ne\n')
    expect(toSingleEol(MIXED, '\r\n')).toBe('a\r\nb\r\nc\r\nd\r\ne\r\n')
  })
})

describe('restoreLineEndings', () => {
  it('one char changed on one line: only that text changes, every ending kept (lone CR too)', () => {
    expect(restoreLineEndings(MIXED, 'a\nb\ncX\nd\ne\n')).toBe('a\r\nb\ncX\rd\r\ne\n')
    expect(restoreLineEndings(MIXED, 'aX\nb\nc\nd\ne\n')).toBe('aX\r\nb\nc\rd\r\ne\n')
  })
  it('Enter splitting a CRLF line inside an LF file gives both halves CRLF', () => {
    expect(restoreLineEndings('a\nbc\r\nd\n', 'a\nb\nc\nd\n')).toBe('a\nb\r\nc\r\nd\n')
  })
  it('a deleted line removes its own ending', () => {
    expect(restoreLineEndings(MIXED, 'a\nc\nd\ne\n')).toBe('a\r\nc\rd\r\ne\n')
  })
  it('insertion in the middle follows the line before', () => {
    expect(restoreLineEndings(MIXED, 'a\nb\nX\nc\nd\ne\n')).toBe('a\r\nb\nX\nc\rd\r\ne\n')
    expect(restoreLineEndings(MIXED, 'a\nX\nb\nc\nd\ne\n')).toBe('a\r\nX\r\nb\nc\rd\r\ne\n')
  })
  it('insertion at the start follows the line after', () => {
    expect(restoreLineEndings(MIXED, 'X\na\nb\nc\nd\ne\n')).toBe('X\r\na\r\nb\nc\rd\r\ne\n')
  })
  it('insertion at the end follows the last ending', () => {
    expect(restoreLineEndings(MIXED, 'a\nb\nc\nd\ne\nX\n')).toBe('a\r\nb\nc\rd\r\ne\nX\n')
    expect(restoreLineEndings('a\r\nb', 'a\nb\nc')).toBe('a\r\nb\r\nc')
  })
  it('adding and removing the final newline', () => {
    expect(restoreLineEndings('a\r\nb\nc', 'a\nb\nc\n')).toBe('a\r\nb\nc\n')
    expect(restoreLineEndings('a\r\nb\nc\r\n', 'a\nb\nc')).toBe('a\r\nb\nc')
  })
  it('a whole replacement maps endings by position', () => {
    expect(restoreLineEndings('a\r\nb\nc\r', 'x\ny\nz\nw')).toBe('x\r\ny\nz\rw')
    expect(restoreLineEndings('a\r\nb\nc\r', 'x\ny\nz\nw\nv\nu')).toBe('x\r\ny\nz\rw\rv\ru')
  })
  it('ignores the endings of the edited text', () => {
    expect(restoreLineEndings(MIXED, 'a\rb\r\nc\nd\re\r\n')).toBe(MIXED)
    expect(restoreLineEndings(MIXED, 'a\r\nb\r\nc\r\nd\r\ne\r\n')).toBe(MIXED)
  })
  it('is idempotent', () => {
    for (const e of ['a\nb\nX\nc\nd\ne\n', 'x\ny', 'b\nx\nc\nd\ne\n', '', 'a\nb\nc\nd\ne']) {
      const once = restoreLineEndings(MIXED, e)
      expect(restoreLineEndings(MIXED, once)).toBe(once)
    }
  })
  it('the untouched round trip returns the original', () => {
    expect(restoreLineEndings(MIXED, toSingleEol(MIXED, '\n'))).toBe(MIXED)
    expect(restoreLineEndings(MIXED, toSingleEol(MIXED, '\r\n'))).toBe(MIXED)
  })
})

// Verbatim copy of the pre-optimisation implementation: the fuzz below proves the scanning version is equivalent.
function refSplit(s: string): { texts: string[]; ends: string[] } {
  const texts: string[] = []
  const ends: string[] = []
  let last = 0
  for (const m of s.matchAll(EOL_RE)) {
    texts.push(s.slice(last, m.index))
    ends.push(m[0])
    last = m.index + m[0].length
  }
  texts.push(s.slice(last))
  return { texts, ends }
}

function referenceRestore(original: string, edited: string): string {
  const o = refSplit(original)
  const e = refSplit(edited)
  const ol = o.texts.length
  const el = e.texts.length
  let p = 0
  while (p < ol && p < el && o.texts[p] === e.texts[p]) p++
  let s = 0
  while (s < ol - p && s < el - p && o.texts[ol - 1 - s] === e.texts[el - 1 - s]) s++
  const oc = ol - p - s
  const ends: string[] = new Array(el).fill('')
  for (let i = 0; i < p; i++) ends[i] = o.ends[i] ?? ''
  for (let k = 0; k < s; k++) ends[el - 1 - k] = o.ends[ol - 1 - k] ?? ''
  for (let i = p; i < el - s; i++) {
    const k = i - p
    ends[i] = (oc > 0 ? o.ends[p + Math.min(k, oc - 1)] : (p > 0 ? o.ends[p - 1] : o.ends[p])) ?? ''
  }
  let prev = o.ends[0] ?? '\n'
  let out = ''
  for (let i = 0; i < el; i++) {
    let end = i === el - 1 ? '' : ends[i]
    if (i < el - 1) { if (end === '') end = prev; prev = end }
    out += e.texts[i] + end
  }
  return out
}


function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('restoreLineEndings equivalence with the reference implementation', () => {
  for (const [name, words] of [['short', ['a', 'b', 'x', '']], ['long (exercises the native-compare runs)', ['a', 'b', '', 'L'.repeat(70) + 'p', 'M'.repeat(150), 'N'.repeat(300)]]] as const) it(`matches on 2000 seeded random cases: ${name}`, () => {
    const rnd = mulberry32(20261227)
    const pick = <T,>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]
    const int = (n: number) => Math.floor(rnd() * n)
    let cases = 0
    for (let n = 0; n < 2000; n++) {
      const count = int(9)
      const texts: string[] = []
      let original = ''
      for (let i = 0; i < count; i++) {
        const t = pick([...words])
        texts.push(t)
        original += t + (i === count - 1 && rnd() < 0.5 ? '' : pick(['\r\n', '\n', '\r']))
      }
      const lines = [...texts]
      for (let k = int(4); k > 0; k--) {
        const at = int(lines.length + 1)
        switch (int(6)) {
          case 0: lines.splice(at, 0, pick([...words])); break
          case 1: lines.splice(at, 1); break
          case 2: if (lines.length) lines[at % lines.length] = pick([...words, 'ab']); break
          case 3: if (lines.length) { const i = at % lines.length; lines.splice(i, 1, lines[i], pick([words[0], ''])) } break
          case 4: if (lines.length > 1) { const i = at % (lines.length - 1); lines.splice(i, 2, lines[i] + lines[i + 1]) } break
          default: if (lines.length && lines[lines.length - 1] === '') lines.pop(); else lines.push('')
        }
      }
      const edited = lines.join(rnd() < 0.2 ? '\r\n' : '\n')
      expect(restoreLineEndings(original, edited), JSON.stringify([original, edited])).toBe(referenceRestore(original, edited))
      cases++
    }
    expect(cases).toBe(2000)
  })
})
