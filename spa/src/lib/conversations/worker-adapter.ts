// spa/src/lib/conversations/worker-adapter.ts — the worker's (a Nexen execution's) deck adapter (U4-2, spec §3.4): a message goes out under the
// worker pane's control lease through `POST /v1/executions/{id}/messages` (Nexen queues it itself while a turn runs, so the App never holds one for
// idle: the send queue only gives its 3 s undo window and then waits for the transcript's echo), interrupt is Nexen's, a file is saved by the
// worker upload route (its path goes into the text like a terminal's attachment), and the draft is the worker's own memory (`worker-draft-memory`,
// shared with the room view).
//
// The lease belongs to the mounted worker view (`useWorkerSession`): the view registers it here while it is mounted and the port reads it at call
// time. A message whose undo window ends after the view went away (a tab switch) finds none and is refused — shown as failed, never lost silently.
import { interruptExecution, sendMessage, uploadWorkerFile } from '../nex/nex-api'
import { NexApiError } from '../nex/types'
import { forgetWorkerDraft, readWorkerDraft, workerDraftKey, writeWorkerDraft } from '../nex/worker-draft-memory'
import type { DeckAdapter } from './deck-adapter'
import { SUBMIT_TIMEOUT_MS, type SendOutcome } from './send'

/** What the port needs of the worker's lease (`ExecutionLeaseApi`). */
export interface WorkerLease {
  ensureLease(): Promise<string>
  forget(): void
}

// A stack per worker: two views of one execution (a split) each offer theirs, the newest answers, and the one left answers when the newest goes.
const leases = new Map<string, WorkerLease[]>()
const leaseOf = (key: string): WorkerLease | undefined => leases.get(key)?.at(-1)

/** The mounted worker view of `hostId` + `executionId` offers its lease; the returned function takes it back. */
export function registerWorkerLease(hostId: string, executionId: string, lease: WorkerLease): () => void {
  const key = workerDraftKey(hostId, executionId)
  leases.set(key, [...(leases.get(key) ?? []), lease])
  return () => {
    const rest = (leases.get(key) ?? []).filter((l) => l !== lease)
    if (rest.length === 0) leases.delete(key)
    else leases.set(key, rest)
  }
}

/** Tests only: module state outlives a test. */
export const clearAllWorkerLeases = (): void => { leases.clear() }

/** The lease codes the daemon answers when the lease this client holds is no longer valid (it is dropped locally, the next send re-acquires). */
const STALE_LEASE = new Set(['lease_expired', 'lease_mismatch', 'lease_required'])

/**
 * Nexen's answer is a refusal with its code. A request that got NO answer (the connection dropped, it timed out) may have run: `network`, which the
 * queue leaves `maybe`. Sent again it keeps its `client_msg_id`, so Nexen does not take it twice.
 */
function outcomeOf(e: unknown, lease: WorkerLease | undefined): SendOutcome {
  if (!(e instanceof NexApiError) || e.code === 'network') return { kind: 'network' }
  if (STALE_LEASE.has(e.code)) lease?.forget()
  return { kind: 'rejected', status: e.status, code: e.code }
}

/** A failure before the message request went out: refused for certain, whatever it was. */
function unsentOf(e: unknown, lease: WorkerLease): SendOutcome {
  if (e === TIMED_OUT) return { kind: 'rejected', status: 0, code: 'lease_timeout', unsent: true }
  const o = outcomeOf(e, lease)
  return o.kind === 'rejected' ? { ...o, unsent: true } : { kind: 'rejected', status: 0, code: 'network', unsent: true }
}

const TIMED_OUT = new Error('timeout')

/**
 * A request with no answer for this long is let go, so one hung request cannot hold every message behind it. `signal` aborts then: what has not
 * gone out by now (still waiting for the lease) must not go out later.
 */
function within<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController()
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { ac.abort(); reject(TIMED_OUT) }, SUBMIT_TIMEOUT_MS)
    run(ac.signal).then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

/** The lease, unless the wait for it is already given up on. */
async function leaseBefore(lease: WorkerLease, signal: AbortSignal): Promise<string> {
  const id = await lease.ensureLease()
  signal.throwIfAborted()
  return id
}

/** How a worker's message comes back in the transcript: whenever Nexen hands it to the worker (a busy worker's queue holds it for the turn), as `user` or `queued`. */
const ECHO = { sources: ['user', 'queued'], afterMs: 10 * 60_000 } as const

export function workerAdapter(hostId: string, executionId: string): DeckAdapter {
  const draftKey = workerDraftKey(hostId, executionId)
  return {
    kind: 'worker',
    // no mod to wait for: Nexen answers for itself, and says so when it cannot (an older daemon reports no capability for a worker at all)
    canSend: () => true,
    recall: true, // the 3 s undo window is the App's: Up and Undo bring it back
    port: () => ({
      echo: ECHO,
      replays: true,
      async submit(text, clientMsgId) {
        const lease = leaseOf(draftKey)
        if (!lease) return { kind: 'rejected', status: 0, code: 'pane_closed', unsent: true }
        let posted = false
        try {
          const { delivery } = await within(async (signal) => {
            const leaseId = await leaseBefore(lease, signal)
            posted = true
            return sendMessage(hostId, executionId, leaseId, text, clientMsgId, signal)
          })
          if (delivery === 'stalled' || delivery === 'failed_to_launch') return { kind: 'rejected', status: 200, code: delivery }
          return { kind: 'accepted' }
        } catch (e) {
          if (!posted) return unsentOf(e, lease)
          // Nexen's 5xx without a code may come after it stored the turn; the coded ones refuse before that
          if (e instanceof NexApiError && e.status >= 500 && e.code === `http_${e.status}`) return { kind: 'network' }
          return outcomeOf(e, lease)
        }
      },
      async interrupt() {
        const lease = leaseOf(draftKey)
        if (!lease) return { kind: 'rejected', status: 0, code: 'pane_closed' }
        try {
          await within(async (signal) => interruptExecution(hostId, executionId, await leaseBefore(lease, signal)))
          return { kind: 'accepted' }
        } catch (e) {
          return outcomeOf(e, lease)
        }
      },
    }),
    upload: async (file) => ({ path: (await uploadWorkerFile(hostId, executionId, file)).path }),
    draft: { read: () => readWorkerDraft(draftKey), write: (text) => writeWorkerDraft(draftKey, text), forget: () => forgetWorkerDraft(draftKey) },
  }
}
