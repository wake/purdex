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

/**
 * One send of a conversation at a time, in this window (`running`) and in every window (the named lock, held until the last message is
 * answered: a send that let go of it between its check and its answer would let another window's messages in between). A lock that is
 * not granted leaves "busy" and sends nothing. Hands `body` a way to leave a note, always lets go at the end, and never rejects.
 */
async function runSend(paneKey: string, sessionId: string, body: (stop: (o: SendOutcome) => void) => Promise<void>): Promise<void> {
  running.set(sessionId, paneKey)
  notes.delete(sessionId)
  publish(sessionId)
  // the composer's text a refusal may carry is not kept: nothing here shows it
  const stop = (outcome: SendOutcome): void => { notes.set(sessionId, { outcome: outcome.kind === 'refused' ? { kind: 'refused', reason: outcome.reason, status: outcome.status } : outcome }) }
  let entered = false
  try {
    await withNamedLock<Promise<void>>(lockName(sessionId), () => { entered = true; return body(stop) }, async () => stop({ kind: 'busy' }))
  } catch {
    // The lock manager failed, or the send broke off: said, never thrown at the caller. Before `body` nothing went out; after it, who knows.
    stop(entered ? { kind: 'unknown' } : { kind: 'busy' })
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
      // The check and the mark are one step for every window (the send holds the lock): two that press at once cannot both take a comment.
      const now = new Map(read().map((c) => [c.id, c]))
      // changed, deleted, opened for editing, or sent by another window since the batches were made: what is left stays unsent
      if (batch.ids.some((id) => { const c = now.get(id); return !c || !pending(c) || c.body !== bodyOf.get(id) })) return
      try { store.getState().markSent(sessionId, batch.ids, at) } catch { // storage is full: without the mark it could be sent twice
        read()
        return stop({ kind: 'rejected', status: 0, code: 'storage' })
      }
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
 * Sends the PR feedback messages. Every press is the user's own and nothing is written down, so there is no mark to claim: the send's
 * lock alone keeps two windows that press at once from both sending.
 * Answers how many of the messages were taken, one that may have run included: fewer than `texts.length` and the rest is surely unsent,
 * which the caller sends without the first ones again. The note says when the last of them is only a "may have".
 */
export async function sendFeedback({ paneKey, hostId, sessionId, texts }: SendFeedbackArgs): Promise<number> {
  if (running.has(sessionId) || texts.length === 0) return 0
  const key = draftKey(paneKey, hostId, sessionId)
  let taken = 0
  await runSend(paneKey, sessionId, async (stop) => {
    for (const text of texts) {
      // No adapter, or the pane shows another conversation by now: said, so that a send that stopped half way is not taken for a whole one.
      const outcome: SendOutcome = (await submitText(key, text)) ?? { kind: 'rejected', status: 0, code: 'unbound' }
      // One that may have run counts as taken, as a comment that may have been sent keeps its mark: it is never sent a second time unasked.
      if (outcome.kind === 'accepted' || outcome.kind === 'handed' || mayHaveRun(outcome)) taken++
      if (outcome.kind !== 'accepted' && outcome.kind !== 'handed') return stop(outcome)
    }
  })
  return taken
}
