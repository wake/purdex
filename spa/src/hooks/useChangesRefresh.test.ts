import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useChangesRefresh } from './useChangesRefresh'
import { changesKey, clearAllChanges, readChanges } from '../lib/git-review/changes-memory'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../lib/git-review/api', () => ({ fetchGitStatus: fetchMock }))

const KEY = changesKey('p', 'h\0s')
type P = { visible: boolean; running: boolean; stepsDone: string }
const base: P = { visible: true, running: false, stepsDone: '0:0' }
const mount = (p: Partial<P> = {}) => renderHook((props: P) => useChangesRefresh({ key: KEY, hostId: 'h', sessionId: 's', ...props }), { initialProps: { ...base, ...p } })
const signals: AbortSignal[] = []
/** The host answers after `ms`; the default mock never does. */
const answerAfter = (ms: number) => fetchMock.mockImplementation((_h, _s, _sc, signal) => { signals.push(signal); return new Promise((ok) => setTimeout(() => ok({ rev: 'r', files: [] }), ms)) })

beforeEach(() => {
  vi.useFakeTimers()
  clearAllChanges(); signals.length = 0
  fetchMock.mockReset().mockImplementation((_h, _s, _sc, signal) => { signals.push(signal); return new Promise(() => {}) })
})
afterEach(() => vi.useRealTimers())

describe('useChangesRefresh', () => {
  it('asks at once on mount when visible, never when hidden', () => {
    mount()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fetchMock.mockClear()
    mount({ visible: false })
    vi.advanceTimersByTime(60_000)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('asks when it comes to the front, and cancels the request in flight when it goes to the back', () => {
    const { rerender } = mount({ visible: false })
    rerender({ ...base, visible: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    rerender({ ...base, visible: false })
    expect(signals[0].aborted).toBe(true)
    rerender({ ...base, visible: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('asks when the turn stops running', () => {
    const { rerender } = mount({ running: true })
    fetchMock.mockClear()
    rerender({ ...base, running: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('the last step and the end of the turn together are one request', () => {
    const { rerender } = mount({ running: true })
    vi.advanceTimersByTime(20_000)
    fetchMock.mockClear()
    rerender({ ...base, running: false, stepsDone: '0:5' })
    vi.advanceTimersByTime(20_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('steps that finish while running ask at most every 10 seconds, with one timer', async () => {
    answerAfter(1)
    const { rerender } = mount({ running: true })
    fetchMock.mockClear()
    for (let i = 1; i <= 5; i++) {
      await vi.advanceTimersByTimeAsync(1_000)
      rerender({ ...base, running: true, stepsDone: `0:${i}` })
    }
    expect(fetchMock).not.toHaveBeenCalled()
    vi.advanceTimersByTime(4_999)
    expect(fetchMock).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(30_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a host slower than the gap still gets to answer: a step never cancels the request in flight, and asks once after it', async () => {
    answerAfter(11_000)
    const { rerender } = mount({ running: true })
    for (let i = 1; i <= 19; i++) {
      await vi.advanceTimersByTimeAsync(1_000)
      rerender({ ...base, running: true, stepsDone: `0:${i}` })
    }
    expect(signals.map((s) => s.aborted)).toEqual([false])
    expect(readChanges(KEY)?.status?.rev).toBe('r')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('the end of the turn does cancel a slow request and asks at once, and drops the waiting one', async () => {
    answerAfter(15_000)
    const { rerender } = mount({ running: true })
    rerender({ ...base, running: true, stepsDone: '0:1' })
    await vi.advanceTimersByTimeAsync(12_000)
    rerender({ ...base, running: false, stepsDone: '0:1' })
    expect(signals.map((s) => s.aborted)).toEqual([true, false])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('a step after a quiet 10 seconds asks at once', async () => {
    answerAfter(1)
    const { rerender } = mount({ running: true })
    await vi.advanceTimersByTimeAsync(10_000)
    fetchMock.mockClear()
    rerender({ ...base, running: true, stepsDone: '0:1' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('steps finishing while it is hidden, or while the turn is not running, ask nothing', () => {
    const { rerender } = mount({ visible: false, running: true })
    rerender({ ...base, visible: false, running: true, stepsDone: '0:1' })
    rerender({ ...base, visible: true, running: false, stepsDone: '0:2' })
    fetchMock.mockClear()
    rerender({ ...base, visible: true, running: false, stepsDone: '0:3' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('going to the back drops the scheduled request; unmounting does too and cancels the one in flight', () => {
    const { rerender, unmount } = mount({ running: true })
    rerender({ ...base, running: true, stepsDone: '0:1' })
    fetchMock.mockClear()
    rerender({ ...base, visible: false, running: true, stepsDone: '0:1' })
    vi.advanceTimersByTime(20_000)
    expect(fetchMock).not.toHaveBeenCalled()

    const m = mount({ running: true })
    m.rerender({ ...base, running: true, stepsDone: '0:1' })
    fetchMock.mockClear()
    m.unmount()
    vi.advanceTimersByTime(20_000)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(signals[signals.length - 1].aborted).toBe(true)
    unmount()
  })
})
