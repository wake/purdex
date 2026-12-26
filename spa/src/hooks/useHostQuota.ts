// spa/src/hooks/useHostQuota.ts — one host's usage readings (`GET /api/quota`, `quota.v1`), one copy per host shared by every reader.
// The last reader leaving only stops the timer: the readings stay, so a tab switched back to has numbers at once. The GET itself is
// what tells the daemon someone is looking (spec §5), hence nothing is read while the page is hidden. `quota.changed` is a notice only.
import { useCallback, useSyncExternalStore } from 'react'
import { hostFetch } from '../lib/host-api'
import { connectionKey } from '../lib/host-connection-key'
import { parseReadings, parseSessions, type QuotaReading } from '../lib/quota/quota'
import { useHostStore } from '../stores/useHostStore'
import { useNexHostStore } from '../stores/useNexHostStore'

export const QUOTA_CAPABILITY = 'quota.v1'
export const QUOTA_REFRESH_MS = 10 * 60 * 1000
export const QUOTA_RETRY_MS = 60 * 1000
export const QUOTA_TIMEOUT_MS = 20 * 1000

// again: a request is on its way and another is owed after it (1 = plain, 2 = with ?refresh=1).
interface Entry { key: string; readings: QuotaReading[] | null; sessions: Record<string, string>; at: number; stale: boolean; inflight: 'plain' | 'refresh' | null; again: 0 | 1 | 2; subs: Set<() => void>; timer: ReturnType<typeof setTimeout> | null }
const entries = new Map<string, Entry>()
const NO_SESSIONS: Record<string, string> = {}

const entryOf = (hostId: string): Entry => {
  let e = entries.get(hostId)
  if (!e) entries.set(hostId, (e = { key: '', readings: null, sessions: NO_SESSIONS, at: 0, stale: false, inflight: null, again: 0, subs: new Set(), timer: null }))
  return e
}
const visible = () => typeof document === 'undefined' || document.visibilityState === 'visible'
const emit = (e: Entry) => { for (const cb of [...e.subs]) cb() }

function arm(hostId: string, e: Entry): void {
  if (e.timer) clearTimeout(e.timer)
  e.timer = null
  if (e.subs.size === 0) return
  e.timer = setTimeout(() => { e.timer = null; if (visible()) fire(hostId, e, false) }, Math.max(e.at + QUOTA_REFRESH_MS - Date.now(), 0))
}

function fire(hostId: string, e: Entry, refresh: boolean): void {
  const host = useHostStore.getState().hosts[hostId]
  if (!host) return
  const key = connectionKey(host)
  // The host was re-pointed or removed meanwhile: whatever comes of this request is another daemon's.
  const moved = () => { const now = useHostStore.getState().hosts[hostId]; return !now || connectionKey(now) !== key }
  let failed = false
  e.key = key
  e.inflight = refresh ? 'refresh' : 'plain'
  e.stale = false
  const abort = new AbortController()
  const timeout = setTimeout(() => abort.abort(), QUOTA_TIMEOUT_MS)
  hostFetch(hostId, `/api/quota${refresh ? '?refresh=1' : ''}`, { signal: abort.signal })
    .then(async (res) => {
      if (res.status === 403 || res.status === 404) return { none: true as const }
      if (!res.ok) throw new Error(String(res.status))
      const json: unknown = await res.json()
      return { readings: parseReadings(json), sessions: parseSessions(json) }
    })
    .then((got) => {
      if (moved()) return
      e.readings = 'none' in got ? null : got.readings
      e.sessions = 'none' in got ? NO_SESSIONS : got.sessions
    })
    .catch(() => { failed = true }) // keeps the old readings; no error surface
    .finally(() => {
      clearTimeout(timeout)
      const again = e.again
      const dropped = moved()
      e.inflight = null
      e.again = 0
      e.at = dropped ? 0 : failed ? Date.now() - QUOTA_REFRESH_MS + QUOTA_RETRY_MS : Date.now()
      emit(e)
      const owed = again > 0 || dropped
      if (owed && e.subs.size > 0 && (visible() || again === 2)) fire(hostId, e, again === 2)
      else {
        if (owed) e.stale = true // read when the page is shown, or by the next reader
        arm(hostId, e)
      }
    })
}

/** A read for a reader that just arrived: only when there are no readings, or they are older than the refresh period. */
function ensureFresh(hostId: string, e: Entry, refresh: boolean): void {
  if (e.inflight) {
    if (refresh && e.inflight === 'plain') e.again = 2
    return
  }
  if (refresh || e.at === 0 || e.stale || Date.now() - e.at >= QUOTA_REFRESH_MS) { if (visible() || refresh) fire(hostId, e, refresh) }
  else arm(hostId, e)
}

/** `quota.changed` from `hostId`: read again, or only mark the readings old while nobody reads them or the page is hidden. */
export function quotaChanged(hostId: string): void {
  const e = entryOf(hostId)
  if (e.subs.size === 0 || (!visible() && !e.inflight)) e.stale = true
  else if (e.inflight) e.again = Math.max(e.again, 1) as 1 | 2
  else fire(hostId, e, false)
}

/** `refresh: true` is the list's: its first request is `?refresh=1` (the daemon asks the provider early). */
export function subscribeHostQuota(hostId: string, cb: () => void, opts: { refresh?: boolean } = {}): () => void {
  const e = entryOf(hostId)
  const host = useHostStore.getState().hosts[hostId]
  if (host && e.key && e.key !== connectionKey(host)) { e.readings = null; e.sessions = NO_SESSIONS; e.at = 0 } // another daemon's numbers are not this host's
  e.subs.add(cb)
  if (e.subs.size === 1) document.addEventListener('visibilitychange', onVisible)
  ensureFresh(hostId, e, !!opts.refresh)
  return () => {
    e.subs.delete(cb)
    if (e.subs.size === 0) {
      if (e.timer) clearTimeout(e.timer)
      e.timer = null
      if (![...entries.values()].some((x) => x.subs.size > 0)) document.removeEventListener('visibilitychange', onVisible)
    }
  }
}

function onVisible(): void {
  if (!visible()) return
  for (const [hostId, e] of entries) if (e.subs.size > 0 && !e.inflight && (e.stale || Date.now() - e.at >= QUOTA_REFRESH_MS)) fire(hostId, e, false)
}

/** The readings held now for `hostId` (null: none, or they belong to another daemon). For readers that subscribe to many hosts at once. */
export function peekHostQuota(hostId: string): QuotaReading[] | null {
  const host = useHostStore.getState().hosts[hostId]
  const e = entries.get(hostId)
  return host && e && e.key === connectionKey(host) ? e.readings : null
}

/** Claude session id -> account_id from the same answer as the readings (empty: none, or another daemon's). It changes only with them. */
export function peekHostQuotaSessions(hostId: string): Record<string, string> {
  const host = useHostStore.getState().hosts[hostId]
  const e = entries.get(hostId)
  return host && e && e.key === connectionKey(host) ? e.sessions : NO_SESSIONS
}

/** Tests only: module state outlives a test. */
export function clearHostQuotaState(): void {
  for (const e of entries.values()) if (e.timer) clearTimeout(e.timer)
  entries.clear()
  document.removeEventListener('visibilitychange', onVisible)
}

/** The host's readings (null: none yet, or the daemon has no `quota.v1`). Reads only while the host is connected and announces `quota.v1`. */
export function useHostQuota(hostId: string): QuotaReading[] | null {
  const live = useHostStore((s) => s.runtime[hostId]?.status === 'connected')
  const can = useNexHostStore((s) => s.byHost[hostId]?.daemonCapabilities?.includes(QUOTA_CAPABILITY) === true)
  const on = !!hostId && live && can
  // The host as configured now: a re-pointed one subscribes again, and what another daemon said is never shown under it.
  const key = useHostStore((s) => (s.hosts[hostId] ? connectionKey(s.hosts[hostId]) : ''))
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` is why the subscription starts over
  const sub = useCallback((cb: () => void) => (on ? subscribeHostQuota(hostId, cb) : () => {}), [hostId, on, key])
  return useSyncExternalStore(sub, () => { const e = entries.get(hostId); return e && e.key === key ? e.readings : null })
}
