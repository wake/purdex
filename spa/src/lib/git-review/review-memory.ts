// spa/src/lib/git-review/review-memory.ts — what the changes panel remembers of the branch's pull request, per pane AND conversation
// (same key as changes-memory). A tab-hosted view unmounts when its tab is switched away, so this lives outside the component and a
// return draws the old answer before the next one comes. Memory only: a PR's title and link are not written anywhere.
import { useSyncExternalStore } from 'react'
import { ConversationApiError } from '../conversations/api'
import { fetchGitReview, fetchGitReviewFeedback, type GitReview, type GitReviewFeedback } from './api'

/** The preview of what would go back to the agent. Its presence is "the preview is open"; it is dropped with the place and never written anywhere. */
export interface FeedbackState {
  loading: boolean
  data?: GitReviewFeedback
  /** The request's error code ('offline' for a network failure). */
  error?: string
  /** How many of the messages built from `data` a send has taken (a "may have" included); the preview stays open for the rest. */
  taken?: number
}

export interface ReviewState {
  /** The place (repo root and branch) the request was made for: an answer for another one is not this one's. */
  at: string
  review?: GitReview
  /** The last request's error code ('offline' for a network failure); the old `review` stays. */
  error?: string
  loading: boolean
  /** The last answer named another branch (HEAD moved in between) and was dropped: ask again, until one for this place comes. */
  again?: boolean
  /** Not touched by a refresh of the same place: it is content the user has yet to confirm. */
  feedback?: FeedbackState
}

const states = new Map<string, ReviewState>()
const listeners = new Map<string, Set<() => void>>()
/** The one request that may still write for a key: an answer from any other one is dropped. */
const inflight = new Map<string, AbortController>()
/** The same for the feedback request. */
const feedbackInflight = new Map<string, AbortController>()

/** The provider last seen for a host's repo root, whatever branch, pane or later failure: it decides how often to ask. */
const providers = new Map<string, string>()

function put(key: string, s: ReviewState): void {
  states.set(key, s)
  listeners.get(key)?.forEach((fn) => fn())
}

/** The place of a status: what `ReviewState.at` holds. */
export const reviewPlace = (s: { root: string; branch: string }): string => `${s.root}\0${s.branch}`

export const knownProvider = (hostId: string, root: string): string | undefined => providers.get(`${hostId}\0${root}`)
export const readReview = (key: string): ReviewState | undefined => states.get(key)
export const reviewBusy = (key: string): boolean => inflight.has(key)

const errCode = (e: unknown): string => (e instanceof ConversationApiError ? e.code || 'unknown' : 'offline')

export function refreshReview(key: string, hostId: string, sessionId: string, at: string): void {
  inflight.get(key)?.abort()
  const ac = new AbortController()
  inflight.set(key, ac)
  const cur = states.get(key)
  if (cur?.at !== at) abortFeedback(key)
  put(key, cur?.at === at ? { ...cur, loading: true } : { at, loading: true })
  fetchGitReview(hostId, sessionId, ac.signal).then(
    (review) => {
      if (inflight.get(key) !== ac) return
      inflight.delete(key)
      const root = at.split('\0')[0]
      providers.set(`${hostId}\0${root}`, review.provider)
      const cur = states.get(key)
      const kept = cur?.at === at ? cur : undefined
      if (review.branch && reviewPlace({ root, branch: review.branch }) !== at) {
        put(key, { ...kept, at, loading: false, again: true })
        return
      }
      put(key, { ...kept, at, review, error: undefined, loading: false, again: undefined })
    },
    (e: unknown) => {
      if (inflight.get(key) !== ac) return
      inflight.delete(key)
      put(key, { ...states.get(key)!, error: errCode(e), loading: false })
    },
  )
}

/** Stops the request in flight (a pane going to the back): not an error, the old data stays. */
export function cancelReview(key: string): void {
  inflight.get(key)?.abort()
  inflight.delete(key)
  const s = states.get(key)
  if (s?.loading) put(key, { ...s, loading: false })
}

function abortFeedback(key: string): void {
  feedbackInflight.get(key)?.abort()
  feedbackInflight.delete(key)
}

/** Asks what would go back to the agent for the place the review in memory is for; an answer for any other place is dropped. */
export function openFeedback(key: string, hostId: string, sessionId: string): void {
  const at = states.get(key)?.at
  if (at === undefined) return
  abortFeedback(key)
  const ac = new AbortController()
  feedbackInflight.set(key, ac)
  const write = (feedback: FeedbackState): void => {
    if (feedbackInflight.get(key) !== ac) return
    const cur = states.get(key)
    if (cur?.at !== at) return
    feedbackInflight.delete(key)
    put(key, { ...cur, feedback })
  }
  put(key, { ...states.get(key)!, feedback: { loading: true } })
  fetchGitReviewFeedback(hostId, sessionId, ac.signal).then(
    (data) => write({ loading: false, data }),
    (e: unknown) => write({ loading: false, error: errCode(e) }),
  )
}

/** Closes the preview: stops the request and drops everything it holds. */
/** A send took `taken` of the `total` messages of `data`: all of them closes the preview, fewer keeps it open for the rest. */
export function feedbackTaken(key: string, data: GitReviewFeedback, taken: number, total: number): void {
  const cur = states.get(key)
  if (cur?.feedback?.data !== data) return // closed, or asked again, while the send ran
  if (taken >= total) closeFeedback(key)
  else put(key, { ...cur, feedback: { ...cur.feedback, taken } })
}

export function closeFeedback(key: string): void {
  abortFeedback(key)
  const cur = states.get(key)
  if (!cur || !('feedback' in cur)) return
  const { feedback: _, ...rest } = cur
  put(key, rest)
}

function forgetWhere(match: (key: string) => boolean): void {
  for (const key of [...states.keys(), ...inflight.keys(), ...feedbackInflight.keys()]) {
    if (!match(key)) continue
    inflight.get(key)?.abort()
    inflight.delete(key)
    abortFeedback(key)
    if (states.delete(key)) listeners.get(key)?.forEach((fn) => fn())
  }
}

/** Every conversation of the pane except `keep` (the one it shows now). */
export const forgetReviewOfPane = (paneId: string, keep?: string): void => forgetWhere((k) => k.startsWith(`${paneId}\0`) && k !== keep)

export const clearAllReviews = (): void => { providers.clear(); forgetWhere(() => true) }

function subscribe(key: string, fn: () => void): () => void {
  let set = listeners.get(key)
  if (!set) { set = new Set(); listeners.set(key, set) }
  set.add(fn)
  return () => {
    set.delete(fn)
    if (set.size === 0) listeners.delete(key)
  }
}

export function useReview(key: string): ReviewState | undefined {
  return useSyncExternalStore((fn) => subscribe(key, fn), () => states.get(key))
}
