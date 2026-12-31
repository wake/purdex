// The HTTP proxy of one host's browser panes: loopback traffic goes through it
// into raw tunnels to that host. What may pass is decided by browser-tunnel-guard
// alone. Nothing here logs: it holds the host token and the proxy password.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Agent, createServer, request, type ClientRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { dialTunnel, HostErrorReason } from './browser-tunnel'
import { judgeHttp, judgeWebSocket } from './browser-tunnel-guard'

type Access = { origin: string; token: string | null }
type Reason = HostErrorReason | 'other'
// The socket of one request: gone() tells a late dial that nobody wants it.
type DialOptions = { port: number; gone: () => boolean }

export interface HostProxy {
  port: number
  username: string
  password: string
  reasonOf(httpStatusText: string): HostErrorReason | undefined
  /** The host was removed: ends every connection at once, and dials still under way. New ones are judged by access(). */
  cut(): void
  close(): Promise<void>
}

const REASONS: HostErrorReason[] = ['port-closed', 'host-offline', 'unauthorized', 'unsupported', 'host-missing']
const MAX_HANDSHAKE = 16 * 1024
const BLOCKED = 'Purdex blocked this request.'
const CHALLENGE = 'Basic realm="purdex"'

/** `rawHeaders` without hop-by-hop ones and Trailer (trailers are not passed on); an array, to keep every Set-Cookie. */
function endToEnd(raw: string[]): string[] {
  const drop = ['connection', 'keep-alive', 'trailer']
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i].toLowerCase() === 'connection') drop.push(...raw[i + 1].split(',').map((t) => t.trim().toLowerCase()))
  }
  return raw.filter((_, i) => {
    const name = raw[i - (i % 2)].toLowerCase()
    return !name.startsWith('proxy-') && !drop.includes(name)
  })
}

export async function startHostProxy(deps: {
  access: () => Access | null | undefined
  dial: typeof dialTunnel
  /** For tests. */
  times?: { idleMs?: number; pollMs?: number; handshakeMs?: number }
}): Promise<HostProxy> {
  const { idleMs = 30_000, pollMs = 5_000, handshakeMs = 10_000 } = deps.times ?? {}
  const username = 'pdx'
  const password = randomBytes(32).toString('hex')
  const credentials = Buffer.from(`Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`)
  const prefix = `pdx-${randomBytes(16).toString('hex')}-`
  const clients = new Set<Socket>()
  const tunnels = new Set<Socket>()
  let poll: NodeJS.Timeout | undefined
  let closing: Promise<void> | undefined
  let current: { key: string; agent: Agent } | undefined

  /** Bumped by cut(): a dial from before it is not taken, even if the host is back by then. */
  let generation = 0

  const cut = () => {
    generation++
    for (const s of [...clients, ...tunnels]) s.destroy()
  }

  /** Dials H; `done` never gets a socket that is no longer wanted. */
  function open(access: Access, port: number, gone: () => boolean, done: (socket: Socket | undefined, reason: Reason) => void) {
    const started = generation
    void deps.dial(access, port).then((result) => {
      if (!result.ok) return done(undefined, result.reason)
      const { socket } = result
      const removed = started !== generation || deps.access() === null
      if (closing || removed || gone()) {
        socket.destroy()
        return done(undefined, removed ? 'host-missing' : 'other')
      }
      socket.on('error', () => {})
      tunnels.add(socket)
      // A removed host is cut by cut(); looking as well is a safeguard for when nobody calls it.
      poll ??= setInterval(() => deps.access() === null && cut(), pollMs).unref()
      socket.once('close', () => {
        tunnels.delete(socket)
        if (tunnels.size) return
        clearInterval(poll)
        poll = undefined
      })
      done(socket, 'other')
    })
  }

  const dropIdle = (idle: Socket[] = []) => idle.forEach((s) => s.destroy())

  /** One agent per access, so that a changed token or address never reuses a connection. */
  function agentFor(access: Access): Agent {
    const key = JSON.stringify([access.origin, access.token])
    if (current?.key === key) return current.agent
    if (current) {
      // Not destroy(): that would cut the requests in flight as well.
      current.agent.keepSocketAlive = () => false
      Object.values(current.agent.freeSockets).forEach((idle) => dropIdle(idle))
    }
    // The timeout closes idle sockets only; on a busy one Node just emits an event.
    const agent = new Agent({ keepAlive: true, timeout: idleMs })
    Object.assign(agent, {
      createConnection: ({ port, gone }: DialOptions, done: (err: Error | null, socket?: Socket) => void) =>
        open(access, port, gone, (socket, reason) =>
          socket ? done(null, socket) : done(Object.assign(new Error('tunnel failed'), { reason }))),
    })
    current = { key, agent }
    return agent
  }

  const authStatus = (req: IncomingMessage) => {
    const given = req.headers['proxy-authorization']
    if (given === undefined) return 407
    const bytes = Buffer.from(given)
    return bytes.length === credentials.length && timingSafeEqual(bytes, credentials) ? undefined : 403
  }

  function fail(req: IncomingMessage, res: ServerResponse, reason: Reason) {
    if (res.headersSent || res.destroyed) return void res.destroy()
    // Only a navigation: Electron hands main its status text, and pages cannot read that.
    const named = reason !== 'other' && req.headers['sec-fetch-dest'] === 'document'
    res.writeHead(502, named ? prefix + reason : 'Bad Gateway', { 'Content-Length': 0 }).end()
  }

  function forward(req: IncomingMessage, res: ServerResponse, url: URL) {
    const bodiless = !req.headers['transfer-encoding'] && !Number(req.headers['content-length'] ?? 0)
    let upstream: ClientRequest | undefined
    const drop = () => upstream?.destroy()
    res.on('close', () => {
      if (!res.writableFinished || req.socket.destroyed) drop()
      // Answered before the upload is done: from here on only the socket tells of a disconnect.
      else if (!req.complete) req.socket.once('close', drop)
    })
    req.on('end', () => req.socket.off('close', drop)) // the connection may serve many more requests

    const attempt = (mayRetry: boolean) => {
      const access = deps.access()
      if (!access) return fail(req, res, access === null ? 'host-missing' : 'host-offline')
      let readBefore: number | undefined
      let socket: Socket | undefined
      let answered = false
      const options = {
        agent: agentFor(access),
        host: url.hostname,
        port: Number(url.port || 80),
        method: req.method,
        path: url.pathname + url.search,
        headers: endToEnd(req.rawHeaders),
        gone: () => res.destroyed,
      }
      let sent: ClientRequest
      try {
        sent = upstream = request(options)
      } catch {
        return fail(req, res, 'other')
      }
      sent.on('socket', (s) => {
        socket = s
        // What came along with the tunnel's 101 is counted already, but not read by us yet.
        readBefore = s.bytesRead - s.readableLength
      })
      sent.on('response', (up) => {
        answered = true
        up.on('error', () => {})
        // A response cut short must not look like a finished one.
        up.on('close', () => up.complete || res.destroy())
        try {
          res.writeHead(up.statusCode!, up.statusMessage, endToEnd(up.rawHeaders))
        } catch {
          up.destroy()
          return fail(req, res, 'other')
        }
        res.flushHeaders()
        up.pipe(res)
      })
      sent.on('upgrade', (_up, s) => {
        s.destroy()
        fail(req, res, 'other')
      })
      sent.on('error', (err: Error & { reason?: Reason }) => {
        // Once answered, the response's own 'close' tells whether it was cut short.
        if (answered || res.destroyed) return
        const silent = socket && socket.bytesRead === readBefore
        if (!silent) return fail(req, res, err.reason ?? 'other')
        const safe = req.method === 'GET' || req.method === 'HEAD'
        if (sent.reusedSocket) {
          // Those of this port are likely as dead: the next try, ours or the browser's, gets a new connection.
          dropIdle(options.agent.freeSockets[options.agent.getName(options)])
          if (mayRetry && bodiless && safe) return attempt(false)
        } else if (!safe) {
          // Hanging up could make the browser send it again, and the site would get it twice.
          return fail(req, res, 'other')
        }
        // The site hung up without a byte. So do we: the browser then does what it does without a proxy.
        res.destroy()
      })
      // Nobody takes the rest of the upload now; left unread it would stall the client.
      sent.on('close', () => req.unpipe(sent).resume())
      if (bodiless) sent.end()
      else req.pipe(sent)
    }
    attempt(true)
  }

  const server = createServer((req, res) => {
    req.on('error', () => {})
    const status = authStatus(req)
    if (status) return void res.writeHead(status, status === 407 ? { 'Proxy-Authenticate': CHALLENGE } : {}).end()
    const url = URL.canParse(req.url!) ? new URL(req.url!) : undefined
    if (url?.hostname === 'pdx-check.localhost') return void res.writeHead(204).end()
    // Port 0: Node would connect to 80 instead.
    if (!url || url.port === '0' || !judgeHttp(req.method!, req.url!, req.headersDistinct).allow) return void res.writeHead(403).end(BLOCKED)
    forward(req, res, url)
  })
  // The default 300 s would cut a slow upload; headersTimeout still applies.
  server.requestTimeout = 0

  server.on('connection', (socket) => {
    clients.add(socket)
    socket.on('error', () => {})
    socket.once('close', () => clients.delete(socket))
  })

  server.on('connect', (req: IncomingMessage, client: Socket, head: Buffer) => {
    const status = authStatus(req)
    if (status) {
      const challenge = status === 407 ? `Proxy-Authenticate: ${CHALLENGE}\r\n` : ''
      return void client.end(
        `HTTP/1.1 ${status} Refused\r\n${challenge}Content-Length: 0\r\nConnection: close\r\n\r\n`,
        () => client.destroy(),
      )
    }
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')

    let bytes = head
    let judged = false
    let upstream: Socket | undefined
    const deadline = setTimeout(() => client.destroy(), handshakeMs)
    // No half-close: whichever side stops, both get what was written and are closed.
    // One that takes nothing more for idleMs is closed with its bytes undelivered.
    const settle = () =>
      [client, upstream!].forEach((s) => s.setTimeout(idleMs, () => s.destroy()).end(() => s.destroy()))
    client.once('end', () => (upstream ? settle() : client.destroy()))
    client.once('close', () => clearTimeout(deadline))

    const read = (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk])
      // While dialing: a client has nothing more to say before the 101.
      if (judged) return void (bytes.length > 2 * MAX_HANDSHAKE && client.destroy())
      // TLS: refused anyway, but at the deadline the browser would try again first.
      if (bytes[0] === 0x16) return void client.destroy()
      const end = bytes.indexOf('\r\n\r\n')
      if ((end < 0 ? bytes.length : end + 4) > MAX_HANDSHAKE) return void client.destroy()
      if (end < 0) return
      judged = true
      clearTimeout(deadline)
      const access = deps.access()
      if (!judgeWebSocket(req.url!, bytes.toString('latin1')).allow || !access) return void client.destroy()
      const port = Number(new URL(`http://${req.url}`).port || 80)
      open(access, port, () => client.destroyed, (socket) => {
        if (!socket) return void client.destroy()
        upstream = socket
        client.off('data', read)
        client.once('close', settle)
        socket.once('end', settle).once('close', settle)
        socket.write(bytes)
        client.pipe(socket)
        socket.pipe(client)
      })
    }
    client.on('data', read)
    read(Buffer.alloc(0))
  })

  await new Promise<void>((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })

  return {
    port: (server.address() as AddressInfo).port,
    username,
    password,
    reasonOf: (text) => REASONS.find((reason) => text === prefix + reason),
    cut,
    close: () =>
      (closing ??= new Promise((resolve) => {
        server.close(() => resolve())
        // closeAllConnections() does not reach CONNECT sockets.
        cut()
      })),
  }
}
