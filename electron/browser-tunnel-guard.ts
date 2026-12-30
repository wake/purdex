// The security boundary of a host pane's loopback proxy: it keeps external sites
// away from the remote host's loopback services. Every `allow` is listed here;
// anything else is refused. Chromium writes Origin, Referer and Sec-Fetch-*, so a
// page cannot forge them.
import { isLoopbackHost, isLoopbackUrl } from './loopback-url'

export type Verdict = { allow: true } | { allow: false; why: 'target' | 'upgrade' | 'no-origin' | 'external' }

type Headers = NodeJS.Dict<string[]>

const ALLOW: Verdict = { allow: true }
const deny = (why: 'target' | 'upgrade' | 'no-origin' | 'external'): Verdict => ({ allow: false, why })

const SAME_SITE = ['same-origin', 'same-site']

const isSingle = (values: string[] | undefined, want: string) => values?.length === 1 && values[0] === want

// A repeated header could be read one way here and another way upstream.
const hasRepeatedProvenance = (headers: Headers) =>
  Object.entries(headers).some(
    ([name, values]) =>
      (name === 'origin' || name === 'referer' || name.startsWith('sec-fetch-')) && values!.length > 1,
  )

/** `headers` is `req.headersDistinct`. */
export function judgeHttp(method: string, url: string, headers: Headers): Verdict {
  let target: URL
  try {
    target = new URL(url)
  } catch {
    return deny('target')
  }
  if (target.protocol !== 'http:' || !isLoopbackHost(target.hostname) || target.username || target.password) {
    return deny('target')
  }
  if (!isSingle(headers.host, target.host)) return deny('target')
  if (headers.upgrade) return deny('upgrade')
  if (hasRepeatedProvenance(headers)) return deny('external')

  const origin = headers.origin?.[0]
  const referer = headers.referer?.[0]
  const site = headers['sec-fetch-site']?.[0]
  if (origin === undefined && referer === undefined && site === undefined) return deny('no-origin')

  const fromLoopback = [origin, referer].some((v) => v !== undefined && isLoopbackUrl(v))
  const fromSameSite = site !== undefined && SAME_SITE.includes(site)

  if (headers['sec-fetch-dest']?.[0] === 'document' && headers['sec-fetch-mode']?.[0] === 'navigate') {
    // Any site may link or redirect here (login callbacks); it may not post here.
    if (method === 'GET' || method === 'HEAD') return ALLOW
    return (origin !== undefined && isLoopbackUrl(origin)) || fromSameSite ? ALLOW : deny('external')
  }

  // `Origin: null` is neither loopback nor external.
  if (origin !== undefined && origin !== 'null' && !isLoopbackUrl(origin)) return deny('external')
  if (referer !== undefined && !isLoopbackUrl(referer)) return deny('external')
  return fromLoopback || fromSameSite || site === 'none' ? ALLOW : deny('no-origin')
}

const REQUEST_LINE = /^GET \/[!-~]* HTTP\/1\.1$/
// A token name, then a value without CR, LF or other controls. A continuation
// line starts with a space, so it fails the name.
const HEADER_LINE = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):([\t\x20-\x7e\x80-\xff]*)$/

// The headers of a plaintext `GET … HTTP/1.1` head, or null. A TLS hello fails here too.
function parseHandshake(bytes: string): Headers | null {
  const end = bytes.indexOf('\r\n\r\n')
  if (end < 0) return null
  const [requestLine, ...lines] = bytes.slice(0, end).split('\r\n')
  if (!REQUEST_LINE.test(requestLine)) return null
  const headers: Headers = Object.create(null)
  for (const line of lines) {
    const match = HEADER_LINE.exec(line)
    if (!match) return null
    ;(headers[match[1].toLowerCase()] ??= []).push(match[2].replace(/^[\t ]+|[\t ]+$/g, ''))
  }
  return headers
}

const isWebSocketUpgrade = (headers: Headers) =>
  headers.upgrade?.length === 1 &&
  headers.upgrade[0].toLowerCase() === 'websocket' &&
  !!headers.connection?.some((v) => v.split(',').some((token) => token.trim().toLowerCase() === 'upgrade')) &&
  headers['sec-websocket-key']?.length === 1 &&
  /^[A-Za-z0-9+/]{22}==$/.test(headers['sec-websocket-key'][0]) &&
  isSingle(headers['sec-websocket-version'], '13')

/** `target` is the CONNECT authority, `firstBytes` what the tunnel sends first (latin1). */
export function judgeWebSocket(target: string, firstBytes: string): Verdict {
  if (!/^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9_.-]+):\d+$/.test(target)) return deny('target')
  let url: URL
  try {
    // Parsed as http so that port 80 drops out, as it does from the browser's Host.
    url = new URL(`http://${target}`)
  } catch {
    return deny('target')
  }
  if (!isLoopbackHost(url.hostname)) return deny('target')

  const headers = parseHandshake(firstBytes)
  if (!headers) return deny('upgrade')
  if (!isSingle(headers.host, url.host)) return deny('target')
  if (!isWebSocketUpgrade(headers)) return deny('upgrade')
  if (hasRepeatedProvenance(headers)) return deny('external')

  const origin = headers.origin?.[0]
  if (origin === undefined) return deny('no-origin')
  return isLoopbackUrl(origin) ? ALLOW : deny('external')
}
