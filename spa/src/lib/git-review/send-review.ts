// spa/src/lib/git-review/send-review.ts — sends the saved comments back to the agent (spec §5.3). Module state, not a component's: a tab
// switched away from must not stop a send half way. Also sends the PR's feedback (plan phase 6). Straight to the conversation's adapter port, not through the input's queue (its undo
// window and its drops cannot be mapped back onto comments).
import { useSyncExternalStore } from 'react'
import { useReviewCommentsStore, type ReviewComment } from '../../stores/useReviewCommentsStore'
import { adapterOf } from '../conversations/deck-adapter'
import { draftKey } from '../conversations/draft-memory'
import { mayHaveRun, newClientMsgId, type SendOutcome } from '../conversations/send'
import { withNamedLock } from '../storage/world-lock'
import { buildBatches } from './review-message'

const lockName = (sessionId: string): string => `purdex-review-send:${sessionId}`

export interface ReviewSendNote { outcome: SendOutcome }
interface Snapshot { sending: boolean; note?: ReviewSendNote }

const NONE: Snapshot = { sending: false }
/** sessionId -> the pane that is sending it. */
const running = new Map<string, string>()
const notes = new Map<string, ReviewSendNote>()
const snaps = new Map<string, Snapshot>()
const listeners = new Set<() => void>()

function publish(sessionId: string): void {
  snaps.set(sessionId, { sending: running.has(sessionId), note: notes.get(sessionId) })
  listeners.forEach((fn) => fn())
}

export const subscribeReviewSend = (fn: () => void): (() => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }

/** How many sends of this pane are running: a hand-over (exit, back to the terminal) waits for them like for its queue's writes. */
export function reviewWritesInFlight(paneKey: string): number {
  let n = 0
  for (const p of running.values()) if (p === paneKey) n++
  return n
}

export function useReviewSend(sessionId: string): Snapshot {
  return useSyncExternalStore(subscribeReviewSend, () => snaps.get(sessionId) ?? NONE)
}

/** One send of a conversation at a time: marks it running, hands `body` a way to leave a note, and always lets go at the end. */
async function runSend(paneKey: string, sessionId: string, body: (stop: (o: SendOutcome) => void) => Promise<void>): Promise<void> {
  running.set(sessionId, paneKey)
  notes.delete(sessionId)
  publish(sessionId)
  try {
    await body((outcome) => { notes.set(sessionId, { outcome }) })
  } finally {
    running.delete(sessionId)
    publish(sessionId)
  }
}

/** Submits one message through the pane's adapter; null when the pane no longer has one (it moved on to another conversation). Read each time: a remounted tab binds a new adapter. */
async function submitText(key: string, text: string): Promise<SendOutcome | null> {
  const adapter = adapterOf(key)
  if (!adapter) return null
  try { return await adapter.port().submit(text, newClientMsgId(), { sameSession: true }) } catch { return { kind: 'network' } }
}

/** Waiting to go out: saved, not open for editing, not sent. */
const pending = (c: ReviewComment): boolean => c.body !== '' && c.draft === undefined && c.sentAt === undefined

export interface SendReviewArgs {
  paneKey: string
  hostId: string
  sessionId: string
  /** The line shown for a comment: re-placed for the open file, as saved for the others. */
  lineOf: (c: ReviewComment) => number
}

export async function sendReview({ paneKey, hostId, sessionId, lineOf }: SendReviewArgs): Promise<void> {
  if (running.has(sessionId)) return
  const key = draftKey(paneKey, hostId, sessionId)
  const store = useReviewCommentsStore
  const read = (): ReviewComment[] => {
    void store.persist.rehydrate() // another window may have sent or edited since: localStorage, synchronous
    return store.getState().byConversation[sessionId]?.comments ?? []
  }
  const todo = read().filter(pending)
  if (todo.length === 0) return
  await runSend(paneKey, sessionId, async (stop) => {
    if (!adapterOf(key)) return stop({ kind: 'rejected', status: 0, code: 'unbound' })
    const bodyOf = new Map(todo.map((c) => [c.id, c.body]))
    const batches = buildBatches(todo.map((c) => ({ id: c.id, path: c.path, line: lineOf(c), lineText: c.lineText, body: c.body })))
    for (const batch of batches) {
      const at = Date.now()
      // The check and the mark are one step for every window: two that press at once cannot both take a comment.
      const claim = await withNamedLock<'mine' | 'changed' | SendOutcome>(lockName(sessionId), () => {
        const now = new Map(read().map((c) => [c.id, c]))
        // changed, deleted, opened for editing, or sent by another window since the batches were made: what is left stays unsent
        if (batch.ids.some((id) => { const c = now.get(id); return !c || !pending(c) || c.body !== bodyOf.get(id) })) return 'changed'
        try { store.getState().markSent(sessionId, batch.ids, at) } catch { // storage is full: without the mark it could be sent twice
          read()
          return { kind: 'rejected', status: 0, code: 'storage' }
        }
        return 'mine'
      }, () => ({ kind: 'busy' }))
      if (claim === 'changed') return
      if (claim !== 'mine') return stop(claim)
      // The key names the conversation, and a pane that moves on to another one drops it.
      const outcome = await submitText(key, batch.text)
      if (!outcome) { store.getState().unmarkSent(sessionId, batch.ids, at); return }
      if (mayHaveRun(outcome)) return stop(outcome)
      if (outcome.kind === 'accepted' || outcome.kind === 'handed') continue
      store.getState().unmarkSent(sessionId, batch.ids, at)
      return stop(outcome)
    }
  })
}

export interface SendFeedbackArgs { paneKey: string; hostId: string; sessionId: string; texts: string[] }

/**
 * Sends the PR feedback messages. Every press is the user's own and nothing is written down, so there is no mark to claim; the lock
 * is held for the whole send instead: two windows that press at once cannot both send, the later one is told it is busy.
 */
export async function sendFeedback({ paneKey, hostId, sessionId, texts }: SendFeedbackArgs): Promise<void> {
  if (running.has(sessionId) || texts.length === 0) return
  const key = draftKey(paneKey, hostId, sessionId)
  await runSend(paneKey, sessionId, async (stop) => {
    const end = await withNamedLock<Promise<SendOutcome | null>>(lockName(sessionId), async () => {
      if (!adapterOf(key)) return { kind: 'rejected', status: 0, code: 'unbound' }
      for (const text of texts) {
        const outcome = await submitText(key, text)
        if (!outcome) return null
        if (outcome.kind !== 'accepted' && outcome.kind !== 'handed') return outcome
      }
      return null
    }, () => Promise.resolve({ kind: 'busy' }))
    if (end) stop(end)
  })
}
