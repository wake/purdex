import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { clearHostQuotaState, peekHostQuotaSessions, quotaChanged, subscribeHostQuota, useHostQuota, QUOTA_REFRESH_MS, QUOTA_RETRY_MS, QUOTA_TIMEOUT_MS } from './useHostQuota'
import { useHostStore } from '../stores/useHostStore'
import { useNexHostStore } from '../stores/useNexHostStore'
import * as hostApi from '../lib/host-api'

vi.mock('../lib/host-api', async (orig) => ({ ...(await orig<typeof import('../lib/host-api')>()), hostFetch: vi.fn() }))
const hostFetch = vi.mocked(hostApi.hostFetch)

const H = 'h1'
const body = (pct: number) => ({ readings: [{ provider: 'claude', account_id: 'a', state: 'ok', windows: [{ kind: '5h', minutes: 300, percent_used: pct, at: 1 }] }] })
const ok = (pct = 10) => new Response(JSON.stringify(body(pct)), { status: 200 })
const setHost = (ip = '1.2.3.4') => useHostStore.setState({ hosts: { [H]: { id: H, name: 'H', ip, port: 7860, order: 0 } }, hostOrder: [H], runtime: { [H]: { status: 'connected' } } } as never)
const setCaps = (caps: string[] | undefined) => useNexHostStore.setState({ byHost: { [H]: { daemonCapabilities: caps } } } as never)
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
const setVisibility = (v: 'visible' | 'hidden') => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v }); document.dispatchEvent(new Event('visibilitychange')) }
const urls = () => hostFetch.mock.calls.map((c) => c[1])
const pct = (r: ReturnType<typeof useHostQuota>) => r?.[0].windows[0].percent_used

beforeEach(() => {
  vi.useFakeTimers()
  clearHostQuotaState()
  hostFetch.mockReset().mockImplementation(async () => ok())
  setHost(); setCaps(['quota.v1'])
  setVisibility('visible')
})
afterEach(() => { vi.useRealTimers() })

describe('useHostQuota', () => {
  it('two readers of one host send one request and both read it', async () => {
    const a = renderHook(() => useHostQuota(H)); const b = renderHook(() => useHostQuota(H))
    await flush()
    expect(urls()).toEqual(['/api/quota'])
    expect(pct(a.result.current)).toBe(10); expect(pct(b.result.current)).toBe(10)
  })

  it('keeps the sessions of the same answer; another daemon\'s are none', async () => {
    hostFetch.mockImplementation(async () => new Response(JSON.stringify({ ...body(10), sessions: { s1: 'a' } }), { status: 200 }))
    renderHook(() => useHostQuota(H))
    await flush()
    expect(peekHostQuotaSessions(H)).toEqual({ s1: 'a' })
    setHost('5.6.7.8')
    expect(peekHostQuotaSessions(H)).toEqual({})
  })

  it.each([['no quota.v1', () => setCaps([])], ['not connected', () => useHostStore.setState({ runtime: { [H]: { status: 'disconnected' } } } as never)]])('%s: nothing is read', async (_n, arrange) => {
    arrange()
    const { result } = renderHook(() => useHostQuota(H))
    await flush()
    expect(hostFetch).not.toHaveBeenCalled(); expect(result.current).toBeNull()
  })

  it('a capability that arrives late is read then; a disconnect keeps the last readings', async () => {
    setCaps(undefined)
    const { result } = renderHook(() => useHostQuota(H))
    await flush(); expect(hostFetch).not.toHaveBeenCalled()
    act(() => setCaps(['quota.v1'])); await flush()
    expect(urls()).toHaveLength(1)
    act(() => useHostStore.setState({ runtime: { [H]: { status: 'disconnected' } } } as never))
    expect(pct(result.current)).toBe(10)
  })

  it('the last reader leaving keeps the readings: back within 10 minutes there are numbers and no request; later, one', async () => {
    const a = renderHook(() => useHostQuota(H)); await flush()
    a.unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(QUOTA_REFRESH_MS - 1000) })
    const b = renderHook(() => useHostQuota(H))
    expect(pct(b.result.current)).toBe(10); await flush()
    expect(hostFetch).toHaveBeenCalledTimes(1)
    b.unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(QUOTA_REFRESH_MS) })
    expect(hostFetch).toHaveBeenCalledTimes(1) // nobody reads: no timer
    renderHook(() => useHostQuota(H)); await flush()
    expect(hostFetch).toHaveBeenCalledTimes(2)
  })

  it('re-reads every 10 minutes from the last read; hidden reads nothing; visible again after 10 minutes reads at once', async () => {
    renderHook(() => useHostQuota(H)); await flush()
    await act(async () => { await vi.advanceTimersByTimeAsync(QUOTA_REFRESH_MS) })
    expect(hostFetch).toHaveBeenCalledTimes(2)
    act(() => setVisibility('hidden'))
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * QUOTA_REFRESH_MS) })
    expect(hostFetch).toHaveBeenCalledTimes(2)
    act(() => setVisibility('visible')); await flush()
    expect(hostFetch).toHaveBeenCalledTimes(3)
    act(() => setVisibility('visible')); await flush() // not old: no second read
    expect(hostFetch).toHaveBeenCalledTimes(3)
  })

  it('a list subscribes with refresh: its first request is ?refresh=1 and the only one', async () => {
    const un = subscribeHostQuota(H, () => {}, { refresh: true }); await flush()
    expect(urls()).toEqual(['/api/quota?refresh=1']); un()
  })

  it('a refresh subscriber arriving while a plain request is out gets a refresh after it', async () => {
    const first = renderHook(() => useHostQuota(H))
    subscribeHostQuota(H, () => {}, { refresh: true }); await flush()
    expect(urls()).toEqual(['/api/quota', '/api/quota?refresh=1'])
    first.unmount()
  })

  it('quota.changed re-reads; notices during a request make one more read after it', async () => {
    const { result } = renderHook(() => useHostQuota(H)); await flush()
    hostFetch.mockImplementation(async () => ok(55))
    act(() => { quotaChanged(H); quotaChanged(H); quotaChanged(H) }); await flush()
    expect(hostFetch).toHaveBeenCalledTimes(3) // first mount, the notice, one owed after it
    expect(pct(result.current)).toBe(55)
  })

  it('quota.changed with no reader only marks the readings old: the next mount reads, even inside 10 minutes', async () => {
    renderHook(() => useHostQuota(H)).unmount(); await flush()
    quotaChanged(H); await flush()
    expect(hostFetch).toHaveBeenCalledTimes(1)
    renderHook(() => useHostQuota(H)); await flush()
    expect(hostFetch).toHaveBeenCalledTimes(2)
  })

  it('an answer for a host config that has since changed is dropped, and the new one is read', async () => {
    let release!: (r: Response) => void
    hostFetch.mockImplementationOnce(() => new Promise((r) => { release = r }))
    const { result } = renderHook(() => useHostQuota(H))
    act(() => setHost('9.9.9.9'))
    await act(async () => { release(ok(99)); await vi.advanceTimersByTimeAsync(0) })
    expect(hostFetch).toHaveBeenCalledTimes(2)
    expect(pct(result.current)).toBe(10)
  })

  it('a failure keeps the old readings; 403 and 404 mean none', async () => {
    const { result } = renderHook(() => useHostQuota(H)); await flush()
    hostFetch.mockRejectedValueOnce(new Error('down'))
    act(() => quotaChanged(H)); await flush()
    expect(pct(result.current)).toBe(10)
    hostFetch.mockResolvedValueOnce(new Response('', { status: 500 }))
    act(() => quotaChanged(H)); await flush()
    expect(pct(result.current)).toBe(10)
    hostFetch.mockResolvedValueOnce(new Response('', { status: 404 }))
    act(() => quotaChanged(H)); await flush()
    expect(result.current).toBeNull()
  })

  it('a failed read is tried again after a minute, not after the whole period', async () => {
    hostFetch.mockImplementationOnce(async () => new Response('', { status: 502 }))
    const { result } = renderHook(() => useHostQuota(H)); await flush()
    expect(result.current).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(QUOTA_RETRY_MS - 1000) })
    expect(hostFetch).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(hostFetch).toHaveBeenCalledTimes(2); expect(pct(result.current)).toBe(10)
  })

  it('a notice that arrives while the page is hidden is read when it is visible again', async () => {
    renderHook(() => useHostQuota(H)); await flush()
    act(() => { setVisibility('hidden'); quotaChanged(H) }); await flush()
    expect(hostFetch).toHaveBeenCalledTimes(1)
    act(() => setVisibility('visible')); await flush()
    expect(hostFetch).toHaveBeenCalledTimes(2)
  })

  it('a re-pointed host shows nothing of the old daemon, from the first render on, and is read at once', async () => {
    const { result } = renderHook(() => useHostQuota(H)); await flush()
    expect(pct(result.current)).toBe(10)
    let answer!: (r: Response) => void
    hostFetch.mockImplementationOnce(() => new Promise((r) => { answer = r }))
    act(() => setHost('9.9.9.9'))
    expect(result.current).toBeNull(); expect(hostFetch).toHaveBeenCalledTimes(2)
    answer(ok(70)); await flush()
    expect(pct(result.current)).toBe(70)
  })

  it('a re-pointed host shows nothing of the old daemon while it is not connected yet', async () => {
    const { result } = renderHook(() => useHostQuota(H)); await flush()
    act(() => { setHost('9.9.9.9'); useHostStore.setState({ runtime: { [H]: { status: 'disconnected' } } } as never) })
    expect(result.current).toBeNull()
  })

  it('a request that is never answered is given up after 20 seconds, then tried again a minute later', async () => {
    hostFetch.mockImplementationOnce((_h, _p, init) => new Promise((_r, reject) => { init!.signal!.addEventListener('abort', () => reject(new Error('aborted'))) }))
    const { result } = renderHook(() => useHostQuota(H))
    await act(async () => { await vi.advanceTimersByTimeAsync(QUOTA_TIMEOUT_MS + QUOTA_RETRY_MS - 1000) })
    expect(hostFetch).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(hostFetch).toHaveBeenCalledTimes(2); expect(pct(result.current)).toBe(10)
  })

  it('a read owed while the page is hidden waits until it is shown', async () => {
    let answer!: (r: Response) => void
    hostFetch.mockImplementationOnce(() => new Promise((r) => { answer = r }))
    renderHook(() => useHostQuota(H))
    act(() => { setVisibility('hidden'); quotaChanged(H) })
    answer(ok()); await flush()
    expect(hostFetch).toHaveBeenCalledTimes(1)
    act(() => setVisibility('visible')); await flush()
    expect(hostFetch).toHaveBeenCalledTimes(2)
  })

  it('a request to the old daemon that fails after the host was re-pointed does not hold up the new one', async () => {
    let fail!: (e: Error) => void
    hostFetch.mockImplementationOnce(() => new Promise((_r, reject) => { fail = reject }))
    const { result } = renderHook(() => useHostQuota(H))
    act(() => setHost('9.9.9.9'))
    fail(new Error('gone')); await flush()
    expect(hostFetch).toHaveBeenCalledTimes(2); expect(pct(result.current)).toBe(10)
  })
})
