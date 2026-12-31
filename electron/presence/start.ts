// Wires the presence sampler, reporter and IPC together (PA-2 D1). main.ts passes the real
// `ipcMain`, `powerMonitor`, `fetch` and a window broadcast; nothing here imports `electron`.
import { ensureInstallId, loadAppPrefs, saveAppPrefs } from '../app-prefs'
import { createAwayMinutesStore, registerPresenceIpc, type IpcMainLike } from './ipc'
import type { HostEntry } from './hosts'
import { createReporter, type FetchInit, type Reporter, type ResponseLike } from './reporter'
import { createSampler, type PowerMonitorLike } from './sampler'

export interface StartPresenceOptions {
  prefsPath: string
  ipcMain: IpcMainLike
  powerMonitor: PowerMonitorLike
  fetch: (url: string, init: FetchInit) => Promise<ResponseLike>
  /** Called with the host ids main owns whenever that set changes (ids only, never tokens). */
  broadcastOwned: (hostIds: string[]) => void
  /** Called for each host an accepted list no longer has (the id only, never a token); hostAccess() is null by then. */
  onHostRemoved: (hostId: string) => void
  logger: { warn: (message: string) => void }
  /** Monotonic milliseconds (default performance.now). */
  now?: () => number
}

export interface PresenceHandle {
  reporter: Reporter
  /** Main-process only (it carries a token). undefined = no list received yet; null = the list lacks this host. */
  hostAccess(hostId: string): { origin: string; token: string | null } | null | undefined
  stop(): void
}

export function startPresence(opts: StartPresenceOptions): PresenceHandle {
  const now = opts.now ?? (() => performance.now())
  const minutes = createAwayMinutesStore({
    load: () => loadAppPrefs(opts.prefsPath).presenceAwayMinutes,
    save: (n) => saveAppPrefs(opts.prefsPath, { ...loadAppPrefs(opts.prefsPath), presenceAwayMinutes: n }),
  })

  let reporter: Reporter | null = null
  const sampler = createSampler({
    powerMonitor: opts.powerMonitor,
    now,
    setInterval: (cb, ms) => setInterval(cb, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
    onForce: (reason) => reporter?.force(reason),
  })
  const rep = createReporter({
    fetch: opts.fetch,
    now,
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    setInterval: (cb, ms) => setInterval(cb, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
    snapshot: (at) => sampler.snapshot(at),
    getAwayMinutes: () => minutes.get(),
    getInstallId: () => ensureInstallId(opts.prefsPath),
    logger: opts.logger,
    onOwnedChanged: opts.broadcastOwned,
  })
  reporter = rep

  // The reporter keeps its host list to itself, so note each one it accepts.
  let held: HostEntry[] | undefined
  const setHosts: Reporter['setHosts'] = (payload) => {
    const result = rep.setHosts(payload)
    if (result === 'applied') {
      const before = held ?? []
      held = payload.hosts
      const ids = new Set(held.map((h) => h.hostId))
      for (const { hostId } of before) if (!ids.has(hostId)) opts.onHostRemoved(hostId)
    }
    return result
  }
  registerPresenceIpc({ ipcMain: opts.ipcMain, reporter: { ...rep, setHosts }, minutes, logger: opts.logger })
  sampler.start()
  rep.start()

  return {
    reporter: rep,
    hostAccess(hostId) {
      if (!held) return undefined
      const host = held.find((h) => h.hostId === hostId)
      return host ? { origin: host.baseUrl, token: host.token } : null
    },
    stop() {
      rep.stop()
      sampler.stop()
    },
  }
}
