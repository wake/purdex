// spa/src/hooks/useGitReview.ts — when the changes panel asks for the branch's pull request. Only while the pane is in front, once for
// each new status of the file list (the list's own refresh drives this), and again after a minute while checks are still running.
// One effect looks at all the inputs and decides once, as `useChangesRefresh` does.
import { useEffect, useRef } from 'react'
import { cancelReview, refreshReview, reviewPlace, useReview } from '../lib/git-review/review-memory'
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

export function useGitReview({ key, hostId, sessionId, visible, status }: Args): void {
  const supported = useNexHostStore(selectGitReviewV1(hostId))
  const state = useReview(key)
  const pending = (state?.review?.checks?.pending ?? 0) > 0
  const prev = useRef<{ key: string; supported: boolean; visible: boolean; status: GitStatus | undefined } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clear = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null } }

  useEffect(() => {
    const p = prev.current?.key === key ? prev.current : null
    prev.current = { key, supported, visible, status }
    clear()
    if (!supported || !visible) { cancelReview(key); return }
    if (!status) return
    const ask = () => refreshReview(key, hostId, sessionId, reviewPlace(status))
    if (!p || !p.supported || !p.visible || p.status !== status) { ask(); return }
    // `state` is a dependency: every answer and every failure re-arms the timer (a failed poll keeps the old answer, so it is tried
    // again a minute later); none is armed while a request is on its way
    if (pending && !state?.loading) timer.current = setTimeout(ask, REVIEW_POLL_MS)
  }, [key, hostId, sessionId, supported, visible, status, state, pending])

  useEffect(() => () => { clear(); cancelReview(key); prev.current = null }, [key])
}
