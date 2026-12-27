// electron/link-preview-address.ts — the two gates in front of a link preview fetch: which URLs may be asked for at all,
// and which IP addresses a name may resolve to. The page's link text is untrusted, so only plain http(s) URLs without
// credentials pass, and only public unicast addresses may be connected to. No logging here by design.
import { isIPv4, isIPv6 } from 'node:net'

const MAX_URL_LENGTH = 2048

export function parsePreviewUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || raw.length > MAX_URL_LENGTH) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username !== '' || url.password !== '') return null
  return url
}

/** The address when `hostname` (a WHATWG URL hostname) is an IP literal, brackets removed; otherwise null. */
export function hostIsIpLiteral(hostname: string): string | null {
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  return isIPv4(bare) || isIPv6(bare) ? bare : null
}

// [network, prefix length] over the 32-bit value.
const BLOCKED_V4: ReadonlyArray<readonly [number, number]> = ([
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const).map(([ip, bits]) => [v4ToNumber(ip), bits] as const)

function v4ToNumber(ip: string): number {
  return ip.split('.').reduce((n, part) => n * 256 + Number(part), 0)
}

function publicV4(n: number): boolean {
  return !BLOCKED_V4.some(([net, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(net / 2 ** (32 - bits)))
}

/** Expands to 8 groups of 16 bits, or null if it cannot be read. */
function expandV6(ip: string): number[] | null {
  let text = ip
  const dot = text.lastIndexOf('.')
  if (dot !== -1) {
    const colon = text.lastIndexOf(':')
    const tail = text.slice(colon + 1)
    if (!isIPv4(tail)) return null
    const n = v4ToNumber(tail)
    text = `${text.slice(0, colon + 1)}${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const fill = 8 - head.length - tail.length
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...tail].map((g) => parseInt(g, 16))
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null
}

/** True only for a public unicast address; anything unreadable is false. */
export function isPublicAddress(ip: string): boolean {
  if (isIPv4(ip)) return publicV4(v4ToNumber(ip))
  if (!isIPv6(ip) || ip.includes('%')) return false
  const g = expandV6(ip)
  if (!g) return false
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return publicV4(g[6] * 65536 + g[7])
  if ((g[0] & 0xe000) !== 0x2000) return false // only 2000::/3
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0x0db8)) return false // Teredo, documentation
  if (g[0] === 0x2002) return false // 6to4
  return true
}
