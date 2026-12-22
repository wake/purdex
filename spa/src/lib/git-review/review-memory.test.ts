import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ConversationApiError } from '../conversations/api'
import type { GitReview } from './api'
import { cancelReview, clearAllReviews, forgetReviewOfPane, readReview, refreshReview, reviewBusy } from './review-memory'
import { changesKey } from './changes-memory'
import { conversationBinding } from '../conversations/panel-memory'
import { releasePane, retireStaleSessions } from '../conversations/pane-release'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('./api', () => ({ fetchGitReview: fetchMock }))

const K = changesKey('p1', conversationBinding('h', 's'))
const rv = (n: number): GitReview => ({ provider: 'github', pr: { number: n, url: 'https://x', title: 't', state: 'open', draft: false } })
/** A request that answers when the test says so. */
function pending() {
  const calls: Array<{ signal?: AbortSignal; ok: (r: GitReview) => void; fail: (e: unknown) => void }> = []
  fetchMock.mockImplementation((_h: string, _s: string, signal?: AbortSignal) => new Promise((ok, fail) => { calls.push({ signal, ok, fail } as never) }))
  return calls
}
const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => { clearAllReviews(); fetchMock.mockReset() })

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
