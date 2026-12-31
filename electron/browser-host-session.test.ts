import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { readdirSync, readFileSync } from 'node:fs'

type Access = { origin: string; token: string | null } | null | undefined

const h = vi.hoisted(() => ({
  log: [] as string[],
  sessions: new Map<string, ReturnType<typeof makeSession>>(),
  proxies: [] as ReturnType<typeof makeProxy>[],
  requests: [] as { options: { session: unknown; url: string }; answers: unknown[][]; aborted: boolean }[],
  // What the daemon-less proxy says to the warm-up: a status, 'error', 'silent' or 'ask-twice'.
  warmUp: 204 as number | 'error' | 'silent' | 'ask-twice' | 'ask-nothing',
  asker: {} as object,
  startProxy: undefined as undefined | (() => Promise<unknown>),
}))

function makeSession(partition: string) {
  return {
    partition,
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    on: vi.fn(() => h.log.push(`rules ${partition}`)),
    clearAuthCache: vi.fn(async () => void h.log.push('clearAuthCache')),
    setProxy: vi.fn(async (_config: unknown) => void h.log.push('setProxy')),
  }
}

function makeProxy() {
  const n: number = h.proxies.length
  return {
    port: 4000 + n,
    username: 'pdx',
    password: `secret-${n}`,
    reasonOf: vi.fn((text: string) => (text === `named-${n}` ? 'port-closed' : undefined)),
    close: vi.fn(async () => {}),
    cut: vi.fn(),
  }
}

vi.mock('electron', () => {
  const fromPartition = (name: string) => {
    if (!h.sessions.has(name)) h.sessions.set(name, makeSession(name))
    return h.sessions.get(name)!
  }
  return {
    session: { fromPartition, get defaultSession() { return fromPartition('default') } },
    net: {
      request(options: { session: unknown; url: string }) {
        const record = { options, answers: [] as unknown[][], aborted: false }
        h.requests.push(record)
        const req = new EventEmitter() as EventEmitter & { end(): void; abort(): void }
        req.abort = () => void (record.aborted = true)
        req.end = () => {
          h.log.push('warm-up')
          queueMicrotask(() => {
            if (h.warmUp === 'silent') return
            if (h.warmUp === 'error') return void req.emit('error', new Error('x'))
            if (h.warmUp === 'ask-nothing') return void req.emit('response', { statusCode: 204 })
            const info = { isProxy: true, host: '127.0.0.1', port: h.proxies.at(-1)!.port, ...h.asker }
            const ask = () => req.emit('login', info, (...args: unknown[]) => record.answers.push(args))
            ask()
            if (h.warmUp === 'ask-twice') return void ask()
            req.emit('response', { statusCode: h.warmUp })
          })
        }
        return req
      },
    },
  }
})

vi.mock('./browser-host-proxy', () => ({
  startHostProxy: vi.fn(async () => {
    if (h.startProxy) return h.startProxy()
    const proxy = makeProxy()
    h.proxies.push(proxy)
    h.log.push('proxy')
    return proxy
  }),
}))

const UP: Access = { origin: 'http://h.test:7860', token: 't' }

let access: (id: string) => Access
const onWillDownload = vi.fn()

async function load() {
  const { BrowserHostSessions, hostPartition } = await import('./browser-host-session')
  const hosts = new BrowserHostSessions({ access: (id) => access(id), onWillDownload })
  return { hosts, hostPartition }
}

const sessionOf = async (hostId: string) => h.sessions.get((await load()).hostPartition(hostId))!

beforeEach(() => {
  vi.resetModules()
  vi.useFakeTimers()
  h.log.length = 0
  h.sessions.clear()
  h.proxies.length = 0
  h.requests.length = 0
  h.warmUp = 204
  h.asker = {}
  h.startProxy = undefined
  access = () => UP
})
afterEach(() => void vi.useRealTimers())

describe('hostPartition', () => {
  it('is a hash, so ids differing only in case do not share a directory', async () => {
    const { hostPartition } = await load()
    expect(hostPartition('abc123')).toMatch(/^persist:browser-host-[0-9a-f]{16}$/)
    expect(hostPartition('abc123').toLowerCase()).not.toBe(hostPartition('ABC123').toLowerCase())
  })
})

describe('prepare', () => {
  it('installs rules, starts the proxy, clears the auth cache, sets the proxy, warms up, in that order', async () => {
    const { hosts, hostPartition } = await load()
    expect(await hosts.prepare('a')).toEqual({ ok: true })
    expect(h.log).toEqual([`rules ${hostPartition('a')}`, 'proxy', 'clearAuthCache', 'setProxy', 'warm-up'])
    const ses = h.sessions.get(hostPartition('a'))!
    expect(ses.setProxy.mock.calls).toEqual([[{
      mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:4000', proxyBypassRules: '*;<-loopback>',
    }]])
    expect(h.requests[0].options).toEqual({ session: ses, url: 'http://pdx-check.localhost/' })
    expect(h.requests[0].answers).toEqual([['pdx', 'secret-0']])
    expect(h.proxies[0].close).not.toHaveBeenCalled()
  })

  it('sets a proxy on host partitions only', async () => {
    const { hosts } = await load()
    await hosts.prepare('a')
    await hosts.prepare('b')
    const proxied = [...h.sessions.values()].filter((s) => s.setProxy.mock.calls.length).map((s) => s.partition)
    expect(proxied).toHaveLength(2)
    for (const partition of proxied) expect(partition).toMatch(/^persist:browser-host-/)
    expect(h.sessions.has('default')).toBe(false)
    expect(h.sessions.has('persist:browser')).toBe(false)
  })

  it('shares one run between simultaneous calls and keeps the success', async () => {
    const { hosts } = await load()
    const both = await Promise.all([hosts.prepare('a'), hosts.prepare('a')])
    expect(both).toEqual([{ ok: true }, { ok: true }])
    expect(await hosts.prepare('a')).toEqual({ ok: true })
    expect(h.proxies).toHaveLength(1)
  })

  it('looks at access again after a success', async () => {
    const { hosts } = await load()
    await hosts.prepare('a')
    access = () => null
    expect(await hosts.prepare('a')).toEqual({ ok: false, reason: 'host-missing' })
  })

  it.each(['', 'a:b', 'x'.repeat(129)])('refuses the id %j without building anything', async (id) => {
    const { hosts } = await load()
    expect(await hosts.prepare(id)).toEqual({ ok: false, reason: 'host-missing' })
    expect(h.sessions.size).toBe(0)
    expect(h.proxies).toHaveLength(0)
  })

  it('answers host-missing at once for a removed host', async () => {
    access = () => null
    const { hosts } = await load()
    expect(await hosts.prepare('a')).toEqual({ ok: false, reason: 'host-missing' })
    expect(h.sessions.size).toBe(0)
  })

  describe('before the host list arrives', () => {
    const waiting = async () => {
      let current: Access
      access = () => current
      const { hosts } = await load()
      const done = vi.fn()
      void hosts.prepare('a').then(done)
      await vi.advanceTimersByTimeAsync(9_000)
      expect(done).not.toHaveBeenCalled()
      expect(h.proxies).toHaveLength(0)
      return { done, arrive: (value: Access) => void (current = value) }
    }

    it('goes on when the host is in it', async () => {
      const { done, arrive } = await waiting()
      arrive(UP)
      await vi.advanceTimersByTimeAsync(200)
      expect(done).toHaveBeenCalledWith({ ok: true })
    })

    it('gives host-missing when the list lacks the host', async () => {
      const { done, arrive } = await waiting()
      arrive(null)
      await vi.advanceTimersByTimeAsync(200)
      expect(done).toHaveBeenCalledWith({ ok: false, reason: 'host-missing' })
      expect(h.proxies).toHaveLength(0)
    })

    it('gives host-missing after 10 seconds', async () => {
      const { done } = await waiting()
      await vi.advanceTimersByTimeAsync(1_200)
      expect(done).toHaveBeenCalledWith({ ok: false, reason: 'host-missing' })
      expect(h.proxies).toHaveLength(0)
    })
  })

  const failsThenRecovers = async (hosts: { prepare(id: string): Promise<unknown> }) => {
    expect(h.proxies[0].close).toHaveBeenCalled()
    h.warmUp = 204
    expect(await hosts.prepare('a')).toEqual({ ok: true })
    expect(h.proxies).toHaveLength(2)
  }

  it.each([403, 'error'] as const)('closes the proxy when the warm-up gets %s, and tries afresh next time', async (warmUp) => {
    h.warmUp = warmUp
    const { hosts } = await load()
    expect(await hosts.prepare('a')).toEqual({ ok: false, reason: 'other' })
    await failsThenRecovers(hosts)
  })

  it('gives the password once, then cancels', async () => {
    h.warmUp = 'ask-twice'
    const { hosts } = await load()
    const done = vi.fn()
    void hosts.prepare('a').then(done)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.requests[0].answers).toEqual([['pdx', 'secret-0'], []])
    expect(done).toHaveBeenCalledWith({ ok: false, reason: 'other' })
    await failsThenRecovers(hosts)
  })

  it.each([{ isProxy: false }, { host: 'localhost' }, { port: 1 }])('keeps the password from anyone but its own proxy: %j', async (asker) => {
    h.asker = asker
    const { hosts } = await load()
    expect(await hosts.prepare('a')).toEqual({ ok: false, reason: 'other' })
    expect(h.requests[0].answers).toEqual([[]])
  })

  it('does not take a 204 that never asked for the password', async () => {
    h.warmUp = 'ask-nothing'
    const { hosts } = await load()
    expect(await hosts.prepare('a')).toEqual({ ok: false, reason: 'other' })
    await failsThenRecovers(hosts)
  })

  it('answers host-missing for a host removed during the warm-up, and closes the proxy', async () => {
    const { hosts } = await load()
    const preparing = hosts.prepare('a')
    access = () => null
    expect(await preparing).toEqual({ ok: false, reason: 'host-missing' })
    access = () => UP
    await failsThenRecovers(hosts)
  })

  it('gives up on a warm-up that never answers', async () => {
    h.warmUp = 'silent'
    const { hosts } = await load()
    const done = vi.fn()
    void hosts.prepare('a').then(done)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(done).toHaveBeenCalledWith({ ok: false, reason: 'other' })
    expect(h.requests[0].aborted).toBe(true)
    await failsThenRecovers(hosts)
  })

  it('turns a thrown error into "other" and closes the proxy', async () => {
    const { hosts, hostPartition } = await load()
    const { session } = await import('electron')
    session.fromPartition(hostPartition('a'))
    h.sessions.get(hostPartition('a'))!.setProxy.mockRejectedValueOnce(new Error('boom'))
    expect(await hosts.prepare('a')).toEqual({ ok: false, reason: 'other' })
    await failsThenRecovers(hosts)
  })

  it('turns a proxy that cannot start into "other"', async () => {
    h.startProxy = () => Promise.reject(new Error('EADDRINUSE'))
    const { hosts } = await load()
    expect(await hosts.prepare('a')).toEqual({ ok: false, reason: 'other' })
  })
})

describe('onLogin', () => {
  const ask = async (change: { info?: object; wc?: unknown } = {}) => {
    const { hosts } = await load()
    await hosts.prepare('a')
    const event = { preventDefault: vi.fn() }
    const callback = vi.fn()
    const wc = 'wc' in change ? change.wc : { session: await sessionOf('a') }
    const info = { isProxy: true, host: '127.0.0.1', port: 4000, ...change.info }
    hosts.onLogin(event as never, wc as never, {} as never, info as never, callback)
    return { hosts, event, callback, wc, info }
  }

  it('answers its own proxy, every time it is asked', async () => {
    const { hosts, event, callback, wc, info } = await ask()
    hosts.onLogin(event as never, wc as never, {} as never, info as never, callback)
    expect(event.preventDefault).toHaveBeenCalledTimes(2)
    expect(callback.mock.calls).toEqual([['pdx', 'secret-0'], ['pdx', 'secret-0']])
  })

  it.each([
    ['not a proxy', { info: { isProxy: false } }],
    ['another host', { info: { host: 'localhost' } }],
    ['another port', { info: { port: 4001 } }],
    ['no webContents', { wc: undefined }],
    ['another session', { wc: { session: {} } }],
  ])('stays out of it: %s', async (_name, change) => {
    const { event, callback } = await ask(change)
    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(callback).not.toHaveBeenCalled()
  })

  it('does not mix up two hosts', async () => {
    const { hosts } = await load()
    await hosts.prepare('a')
    await hosts.prepare('b')
    const callback = vi.fn()
    const wc = { session: await sessionOf('a') }
    hosts.onLogin({ preventDefault: vi.fn() } as never, wc as never, {} as never, { isProxy: true, host: '127.0.0.1', port: 4001 } as never, callback)
    expect(callback).not.toHaveBeenCalled()
  })

  it('knows the proxy before the warm-up is over', async () => {
    h.warmUp = 'silent'
    const { hosts } = await load()
    void hosts.prepare('a')
    await vi.advanceTimersByTimeAsync(0)
    const callback = vi.fn()
    const wc = { session: await sessionOf('a') }
    hosts.onLogin({ preventDefault: vi.fn() } as never, wc as never, {} as never, { isProxy: true, host: '127.0.0.1', port: 4000 } as never, callback)
    expect(callback).toHaveBeenCalledWith('pdx', 'secret-0')
  })
})

describe('reasonOf', () => {
  it('asks the proxy of that host', async () => {
    const { hosts } = await load()
    expect(hosts.reasonOf('a', 'named-0')).toBeUndefined()
    await hosts.prepare('a')
    await hosts.prepare('b')
    expect(hosts.reasonOf('a', 'named-0')).toBe('port-closed')
    expect(hosts.reasonOf('b', 'named-0')).toBeUndefined()
  })
})

describe('hostRemoved', () => {
  it('cuts the proxy of that host only, which stays for when the host is back', async () => {
    const { hosts } = await load()
    await hosts.prepare('a')
    await hosts.prepare('b')
    hosts.hostRemoved('b')
    hosts.hostRemoved('never-opened')
    expect(h.proxies.map((p) => p.cut.mock.calls.length)).toEqual([0, 1])
    expect(await hosts.prepare('b')).toEqual({ ok: true })
    expect(h.proxies).toHaveLength(2)
  })
})

describe('closeAll', () => {
  it('closes every proxy, forgets it, and allows a new one afterwards', async () => {
    const { hosts } = await load()
    await hosts.prepare('a')
    await hosts.prepare('b')
    const wc = { session: await sessionOf('a') }
    await hosts.closeAll()
    for (const proxy of h.proxies) expect(proxy.close).toHaveBeenCalled()
    const callback = vi.fn()
    hosts.onLogin({ preventDefault: vi.fn() } as never, wc as never, {} as never, { isProxy: true, host: '127.0.0.1', port: 4000 } as never, callback)
    expect(callback).not.toHaveBeenCalled()
    expect(await hosts.prepare('a')).toEqual({ ok: true })
    expect(h.proxies).toHaveLength(3)
  })

  it('closes a proxy that is still starting', async () => {
    let finish!: () => void
    const late = makeProxy()
    h.startProxy = () => new Promise((resolve) => (finish = () => resolve(late)))
    const { hosts, hostPartition } = await load()
    const preparing = hosts.prepare('a')
    await vi.advanceTimersByTimeAsync(0)
    const closed = vi.fn()
    void hosts.closeAll().then(closed)
    await vi.advanceTimersByTimeAsync(0)
    expect(closed).not.toHaveBeenCalled()
    finish()
    expect(await preparing).toEqual({ ok: false, reason: 'other' })
    expect(late.close).toHaveBeenCalled()
    expect(h.sessions.get(hostPartition('a'))!.setProxy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(0)
    expect(closed).toHaveBeenCalled()
  })

  it('does not let a run it ended take the place of a newer one', async () => {
    let finish!: () => void
    h.startProxy = () => new Promise((resolve) => (finish = () => resolve(makeProxy())))
    const { hosts } = await load()
    const old = hosts.prepare('a')
    await vi.advanceTimersByTimeAsync(0)
    const closing = hosts.closeAll()
    h.startProxy = undefined
    expect(await hosts.prepare('a')).toEqual({ ok: true })
    finish()
    expect(await old).toEqual({ ok: false, reason: 'other' })
    await closing
    expect(hosts.reasonOf('a', 'named-0')).toBe('port-closed')
  })

  it('ends a wait for the host list', async () => {
    access = () => undefined
    const { hosts } = await load()
    const preparing = hosts.prepare('a')
    const closing = hosts.closeAll()
    await vi.advanceTimersByTimeAsync(200)
    await closing
    expect(await preparing).toEqual({ ok: false, reason: 'other' })
    expect(h.proxies).toHaveLength(0)
  })
})

describe('source guard', () => {
  it('calls setProxy in browser-host-session.ts alone', () => {
    const root = new URL('.', import.meta.url)
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.[cm]?tsx?$/.test(f) && !/\.test\.|node_modules/.test(f))
    expect(files.length).toBeGreaterThan(30)
    expect(files.filter((f) => /\bsetProxy\s*\(/.test(readFileSync(new URL(f, root), 'utf8')))).toEqual(['browser-host-session.ts'])
  })
})
