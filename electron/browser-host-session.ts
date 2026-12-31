// The session of one host's browser panes: its own partition, sent through that
// host's loopback proxy. Nothing here logs: errors may carry the proxy password.
import { net, type AuthInfo, type Event, type Session, type WebContents } from 'electron'
import { createHash } from 'node:crypto'
import { startHostProxy, type HostProxy } from './browser-host-proxy'
import { ensureBrowserSession } from './browser-session'
import { dialTunnel, type HostErrorReason } from './browser-tunnel'
import { isHostId } from './loopback-url'
import type { PresenceHandle } from './presence/start'

type Prepared = { ok: true } | { ok: false; reason: HostErrorReason | 'other' }
type Live = { proxy: HostProxy; ses: Session }

const MISSING: Prepared = { ok: false, reason: 'host-missing' }

export function hostPartition(hostId: string): string {
  // Hashed: the macOS file system folds case, and two ids may differ in nothing else.
  return `persist:browser-host-${createHash('sha256').update(hostId).digest('hex').slice(0, 16)}`
}

const isAsking = (proxy: HostProxy, { isProxy, host, port }: AuthInfo) => isProxy && host === '127.0.0.1' && port === proxy.port

/** True once the proxy has let a request through with its password, which the session then remembers. */
function warmUp(ses: Session, proxy: HostProxy, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = net.request({ session: ses, url: 'http://pdx-check.localhost/' })
    const finish = (ok: boolean) => {
      clearTimeout(timer)
      resolve(ok)
      if (!ok) req.abort()
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    let answered = false
    req.on('login', (authInfo, callback) => {
      if (answered || !isAsking(proxy, authInfo)) return callback()
      answered = true
      callback(proxy.username, proxy.password)
    })
    req.on('response', (res) => finish(answered && res.statusCode === 204))
    req.on('error', () => finish(false))
    req.end()
  })
}

export class BrowserHostSessions {
  private runs = new Map<string, Promise<Prepared>>()
  private live = new Map<string, Live>()
  /** Bumped by closeAll(), so that a run started before it gives up. */
  private epoch = 0

  constructor(private deps: {
    access: PresenceHandle['hostAccess']
    onWillDownload: Parameters<typeof ensureBrowserSession>[1]
    /** For tests. */
    times?: { accessMs?: number; pollMs?: number; warmUpMs?: number }
  }) {}

  prepare(hostId: string): Promise<Prepared> {
    if (!isHostId(hostId) || this.deps.access(hostId) === null) return Promise.resolve(MISSING)
    let run = this.runs.get(hostId)
    if (!run) {
      run = this.start(hostId).then((result) => {
        if (!result.ok && this.runs.get(hostId) === run) this.runs.delete(hostId)
        return result
      })
      this.runs.set(hostId, run)
    }
    return run
  }

  private async start(hostId: string): Promise<Prepared> {
    const { accessMs = 10_000, pollMs = 100, warmUpMs = 10_000 } = this.deps.times ?? {}
    const epoch = this.epoch
    const stillOpen = () => {
      if (epoch !== this.epoch) throw new Error('closed')
    }
    let proxy: HostProxy | undefined
    let failure: Prepared = { ok: false, reason: 'other' }
    try {
      // undefined: the app has just started and the host list is not here yet.
      const deadline = Date.now() + accessMs
      let access = this.deps.access(hostId)
      while (access === undefined && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, pollMs))
        stillOpen()
        access = this.deps.access(hostId)
      }
      if (!access) return MISSING

      const ses = ensureBrowserSession(hostPartition(hostId), this.deps.onWillDownload)
      proxy = await startHostProxy({ access: () => this.deps.access(hostId), dial: dialTunnel })
      stillOpen()
      this.live.set(hostId, { proxy, ses })
      await ses.clearAuthCache()
      stillOpen() // a late setProxy would undo the one of a newer run
      await ses.setProxy({
        mode: 'fixed_servers',
        proxyRules: `http://127.0.0.1:${proxy.port}`,
        // In this order: <-loopback> takes back what * would let go direct.
        proxyBypassRules: '*;<-loopback>',
      })
      stillOpen()
      const warm = await warmUp(ses, proxy, warmUpMs)
      stillOpen()
      // The proxy answers the warm-up itself, so that says nothing about the host.
      if (this.deps.access(hostId) === null) failure = MISSING
      else if (warm) return { ok: true }
    } catch {
      // Not passed on and not logged, see the top of the file.
    }
    if (proxy) {
      if (this.live.get(hostId)?.proxy === proxy) this.live.delete(hostId)
      await proxy.close()
    }
    return failure
  }

  // Only picks the sentence on the error page. Never allow or authorize anything by it:
  // a service worker may be able to read a status text and forge it.
  reasonOf(hostId: string, httpStatusText: string): HostErrorReason | undefined {
    return this.live.get(hostId)?.proxy.reasonOf(httpStatusText)
  }

  /** app 'login'. Anything that is not our own proxy asking is left alone. */
  onLogin(
    event: Event,
    wc: WebContents | undefined,
    _details: unknown,
    authInfo: AuthInfo,
    callback: (username?: string, password?: string) => void,
  ): void {
    for (const { proxy, ses } of this.live.values()) {
      if (!isAsking(proxy, authInfo) || wc?.session !== ses) continue
      event.preventDefault()
      callback(proxy.username, proxy.password)
      return
    }
  }

  /** The host left the list. Its proxy stays, for when the host is added again. */
  hostRemoved(hostId: string): void {
    this.live.get(hostId)?.proxy.cut()
  }

  async closeAll(): Promise<void> {
    this.epoch++
    const closing = [...this.live.values()].map(({ proxy }) => proxy.close())
    // The runs still under way close their own proxy.
    const running = [...this.runs.values()]
    this.live.clear()
    this.runs.clear()
    await Promise.all([...closing, ...running])
  }
}
