import { describe, expect, it } from 'vitest'
import { hostIsIpLiteral, isPublicAddress, parsePreviewUrl } from './link-preview-address'

describe('parsePreviewUrl', () => {
  it('accepts http and https', () => {
    expect(parsePreviewUrl('https://example.com/a?b=1')?.href).toBe('https://example.com/a?b=1')
    expect(parsePreviewUrl('http://example.com')?.hostname).toBe('example.com')
  })
  it.each([
    ['non-string', 42], ['undefined', undefined], ['null', null], ['object', {}],
    ['too long', 'https://example.com/' + 'a'.repeat(2048)],
    ['garbage', 'not a url'], ['empty', ''],
    ['file', 'file:///etc/passwd'], ['javascript', 'javascript:alert(1)'],
    ['data', 'data:text/html,hi'], ['ftp', 'ftp://example.com/'],
    ['user:pass', 'http://user:pass@example.com/'], ['user only', 'http://user@example.com/'],
  ])('rejects %s', (_n, raw) => {
    expect(parsePreviewUrl(raw)).toBeNull()
  })
  it('accepts a URL of exactly 2048 characters', () => {
    const raw = 'https://example.com/' + 'a'.repeat(2048 - 'https://example.com/'.length)
    expect(raw.length).toBe(2048)
    expect(parsePreviewUrl(raw)).not.toBeNull()
  })
  it.each([
    'http://2130706433/', 'http://017700000001/', 'http://0x7f000001/', 'http://0x7f.1/', 'http://127.1/',
  ])('normalizes %s to 127.0.0.1, which is then blocked', (raw) => {
    const u = parsePreviewUrl(raw)
    expect(u?.hostname).toBe('127.0.0.1')
    expect(isPublicAddress(u!.hostname)).toBe(false)
  })
})

describe('isPublicAddress: IPv4', () => {
  it.each([
    '8.8.8.8', '1.1.1.1', '9.255.255.255', '11.0.0.0', '100.63.255.255', '100.128.0.0', '126.255.255.255', '128.0.0.0',
    '169.253.255.255', '169.255.0.0', '172.15.255.255', '172.32.0.0', '192.0.1.1', '192.0.3.1', '192.167.255.255',
    '192.169.0.0', '198.17.255.255', '198.20.0.0', '198.51.99.255', '198.51.101.0', '203.0.112.255', '203.0.114.0',
    '223.255.255.255',
  ])('allows %s', (ip) => expect(isPublicAddress(ip)).toBe(true))
  it.each([
    '0.0.0.0', '0.255.255.255', '10.0.0.1', '10.255.255.255', '100.64.0.0', '100.127.255.255', '127.0.0.1',
    '127.255.255.255', '169.254.0.1', '169.254.255.255', '172.16.0.0', '172.31.255.255', '192.0.0.1', '192.0.2.1',
    '192.168.0.1', '192.168.255.255', '198.18.0.0', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1',
    '239.255.255.255', '240.0.0.1', '255.255.255.255',
  ])('blocks %s', (ip) => expect(isPublicAddress(ip)).toBe(false))
})

describe('isPublicAddress: IPv6', () => {
  it.each(['2606:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '::ffff:808:808', '3fff::1', '2001:1::1'])(
    'allows %s', (ip) => expect(isPublicAddress(ip)).toBe(true))
  it.each([
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1',
    '64:ff9b::a00:1', '2002:a00:1::', '2001:db8::1', '2001::1', 'fe80::1%en0', '1fff::1', '4000::1',
    '::ffff:100.64.0.1', '::ffff:0.0.0.0',
  ])('blocks %s', (ip) => expect(isPublicAddress(ip)).toBe(false))
})

describe('isPublicAddress: garbage', () => {
  it.each(['', 'example.com', '1.2.3', '256.1.1.1', '1.2.3.4.5', ':::', '[::1]', 'zzzz::1', ' 8.8.8.8'])(
    'blocks %j', (ip) => expect(isPublicAddress(ip)).toBe(false))
})

describe('hostIsIpLiteral', () => {
  it('returns the address for IP literals, brackets removed', () => {
    expect(hostIsIpLiteral('8.8.8.8')).toBe('8.8.8.8')
    expect(hostIsIpLiteral('[2606:4700::1111]')).toBe('2606:4700::1111')
    expect(hostIsIpLiteral('[::1]')).toBe('::1')
  })
  it('returns null for names', () => {
    expect(hostIsIpLiteral('example.com')).toBeNull()
    expect(hostIsIpLiteral('1.2.3.4.example')).toBeNull()
    expect(hostIsIpLiteral('')).toBeNull()
  })
})
