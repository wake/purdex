// Real Node implementation of PreviewFetchDeps.
// DNS uses dns.promises.Resolver (c-ares), never dns.lookup: lookup goes through getaddrinfo on the
// libuv threadpool (4 threads) and cannot be cancelled, so slow hosts would stall the main process's fs work.
// HTTP uses agent: false (a fresh connection every time, no pool). Node 24's built-in proxy support
// (NODE_USE_ENV_PROXY) only configures the global agent and Agents given proxyEnv, so agent: false bypasses it.
// TLS verifies against the hostname with Node's built-in roots; no rejectUnauthorized/ca/cert overrides.
import type * as dnsPromises from 'node:dns/promises'
import type * as httpMod from 'node:http'
import type * as httpsMod from 'node:https'
import { hostIsIpLiteral } from './link-preview-address'
import type { PreviewFetchDeps, ResolvedAddress } from './link-preview-fetch'

export interface NodeModules {
  Resolver: typeof dnsPromises.Resolver
  http: Pick<typeof httpMod, 'request'>
  https: Pick<typeof httpsMod, 'request'>
}

export const PREVIEW_USER_AGENT = 'Mozilla/5.0 (compatible; LinkPreview/1.0)'

export function createNodeDeps(mods: NodeModules): PreviewFetchDeps {
  return {
    async resolve(hostname, signal) {
      const r = new mods.Resolver({ timeout: 2000, tries: 1 })
      const cancel = () => r.cancel()
      if (signal.aborted) cancel()
      else signal.addEventListener('abort', cancel, { once: true })
      try {
        const [v4, v6] = await Promise.allSettled([r.resolve4(hostname), r.resolve6(hostname)])
        const out: ResolvedAddress[] = []
        if (v4.status === 'fulfilled') for (const address of v4.value) out.push({ address, family: 4 })
        if (v6.status === 'fulfilled') for (const address of v6.value) out.push({ address, family: 6 })
        return out
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    },
    request(url, pinned, signal) {
      const mod = url.protocol === 'https:' ? mods.https : mods.http
      const lookup = (_host: string, a: unknown, b?: unknown) => {
        const cb = (typeof a === 'function' ? a : b) as (...x: unknown[]) => void
        const opts = typeof a === 'function' ? null : (a as { all?: boolean } | null)
        if (opts && opts.all) cb(null, [{ address: pinned.address, family: pinned.family }])
        else cb(null, pinned.address, pinned.family)
      }
      return new Promise((resolve, reject) => {
        const req = mod.request(url, {
          method: 'GET',
          agent: false,
          signal,
          lookup,
          // SNI must be a name, never an IP; harmless on plain http.
          ...(hostIsIpLiteral(url.hostname) ? {} : { servername: url.hostname }),
          headers: { 'user-agent': PREVIEW_USER_AGENT, accept: 'text/html', 'accept-encoding': 'identity' },
        } as httpsMod.RequestOptions)
        req.on('response', (res) => {
          const headers: Record<string, string | undefined> = {}
          for (const [k, v] of Object.entries(res.headers)) headers[k] = Array.isArray(v) ? v.join(', ') : v
          resolve({ status: res.statusCode ?? 0, headers, body: res, destroy: () => { res.destroy(); req.destroy() } })
        })
        req.on('error', reject)
        req.end()
      })
    },
  }
}
