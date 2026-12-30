// Which addresses mean "this machine", as seen by the host a pane is bound to.
// A copy of electron/loopback-url.ts (electron/loopback-url.parity.test.ts holds them identical): imports nothing.

const LOCALHOST_NAME = /^([a-z0-9_-]+\.)*localhost$/

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase()
  if (h === '[::1]') return true
  const name = h.endsWith('.') ? h.slice(0, -1) : h
  return name === '127.0.0.1' || LOCALHOST_NAME.test(name)
}

export function isLoopbackUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return (u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(u.hostname)
  } catch {
    return false
  }
}

export function isHostId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

export function hostFor(url: string, hostId?: string): string | undefined {
  return isLoopbackUrl(url) ? hostId : undefined
}

// Dev servers print 0.0.0.0; seen from a host pane that means the host's localhost. Anything else comes back as written.
export function hostUrl(url: string, hostId?: string): string {
  if (!hostId) return url
  try {
    const u = new URL(url)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.hostname !== '0.0.0.0') return url
    u.hostname = 'localhost'
    return u.href
  } catch {
    return url
  }
}
