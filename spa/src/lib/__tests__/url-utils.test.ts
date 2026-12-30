import { describe, it, expect } from 'vitest'
import { normalizeUrl } from '../url-utils'

describe('normalizeUrl', () => {
  it('returns valid https URL as-is', () => {
    expect(normalizeUrl('https://github.com')).toBe('https://github.com/')
  })

  it('returns valid http URL as-is', () => {
    expect(normalizeUrl('http://localhost:3000')).toBe('http://localhost:3000/')
  })

  it('prepends https:// when no scheme', () => {
    expect(normalizeUrl('github.com')).toBe('https://github.com/')
  })

  it('prepends https:// for domain with path', () => {
    expect(normalizeUrl('github.com/wake/purdex')).toBe('https://github.com/wake/purdex')
  })

  it('returns null for javascript: scheme', () => {
    expect(normalizeUrl('javascript:alert(1)')).toBeNull()
  })

  it('returns null for file: scheme', () => {
    expect(normalizeUrl('file:///etc/passwd')).toBeNull()
  })

  it('returns null for ftp: scheme', () => {
    expect(normalizeUrl('ftp://example.com')).toBeNull()
  })

  it('returns null for empty string', () => {
    expect(normalizeUrl('')).toBeNull()
  })

  it('returns null for whitespace only', () => {
    expect(normalizeUrl('   ')).toBeNull()
  })

  it('trims whitespace', () => {
    expect(normalizeUrl('  https://github.com  ')).toBe('https://github.com/')
  })

  it('returns null for malformed URL', () => {
    expect(normalizeUrl('not a url at all')).toBeNull()
  })

  it.each([
    ['localhost:3000', 'http://localhost:3000/'],
    ['LOCALHOST:3000/a?next=https://x.example', 'http://localhost:3000/a?next=https://x.example'],
    ['app.localhost:80', 'http://app.localhost/'],
    ['localhost.:3000', 'http://localhost.:3000/'],
    ['app.localhost.', 'http://app.localhost./'],
    ['127.0.0.1:8080', 'http://127.0.0.1:8080/'],
    ['[::1]:5173', 'http://[::1]:5173/'],
    ['10.0.0.5', 'http://10.0.0.5/'],
    ['172.16.0.1', 'http://172.16.0.1/'],
    ['172.31.255.1', 'http://172.31.255.1/'],
    ['192.168.1.2', 'http://192.168.1.2/'],
    ['100.64.0.2:7860', 'http://100.64.0.2:7860/'],
    ['100.127.0.1', 'http://100.127.0.1/'],
    ['172.15.0.1', 'https://172.15.0.1/'],
    ['172.32.0.1', 'https://172.32.0.1/'],
    ['100.63.0.1', 'https://100.63.0.1/'],
    ['100.128.0.1', 'https://100.128.0.1/'],
    ['8.8.8.8', 'https://8.8.8.8/'],
    ['10.example.com', 'https://10.example.com/'],
    ['localhost.example.com', 'https://localhost.example.com/'],
    ['example.com:80', 'https://example.com:80/'],
    ['example.com:', 'https://example.com/'],
    ['user:password@example.com', null], // the same shape as mailto:a@b.example
    ['https://localhost:3000', 'https://localhost:3000/'],
    ['HTTP://example.com', 'http://example.com/'],
    ['mailto:a@b.example', null],
    ['javascript:alert(1)', null],
    ['file:///etc/passwd', null],
    ['about:blank', null],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeUrl(input)).toBe(expected)
  })
})
