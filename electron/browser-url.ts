const ALLOWED_SCHEMES = new Set(['http:', 'https:'])

export function isAllowedUrl(url: string): boolean {
  try {
    return ALLOWED_SCHEMES.has(new URL(url).protocol)
  } catch {
    return false
  }
}

// Origin and error code only: a URL, and Electron's error message that quotes it, can carry tokens.
export function logUrlError(prefix: string, url: string, err: unknown): void {
  const code = (err as { code?: unknown } | null)?.code
  // A newer navigation replaced this load.
  if (code === 'ERR_ABORTED' || code === -3) return
  console.error(prefix, new URL(url).origin, typeof code === 'string' || typeof code === 'number' ? code : 'unknown')
}
