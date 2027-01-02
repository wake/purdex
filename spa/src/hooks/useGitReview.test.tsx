import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { REVIEW_POLL_MS, useGitReview } from './useGitReview'
import { changesKey } from '../lib/git-review/changes-memory'
import { clearAllReviews, readReview } from '../lib/git-review/review-memory'
import type { GitReview, GitStatus } from '../lib/git-review/api'
import { useNexHostStore } from '../stores/useNexHostStore'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../lib/git-review/api', () => ({ fetchGitReview: fetchMock }))

const KEY = changesKey('p', 'h\0s')
const status = (rev: string): GitStatus => ({ root: '/r', branch: 'b', scope: 'uncommitted', rev, files: [], truncated: false })
const review = (pending: number): GitReview => ({ provider: 'github', pr: { number: 1, url: 'https://x', title: 't', state: 'open', draft: false }, checks: { passed: 0, failed: 0, pending, failing: [] } })
type P = { visible: boolean; status: GitStatus | undefined }
const S1 = status('1')
const mount = (p: Partial<P> = {}, key = KEY) => renderHook((props: P & { key?: string }) => useGitReview({ key: props.key ?? key, hostId: 'h', sessionId: 's', visible: props.visible, status: props.status }), { initialProps: { visible: true, status: S1, ...p } as P & { key?: string } })
const setCaps = (caps: string[] | undefined) => useNexHostStore.setState({ byHost: { h: { daemonCapabilities: caps } } } as never)
const signals: AbortSignal[] = []
// a hook that asks on its own answer would never settle: it fails here instead of running the worker out of memory
const guarded = (make: () => Promise<GitReview>) => fetchMock.mockImplementation((_h, _s, signal) => { if (signals.push(signal) > 50) throw new Error('runaway'); return make() })
const answers = (pending: number) => guarded(() => Promise.resolve(review(pending)))

beforeEach(() => {
  vi.useFakeTimers()
  clearAllReviews(); signals.length = 0
  setCaps(['git.review.v1'])
  fetchMock.mockReset()
  answers(0)
})
afterEach(() => vi.useRealTimers())

/** Lets the answer of a request land. */
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })

describe('useGitReview', () => {
  it('asks once when the status first has a value, never before', async () => {
    const { rerender } = mount({ status: undefined })
    await settle()
    expect(fetchMock).not.toHaveBeenCalled()
    rerender({ visible: true, status: S1 })
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('asks again for a new status object, not for a rerender with the same one', async () => {
    const { rerender } = mount()
    await settle()
    rerender({ visible: true, status: S1 })
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    rerender({ visible: true, status: status('2') })
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not ask while hidden, and asks when it comes to the front', async () => {
    const { rerender } = mount({ visible: false })
    await settle()
    expect(fetchMock).not.toHaveBeenCalled()
    rerender({ visible: true, status: S1 })
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([{ branch: 'c' }, { root: '/other' }])('a status of another place (%j) drops the old pull request before the new answer', async (moved) => {
    fetchMock.mockImplementationOnce(() => Promise.resolve(review(0))).mockImplementation(() => new Promise(() => {}))
    const { rerender } = mount()
    await settle()
    expect(readReview(KEY)?.review?.pr?.number).toBe(1)
    rerender({ visible: true, status: status('2') })
    await settle()
    expect(readReview(KEY)?.review?.pr?.number).toBe(1) // the same branch of the same repo: kept while asking
    rerender({ visible: true, status: { ...status('3'), ...moved } })
    await settle()
    expect(readReview(KEY)?.review).toBeUndefined()
  })

  it('asks when the host turns out to serve it (its info came after the panel opened)', async () => {
    setCaps(undefined)
    mount()
    await settle()
    expect(fetchMock).not.toHaveBeenCalled()
    act(() => setCaps(['git.review.v1']))
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not ask when the host lacks git.review.v1', async () => {
    setCaps(['git.file.v1'])
    mount()
    await settle()
    vi.advanceTimersByTime(REVIEW_POLL_MS * 2)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('asks again after REVIEW_POLL_MS while checks are pending, and keeps going', async () => {
    answers(2)
    mount()
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_POLL_MS - 1) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_POLL_MS) })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('a poll that fails is tried again a minute later: the kept answer still has checks running', async () => {
    answers(1)
    mount()
    await settle()
    guarded(() => Promise.reject(new Error('x')))
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_POLL_MS) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_POLL_MS - 1) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_POLL_MS) })
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(readReview(KEY)).toMatchObject({ review: review(1), error: 'offline' })
  })

  it('does not ask again while a poll is still on its way', async () => {
    answers(1)
    mount()
    await settle()
    guarded(() => new Promise(() => {}))
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_POLL_MS) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_POLL_MS * 3) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(signals[1].aborted).toBe(false)
  })

  it('sets no timer when nothing is pending, and none after an error', async () => {
    mount()
    await settle()
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_POLL_MS * 3) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    clearAllReviews(); fetchMock.mockReset().mockRejectedValue(new Error('x'))
    mount({}, changesKey('p2', 'h\0s'))
    await settle()
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_POLL_MS * 3) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('the timer does not fire after it goes to the back, nor after unmount', async () => {
    answers(1)
    const a = mount()
    await settle()
    a.rerender({ visible: false, status: S1 })
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_POLL_MS * 2) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    clearAllReviews(); a.unmount(); fetchMock.mockClear()
    const b = mount({}, changesKey('p3', 'h\0s'))
    await settle()
    b.unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_POLL_MS * 2) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('cancels the request in flight when it goes to the back or unmounts', async () => {
    fetchMock.mockImplementation((_h, _s, signal) => { signals.push(signal); return new Promise(() => {}) })
    const { rerender, unmount } = mount()
    await settle()
    rerender({ visible: false, status: S1 })
    expect(signals[0].aborted).toBe(true)
    rerender({ visible: true, status: S1 })
    await settle()
    unmount()
    expect(signals[1].aborted).toBe(true)
  })
})

const moved = (rev: string): GitStatus => ({ ...status(rev), branch: 'c' })
const gitea = (pending = 0): GitReview => ({ ...review(pending), provider: 'gitea' })
const fails = () => guarded(() => Promise.reject(new Error('x')))
const serves = (r: () => GitReview) => guarded(() => Promise.resolve(r()))
const calls = () => fetchMock.mock.calls.length

describe.each([
  { name: 'github', serve: () => serves(() => review(1)), polls: true, auto: true },
  { name: 'gitea', serve: () => serves(() => gitea(1)), polls: false, auto: false },
  { name: 'not yet known', serve: fails, polls: false, auto: true },
])('when it asks: $name', ({ serve, polls, auto }) => {
  /** Mounted, first answer in; `next` counts the requests made since. */
  const start = async () => {
    serve()
    const h = mount()
    await settle()
    const before = calls()
    const go = async (p: P) => { h.rerender(p); await settle() }
    return { ...h, go, next: () => calls() - before }
  }

  it('a new status of the same place', async () => {
    const h = await start()
    await h.go({ visible: true, status: status('2') })
    expect(h.next()).toBe(auto ? 1 : 0)
  })

  it('the same place again after the list was dropped (the range was switched)', async () => {
    const h = await start()
    await h.go({ visible: true, status: undefined })
    await h.go({ visible: true, status: status('2') })
    expect(h.next()).toBe(auto ? 1 : 0)
  })

  it('another branch', async () => {
    const h = await start()
    await h.go({ visible: true, status: moved('2') })
    expect(h.next()).toBe(1)
  })

  it('coming back to the front', async () => {
    const h = await start()
    await h.go({ visible: false, status: S1 })
    await h.go({ visible: true, status: S1 })
    expect(h.next()).toBe(1)
  })

  it('the refresh button: once, when the new status is in, however often it was pressed', async () => {
    const h = await start()
    h.result.current()
    h.result.current()
    await h.go({ visible: true, status: S1 })
    expect(h.next()).toBe(0)
    await h.go({ visible: true, status: status('2') })
    expect(h.next()).toBe(1)
    await h.go({ visible: true, status: status('3') })
    expect(h.next()).toBe(auto ? 2 : 1)
  })

  it('running checks', async () => {
    const h = await start()
    await act(async () => { await vi.advanceTimersByTimeAsync(REVIEW_POLL_MS) })
    expect(h.next()).toBe(polls ? 1 : 0)
    if (!polls) expect(vi.getTimerCount()).toBe(0)
  })
})

describe('a Gitea host', () => {
  it('stays off after a request that failed', async () => {
    serves(() => gitea())
    const { result, rerender } = mount()
    await settle()
    fails()
    result.current()
    rerender({ visible: true, status: status('2') })
    await settle()
    expect(calls()).toBe(2)
    rerender({ visible: true, status: status('3') })
    await settle()
    expect(calls()).toBe(2)
  })

  it('is remembered when another branch’s request fails and drops the old answer', async () => {
    serves(() => gitea())
    const { rerender } = mount()
    await settle()
    fails()
    rerender({ visible: true, status: moved('2') })
    await settle()
    expect(readReview(KEY)?.review).toBeUndefined()
    rerender({ visible: true, status: moved('3') })
    await settle()
    expect(calls()).toBe(2)
  })

  it('is remembered for the repository, past an unmount and in another pane', async () => {
    serves(() => gitea())
    const first = mount()
    await settle()
    fails()
    first.rerender({ visible: true, status: moved('2') }) // drops the answer
    await settle()
    first.unmount()
    const again = mount({ status: moved('2') }, changesKey('p2', 'h\0s'))
    await settle()
    expect(calls()).toBe(3)
    again.rerender({ visible: true, status: moved('3') })
    await settle()
    expect(calls()).toBe(3)
  })

  it('is asked again by the next status when the answer was for another branch, and then no more', async () => {
    serves(() => ({ ...gitea(), branch: 'c' })) // HEAD was on c for a moment; every status says b
    const { rerender } = mount()
    await settle()
    rerender({ visible: true, status: S1 })
    await settle()
    expect(calls()).toBe(1)
    fails() // a failure does not settle it
    rerender({ visible: true, status: status('2') })
    await settle()
    expect(calls()).toBe(2)
    serves(() => ({ ...gitea(), branch: 'b' }))
    rerender({ visible: true, status: status('3') })
    await settle()
    expect(calls()).toBe(3)
    rerender({ visible: true, status: status('4') })
    await settle()
    expect(calls()).toBe(3)
  })

  it('is asked once more when a newer status was already in as the answer for another branch came', async () => {
    serves(() => gitea())
    const { result, rerender } = mount()
    await settle()
    let answer!: (r: GitReview) => void
    guarded(() => new Promise((ok) => { answer = ok }))
    result.current()
    rerender({ visible: true, status: status('2') })
    await settle()
    rerender({ visible: true, status: status('3') }) // the same place: waits for the answer
    await settle()
    expect(calls()).toBe(2)
    serves(() => ({ ...gitea(), branch: 'c' }))
    answer({ ...gitea(), branch: 'c' })
    await settle()
    expect(calls()).toBe(3) // and not again for the same status, though that answer was for another branch too
    expect(vi.getTimerCount()).toBe(0)
  })

  it('says nothing about another repository', async () => {
    serves(() => gitea())
    const { rerender } = mount()
    await settle()
    fails()
    const other = (rev: string): GitStatus => ({ ...status(rev), root: '/other' })
    rerender({ visible: true, status: other('2') })
    await settle()
    rerender({ visible: true, status: other('3') })
    await settle()
    expect(calls()).toBe(3)
  })

  it('coming back to the front uses up a press from before', async () => {
    serves(() => gitea())
    const { result, rerender } = mount()
    await settle()
    result.current()
    rerender({ visible: false, status: S1 })
    rerender({ visible: true, status: S1 })
    await settle()
    expect(calls()).toBe(2)
    rerender({ visible: true, status: status('2') })
    await settle()
    expect(calls()).toBe(2)
  })

  it('a press waits for a list that arrives: a failed one leaves the status as it was', async () => {
    serves(() => gitea())
    const { result, rerender } = mount()
    await settle()
    result.current()
    rerender({ visible: true, status: S1 })
    await settle()
    expect(calls()).toBe(1)
    rerender({ visible: true, status: status('2') })
    await settle()
    expect(calls()).toBe(2)
  })

  it('is asked once when the tab comes back after an unmount', async () => {
    serves(() => gitea())
    const first = mount()
    await settle()
    first.unmount()
    mount()
    await settle()
    expect(calls()).toBe(2)
  })
})
