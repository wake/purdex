const ALLOWED_SCHEMES = ['http:', 'https:']

/** Loopback, private and Tailnet hosts, which rarely serve TLS. Takes a hostname as parsed by URL. */
function isLocalHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '[::1]') return true
  const ipv4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(hostname)
  if (!ipv4) return false
  const a = Number(ipv4[1])
  const b = Number(ipv4[2])
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
}

export function normalizeUrl(input: string): string | null {
  const trimmed = input.trim()
  if (!trimmed) return null

  try {
    if (/^https?:/i.test(trimmed)) return new URL(trimmed).href
    // Another scheme. `host:port` has the same shape, told apart by the digit after the colon.
    if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(trimmed)) return null

    let parsed = new URL(`http://${trimmed}`)
    // Parsed again from the input: the http parse has already dropped an explicit `:80`.
    if (!isLocalHost(parsed.hostname)) parsed = new URL(`https://${trimmed}`)
    return ALLOWED_SCHEMES.includes(parsed.protocol) ? parsed.href : null
  } catch {
    return null
  }
}
