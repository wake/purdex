import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { createServer, Socket, type AddressInfo, type Server } from 'node:net'
import { dialTunnel, type DialResult } from './browser-tunnel'

const TOKEN = 'tok-TUNNEL-secret'
const SWITCH = 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: pdx-loopback\r\n\r\n'

const cleanups: Array<() => void> = []
afterEach(() => {
  cleanups.splice(0).forEach((f) => f())
  vi.useRealTimers()
  vi.restoreAllMocks()
})

interface Seen {
  head: string
  socket: Socket
  closed: Promise<void>
}

/** A fake daemon: records each request's header block, then lets `reply` answer on the raw socket. */
async function daemon(reply: (socket: Socket) => void = () => {}) {
  const seen: Seen[] = []
  const sockets: Socket[] = []
  const server: Server = createServer((socket) => {
    sockets.push(socket)
    const closed = new Promise<void>((done) => socket.once('close', () => done()))
    socket.on('error', () => {})
    let head = ''
    const onData = (chunk: Buffer) => {
      head += chunk.toString('latin1')
      if (!head.includes('\r\n\r\n')) return
      socket.off('data', onData)
      seen.push({ head, socket, closed })
      reply(socket)
    }
    socket.on('data', onData)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  cleanups.push(() => {
    sockets.forEach((s) => s.destroy())
    server.close()
  })
  const address = `127.0.0.1:${(server.address() as AddressInfo).port}`
  return { seen, access: { origin: `http://${address}`, token: TOKEN as string | null }, address }
}

const respond = (status: number, body = '', length = Buffer.byteLength(body)) => (s: Socket) => {
  s.write(`HTTP/1.1 ${status} X\r\nContent-Length: ${length}\r\n\r\n${body}`)
}
const code = (error: string) => JSON.stringify({ error })

function opened(result: DialResult): Socket {
  if (!result.ok) throw new Error(`dial failed: ${result.reason}`)
  cleanups.push(() => result.socket.destroy())
  return result.socket
}
const read = (socket: Socket) => new Promise<string>((done) => socket.once('data', (d) => done(d.toString())))

describe('dialTunnel', () => {
  it('sends the upgrade request and carries bytes both ways after the 101', async () => {
    const d = await daemon((s) => {
      s.write(SWITCH)
      s.on('data', (b) => s.write(`echo:${b}`))
    })
    const keepAlive = vi.spyOn(Socket.prototype, 'setKeepAlive')
    const socket = opened(await dialTunnel(d.access, 5173))
    expect(keepAlive.mock.contexts).toContain(socket)
    expect(keepAlive).toHaveBeenCalledWith(true)
    const lines = d.seen[0].head.split('\r\n')
    expect(lines[0]).toBe('GET /api/loopback/5173 HTTP/1.1')
    expect(lines.filter((l) => /^upgrade:/i.test(l))).toEqual(['Upgrade: pdx-loopback'])
    expect(lines).toContain('Connection: Upgrade')
    expect(lines).toContain(`Authorization: Bearer ${TOKEN}`)
    const reply = read(socket)
    socket.write('ping')
    expect(await reply).toBe('echo:ping')
  })

  it('keeps bytes that arrived with the 101', async () => {
    const d = await daemon((s) => s.write(`${SWITCH}early`))
    expect(await read(opened(await dialTunnel(d.access, 80)))).toBe('early')
  })

  it('hands out a socket whose errors cannot go uncaught', async () => {
    const d = await daemon((s) => s.write(SWITCH))
    const socket = opened(await dialTunnel(d.access, 80))
    expect(() => socket.emit('error', new Error('reset'))).not.toThrow()
  })

  it('does not let the dial timeout close an open tunnel', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const d = await daemon((s) => {
      s.write(SWITCH)
      s.on('data', (b) => s.write(b))
    })
    const socket = opened(await dialTunnel(d.access, 80))
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(60_000)
    const reply = read(socket)
    socket.write('still here')
    expect(await reply).toBe('still here')
  })

  it.each<[string, (s: Socket) => void, string]>([
    ['401', respond(401), 'unauthorized'],
    ['403 admin_only', respond(403, code('admin_only')), 'unauthorized'],
    ['403 with another code', respond(403, code('device_forbidden')), 'other'],
    ['403 plain text', respond(403, 'forbidden'), 'other'],
    ['404', respond(404), 'unsupported'],
    ['502 port_closed', respond(502, code('port_closed')), 'port-closed'],
    ['502 with another code', respond(502, code('nope')), 'other'],
    ['502 JSON null', respond(502, 'null'), 'other'],
    ['502 over the body limit', respond(502, JSON.stringify({ error: 'port_closed', detail: 'x'.repeat(5000) })), 'other'],
    ['502 cut off mid-body', (s) => { respond(502, code('port_closed'), 100)(s); s.end() }, 'other'],
    ['426', respond(426, code('upgrade_required')), 'other'],
    ['400', respond(400, code('invalid_port')), 'other'],
    ['503', respond(503, code('tunnel_busy')), 'other'],
    ['500', respond(500, code('hijack_failed')), 'other'],
    ['200', respond(200), 'other'],
    ['101 to another protocol', (s) => s.write(SWITCH.replace('pdx-loopback', 'websocket')), 'other'],
    ['an answer that is not HTTP', (s) => s.write('SSH-2.0-x\r\n'), 'other'],
    ['a malformed body', (s) => s.write('HTTP/1.1 502 X\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n'), 'other'],
    ['a close before any header', (s) => s.end(), 'host-offline'],
  ])('%s', async (_name, reply, reason) => {
    const d = await daemon(reply)
    expect(await dialTunnel(d.access, 80)).toEqual({ ok: false, reason })
    await d.seen[0].closed // the dialler lets go of the connection
  })

  it('a body that stalls runs into the same timeout', async () => {
    const d = await daemon(respond(502, code('port_closed'), 100))
    expect(await dialTunnel(d.access, 80, 300)).toEqual({ ok: false, reason: 'host-offline' })
    await d.seen[0].closed
  })

  it('gives up after 10 seconds without response headers, and closes the connection', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let arrived = () => {}
    const received = new Promise<void>((done) => { arrived = done })
    const d = await daemon((s) => {
      s.write('HTTP/1.1 101') // bytes on the wire do not extend the deadline
      arrived()
    })
    let result: DialResult | undefined
    const dialled = dialTunnel(d.access, 80).then((r) => (result = r))
    await received
    await vi.advanceTimersByTimeAsync(9_999)
    expect(result).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(await dialled).toEqual({ ok: false, reason: 'host-offline' })
    await d.seen[0].closed
  })

  it('a refused connection is host-offline', async () => {
    const gone = createServer()
    await new Promise<void>((done) => gone.listen(0, '127.0.0.1', done))
    const { port } = gone.address() as AddressInfo
    await new Promise((done) => gone.close(done))
    expect(await dialTunnel({ origin: `http://127.0.0.1:${port}`, token: TOKEN }, 80)).toEqual({ ok: false, reason: 'host-offline' })
  })

  it('speaks TLS to an https origin', async () => {
    let first: number | undefined
    const server = createServer((s) => s.once('data', (b) => { first = b[0]; s.destroy() }))
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    cleanups.push(() => server.close())
    const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`
    expect(await dialTunnel({ origin, token: TOKEN }, 80)).toEqual({ ok: false, reason: 'host-offline' })
    expect(first).toBe(0x16)
  })

  it('sends nothing without a token', async () => {
    const d = await daemon(respond(404))
    for (const token of [null, '']) {
      expect(await dialTunnel({ ...d.access, token }, 80)).toEqual({ ok: false, reason: 'unauthorized' })
    }
    await dialTunnel(d.access, 80) // had the others connected, they would have arrived before this one
    expect(d.seen).toHaveLength(1)
  })

  it('answers "other", without the thrown message, for a token or origin http cannot send', async () => {
    const d = await daemon()
    const connect = vi.spyOn(Socket.prototype, 'connect')
    for (const access of [
      { ...d.access, token: `${TOKEN}\r\nX: 1` },
      { origin: `https://${d.address}`, token: `${TOKEN}\r\nX: 1` },
      { origin: 'not a url', token: TOKEN },
      { origin: `ftp://${d.address}`, token: TOKEN },
    ]) {
      expect(await dialTunnel(access, 80)).toEqual({ ok: false, reason: 'other' })
    }
    expect(connect).not.toHaveBeenCalled() // a request left behind would have no error listener
  })

  it.each(['http', 'https'])('keeps the token out of Node\'s own debug output (%s)', async (scheme) => {
    // Hangs up on the first bytes: a TLS hello never completes the header block daemon() waits for.
    const server = createServer((s) => s.on('error', () => {}).once('data', () => s.destroy()))
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    cleanups.push(() => server.close())
    const { port } = server.address() as AddressInfo
    const script = `import(${JSON.stringify(join(__dirname, 'browser-tunnel.ts'))})
      .then((m) => m.dialTunnel({ origin: '${scheme}://127.0.0.1:${port}', token: '${TOKEN}' }, 80))
      .then((r) => console.log(JSON.stringify(r)))`
    const env = { ...process.env, NODE_DEBUG: 'net,http,https,tls' }
    const out = await new Promise<{ stdout: string; stderr: string }>((done, fail) =>
      execFile(process.execPath, ['-e', script], { env }, (err, stdout, stderr) => (err ? fail(err) : done({ stdout, stderr }))))
    expect(out.stdout).toContain('host-offline')
    expect(out.stderr).toMatch(/NET \d+/) // the debug output was on
    expect(out.stderr).not.toContain(TOKEN)
  }, 30_000) // starts a Node process, slow on a busy machine
})
