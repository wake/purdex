import type { FileMeta, FsBackend, ReadOptions, SupportsSafeWrite, SupportsWatch, WatchedFile, WriteExpect } from './fs-backend'
import type { FileStat, FileEntry } from '../types/fs'
import { useHostStore } from '../stores/useHostStore'

export class DaemonBackend implements FsBackend, SupportsSafeWrite, SupportsWatch {
  readonly id = 'daemon'
  readonly label = 'Remote Host'
  private readonly baseUrl: string
  private readonly getHeaders: () => Record<string, string>

  constructor(baseUrl: string, getHeaders: () => Record<string, string>) {
    this.baseUrl = baseUrl
    this.getHeaders = getHeaders
  }

  available(): boolean {
    return !!this.baseUrl
  }

  private async post(endpoint: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    const res = await fetch(`${this.baseUrl}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.getHeaders() },
      body: JSON.stringify(body),
      signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => `HTTP ${res.status}`)
      // The daemon answers {error, code}; anything else (proxy, older daemon) keeps its raw text.
      let message = text
      let fsCode: string | undefined
      try {
        const body = JSON.parse(text) as { error?: unknown; code?: unknown }
        if (typeof body.error === 'string') {
          message = body.error
          if (typeof body.code === 'string') fsCode = body.code
        }
      } catch { /* not JSON */ }
      throw Object.assign(new Error(message), { status: res.status, fsCode })
    }
    return res
  }

  async read(path: string, signal?: AbortSignal, opts?: ReadOptions): Promise<Uint8Array> {
    const res = await this.post('/api/fs/read', { path, ...(opts?.head && { head: true }) }, signal)
    const buf = await res.arrayBuffer()
    return new Uint8Array(buf)
  }

  async readBlob(path: string): Promise<Blob> {
    return (await this.post('/api/fs/read', { path, full: true })).blob()
  }

  private writeRequest(path: string, content: Uint8Array, expect?: WriteExpect, signal?: AbortSignal): Promise<Response> {
    let binary = ''
    const chunkSize = 8192
    for (let i = 0; i < content.length; i += chunkSize) {
      binary += String.fromCharCode(...content.subarray(i, i + chunkSize))
    }
    return this.post('/api/fs/write', { path, content: btoa(binary), ...(expect && { expect }) }, signal)
  }

  async write(path: string, content: Uint8Array): Promise<void> {
    await this.writeRequest(path, content)
  }

  async readWithMeta(path: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; meta: FileMeta }> {
    // The stamp is opaque, so mtime cannot come from it: stat BEFORE the read, so a change in between leaves an older mtime and is seen later.
    const stat = await (await this.post('/api/fs/stat', { path }, signal)).json() as { mtime: number }
    const res = await this.post('/api/fs/read', { path }, signal)
    const bytes = new Uint8Array(await res.arrayBuffer())
    const sha256 = res.headers.get('X-Pdx-File-Sha256')
    const stamp = res.headers.get('X-Pdx-File-Stamp')
    return { bytes, meta: { size: bytes.length, mtime: stat.mtime, ...(sha256 && stamp && { stamp, sha256 }) } }
  }

  async writeWithMeta(path: string, bytes: Uint8Array, opts?: { expect?: WriteExpect; signal?: AbortSignal }): Promise<FileMeta | null> {
    const res = await this.writeRequest(path, bytes, opts?.expect, opts?.signal)
    if (res.status === 204) return null
    const m = await res.json().catch(() => null) as Partial<FileMeta> | null
    return typeof m?.size === 'number' && typeof m.mtime === 'number' && typeof m.stamp === 'string' && typeof m.sha256 === 'string'
      ? { size: m.size, mtime: m.mtime, stamp: m.stamp, sha256: m.sha256 }
      : null
  }

  async watch(client: string, paths: string[]): Promise<{ ttlSeconds: number; files: WatchedFile[] } | null> {
    try {
      return await (await this.post('/api/fs/watch', { client, paths })).json() as { ttlSeconds: number; files: WatchedFile[] }
    } catch (e) {
      if ((e as { status?: number }).status === 404) return null
      throw e
    }
  }

  async stat(path: string): Promise<FileStat> {
    const res = await this.post('/api/fs/stat', { path })
    return res.json() as Promise<FileStat>
  }

  async list(path: string, opts?: { showHidden?: boolean }): Promise<FileEntry[]> {
    const res = await this.post('/api/fs/list', { path, ...(opts?.showHidden && { showHidden: true }) })
    const data = await res.json() as { path: string; entries: FileEntry[] }
    return data.entries
  }

  async mkdir(path: string, recursive?: boolean): Promise<void> {
    await this.post('/api/fs/mkdir', { path, recursive: recursive ?? false })
  }

  async delete(path: string, recursive?: boolean): Promise<void> {
    await this.post('/api/fs/delete', { path, recursive: recursive ?? false })
  }

  async rename(from: string, to: string, signal?: AbortSignal): Promise<void> {
    await this.post('/api/fs/rename', { from, to }, signal)
  }

  // The unique-name reservation (#854) is an In-App-only capability
  // (`SupportsUniqueCreate`); DaemonBackend deliberately does NOT implement it
  // (codex H1) — no daemon endpoint / UI entry point uses it.
}

/**
 * Build an `FsBackend` permanently bound to `hostId`.
 *
 * Contrast with the active-host proxy in `register-modules/fs-backends.tsx`
 * which intentionally re-resolves the active host on every call. The
 * file-open pipeline (P5) needs the opposite guarantee: once `tryOpenFile`
 * captures `ctx.hostId`, every subsequent `stat` along that flow MUST stay
 * on that host even if the user switches active host mid-flight (Deviation 2
 * + attack-critical C5). Each `withDaemon()` call still re-reads
 * `useHostStore` so daemon-base / auth-header changes for *that* host stay
 * picked up.
 *
 * When the host is gone, every operation FAILS rather than being answered by
 * some other machine. `getDaemonBase` resolves an unknown host to the active
 * one, so without this guard a backend bound to a removed host would read — and
 * write — the same path on a different machine, letting hostA vouch for hostB's
 * paths. `getFsBackend`'s resolver refuses the same case, but the file-open and
 * recent-file pipelines build their backend through this helper directly, so
 * the guard has to live here rather than at each call site. The failure is an
 * async rejection (never a synchronous throw) so the existing `try` / `.catch`
 * around those awaits keeps catching it, and it carries no `code` / `status` —
 * `isNotFoundError` must not mistake a gone host for a missing file.
 */
export function createDaemonBackendForHost(hostId: string): FsBackend & SupportsSafeWrite & SupportsWatch {
  const withDaemon = async <T>(run: (daemon: DaemonBackend) => Promise<T>): Promise<T> => {
    const state = useHostStore.getState()
    if (!state.hosts[hostId]) {
      throw new Error(`Host ${hostId} is no longer configured`)
    }
    return run(new DaemonBackend(state.getDaemonBase(hostId), () => state.getAuthHeaders(hostId)))
  }
  return {
    id: 'daemon',
    label: 'Remote Host',
    available: () => !!useHostStore.getState().hosts[hostId],
    read: (path, signal, opts) => withDaemon((daemon) => daemon.read(path, signal, opts)),
    readBlob: (path) => withDaemon((daemon) => daemon.readBlob(path)),
    write: (path, content) => withDaemon((daemon) => daemon.write(path, content)),
    stat: (path) => withDaemon((daemon) => daemon.stat(path)),
    list: (path, opts) => withDaemon((daemon) => daemon.list(path, opts)),
    mkdir: (path, recursive) => withDaemon((daemon) => daemon.mkdir(path, recursive)),
    delete: (path, recursive) => withDaemon((daemon) => daemon.delete(path, recursive)),
    rename: (from, to, signal) => withDaemon((daemon) => daemon.rename(from, to, signal)),
    readWithMeta: (path, signal) => withDaemon((daemon) => daemon.readWithMeta(path, signal)),
    writeWithMeta: (path, bytes, opts) => withDaemon((daemon) => daemon.writeWithMeta(path, bytes, opts)),
    watch: (client, paths) => withDaemon((daemon) => daemon.watch(client, paths)),
  }
}
