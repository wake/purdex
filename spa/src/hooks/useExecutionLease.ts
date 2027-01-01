// spa/src/hooks/useExecutionLease.ts — the control lease THIS pane holds on
// a Nexen execution (spec §4.3.2). Lazy: nothing is acquired until the user
// sends or interrupts. Renewed at ttl/3 while the user is active; after
// 2×ttl of silence the lease is allowed to lapse so another client (phone,
// other tab) can take over without this one actively holding it; the next
// send re-acquires. Released exactly once on teardown. The store's `lease`
// field is written ONLY from attach(control)/renew responses (I11).
//
// `hold` (permission channel plan Task 9): while a permission request waits
// for this pane's answer — which needs the lease and may come hours later —
// the idle lapse is suspended and renewal continues; a hold never acquires a
// lease the pane does not have. Once nothing is pending the idle rule applies
// again from the last activity.
import { useCallback, useEffect, useRef } from 'react'
import { attachControl, releaseLease, renewLease } from '../lib/nex/nex-api'
import { getLeaseTtlSeconds } from '../lib/nex/lease-ttl'
import { NexApiError } from '../lib/nex/types'
import { useExecutionStore, executionKey } from '../stores/useExecutionStore'
import { useHostStore } from '../stores/useHostStore'

export const LEASE_IDLE_MULTIPLIER = 2
export const LEASE_MIN_REMAINING_MS = 5000

const heartbeatMs = (ttlMs: number) => Math.max(1000, ttlMs / 3)
/** The next tick could come too late to renew this lease (the margin covers the request itself). */
const renewDue = (expiresAt: number, ttlMs: number) => expiresAt - Date.now() <= heartbeatMs(ttlMs) + LEASE_MIN_REMAINING_MS

export interface ExecutionLeaseApi {
  ensureLease(): Promise<string>
  release(): Promise<void>
  /** Drops the local lease without any network call: the server
   * already invalidated it (lease_expired / lease_mismatch / lease_required
   * from a send/interrupt/terminate), so a release() DELETE would be
   * pointless — just stop the timer and clear the store. */
  forget(): void
  touch(): void
}

export interface ExecutionLeaseOptions {
  /** A permission request waits for this pane's answer: suspend the idle lapse, keep renewing (see header). */
  hold?: boolean
}

export function useExecutionLease(hostId: string, executionId: string, options?: ExecutionLeaseOptions): ExecutionLeaseApi {
  const key = executionKey(hostId, executionId)
  const hold = options?.hold ?? false
  const inflight = useRef<Promise<string> | null>(null)
  const lastActivity = useRef<number>(Date.now())
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)
  const ttlMs = useRef<number>(120_000)
  // Read by the timer at tick time; synced from the option after each render.
  const holdRef = useRef(hold)
  // disposed: unmount or host removal happened — no async continuation may
  // write the store again. releasing: a release() is under way — an
  // in-flight renew/attach that resolves afterwards must not resurrect it.
  const disposed = useRef(false)
  const releasing = useRef(false)

  const stopTimer = useCallback(() => {
    if (timer.current) { clearInterval(timer.current); timer.current = null }
  }, [])

  const writeLease = useCallback((lease: { leaseId: string; expiresAt: number } | null) => {
    if (disposed.current) return
    useExecutionStore.getState().setLease(hostId, executionId, lease)
  }, [hostId, executionId])

  const renewTick = useCallback(async () => {
    const cur = useExecutionStore.getState().executions[key]?.lease
    if (!cur || disposed.current) { stopTimer(); return }
    if (!holdRef.current && Date.now() - lastActivity.current > ttlMs.current * LEASE_IDLE_MULTIPLIER) {
      // Idle policy: stop heart-beating and let the server expire it.
      stopTimer()
      return
    }
    // Nexen mints a new lease id on every attach. Capture the id this tick
    // is renewing so a stale continuation (this call hung past a
    // subsequent re-attach) can be detected once it settles.
    const id = cur.leaseId
    try {
      const r = await renewLease(hostId, executionId, id)
      const now = useExecutionStore.getState().executions[key]?.lease
      // Two renews can be out at once and answer in either order: never move the expiry back.
      if (!releasing.current && now?.leaseId === id) writeLease({ leaseId: r.lease_id, expiresAt: Math.max(now.expiresAt, r.expires_at) })
    } catch (e) {
      if (e instanceof NexApiError && (e.code === 'lease_expired' || e.code === 'lease_mismatch')) {
        // A stale expired/mismatch for an id nobody holds any more must
        // not wipe out — or stop the timer for — whatever lease is
        // current now (e.g. a fresh re-attach that raced this renew).
        const stillCurrent = useExecutionStore.getState().executions[key]?.lease?.leaseId === id
        if (stillCurrent) {
          writeLease(null)
          stopTimer()
        }
      }
      // anything else: keep trying at the same cadence
    }
  }, [hostId, executionId, key, writeLease, stopTimer])

  const startTimer = useCallback(() => {
    stopTimer()
    timer.current = setInterval(() => { void renewTick() }, heartbeatMs(ttlMs.current))
  }, [renewTick, stopTimer])

  // A hold on a still-valid lease renews it at once when the next tick could
  // come too late: the idle policy stopped the heartbeat (re-arm it), or the
  // lease is due (renewDue). No lease → nothing to hold.
  useEffect(() => {
    holdRef.current = hold
    if (!hold || disposed.current || releasing.current) return
    const cur = useExecutionStore.getState().executions[key]?.lease
    if (!cur || cur.expiresAt <= Date.now()) return
    if (!timer.current) startTimer()
    else if (!renewDue(cur.expiresAt, ttlMs.current)) return
    void renewTick()
  }, [hold, key, startTimer, renewTick])

  const ensureLease = useCallback((): Promise<string> => {
    // The host may be gone even though `disposed` is still false (that flag
    // also covers plain unmount) — check the store directly so a removed
    // host can never be attached to (getDaemonBase silently falls back to
    // the active host for an unknown hostId, which would hit the wrong
    // daemon).
    if (!useHostStore.getState().hosts[hostId]) {
      return Promise.reject(new NexApiError(0, 'host_removed', 'host removed'))
    }
    const cur = useExecutionStore.getState().executions[key]?.lease
    if (cur && cur.expiresAt - Date.now() > LEASE_MIN_REMAINING_MS) {
      // The idle policy may have stopped the heartbeat while this lease was
      // still valid; reusing it here must re-arm the timer, not just hand
      // back the id. If the next tick could come too late (no timer yet, or
      // earlier ticks failed), renew now, without making the caller wait.
      lastActivity.current = Date.now()
      if (!timer.current) startTimer()
      if (renewDue(cur.expiresAt, ttlMs.current)) void renewTick()
      return Promise.resolve(cur.leaseId)
    }
    if (inflight.current) return inflight.current
    releasing.current = false
    const p = (async () => {
      try {
        ttlMs.current = (await getLeaseTtlSeconds(hostId)) * 1000
        // The host may have been removed while that await was pending —
        // re-check before attachControl so a host-removal race never sends
        // a control attach for a host that is gone (nexFetch would refuse
        // it too, but that still costs a call and a leaseError write we'd
        // rather skip entirely).
        if (disposed.current || releasing.current || !useHostStore.getState().hosts[hostId]) {
          throw new NexApiError(0, 'host_removed', 'host removed')
        }
        const r = await attachControl(hostId, executionId)
        if (disposed.current || releasing.current) {
          // Acquired for nobody: give it straight back rather than leave a
          // lease the pane will never renew.
          void releaseLease(hostId, executionId, r.lease_id).catch(() => {})
          throw new NexApiError(0, 'lease_abandoned', 'pane went away while acquiring the lease')
        }
        writeLease({ leaseId: r.lease_id, expiresAt: r.expires_at })
        useExecutionStore.getState().setLeaseError(hostId, executionId, null)
        lastActivity.current = Date.now()
        startTimer()
        return r.lease_id
      } catch (e) {
        if (e instanceof NexApiError && !disposed.current) {
          const heldBy = useExecutionStore.getState().executions[key]?.summary?.lease?.principal_id
          useExecutionStore.getState().setLeaseError(hostId, executionId, { code: e.code, heldBy })
        }
        throw e
      } finally {
        inflight.current = null
      }
    })()
    inflight.current = p
    return p
  }, [hostId, executionId, key, writeLease, startTimer, renewTick])

  const release = useCallback(async () => {
    releasing.current = true
    stopTimer()
    const cur = useExecutionStore.getState().executions[key]?.lease
    if (!cur) return
    useExecutionStore.getState().setLease(hostId, executionId, null)
    try { await releaseLease(hostId, executionId, cur.leaseId) } catch { /* best-effort */ }
  }, [hostId, executionId, key, stopTimer])

  const forget = useCallback(() => {
    stopTimer()
    writeLease(null)
  }, [stopTimer, writeLease])

  const touch = useCallback(() => { lastActivity.current = Date.now() }, [])

  // Host removal (keep-tabs mode, spec §4.3.4): the daemon is gone, so drop
  // local authority and stop the heartbeat without a release call. The host
  // coming back (undo of that delete) re-enables the pane: the next send
  // re-acquires from scratch. This subscription only lives while mounted,
  // so re-enabling here never revives an unmounted pane.
  // useHostStore has no subscribeWithSelector — compare prev/next by hand.
  useEffect(() => {
    return useHostStore.subscribe((state, prev) => {
      if (prev.hosts[hostId] && !state.hosts[hostId]) {
        disposed.current = true
        stopTimer()
        useExecutionStore.getState().setLease(hostId, executionId, null)
      } else if (!prev.hosts[hostId] && state.hosts[hostId]) {
        disposed.current = false
      }
    })
  }, [hostId, executionId, stopTimer])

  // Teardown: unmount / execution change → release once if held. beforeunload
  // gets a keepalive fetch because the page is going away.
  useEffect(() => {
    disposed.current = false
    const onUnload = () => {
      const cur = useExecutionStore.getState().executions[key]?.lease
      if (!cur) return
      void releaseLease(hostId, executionId, cur.leaseId, { keepalive: true }).catch(() => {})
    }
    window.addEventListener('beforeunload', onUnload)
    return () => {
      window.removeEventListener('beforeunload', onUnload)
      disposed.current = true
      void release()
    }
  }, [hostId, executionId, key, release])

  return { ensureLease, release, forget, touch }
}
