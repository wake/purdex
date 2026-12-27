import { describe, expect, it } from 'vitest'
import { restoreLineEndings, toSingleEol } from './editor-eol'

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
