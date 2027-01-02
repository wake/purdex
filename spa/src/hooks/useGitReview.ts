// spa/src/hooks/useGitReview.ts — when the changes panel asks for the branch's pull request. Only while the pane is in front, once for
// each new status of the file list (the list's own refresh drives this), and again after a minute while checks are still running.
// One effect looks at all the inputs and decides once, as `useChangesRefresh` does.
// A Gitea server is asked less: not for a new status of the same place and not on a timer, only after the returned
// function was called (the refresh button) or the answer was for another branch, for the next new status.
import { useCallback, useEffect, useRef } from 'react'
import { cancelReview, knownProvider, refreshReview, reviewPlace, useReview } from '../lib/git-review/review-memory'
import type { GitStatus } from '../lib/git-review/api'
import { selectGitReviewV1, useNexHostStore } from '../stores/useNexHostStore'

export const REVIEW_POLL_MS = 60_000

interface Args {
  key: string
  hostId: string
  sessionId: string
  /** The pane is in front. */
  visible: boolean
  /** The file list's latest status; compared by identity only. */
  status: GitStatus | undefined
}

export function useGitReview({ key, hostId, sessionId, visible, status }: Args): () => void {
  const supported = useNexHostStore(selectGitReviewV1(hostId))
  const state = useReview(key)
  const pending = (state?.review?.checks?.pending ?? 0) > 0
  const prev = useRef<{ key: string; supported: boolean; visible: boolean; status: GitStatus | undefined; place?: string } | null>(null)
  // a ref, not state: a press on its own must not run the effect (it would restart the timer)
  const pressed = useRef(false)
  const asked = useRef<GitStatus | undefined>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clear = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null } }

  useEffect(() => {
    const p = prev.current?.key === key ? prev.current : null
    const front = !p || !p.supported || !p.visible
    // no status while in front is the range being switched: the place stays. Coming to the front without one forgets it.
    const place = status ? reviewPlace(status) : front ? undefined : p.place
    prev.current = { key, supported, visible, status, place }
    clear()
    if (!supported || !visible) { cancelReview(key); return }
    if (!status) return
    const ask = () => { asked.current = status; refreshReview(key, hostId, sessionId, reviewPlace(status)) }
    const gitea = knownProvider(hostId, status.root) === 'gitea'
    const fresh = p?.status !== status
    const wanted = !gitea || pressed.current || p?.place !== place
    if (fresh || front) pressed.current = false
    // an answer for another branch is asked about again once per status, also for one that came in before that answer did
    const again = state?.again && !state.loading && asked.current !== status
    if (front || (fresh && wanted) || again) { ask(); return }
    // `state` is a dependency: every answer and every failure re-arms the timer (a failed poll keeps the old answer, so it is tried
    // again a minute later); none is armed while a request is on its way
    if (!gitea && pending && !state?.loading) timer.current = setTimeout(ask, REVIEW_POLL_MS)
  }, [key, hostId, sessionId, supported, visible, status, state, pending])

  useEffect(() => () => { clear(); cancelReview(key); prev.current = null; pressed.current = false }, [key])

  return useCallback(() => { pressed.current = true }, [])
}
