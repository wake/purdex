import { describe, it, expect } from 'vitest'
import { fsErrorText } from './fs-error'
import en from '../locales/en.json'

const t = (key: string) => (en as Record<string, string>)[key] ?? `MISSING:${key}`
const withCode = (fsCode: string, message = 'daemon sentence') => Object.assign(new Error(message), { fsCode })

describe('fsErrorText', () => {
  it('says what happened to the file for a failed precondition and for silence', () => {
    expect(fsErrorText(withCode('changed'), t)).toBe('The file on disk just changed, so nothing was saved.')
    expect(fsErrorText(withCode('missing'), t)).toBe('The file is no longer on disk, so nothing was saved.')
    expect(fsErrorText(withCode('timeout'), t)).toBe('The host did not respond, so it is unclear whether this finished.')
  })
  it.each([
    'not_found', 'not_directory', 'permission_denied', 'exists', 'is_directory', 'not_regular',
    'no_space', 'too_large', 'invalid_request', 'io_error', 'changed', 'missing', 'timeout',
  ])('has a localized sentence for %s', (code) => {
    const text = fsErrorText(withCode(code), t)
    expect(text).not.toContain('MISSING')
    expect(text).not.toBe('daemon sentence')
  })
  it('explains a network failure instead of "Failed to fetch"', () => {
    const text = fsErrorText(new TypeError('Failed to fetch'), t)
    expect(text).not.toContain('Failed to fetch')
    expect(text).not.toContain('MISSING')
  })
  it('shows the original message of a TypeError that is not a failed fetch', () => {
    expect(fsErrorText(new TypeError('x.map is not a function'), t)).toBe('x.map is not a function')
  })
  it('says the request was cancelled for an AbortError', () => {
    const text = fsErrorText(new DOMException('aborted', 'AbortError'), t)
    expect(text).not.toContain('MISSING')
    expect(text).not.toBe('aborted')
  })
  it('shows the daemon sentence when there is no code (older daemon)', () => {
    expect(fsErrorText(new Error('file not found'), t)).toBe('file not found')
  })
  it('falls back to a generic sentence', () => {
    expect(fsErrorText(undefined, t)).not.toContain('MISSING')
    expect(fsErrorText(new Error(''), t)).not.toContain('MISSING')
  })
})
