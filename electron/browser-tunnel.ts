// Opens one raw TCP tunnel to a loopback port of a host, through its daemon.
// The token is in the request headers, so no log here and no Error object leaves.
import { request as httpRequest, validateHeaderValue, type ClientRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Socket } from 'node:net'

export type HostErrorReason = 'port-closed' | 'host-offline' | 'unauthorized' | 'unsupported' | 'host-missing' | 'https-loopback'

export type DialResult = { ok: true; socket: Socket } | { ok: false; reason: HostErrorReason | 'other' }

const PROTOCOL = 'pdx-loopback'
const MAX_ERROR_BODY = 4096

function reasonFor(status: number | undefined, code: unknown): HostErrorReason | 'other' {
  if (status === 401 || (status === 403 && code === 'admin_only')) return 'unauthorized'
  if (status === 404) return 'unsupported'
  if (status === 502 && code === 'port_closed') return 'port-closed'
  return 'other'
}

/** The `error` field of the daemon's JSON error body. */
function errorCode(body: Buffer): unknown {
  try {
    return (JSON.parse(body.toString('utf8')) as { error?: unknown } | null)?.error
  } catch {
    return undefined
  }
}

export function dialTunnel(access: { origin: string; token: string | null }, port: number, timeoutMs = 10_000): Promise<DialResult> {
  return new Promise((resolve) => {
    const { origin, token } = access
    if (!token) return resolve({ ok: false, reason: 'unauthorized' })

    let req: ClientRequest
    try {
      const authorization = `Bearer ${token}`
      validateHeaderValue('Authorization', authorization)
      const url = new URL(`/api/loopback/${port}`, origin)
      const request = url.protocol === 'https:' ? httpsRequest : httpRequest
      req = request(url, {
        agent: false,
        headers: { Connection: 'Upgrade', Upgrade: PROTOCOL },
      })
      // Not in the options above: NODE_DEBUG=net prints those.
      req.setHeader('Authorization', authorization)
    } catch {
      // Thrown for a bad origin or header value; its message stays here.
      return resolve({ ok: false, reason: 'other' })
    }

    let done = false
    const finish = (result: DialResult) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (!result.ok) req.destroy()
      resolve(result)
    }
    const fail = (reason: HostErrorReason | 'other') => finish({ ok: false, reason })
    const timer = setTimeout(() => fail('host-offline'), timeoutMs)
    // HPE_*: something answered, but not in valid HTTP.
    req.on('error', (err: NodeJS.ErrnoException) => fail(err.code?.startsWith('HPE_') ? 'other' : 'host-offline'))

    req.on('upgrade', (res, socket, head) => {
      socket.on('error', () => {}) // nobody else listens until the caller takes it
      if (res.headers.upgrade !== PROTOCOL) return fail('other') // req.destroy() takes the socket with it
      if (head.length) socket.unshift(head)
      socket.setKeepAlive(true)
      finish({ ok: true, socket })
    })

    req.on('response', (res) => {
      const status = res.statusCode
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_ERROR_BODY) fail(reasonFor(status, undefined))
        else chunks.push(chunk)
      })
      res.on('close', () => fail(reasonFor(status, res.complete ? errorCode(Buffer.concat(chunks)) : undefined)))
    })

    req.end()
  })
}
