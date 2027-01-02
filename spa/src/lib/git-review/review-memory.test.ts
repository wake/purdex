import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ConversationApiError } from '../conversations/api'
import type { GitReview, GitReviewFeedback } from './api'
import { cancelReview, clearAllReviews, closeFeedback, feedbackTaken, forgetReviewOfPane, openFeedback, readReview, refreshReview, reviewBusy } from './review-memory'
import { changesKey } from './changes-memory'
import { conversationBinding } from '../conversations/panel-memory'
import { releasePane, retireStaleSessions } from '../conversations/pane-release'

const fetchMock = vi.hoisted(() => vi.fn())
const feedbackMock = vi.hoisted(() => vi.fn())
vi.mock('./api', () => ({ fetchGitReview: fetchMock, fetchGitReviewFeedback: feedbackMock }))

const K = changesKey('p1', conversationBinding('h', 's'))
const rv = (n: number): GitReview => ({ provider: 'github', pr: { number: n, url: 'https://x', title: 't', state: 'open', draft: false } })
/** A request that answers when the test says so. */
function pending() {
  const calls: Array<{ signal?: AbortSignal; ok: (r: GitReview) => void; fail: (e: unknown) => void }> = []
  fetchMock.mockImplementation((_h: string, _s: string, signal?: AbortSignal) => new Promise((ok, fail) => { calls.push({ signal, ok, fail } as never) }))
  return calls
}
const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => { clearAllReviews(); fetchMock.mockReset(); feedbackMock.mockReset() })

describe('refreshReview', () => {
  it('marks loading, then keeps the answer and clears the error', async () => {
    const calls = pending()
    refreshReview(K, 'h', 's', 'b')
    expect(readReview(K)).toMatchObject({ loading: true })
    expect(reviewBusy(K)).toBe(true)
    calls[0].ok(rv(1))
    await flush()
    expect(readReview(K)).toEqual({ at: 'b', review: rv(1), error: undefined, loading: false })
    expect(reviewBusy(K)).toBe(false)
  })

  it('a newer request cancels the older one and the older answer is dropped', async () => {
    const calls = pending()
    refreshReview(K, 'h', 's', 'b')
    refreshReview(K, 'h', 's', 'b')
    expect(calls[0].signal?.aborted).toBe(true)
    calls[0].ok(rv(1))
    await flush()
    expect(readReview(K)?.review).toBeUndefined()
    calls[1].ok(rv(2))
    await flush()
    expect(readReview(K)?.review?.pr?.number).toBe(2)
  })

  it('an answer is for one place (repo and branch): asking for another drops it and its error at once', async () => {
    const calls = pending()
    refreshReview(K, 'h', 's', 'b')
    calls[0].ok(rv(1))
    await flush()
    refreshReview(K, 'h', 's', 'b')
    expect(readReview(K)?.review?.pr?.number).toBe(1) // the same place: the old one stays while asking
    calls[1].fail(new ConversationApiError(503, 'busy'))
    await flush()
    refreshReview(K, 'h', 's', 'other')
    expect(readReview(K)).toEqual({ at: 'other', loading: true })
    calls[2].fail(new ConversationApiError(503, 'rate_limited'))
    await flush()
    expect(readReview(K)).toEqual({ at: 'other', error: 'rate_limited', loading: false })
  })

  it('an answer for another branch is dropped: the old answer, its preview and what was sent stay, until one for this branch comes', async () => {
    const calls = pending()
    const A = '/r\0a'
    const data = { provider: 'github' } as GitReviewFeedback
    refreshReview(K, 'h', 's', A)
    calls[0].ok({ ...rv(1), branch: 'a' })
    await flush()
    feedbackMock.mockResolvedValue(data)
    openFeedback(K, 'h', 's')
    await flush()
    feedbackTaken(K, data, 1, 2)
    refreshReview(K, 'h', 's', A)
    calls[1].ok({ ...rv(2), branch: 'b' })
    await flush()
    const kept = { at: A, review: { ...rv(1), branch: 'a' }, loading: false, feedback: { loading: false, data, taken: 1 } }
    expect(readReview(K)).toEqual({ ...kept, again: true })
    refreshReview(K, 'h', 's', A)
    calls[2].fail(new Error('x'))
    await flush()
    expect(readReview(K)).toEqual({ ...kept, again: true, error: 'offline' })
    refreshReview(K, 'h', 's', A)
    calls[3].ok({ ...rv(3), branch: 'a' })
    await flush()
    expect(readReview(K)).toEqual({ ...kept, review: { ...rv(3), branch: 'a' } })
  })

  it.each([undefined, ''])('an answer that names no branch (%j) is for the place asked about', async (branch) => {
    const calls = pending()
    refreshReview(K, 'h', 's', '/r\0a')
    calls[0].ok({ ...rv(1), branch })
    await flush()
    expect(readReview(K)?.at).toBe('/r\0a')
  })

  it('a failure records the code and keeps the old review; a network failure is offline; a late failure of a replaced request is dropped', async () => {
    const calls = pending()
    refreshReview(K, 'h', 's', 'b')
    calls[0].ok(rv(1))
    await flush()
    refreshReview(K, 'h', 's', 'b')
    calls[1].fail(new ConversationApiError(429, 'rate_limited'))
    await flush()
    expect(readReview(K)).toMatchObject({ review: rv(1), error: 'rate_limited', loading: false })
    refreshReview(K, 'h', 's', 'b')
    refreshReview(K, 'h', 's', 'b')
    calls[2].fail(new ConversationApiError(500, 'provider_failed'))
    calls[3].fail(new TypeError('x'))
    await flush()
    expect(readReview(K)).toMatchObject({ review: rv(1), error: 'offline' })
    refreshReview(K, 'h', 's', 'b')
    calls[4].ok(rv(2))
    await flush()
    expect(readReview(K)!.error).toBeUndefined() // the next answer takes the error away
  })
})

describe('cancelReview', () => {
  it('aborts the request, is not an error, and leaves the data', async () => {
    const calls = pending()
    refreshReview(K, 'h', 's', 'b')
    calls[0].ok(rv(1))
    await flush()
    refreshReview(K, 'h', 's', 'b')
    cancelReview(K)
    expect(calls[1].signal?.aborted).toBe(true)
    expect(reviewBusy(K)).toBe(false)
    calls[1].fail(new DOMException('x', 'AbortError'))
    await flush()
    expect(readReview(K)).toEqual({ at: 'b', review: rv(1), error: undefined, loading: false })
  })
})

describe('release', () => {
  it('releasePane forgets the pane, and an answer that comes after does not plant it back', async () => {
    const calls = pending()
    refreshReview(K, 'h', 's', 'b')
    releasePane('p1')
    expect(readReview(K)).toBeUndefined()
    expect(reviewBusy(K)).toBe(false)
    expect(calls[0].signal?.aborted).toBe(true)
    calls[0].ok(rv(1))
    await flush()
    expect(readReview(K)).toBeUndefined()
  })

  it("retireStaleSessions drops the pane's other conversations only", () => {
    pending()
    const other = changesKey('p1', conversationBinding('h', 'old'))
    const elsewhere = changesKey('p2', conversationBinding('h', 'old'))
    for (const k of [K, other, elsewhere]) refreshReview(k, 'h', 's', 'b')
    retireStaleSessions('p1', 'h', 's')
    expect([readReview(K), readReview(other), readReview(elsewhere)].map(Boolean)).toEqual([true, false, true])
  })

  it('forgetReviewOfPane keeps the named key', () => {
    pending()
    const other = changesKey('p1', conversationBinding('h', 'old'))
    refreshReview(K, 'h', 's', 'b'); refreshReview(other, 'h', 'old', 'b')
    forgetReviewOfPane('p1', K)
    expect([readReview(K), readReview(other)].map(Boolean)).toEqual([true, false])
  })
})

const fb = (n: number): GitReviewFeedback => ({ provider: 'github', pr: { number: n, url: 'https://x' }, checks: [], checks_omitted: 0, threads: [], threads_omitted: 0 })
function pendingFeedback() {
  const calls: Array<{ signal?: AbortSignal; ok: (r: GitReviewFeedback) => void; fail: (e: unknown) => void }> = []
  feedbackMock.mockImplementation((_h: string, _s: string, signal?: AbortSignal) => new Promise((ok, fail) => { calls.push({ signal, ok, fail } as never) }))
  return calls
}
/** A review in the memory for place 'b': the preview opens on a PR that is known. */
async function withReview() {
  fetchMock.mockResolvedValue(rv(1))
  refreshReview(K, 'h', 's', 'b')
  await flush()
}

describe('the feedback preview', () => {
  it('marks loading, then keeps the answer; an open without a review in memory asks nothing', async () => {
    const calls = pendingFeedback()
    openFeedback(K, 'h', 's')
    expect(calls).toHaveLength(0)
    await withReview()
    openFeedback(K, 'h', 's')
    expect(readReview(K)?.feedback).toEqual({ loading: true })
    calls[0].ok(fb(1))
    await flush()
    expect(readReview(K)?.feedback).toEqual({ loading: false, data: fb(1) })
  })

  it('records the error code, and a network failure is offline', async () => {
    const calls = pendingFeedback()
    await withReview()
    openFeedback(K, 'h', 's')
    calls[0].fail(new ConversationApiError(429, 'rate_limited'))
    await flush()
    expect(readReview(K)?.feedback).toEqual({ loading: false, error: 'rate_limited' })
    openFeedback(K, 'h', 's')
    calls[1].fail(new TypeError('x'))
    await flush()
    expect(readReview(K)?.feedback).toEqual({ loading: false, error: 'offline' })
  })

  it('a second open cancels the first, and the first answer is dropped', async () => {
    const calls = pendingFeedback()
    await withReview()
    openFeedback(K, 'h', 's')
    openFeedback(K, 'h', 's')
    expect(calls[0].signal?.aborted).toBe(true)
    calls[0].ok(fb(1))
    await flush()
    expect(readReview(K)?.feedback).toEqual({ loading: true })
    calls[1].ok(fb(2))
    await flush()
    expect(readReview(K)?.feedback?.data?.pr?.number).toBe(2)
  })

  it('close aborts the request and takes the whole sub-state away, answer and all', async () => {
    const calls = pendingFeedback()
    await withReview()
    openFeedback(K, 'h', 's')
    closeFeedback(K)
    expect(calls[0].signal?.aborted).toBe(true)
    expect(readReview(K)).toEqual({ at: 'b', review: rv(1), error: undefined, loading: false })
    expect('feedback' in readReview(K)!).toBe(false)
    calls[0].ok(fb(1))
    await flush()
    expect('feedback' in readReview(K)!).toBe(false)
    openFeedback(K, 'h', 's')
    calls[1].ok(fb(1))
    await flush()
    closeFeedback(K)
    expect('feedback' in readReview(K)!).toBe(false)
  })

  it('a send that took fewer than all keeps it open with the count, a refresh of the same place included; all of them closes it', async () => {
    const calls = pendingFeedback()
    await withReview()
    openFeedback(K, 'h', 's')
    const data = fb(1)
    calls[0].ok(data)
    await flush()
    feedbackTaken(K, data, 1, 3)
    expect(readReview(K)?.feedback).toEqual({ loading: false, data, taken: 1 })
    refreshReview(K, 'h', 's', 'b')
    await flush()
    expect(readReview(K)?.feedback?.taken).toBe(1)
    feedbackTaken(K, data, 3, 3)
    expect('feedback' in readReview(K)!).toBe(false)
  })

  it('the count of a send is dropped when its preview was closed or asked again meanwhile', async () => {
    const calls = pendingFeedback()
    await withReview()
    openFeedback(K, 'h', 's')
    const old = fb(1)
    calls[0].ok(old)
    await flush()
    closeFeedback(K)
    feedbackTaken(K, old, 1, 3)
    expect('feedback' in readReview(K)!).toBe(false)
    openFeedback(K, 'h', 's')
    const fresh = fb(1)
    calls[1].ok(fresh)
    await flush()
    feedbackTaken(K, old, 3, 3) // would close it
    expect(readReview(K)?.feedback).toEqual({ loading: false, data: fresh })
  })

  it('a refresh of the same place leaves it alone, the answer of the refresh included', async () => {
    const calls = pendingFeedback()
    await withReview()
    openFeedback(K, 'h', 's')
    calls[0].ok(fb(1))
    await flush()
    refreshReview(K, 'h', 's', 'b')
    expect(readReview(K)?.feedback).toEqual({ loading: false, data: fb(1) })
    await flush()
    expect(readReview(K)?.feedback).toEqual({ loading: false, data: fb(1) })
    openFeedback(K, 'h', 's')
    refreshReview(K, 'h', 's', 'b')
    expect(calls[1].signal?.aborted).toBe(false)
  })

  it('another place drops the preview and its request', async () => {
    const calls = pendingFeedback()
    await withReview()
    openFeedback(K, 'h', 's')
    fetchMock.mockReturnValue(new Promise(() => {}))
    refreshReview(K, 'h', 's', 'other')
    expect(calls[0].signal?.aborted).toBe(true)
    calls[0].ok(fb(1))
    await flush()
    expect(readReview(K)).toEqual({ at: 'other', loading: true })
  })

  it('release forgets it and an answer after does not plant it back', async () => {
    const calls = pendingFeedback()
    await withReview()
    openFeedback(K, 'h', 's')
    releasePane('p1')
    expect(calls[0].signal?.aborted).toBe(true)
    calls[0].ok(fb(1))
    await flush()
    expect(readReview(K)).toBeUndefined()
  })

  it('clearAllReviews and forgetReviewOfPane cancel it too', async () => {
    const calls = pendingFeedback()
    await withReview()
    openFeedback(K, 'h', 's')
    clearAllReviews()
    expect(calls[0].signal?.aborted).toBe(true)
    await withReview()
    openFeedback(K, 'h', 's')
    forgetReviewOfPane('p1')
    expect(calls[1].signal?.aborted).toBe(true)
    expect(readReview(K)).toBeUndefined()
  })
})
