import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useExecutionLease, LEASE_IDLE_MULTIPLIER } from './useExecutionLease'
import { useExecutionStore } from '../stores/useExecutionStore'
import { useHostStore } from '../stores/useHostStore'
import { NexApiError } from '../lib/nex/types'
import * as api from '../lib/nex/nex-api'
import * as leaseTtl from '../lib/nex/lease-ttl'

vi.mock('../lib/nex/nex-api', () => ({
  attachControl: vi.fn(), renewLease: vi.fn(), releaseLease: vi.fn(),
}))
vi.mock('../lib/nex/lease-ttl', () => ({ getLeaseTtlSeconds: vi.fn(async () => 30), DEFAULT_LEASE_TTL_S: 120 }))

const H = 'h', E = 'exc_1', KEY = 'h:exc_1'
const lease = () => useExecutionStore.getState().executions[KEY]?.lease ?? null

describe('useExecutionLease', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-15T00:00:00Z'))
    useExecutionStore.setState({ executions: {} })
    useHostStore.setState({ hosts: { [H]: { id: H, name: 'H', ip: '1', port: 1 } } as never, hostOrder: [H], activeHostId: H, runtime: {} })
    vi.mocked(api.attachControl).mockReset().mockResolvedValue({ mode: 'control', lease_id: 'ls_1', expires_at: Date.now() + 30_000 })
    vi.mocked(api.renewLease).mockReset().mockImplementation(async () => ({ mode: 'control', lease_id: 'ls_1', expires_at: Date.now() + 30_000 }))
    vi.mocked(api.releaseLease).mockReset().mockResolvedValue(undefined)
  })
  afterEach(() => { vi.useRealTimers() })

  it('ensureLease attaches lazily once and shares the in-flight promise', async () => {
    const { result } = renderHook(() => useExecutionLease(H, E))
    let ids: string[] = []
    await act(async () => { ids = await Promise.all([result.current.ensureLease(), result.current.ensureLease()]) })
    expect(ids).toEqual(['ls_1', 'ls_1'])
    expect(api.attachControl).toHaveBeenCalledTimes(1)
    expect(lease()).toEqual({ leaseId: 'ls_1', expiresAt: expect.any(Number) })
  })

  it('renews at ttl/3 while active and keeps the lease across three cycles (I3)', async () => {
    const { result } = renderHook(() => useExecutionLease(H, E))
    await act(async () => { await result.current.ensureLease() })
    for (let i = 0; i < 3; i++) {
      act(() => { result.current.touch() })
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    }
    expect(api.renewLease).toHaveBeenCalledTimes(3)
    expect(lease()?.leaseId).toBe('ls_1')
  })

  it('stops renewing after 2×ttl without activity and re-acquires on the next ensureLease (I3)', async () => {
    const { result } = renderHook(() => useExecutionLease(H, E))
    await act(async () => { await result.current.ensureLease() })
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000 * LEASE_IDLE_MULTIPLIER + 10_000) })
    const renewsWhileIdle = vi.mocked(api.renewLease).mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(vi.mocked(api.renewLease).mock.calls.length).toBe(renewsWhileIdle) // no more renews once idle
    vi.mocked(api.attachControl).mockResolvedValueOnce({ mode: 'control', lease_id: 'ls_2', expires_at: Date.now() + 30_000 })
    let id = ''
    await act(async () => { id = await result.current.ensureLease() })
    expect(id).toBe('ls_2')
  })

  it('surfaces lease_held with the holder from the summary and rethrows', async () => {
    useExecutionStore.getState().setSummary(H, E, { id: E, lease: { principal_id: 'pdx:mlab/t-other', expires_at: 1 } } as never)
    vi.mocked(api.attachControl).mockRejectedValueOnce(new NexApiError(409, 'lease_held', 'held'))
    const { result } = renderHook(() => useExecutionLease(H, E))
    await expect(act(async () => { await result.current.ensureLease() })).rejects.toMatchObject({ code: 'lease_held' })
    expect(useExecutionStore.getState().executions[KEY].leaseError).toEqual({ code: 'lease_held', heldBy: 'pdx:mlab/t-other' })
  })

  it('drops the local lease silently when renew says lease_expired', async () => {
    const { result } = renderHook(() => useExecutionLease(H, E))
    await act(async () => { await result.current.ensureLease() })
    vi.mocked(api.renewLease).mockRejectedValueOnce(new NexApiError(409, 'lease_expired', 'gone'))
    act(() => { result.current.touch() })
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(lease()).toBeNull()
  })

  it('forget() clears the lease without a network call and the next ensureLease attaches anew', async () => {
    const { result } = renderHook(() => useExecutionLease(H, E))
    await act(async () => { await result.current.ensureLease() })
    expect(lease()).not.toBeNull()

    act(() => { result.current.forget() })
    expect(lease()).toBeNull()
    expect(api.releaseLease).not.toHaveBeenCalled()

    // No more renew ticks after forget (the timer stopped).
    act(() => { result.current.touch() })
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(api.renewLease).not.toHaveBeenCalled()

    vi.mocked(api.attachControl).mockResolvedValueOnce({ mode: 'control', lease_id: 'ls_2', expires_at: Date.now() + 30_000 })
    let id = ''
    await act(async () => { id = await result.current.ensureLease() })
    expect(id).toBe('ls_2')
  })

  it('a renew that resolves after release() cannot write the lease back', async () => {
    const { result } = renderHook(() => useExecutionLease(H, E))
    await act(async () => { await result.current.ensureLease() })
    let resolveRenew!: (v: { mode: 'control'; lease_id: string; expires_at: number }) => void
    vi.mocked(api.renewLease).mockImplementationOnce(() => new Promise((r) => { resolveRenew = r }))
    act(() => { result.current.touch() })
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) }) // renew in flight
    await act(async () => { await result.current.release() })
    expect(lease()).toBeNull()
    await act(async () => { resolveRenew({ mode: 'control', lease_id: 'ls_1', expires_at: Date.now() + 30_000 }) })
    expect(lease()).toBeNull()
  })

  it('host removal stops the renew timer and drops the local lease without a release call (I13)', async () => {
    useHostStore.setState({ hosts: { [H]: { id: H, name: 'H', ip: '1', port: 1 } } as never, hostOrder: [H], activeHostId: H, runtime: {} })
    const { result } = renderHook(() => useExecutionLease(H, E))
    await act(async () => { await result.current.ensureLease() })
    act(() => { useHostStore.setState({ hosts: {}, hostOrder: [] }) })
    expect(lease()).toBeNull()
    act(() => { result.current.touch() })
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(api.renewLease).not.toHaveBeenCalled()
    expect(api.releaseLease).not.toHaveBeenCalled()
  })

  it('ignores a stale renew success for an id a newer attach already replaced (identity guard)', async () => {
    const { result } = renderHook(() => useExecutionLease(H, E))
    await act(async () => { await result.current.ensureLease() }) // attaches ls_1
    let resolveRenew!: (v: { mode: 'control'; lease_id: string; expires_at: number }) => void
    vi.mocked(api.renewLease).mockImplementationOnce(() => new Promise((r) => { resolveRenew = r }))
    act(() => { result.current.touch() })
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) }) // renew(ls_1) now in flight, hung

    // Force a fresh attach without going through release(): make the current
    // lease look like it's about to expire.
    act(() => { useExecutionStore.getState().setLease(H, E, { leaseId: 'ls_1', expiresAt: Date.now() + 1000 }) })
    vi.mocked(api.attachControl).mockResolvedValueOnce({ mode: 'control', lease_id: 'ls_2', expires_at: Date.now() + 30_000 })
    let id2 = ''
    await act(async () => { id2 = await result.current.ensureLease() })
    expect(id2).toBe('ls_2')
    expect(lease()?.leaseId).toBe('ls_2')

    // The stale renew(ls_1) resolves late — must not overwrite ls_2.
    await act(async () => { resolveRenew({ mode: 'control', lease_id: 'ls_1', expires_at: Date.now() + 30_000 }) })
    expect(lease()?.leaseId).toBe('ls_2')
  })

  it('ignores a stale lease_mismatch/lease_expired for an id a newer attach already replaced, and keeps renewing the current lease (identity guard)', async () => {
    const { result } = renderHook(() => useExecutionLease(H, E))
    await act(async () => { await result.current.ensureLease() }) // attaches ls_1
    let rejectRenew!: (e: unknown) => void
    vi.mocked(api.renewLease).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRenew = reject }))
    act(() => { result.current.touch() })
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) }) // renew(ls_1) now in flight, hung

    act(() => { useExecutionStore.getState().setLease(H, E, { leaseId: 'ls_1', expiresAt: Date.now() + 1000 }) })
    vi.mocked(api.attachControl).mockResolvedValueOnce({ mode: 'control', lease_id: 'ls_2', expires_at: Date.now() + 30_000 })
    await act(async () => { await result.current.ensureLease() })
    expect(lease()?.leaseId).toBe('ls_2')

    // The stale renew(ls_1) rejects with lease_mismatch late — must not wipe
    // ls_2 or stop its timer.
    await act(async () => { rejectRenew(new NexApiError(409, 'lease_mismatch', 'stale')) })
    expect(lease()?.leaseId).toBe('ls_2')

    // The default renewLease mock always echoes 'ls_1' regardless of the id
    // it was called with (fine for the ls_1-only tests above); make this
    // one honor the id it's given so we can tell a real ls_2 renewal apart
    // from an accidental overwrite.
    vi.mocked(api.renewLease).mockImplementation(async (_h, _e, leaseId) => ({ mode: 'control', lease_id: leaseId, expires_at: Date.now() + 30_000 }))
    const callsBefore = vi.mocked(api.renewLease).mock.calls.length
    act(() => { result.current.touch() })
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(vi.mocked(api.renewLease).mock.calls.length).toBeGreaterThan(callsBefore)
    expect(vi.mocked(api.renewLease)).toHaveBeenCalledWith(H, E, 'ls_2')
    expect(lease()?.leaseId).toBe('ls_2')
  })

  it('restarts the heartbeat when the fast path reuses a lease after the idle timer stopped (I3 re-arm)', async () => {
    const { result } = renderHook(() => useExecutionLease(H, E))
    await act(async () => { await result.current.ensureLease() })
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000 * LEASE_IDLE_MULTIPLIER + 10_000) }) // idle timeout stops the timer
    const attachCallsBefore = vi.mocked(api.attachControl).mock.calls.length
    act(() => { result.current.touch() })
    let id = ''
    await act(async () => { id = await result.current.ensureLease() })
    expect(id).toBe('ls_1')
    expect(vi.mocked(api.attachControl).mock.calls.length).toBe(attachCallsBefore) // fast path: no new attach

    const renewCallsBefore = vi.mocked(api.renewLease).mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(vi.mocked(api.renewLease).mock.calls.length).toBeGreaterThan(renewCallsBefore)
  })

  it('fires a keepalive release on beforeunload without waiting for unmount', async () => {
    const { result } = renderHook(() => useExecutionLease(H, E))
    await act(async () => { await result.current.ensureLease() })
    act(() => { window.dispatchEvent(new Event('beforeunload')) })
    expect(api.releaseLease).toHaveBeenCalledWith(H, E, 'ls_1', { keepalive: true })
  })

  it('ensureLease works again after a removed host is re-added (keep-tabs delete then undo)', async () => {
    const hostRow = useHostStore.getState().hosts[H]
    const { result } = renderHook(() => useExecutionLease(H, E))
    await act(async () => { await result.current.ensureLease() })
    act(() => { useHostStore.setState({ hosts: {}, hostOrder: [] }) })
    expect(lease()).toBeNull()
    act(() => { useHostStore.setState({ hosts: { [H]: hostRow }, hostOrder: [H] }) })
    vi.mocked(api.attachControl).mockResolvedValue({ mode: 'control', lease_id: 'ls_2', expires_at: Date.now() + 30_000 })
    let id = ''
    await act(async () => { id = await result.current.ensureLease() })
    expect(id).toBe('ls_2')
    expect(lease()).toEqual({ leaseId: 'ls_2', expiresAt: expect.any(Number) })
    expect(api.releaseLease).not.toHaveBeenCalled()
  })

  it('rejects ensureLease immediately when the host has been removed, without attaching (host_removed)', async () => {
    const { result } = renderHook(() => useExecutionLease(H, E))
    act(() => { useHostStore.setState({ hosts: {}, hostOrder: [] }) })
    await expect(result.current.ensureLease()).rejects.toMatchObject({ code: 'host_removed' })
    expect(api.attachControl).not.toHaveBeenCalled()
  })

  it('host removed while the TTL fetch is pending never calls attachControl (host_removed)', async () => {
    let resolveTtl!: (v: number) => void
    vi.mocked(leaseTtl.getLeaseTtlSeconds).mockImplementationOnce(() => new Promise((r) => { resolveTtl = r }))
    const { result } = renderHook(() => useExecutionLease(H, E))
    let pending!: Promise<string>
    act(() => { pending = result.current.ensureLease() })
    // Attach the rejection handler now (before it can ever reject) so Node
    // never sees it as unhandled between here and the resolveTtl() below.
    const caught = pending.catch((e: unknown) => e)
    // Host removed mid-await — the useHostStore subscription in the hook
    // also flips disposed.current synchronously here.
    act(() => { useHostStore.setState({ hosts: {}, hostOrder: [] }) })
    await act(async () => { resolveTtl(30) })
    await expect(caught).resolves.toMatchObject({ code: 'host_removed' })
    expect(api.attachControl).not.toHaveBeenCalled()
  })

  it('releases exactly once on unmount when held, never when not (I6)', async () => {
    const a = renderHook(() => useExecutionLease(H, E))
    a.unmount()
    expect(api.releaseLease).not.toHaveBeenCalled()
    const b = renderHook(() => useExecutionLease(H, E))
    await act(async () => { await b.result.current.ensureLease() })
    b.unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(api.releaseLease).toHaveBeenCalledTimes(1)
    expect(api.releaseLease).toHaveBeenCalledWith(H, E, 'ls_1')
    expect(lease()).toBeNull()
  })

  // Permission channel plan Task 9 (Review Focus #4): answers need the pane's lease, and a request can wait for hours.
  describe('hold (a permission request is waiting for this pane)', () => {
    const renders = () => renderHook(({ hold }: { hold: boolean }) => useExecutionLease(H, E, { hold }), { initialProps: { hold: true } })

    it('suspends the idle lapse while held: a pending request outlives 2×ttl of silence and renewal continues', async () => {
      const { result } = renders()
      await act(async () => { await result.current.ensureLease() })
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000 * LEASE_IDLE_MULTIPLIER * 3) })
      // ttl 30 s → a renew every 10 s for 180 s, with no touch at all.
      expect(vi.mocked(api.renewLease).mock.calls.length).toBeGreaterThanOrEqual(17)
      expect(lease()?.leaseId).toBe('ls_1')
    })

    it('releases the hold once nothing is pending: the idle lapse applies again', async () => {
      const { result, rerender } = renders()
      await act(async () => { await result.current.ensureLease() })
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000 * LEASE_IDLE_MULTIPLIER * 2) })
      rerender({ hold: false })
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) }) // the next tick sees the idleness and stops
      const renews = vi.mocked(api.renewLease).mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(vi.mocked(api.renewLease).mock.calls.length).toBe(renews)
    })

    it('a hold that starts after the idle policy stopped the heartbeat renews the still-valid lease at once and keeps it', async () => {
      const { result, rerender } = renderHook(({ hold }: { hold: boolean }) => useExecutionLease(H, E, { hold }), { initialProps: { hold: false } })
      await act(async () => { await result.current.ensureLease() })
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000 * LEASE_IDLE_MULTIPLIER + 15_000) }) // stopped; lease still valid
      const stopped = vi.mocked(api.renewLease).mock.calls.length
      expect(lease()!.expiresAt).toBeGreaterThan(Date.now())
      rerender({ hold: true })
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(vi.mocked(api.renewLease).mock.calls.length).toBe(stopped + 1) // at once, not a full interval later
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
      expect(vi.mocked(api.renewLease).mock.calls.length).toBeGreaterThan(stopped + 10)
      expect(lease()?.leaseId).toBe('ls_1')
      expect(api.attachControl).toHaveBeenCalledTimes(1)
    })

    it('a hold does not acquire a lease the pane never took (observers stay observers)', async () => {
      renders()
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
      expect(api.attachControl).not.toHaveBeenCalled()
      expect(api.renewLease).not.toHaveBeenCalled()
    })

    it('a renew refused while held drops the lease, so the next ensureLease re-attaches', async () => {
      const { result } = renders()
      await act(async () => { await result.current.ensureLease() })
      vi.mocked(api.renewLease).mockRejectedValueOnce(new NexApiError(409, 'lease_expired', 'gone'))
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(lease()).toBeNull()
      vi.mocked(api.attachControl).mockResolvedValueOnce({ mode: 'control', lease_id: 'ls_2', expires_at: Date.now() + 30_000 })
      let id = ''
      await act(async () => { id = await result.current.ensureLease() })
      expect(id).toBe('ls_2')
    })
  })

  // #4527: ttl 30 s → a heartbeat every 10 s. The idle policy stops it at t=70 on a lease renewed at t=60
  // (expires t=90); at t=83 it has 7 s left — reusable (> 5 s), but gone before the first tick at t=93.
  describe('a reused lease that the next heartbeat may be too late for', () => {
    const renews = () => vi.mocked(api.renewLease).mock.calls.length
    const setup = async (at: number) => {
      const view = renderHook(({ hold }: { hold: boolean }) => useExecutionLease(H, E, { hold }), { initialProps: { hold: false } })
      await act(async () => { await view.result.current.ensureLease() })
      await act(async () => { await vi.advanceTimersByTimeAsync(at) })
      return view
    }
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

    it('is renewed before it expires when ensureLease reuses it', async () => {
      const { result } = await setup(83_000)
      expect(lease()!.expiresAt - Date.now()).toBe(7_000)
      const before = renews()
      await act(async () => { await result.current.ensureLease() })
      await advance(6_999)
      expect(renews(), 'renewed before expiry').toBeGreaterThan(before)
    })

    it('is not renewed again by a hold once the reuse has renewed it', async () => {
      const { result, rerender } = await setup(83_000)
      await act(async () => { await result.current.ensureLease() })
      await advance(0)
      const after = renews()
      rerender({ hold: true })
      await advance(6_999)
      expect(renews()).toBe(after)
    })

    // 10 s is exactly one interval, 15 s is the interval plus LEASE_MIN_REMAINING_MS.
    it.each([10_000, 15_000])('is renewed at once when ensureLease reuses it with %i ms left', async (left) => {
      const { result } = await setup(90_000 - left)
      expect(lease()!.expiresAt - Date.now()).toBe(left)
      await act(async () => { await result.current.ensureLease() })
      await advance(0)
      expect(lease()!.expiresAt - Date.now(), 'renewed at once').toBe(30_000)
    })

    it('never moves its expiry back when an older renew answers last', async () => {
      const { result, rerender } = await setup(83_000)
      const answers: ((expiresAt: number) => void)[] = []
      vi.mocked(api.renewLease).mockImplementation(() => new Promise((r) => {
        answers.push((expiresAt) => r({ mode: 'control', lease_id: 'ls_1', expires_at: expiresAt }))
      }))
      await act(async () => { await result.current.ensureLease() }) // renew 1
      rerender({ hold: true }) // renew 2, while renew 1 is still out
      expect(answers).toHaveLength(2)
      const newer = Date.now() + 30_000
      await act(async () => { answers[1](newer) })
      await act(async () => { answers[0](Date.now() + 4_000) })
      expect(lease()!.expiresAt).toBe(newer)
      let id = ''
      await act(async () => { id = await result.current.ensureLease() })
      expect(id).toBe('ls_1')
      expect(api.attachControl).toHaveBeenCalledTimes(1)
    })

    it('is renewed by ensureLease while the heartbeat runs, after failed ticks', async () => {
      const { result, rerender } = await setup(0)
      rerender({ hold: true })
      vi.mocked(api.renewLease).mockRejectedValueOnce(new Error('network')).mockRejectedValueOnce(new Error('network'))
      await advance(23_000)
      expect(lease()!.expiresAt - Date.now()).toBe(7_000)
      const before = renews()
      await act(async () => { await result.current.ensureLease() })
      await advance(6_999)
      expect(renews(), 'renewed before expiry').toBeGreaterThan(before)
      expect(api.attachControl).toHaveBeenCalledTimes(1)
    })

    it('is renewed again by a hold when the immediate renew failed', async () => {
      const { result, rerender } = await setup(83_000)
      const before = renews()
      vi.mocked(api.renewLease).mockRejectedValueOnce(new Error('network'))
      await act(async () => { await result.current.ensureLease() })
      rerender({ hold: true })
      await advance(0)
      expect(renews()).toBe(before + 2)
      expect(lease()!.expiresAt - Date.now()).toBe(30_000)
    })

    it('is not renewed early by ensureLease when more than the interval plus margin is left', async () => {
      const { result } = await setup(73_000) // heartbeat stopped, 17 s left
      const before = renews()
      await act(async () => { await result.current.ensureLease() })
      await advance(0)
      expect(renews()).toBe(before)
    })

    it('is not renewed early by a hold when the heartbeat runs and time is ample', async () => {
      const { rerender } = await setup(0)
      rerender({ hold: true })
      await advance(0)
      expect(renews()).toBe(0)
    })

    it('is dropped, and the heartbeat stopped, when the immediate renew says lease_expired', async () => {
      const { result } = await setup(83_000)
      const before = renews()
      vi.mocked(api.renewLease).mockRejectedValueOnce(new NexApiError(409, 'lease_expired', 'gone'))
      await act(async () => { await result.current.ensureLease() })
      expect(lease()).toBeNull()
      await advance(30_000)
      expect(renews()).toBe(before + 1)
    })
  })
})
