import { describe, expect, it } from 'vitest'
import { hostFor, hostUrl, isHostId, isLoopbackHost, isLoopbackUrl } from './loopback-url'

describe('isLoopbackHost', () => {
  it.each([
    'localhost', 'LocalHost', 'localhost.', 'a.localhost', 'A_b-1.c.LOCALHOST.', '127.0.0.1', '[::1]',
  ])('accepts %s', (h) => {
    expect(isLoopbackHost(h)).toBe(true)
  })
  it.each([
    '', '.localhost', 'a..localhost', 'localhost..', 'a/b.localhost', 'a b.localhost', 'localhost\n',
    'evillocalhost', 'localhost.evil.com', '127.0.0.1.evil.com', '127.0.0.2', '0.0.0.0', '169.254.169.254',
    '::1', '[::2]', '[::ffff:7f00:1]',
  ])('rejects %j', (h) => {
    expect(isLoopbackHost(h)).toBe(false)
  })
})

describe('isLoopbackUrl', () => {
  it.each(['http://localhost:5173/a', 'https://127.0.0.1/', 'http://[::1]:80/'])('accepts %s', (u) => {
    expect(isLoopbackUrl(u)).toBe(true)
  })
  it.each([
    '', 'null', 'localhost', '/a', 'ws://localhost/', 'ftp://localhost/', 'file://localhost/a',
    'http://evil.com#localhost', 'http://evil.com/?localhost',
  ])('rejects %j', (u) => {
    expect(isLoopbackUrl(u)).toBe(false)
  })
})

describe('isHostId', () => {
  it.each(['a', 'Ab_9-z', 'x'.repeat(128)])('accepts %s', (v) => {
    expect(isHostId(v)).toBe(true)
  })
  it.each(['', 'x'.repeat(129), 'name:code', 'a b', 'a\n', 12, null, undefined, ['a']])('rejects %j', (v) => {
    expect(isHostId(v)).toBe(false)
  })
})

describe('hostFor', () => {
  it('keeps the host only for a loopback URL', () => {
    expect(hostFor('https://localhost:8443/', 'h1')).toBe('h1')
    expect(hostFor('https://example.com/', 'h1')).toBeUndefined()
    expect(hostFor('http://localhost/', undefined)).toBeUndefined()
  })
})

describe('hostUrl', () => {
  it.each([
    ['http://0.0.0.0:3000', 'http://localhost:3000/'],
    ['https://0.0.0.0:8443/a%20b?q=1#f', 'https://localhost:8443/a%20b?q=1#f'],
  ])('with a host, reads %s as %s', (from, to) => {
    expect(hostUrl(from, 'h1')).toBe(to)
  })
  // Untouched, to the character: nothing else is run through URL.
  it.each([
    ['http://0.0.0.0:3000', undefined], ['HTTP://LocalHost:3000', 'h1'], ['http://example.com?x=0.0.0.0', 'h1'],
    ['http://0.0.0.0.example.com', 'h1'], ['ws://0.0.0.0:1', 'h1'], ['0.0.0.0:3000', 'h1'], ['', 'h1'],
  ])('leaves %j (host %s) as written', (url, hostId) => {
    expect(hostUrl(url, hostId)).toBe(url)
  })
})
