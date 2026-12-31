import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, request, Server as HttpServer, type IncomingHttpHeaders, type IncomingMessage, type RequestListener } from 'node:http'
import { connect, createServer as createNetServer, Server as NetServer, type AddressInfo, type Socket } from 'node:net'
import { startHostProxy, type HostProxy } from './browser-host-proxy'
import type { DialResult } from './browser-tunnel'

const SITE = 'localhost:3000'
const BASE = `http://${SITE}`

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f()
  vi.restoreAllMocks()
})

async function listen(server: NetServer) {
  const sockets: Socket[] = []
  server.on('connection', (s: Socket) => {
    sockets.push(s)
    s.on('error', () => {})
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  cleanups.push(() => {
    sockets.forEach((s) => s.destroy())
    server.close()
  })
  return { port: (server.address() as AddressInfo).port, sockets }
}
const web = (handler: RequestListener = (_q, s) => s.end('ok')) => listen(createServer(handler))
/** A raw upstream: `onData` sees every chunk, with the connection's number. */
const raw = (onData: (s: Socket, text: string, nth: number) => void = () => {}) => {
  let n = 0
  return listen(createNetServer((s) => {
    const nth = ++n
    s.on('data', (d) => onData(s, d.toString('latin1'), nth))
  }))
}
const OK = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'

type Access = { origin: string; token: string | null } | null | undefined
type Times = { idleMs?: number; pollMs?: number; handshakeMs?: number }

async function setup(upstream: { port: number }, times?: Times) {
  const state = { access: { origin: 'http://h.test', token: 'tok' } as Access, gate: Promise.resolve() as Promise<unknown> }
  const dialed: Socket[] = []
  const dial = vi.fn(async (_access: unknown, _port: number): Promise<DialResult> => {
    await state.gate
    const socket = connect(upstream.port, '127.0.0.1')
    socket.on('error', () => {})
    await new Promise((done) => socket.once('connect', done))
    dialed.push(socket)
    return { ok: true, socket }
  })
  const proxy = await startHostProxy({ access: () => state.access, dial, times })
  cleanups.push(() => proxy.close())
  return { proxy, dial, dialed, state }
}
/** Holds every dial until the returned function is called. */
function hold(state: { gate: Promise<unknown> }) {
  let release = () => {}
  state.gate = new Promise<void>((done) => (release = done))
  return () => release()
}

const basic = (p: HostProxy, password = p.password) => `Basic ${Buffer.from(`${p.username}:${password}`).toString('base64')}`

interface Opts { url?: string; method?: string; headers?: Record<string, string>; auth?: string | null }
function send(p: HostProxy, { url = `${BASE}/`, method = 'GET', headers = {}, auth }: Opts = {}) {
  const req = request({
    host: '127.0.0.1', port: p.port, method, path: url, agent: false,
    headers: {
      Host: new URL(url).host, Origin: BASE,
      ...(auth === null ? {} : { 'Proxy-Authorization': auth ?? basic(p) }),
      ...headers,
    },
  })
  const response = new Promise<IncomingMessage>((done, fail) => req.on('response', done).on('error', fail))
  response.catch(() => {})
  return { req, response }
}
async function collect(res: IncomingMessage) {
  let body = ''
  for await (const chunk of res) body += chunk
  return body
}
async function get(p: HostProxy, opts: Opts & { body?: string } = {}) {
  const { req, response } = send(p, opts)
  req.end(opts.body)
  const res = await response
  return { status: res.statusCode, text: res.statusMessage!, headers: res.headers as IncomingHttpHeaders, raw: res.rawHeaders, body: await collect(res) }
}
const navigate = (p: HostProxy) => get(p, { headers: { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' } })

/** A raw client connection to the proxy, with everything it has received. */
async function client(p: HostProxy) {
  const socket = connect(p.port, '127.0.0.1')
  const c = { socket, got: '', closed: false }
  socket.on('data', (d) => (c.got += d.toString('latin1'))).on('error', () => {}).on('close', () => (c.closed = true))
  await new Promise((done) => socket.once('connect', done))
  cleanups.push(() => socket.destroy())
  return c
}
async function tunnel(p: HostProxy, auth: string | null = basic(p), target = SITE) {
  const c = await client(p)
  c.socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth === null ? '' : `Proxy-Authorization: ${auth}\r\n`}\r\n`)
  await vi.waitFor(() => expect(c.got).toContain('\r\n\r\n'))
  return c
}
const handshake = (origin = BASE) =>
  `GET /ws HTTP/1.1\r\nHost: ${SITE}\r\nOrigin: ${origin}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
  'Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nSec-WebSocket-Version: 13\r\n\r\n'
const SWITCH = 'HTTP/1.1 101 Switching Protocols\r\n\r\n'
const wsServer = () => raw((s, text) => s.write(text.startsWith('GET ') ? SWITCH : `echo:${text}`, 'latin1'))
async function openWebSocket(p: HostProxy) {
  const c = await tunnel(p)
  c.socket.write(handshake())
  await vi.waitFor(() => expect(c.got).toContain(SWITCH))
  return c
}
const gone = (socket: Socket) => vi.waitFor(() => expect(socket.destroyed).toBe(true))

describe('authentication and rules', () => {
  it('asks for credentials only when there are none, and never dials', async () => {
    const { proxy, dial } = await setup(await web())
    const none = await get(proxy, { auth: null })
    expect([none.status, none.headers['proxy-authenticate']]).toEqual([407, 'Basic realm="purdex"'])
    for (const auth of [basic(proxy, 'x'.repeat(proxy.password.length)), basic(proxy, 'short'), 'Bearer x']) {
      const wrong = await get(proxy, { auth })
      expect([wrong.status, wrong.headers['proxy-authenticate']]).toEqual([403, undefined])
    }
    const bare = await tunnel(proxy, null)
    expect(bare.got).toMatch(/^HTTP\/1\.1 407 [\s\S]*Proxy-Authenticate: Basic/)
    const bad = await tunnel(proxy, basic(proxy, 'short'))
    expect(bad.got).toMatch(/^HTTP\/1\.1 403 /)
    expect(bad.got).not.toContain('Proxy-Authenticate')
    await vi.waitFor(() => expect(bare.closed && bad.closed).toBe(true))
    expect(dial).not.toHaveBeenCalled()
  })

  it('answers pdx-check.localhost itself', async () => {
    const { proxy, dial } = await setup(await web())
    expect((await get(proxy, { url: 'http://pdx-check.localhost/' })).status).toBe(204)
    expect((await get(proxy, { url: 'http://pdx-check.localhost/', auth: null })).status).toBe(407)
    expect(dial).not.toHaveBeenCalled()
  })

  it('refuses what the rules refuse without dialing', async () => {
    const { proxy, dial } = await setup(await web())
    const refused: Opts[] = [{ headers: { Origin: 'http://evil.test' } }, { url: 'http://169.254.0.1/' }, { headers: { Host: 'other:1' } }, { url: 'http://localhost:0/' },
      { headers: { Connection: 'Upgrade', Upgrade: 'websocket' } }]
    for (const opts of refused) {
      const res = await get(proxy, opts)
      expect([res.status, res.body]).toEqual([403, 'Purdex blocked this request.'])
    }
    const c = await tunnel(proxy)
    c.socket.write(handshake('http://evil.test'))
    await vi.waitFor(() => expect(c.closed).toBe(true))
    expect(dial).not.toHaveBeenCalled()
  })
})

describe('forwarding', () => {
  it('forwards path, body and headers, without the hop-by-hop ones', async () => {
    let seen: { url?: string; headers: IncomingHttpHeaders; body: string } | undefined
    const up = await web(async (q, s) => {
      seen = { url: q.url, headers: q.headers, body: await collect(q) }
      s.writeHead(201, 'Made', ['Set-Cookie', 'a=1', 'Set-Cookie', 'b=2', 'Connection', 'x-hop', 'X-Hop', '1', 'Trailer', 'X-T', 'Proxy-Authenticate', 'Basic'])
      s.write('chun')
      s.end('ked')
    })
    const { proxy, dial } = await setup(up)
    const { req, response } = send(proxy, {
      url: `${BASE}/a%20b?q=1`, method: 'POST',
      headers: { 'Transfer-Encoding': 'chunked', 'Proxy-Connection': 'keep-alive', Connection: 'x-secret', 'X-Secret': '1', 'Keep-Alive': '5' },
    })
    req.write('up')
    req.end('load')
    const res = await response
    expect([res.statusCode, res.statusMessage, await collect(res)]).toEqual([201, 'Made', 'chunked'])
    expect(res.headers['set-cookie']).toEqual(['a=1', 'b=2'])
    expect(res.rawHeaders.filter((h) => h === 'Set-Cookie')).toHaveLength(2)
    expect([res.headers['x-hop'], res.headers['proxy-authenticate'], res.headers.trailer]).toEqual([undefined, undefined, undefined])
    expect([seen!.url, seen!.body]).toEqual(['/a%20b?q=1', 'upload'])
    expect(Object.keys(seen!.headers).filter((h) => /^(proxy-|x-secret|keep-alive)/.test(h))).toEqual([])
    expect(dial).toHaveBeenCalledWith({ origin: 'http://h.test', token: 'tok' }, 3000)
  })

  it('reuses one connection per port and keeps slow uploads alive', async () => {
    const listening = vi.spyOn(NetServer.prototype, 'listen')
    const { proxy, dial } = await setup(await web())
    const server = listening.mock.contexts.at(-1) as HttpServer
    expect(server.requestTimeout).toBe(0)
    for (let i = 0; i < 20; i++) expect((await get(proxy)).body).toBe('ok')
    expect(dial).toHaveBeenCalledTimes(1)
    await get(proxy, { url: 'http://localhost/' })
    expect(dial.mock.calls.map((c) => c[1])).toEqual([3000, 80])
  })

  it('streams, and the idle limit closes idle connections only', async () => {
    let finish = () => {}
    const up = await web((q, s) => {
      if (q.url !== '/slow') return s.end('ok')
      s.write('first')
      finish = () => s.end('last')
    })
    const { proxy, dial, dialed } = await setup(up, { idleMs: 40 })
    const { req, response } = send(proxy, { url: `${BASE}/slow` })
    req.end()
    const res = await response
    let body = ''
    res.on('data', (d) => (body += d))
    await vi.waitFor(() => expect(body).toBe('first'))
    // Outlast the idle limit several times over while the response is open.
    await new Promise<void>((done) => connect(up.port, '127.0.0.1').setTimeout(150, function (this: Socket) { this.destroy(); done() }))
    finish()
    await new Promise((done) => res.on('end', done))
    expect(body).toBe('firstlast')
    expect(dial).toHaveBeenCalledTimes(1)
    await gone(dialed[0])
  })

  it.each(['client', 'upstream'])('passes on an abort by the %s mid-response', async (who) => {
    let cut = () => {}
    let aborted = false
    const up = await web((_q, s) => {
      s.on('close', () => (aborted = true))
      s.write('part')
      cut = () => s.socket!.destroy()
    })
    const { proxy } = await setup(up)
    const { req, response } = send(proxy)
    req.end()
    const res = await response
    let body = ''
    res.on('data', (d) => (body += d)).on('error', () => {})
    await vi.waitFor(() => expect(body).toBe('part'))
    if (who === 'client') {
      req.destroy()
      await vi.waitFor(() => expect(aborted).toBe(true))
    } else {
      cut()
      await vi.waitFor(() => expect(res.closed).toBe(true))
      expect(res.complete).toBe(false)
    }
  })
})

describe('an answer before the upload is done', () => {
  const REJECT = 'HTTP/1.1 413 No\r\nContent-Length: 0\r\n\r\n'

  const head = (p: HostProxy, line: string, host: string) => `${line} HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${BASE}\r\nProxy-Authorization: ${basic(p)}\r\n`

  it('drops the tunnel when the client then gives up', async () => {
    const { proxy, dialed } = await setup(await raw((s) => s.write(REJECT)))
    const c = await client(proxy)
    c.socket.write(`${head(proxy, `POST ${BASE}/`, SITE)}Content-Length: 9\r\n\r\nx`)
    await vi.waitFor(() => expect(c.got).toContain('413'))
    await get(proxy, { url: 'http://pdx-check.localhost/' }) // time to drop it too early
    expect([c.closed, dialed[0].destroyed]).toEqual([false, false])
    c.socket.destroy()
    await gone(dialed[0])
  })

  it('takes the rest of the upload when the site has hung up, and leaves nothing on the connection', async () => {
    const listening = vi.spyOn(NetServer.prototype, 'listen')
    const { proxy, dialed } = await setup(await raw((s) => s.end(REJECT)))
    let served: Socket | undefined
    ;(listening.mock.contexts.at(-1) as HttpServer).once('connection', (s: Socket) => (served = s))
    const rest = 4 * 1024 * 1024
    const c = await client(proxy)
    const listeners: number[] = []
    for (let i = 0; i < 2; i++) {
      c.got = ''
      c.socket.write(`${head(proxy, `POST ${BASE}/`, SITE)}Content-Length: ${rest + 1}\r\n\r\nx`)
      await vi.waitFor(() => expect(c.got).toContain('413'))
      await gone(dialed[i])
      c.socket.write('x'.repeat(rest))
      c.socket.write(`${head(proxy, 'GET http://pdx-check.localhost/', 'pdx-check.localhost')}\r\n`)
      await vi.waitFor(() => expect(c.got).toContain('HTTP/1.1 204'))
      listeners.push(served!.listenerCount('close'))
    }
    expect(listeners[1]).toBe(listeners[0])
  })
})

describe('failures', () => {
  it('names the reason on a navigation, and only there', async () => {
    const { proxy, dial, state } = await setup(await web())
    for (const reason of ['port-closed', 'host-offline', 'unauthorized', 'unsupported', 'host-missing'] as const) {
      dial.mockResolvedValueOnce({ ok: false, reason })
      const res = await navigate(proxy)
      expect([res.status, proxy.reasonOf(res.text)]).toEqual([502, reason])
      expect(proxy.reasonOf(res.text.replace(/^pdx-./, 'pdx-z'))).toBeUndefined()
      expect(proxy.reasonOf(`${res.text}x`)).toBeUndefined()
    }
    dial.mockResolvedValueOnce({ ok: false, reason: 'port-closed' })
    expect((await get(proxy)).text).toBe('Bad Gateway')
    dial.mockResolvedValueOnce({ ok: false, reason: 'other' })
    expect((await navigate(proxy)).text).toBe('Bad Gateway')
    expect(proxy.reasonOf('Bad Gateway')).toBeUndefined()

    dial.mockClear()
    for (const [access, reason] of [[null, 'host-missing'], [undefined, 'host-offline']] as const) {
      state.access = access
      expect(proxy.reasonOf((await navigate(proxy)).text)).toBe(reason)
      const c = await tunnel(proxy)
      c.socket.write(handshake())
      await vi.waitFor(() => expect(c.closed).toBe(true))
    }
    expect(dial).not.toHaveBeenCalled()
  })

  it.each(['HTTP/1.1 101 X\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n', 'HTTP/1.1 099 X\r\nContent-Length: 0\r\n\r\n'])(
    'answers 502 when the site replies %j', async (reply) => {
      const { proxy, dialed } = await setup(await raw((s) => s.write(reply)))
      expect((await get(proxy)).status).toBe(502)
      await gone(dialed[0])
    })

  // The first connection answers once, then does `then` with the next request on it.
  const flaky = (then: (s: Socket) => void) => {
    let served = 0
    return raw((s, text, nth) => {
      if (!/ HTTP\/1\.1\r\n/.test(text)) return
      if (nth === 1 && served++) then(s)
      else s.write(OK)
    })
  }

  it('retries a bodiless GET once when a reused connection was already dead', async () => {
    const { proxy, dial } = await setup(await flaky((s) => s.destroy()))
    await get(proxy)
    expect((await get(proxy)).body).toBe('ok')
    expect(dial).toHaveBeenCalledTimes(2)
  })

  it('retries on a new connection, not on another kept one that may be dead too', async () => {
    const waiting: Socket[] = []
    const { proxy, dial, dialed } = await setup(await raw((s, _text, nth) => {
      if (nth > 2) return void s.write(OK)
      if (waiting.includes(s)) return void s.destroy()
      // Both answered together, so that both are kept.
      if (waiting.push(s) === 2) waiting.forEach((w) => w.write(OK))
    }))
    await Promise.all([get(proxy), get(proxy)])
    expect((await get(proxy)).body).toBe('ok')
    expect(dial).toHaveBeenCalledTimes(3)
    await gone(dialed[0])
    await gone(dialed[1])
  })

  it('keeps the idle connections of another port when it retries', async () => {
    const { proxy, dial } = await setup(await flaky((s) => s.destroy()))
    const other = { url: 'http://localhost:4000/', headers: { Origin: 'http://localhost:4000' } }
    await get(proxy)
    await get(proxy, other)
    expect((await get(proxy)).body).toBe('ok')
    expect(dial).toHaveBeenCalledTimes(3)
    expect((await get(proxy, other)).body).toBe('ok')
    expect(dial).toHaveBeenCalledTimes(3)
  })

  const POST = { method: 'POST', headers: { 'Content-Length': '0' } }
  const cutOff = expect.objectContaining({ code: 'ECONNRESET' })

  it.each([
    ['a POST', POST],
    ['a GET with a body', { headers: { 'Content-Length': '1' }, body: 'x' }],
  ])('does not retry %s on a dead kept connection, but hangs up', async (_name, opts) => {
    const { proxy, dial } = await setup(await flaky((s) => s.destroy()))
    await get(proxy)
    await expect(get(proxy, opts)).rejects.toEqual(cutOff)
    expect(dial).toHaveBeenCalledTimes(1)
  })

  it('leaves the resend of a POST a new connection, not another kept one that may be dead too', async () => {
    const waiting: Socket[] = []
    const { proxy, dial } = await setup(await raw((s, _text, nth) => {
      if (nth > 2) return void s.write(OK)
      if (waiting.includes(s)) return void s.destroy()
      // Both answered together, so that both are kept.
      if (waiting.push(s) === 2) waiting.forEach((w) => w.write(OK))
    }))
    await Promise.all([get(proxy), get(proxy)])
    await expect(get(proxy, POST)).rejects.toEqual(cutOff)
    expect((await get(proxy, POST)).body).toBe('ok')
    expect(dial).toHaveBeenCalledTimes(3)
  })

  it('hangs up when a new connection closes without a byte on a GET', async () => {
    const { proxy, dial } = await setup(await raw((s) => s.destroy()))
    await expect(get(proxy)).rejects.toEqual(cutOff)
    expect(dial).toHaveBeenCalledTimes(1)
  })

  it('answers 502 when a new connection closes without a byte on a POST: a hang-up would make the browser send it again', async () => {
    let arrived = 0
    const { proxy, dial } = await setup(await raw((s) => (arrived++, s.destroy())))
    const res = await get(proxy, POST)
    expect([res.status, res.text, arrived]).toEqual([502, 'Bad Gateway', 1])
    expect(dial).toHaveBeenCalledTimes(1)
  })

  it('hangs up when the retry meets the same end', async () => {
    let served = 0
    const { proxy, dial } = await setup(await raw((s) => (served++ ? s.destroy() : s.write(OK))))
    await get(proxy)
    await expect(get(proxy)).rejects.toEqual(cutOff)
    expect(dial).toHaveBeenCalledTimes(2)
  })

  it.each([['kept', 1], ['new', 0]])('answers 502 once a single byte came back on a %s connection', async (_name, before) => {
    let served = 0
    const { proxy, dial } = await setup(await raw((s) => (served++ < before ? s.write(OK) : s.end('H'))))
    for (let i = 0; i < before; i++) await get(proxy)
    expect((await get(proxy)).status).toBe(502)
    expect(dial).toHaveBeenCalledTimes(1)
  })

  it('answers 502 when the only byte came along with the 101 of the tunnel', async () => {
    let asked = 0
    const site = await raw((s) => (asked++ ? s.end() : s.write(`${SWITCH.replace('\r\n\r\n', '\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n')}H`)))
    const { proxy, dial } = await setup(site)
    // As dialTunnel hands it over: the byte is read already, and put back.
    dial.mockImplementationOnce(() => new Promise((done) => {
      request({ host: '127.0.0.1', port: site.port, agent: false, headers: { Connection: 'Upgrade', Upgrade: 'x' } })
        .on('upgrade', (_res, socket: Socket, head) => {
          expect(head.toString()).toBe('H')
          socket.on('error', () => {}).unshift(head)
          done({ ok: true, socket })
        })
        .end()
    }))
    expect((await get(proxy)).status).toBe(502)
    expect(asked).toBe(2)
  })
})

describe('access changes', () => {
  it.each([
    ['token', { origin: 'http://h.test', token: 'new' }],
    ['origin', { origin: 'http://other.test', token: 'tok' }],
  ])('drops idle connections when the %s changes', async (_name, next) => {
    const { proxy, dial, dialed, state } = await setup(await web())
    await get(proxy)
    state.access = next
    await get(proxy)
    expect(dial).toHaveBeenLastCalledWith(next, 3000)
    expect(dial).toHaveBeenCalledTimes(2)
    await gone(dialed[0])
    expect(dialed[1].destroyed).toBe(false)
  })

  it('lets a busy old connection finish, then drops it', async () => {
    let finish = () => {}
    const up = await web((q, s) => {
      if (q.url !== '/slow') return s.end('ok')
      s.write('a')
      finish = () => s.end('b')
    })
    const { proxy, dialed, state } = await setup(up)
    const { req, response } = send(proxy, { url: `${BASE}/slow` })
    req.end()
    const res = await response
    state.access = { origin: 'http://h.test', token: 'new' }
    await get(proxy)
    finish()
    expect(await collect(res)).toBe('ab')
    await gone(dialed[0])
  })

  it('cuts every connection once the host is removed', async () => {
    const { proxy, dialed, state } = await setup(await wsServer(), { pollMs: 20 })
    const c = await openWebSocket(proxy)
    state.access = null
    await vi.waitFor(() => expect(c.closed).toBe(true))
    await gone(dialed[0])
    expect(proxy.reasonOf((await navigate(proxy)).text)).toBe('host-missing')
  })

  it('cut() ends a WebSocket at once though the host is there again, and the proxy goes on serving', async () => {
    const { proxy, dialed } = await setup(await wsServer(), { pollMs: 60_000 })
    const c = await openWebSocket(proxy)
    proxy.cut()
    await vi.waitFor(() => expect(c.closed).toBe(true))
    await gone(dialed[0])
    const again = await openWebSocket(proxy)
    expect(again.closed).toBe(false)
    expect(dialed).toHaveLength(2)
  })
})

describe('WebSocket', () => {
  it('waits for the whole handshake, then pipes both ways', async () => {
    let seen = ''
    const up = await raw((s, text) => {
      seen += text
      if (seen === handshake() + 'early') s.write(SWITCH)
      else if (text === 'ping') s.end('pong')
    })
    const { proxy, dial, dialed } = await setup(up)
    const c = await tunnel(proxy)
    expect(c.got).toBe('HTTP/1.1 200 Connection Established\r\n\r\n')
    const bytes = handshake()
    c.socket.write(bytes.slice(0, 40))
    await get(proxy, { url: 'http://pdx-check.localhost/' }) // a round trip, so the part has arrived
    expect([dial.mock.calls.length, c.closed]).toEqual([0, false])
    c.socket.write(bytes.slice(40) + 'early')
    await vi.waitFor(() => expect(c.got).toContain(SWITCH))
    expect(dial).toHaveBeenCalledWith(expect.anything(), 3000)
    c.socket.write('ping')
    await vi.waitFor(() => expect(c.closed).toBe(true))
    expect(c.got.endsWith('pong')).toBe(true)
    await gone(dialed[0])
  })

  it('closes upstream after the client ends, with its bytes delivered', async () => {
    let seen = ''
    const up = await raw((s, text) => {
      seen += text
      if (text.startsWith('GET ')) s.write(SWITCH)
    })
    const { proxy, dialed } = await setup(up)
    const c = await openWebSocket(proxy)
    c.socket.end('bye')
    await gone(dialed[0])
    await vi.waitFor(() => expect(seen.endsWith('bye')).toBe(true))
  })

  it('does not wait forever for a side that stopped reading', async () => {
    const { proxy, dialed } = await setup(await wsServer(), { idleMs: 40 })
    const c = await openWebSocket(proxy)
    dialed[0]._final = () => {} // as when H never takes the last bytes
    c.socket.end()
    await gone(dialed[0])
  })

  it('drops TLS at its first byte, without waiting for the handshake deadline', async () => {
    const { proxy, dial } = await setup(await wsServer(), { handshakeMs: 60_000 })
    const c = await tunnel(proxy)
    c.socket.write(Buffer.from([0x16, 0x03, 0x01]))
    await vi.waitFor(() => expect(c.closed).toBe(true))
    expect(dial).not.toHaveBeenCalled()
  })

  it('drops a handshake over 16 KiB', async () => {
    const { proxy, dial } = await setup(await wsServer())
    const c = await tunnel(proxy)
    c.socket.write(`GET / HTTP/1.1\r\nX: ${'a'.repeat(17_000)}`)
    await vi.waitFor(() => expect(c.closed).toBe(true))
    const whole = await tunnel(proxy)
    whole.socket.write(handshake().replace('\r\n\r\n', `\r\nX: ${'a'.repeat(17_000)}\r\n\r\n`))
    await vi.waitFor(() => expect(whole.closed).toBe(true))
    expect(dial).not.toHaveBeenCalled()
  })

  it('gives the handshake one deadline in total', async () => {
    const { proxy } = await setup(await wsServer(), { handshakeMs: 100 })
    const c = await tunnel(proxy)
    const trickle = setInterval(() => c.socket.write('a'), 20)
    cleanups.push(() => clearInterval(trickle))
    await vi.waitFor(() => expect(c.closed).toBe(true))
  })

  it('just disconnects when the dial fails', async () => {
    const { proxy, dial } = await setup(await wsServer())
    dial.mockResolvedValueOnce({ ok: false, reason: 'port-closed' })
    const c = await tunnel(proxy)
    c.socket.write(handshake())
    await vi.waitFor(() => expect(c.closed).toBe(true))
    expect(c.got).toBe('HTTP/1.1 200 Connection Established\r\n\r\n')
  })
})

describe('late sockets and close', () => {
  async function pending(kind: 'http' | 'ws') {
    const s = await setup(await wsServer())
    const release = hold(s.state)
    let abort: () => void
    if (kind === 'http') {
      const { req } = send(s.proxy)
      req.end()
      abort = () => req.destroy()
    } else {
      const c = await tunnel(s.proxy)
      c.socket.write(handshake())
      abort = () => c.socket.end()
    }
    await vi.waitFor(() => expect(s.dial).toHaveBeenCalled())
    return { ...s, release, abort }
  }
  const settled = async (s: { proxy: HostProxy; dialed: Socket[]; release: () => void }) => {
    s.release()
    await vi.waitFor(() => expect(s.dialed).toHaveLength(1))
    await gone(s.dialed[0])
    expect(s.dialed[0].bytesWritten).toBe(0) // nothing reached H
  }

  it.each(['http', 'ws'] as const)('destroys a %s dial that lands after the client left', async (kind) => {
    const s = await pending(kind)
    s.abort()
    await get(s.proxy, { url: 'http://pdx-check.localhost/' }) // lets the proxy see the disconnect
    await settled(s)
  })

  it.each(['http', 'ws'] as const)('destroys a %s dial that lands after close()', async (kind) => {
    const s = await pending(kind)
    await s.proxy.close()
    await settled(s)
  })

  it.each(['http', 'ws'] as const)('destroys a %s dial that lands after the host was removed', async (kind) => {
    const s = await pending(kind)
    s.state.access = null
    await settled(s)
  })

  it.each(['http', 'ws'] as const)('destroys a %s dial that lands after a removal, with the host there again', async (kind) => {
    const s = await pending(kind)
    s.proxy.cut()
    await settled(s)
  })

  // The proxy learns of the client's end only a moment later than the dial.
  it('destroys such a dial that lands in the very moment of the removal', async () => {
    const up = await web()
    const s = await setup(up)
    const socket = connect(up.port, '127.0.0.1')
    await new Promise((done) => socket.once('connect', done))
    let land = (_result: DialResult) => {}
    s.dial.mockImplementationOnce(() => new Promise((done) => (land = done)))
    send(s.proxy).req.end()
    await vi.waitFor(() => expect(s.dial).toHaveBeenCalled())
    s.proxy.cut()
    land({ ok: true, socket })
    await gone(socket)
    expect(socket.bytesWritten).toBe(0)
  })

  it('close() cuts clients, tunnels and WebSockets and stops listening', async () => {
    const { proxy, dialed } = await setup(await wsServer())
    const ws = await openWebSocket(proxy)
    const idle = await client(proxy)
    await Promise.all([proxy.close(), proxy.close()])
    await proxy.close()
    await vi.waitFor(() => expect(ws.closed && idle.closed).toBe(true))
    await gone(dialed[0])
    await expect(get(proxy)).rejects.toThrow('ECONNREFUSED')
  })
})
