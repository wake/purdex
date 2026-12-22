// spa/src/lib/git-review/review-memory.ts — what the changes panel remembers of the branch's pull request, per pane AND conversation
// (same key as changes-memory). A tab-hosted view unmounts when its tab is switched away, so this lives outside the component and a
// return draws the old answer before the next one comes. Memory only: a PR's title and link are not written anywhere.
import { useSyncExternalStore } from 'react'
import { ConversationApiError } from '../conversations/api'
import { fetchGitReview, type GitReview } from './api'

export interface ReviewState {
  /** The place (repo root and branch) the request was made for: an answer for another one is not this one's. */
  at: string
  review?: GitReview
  /** The last request's error code ('offline' for a network failure); the old `review` stays. */
  error?: string
  loading: boolean
}

const states = new Map<string, ReviewState>()
const listeners = new Map<string, Set<() => void>>()
/** The one request that may still write for a key: an answer from any other one is dropped. */
const inflight = new Map<string, AbortController>()

function put(key: string, s: ReviewState): void {
  states.set(key, s)
  listeners.get(key)?.forEach((fn) => fn())
}

/** The place of a status: what `ReviewState.at` holds. */
export const reviewPlace = (s: { root: string; branch: string }): string => `${s.root}\0${s.branch}`

export const readReview = (key: string): ReviewState | undefined => states.get(key)
export const reviewBusy = (key: string): boolean => inflight.has(key)

const errCode = (e: unknown): string => (e instanceof ConversationApiError ? e.code || 'unknown' : 'offline')

export function refreshReview(key: string, hostId: string, sessionId: string, at: string): void {
  inflight.get(key)?.abort()
  const ac = new AbortController()
  inflight.set(key, ac)
  const cur = states.get(key)
  put(key, cur?.at === at ? { ...cur, loading: true } : { at, loading: true })
  fetchGitReview(hostId, sessionId, ac.signal).then(
    (review) => {
      if (inflight.get(key) !== ac) return
      inflight.delete(key)
      put(key, { at, review, error: undefined, loading: false })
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

function forgetWhere(match: (key: string) => boolean): void {
  for (const key of [...states.keys(), ...inflight.keys()]) {
    if (!match(key)) continue
    inflight.get(key)?.abort()
    inflight.delete(key)
    if (states.delete(key)) listeners.get(key)?.forEach((fn) => fn())
  }
}

/** Every conversation of the pane except `keep` (the one it shows now). */
export const forgetReviewOfPane = (paneId: string, keep?: string): void => forgetWhere((k) => k.startsWith(`${paneId}\0`) && k !== keep)

export const clearAllReviews = (): void => forgetWhere(() => true)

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
