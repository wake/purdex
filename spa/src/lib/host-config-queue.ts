// spa/src/lib/host-config-queue.ts — one save at a time per host config
// collection.
//
// Every write to a host's config is a compare-and-set against a revision the
// cache holds, so two writes to the same collection in flight together have a
// loser by construction: its PUT is refused, the 409 reload replaces the local
// copy, and whatever the user asked for in that action is gone. The UI cannot
// prevent the overlap with a React flag — a second click in the same tick
// reads the pre-render value — so the ordering lives here instead, as a plain
// promise chain in module scope.
//
// The queue is not a lock the caller can forget to release: a task is enqueued
// and runs when its turn comes, whether the one before it resolved or threw.
//
// A task reads the store when it RUNS, and a host id is not an endpoint: while
// it waited, the host may have been pointed at another daemon whose copy and
// revision the store now holds, so the PUT would be accepted there (#4316). The
// queue therefore notes the endpoint a save was queued for and rejects the save
// instead of running it once that is no longer the host's. Callers report
// failures from the returned promise, not inside the task: a dropped task
// never starts.
//
// Each endpoint has its own chain: a daemon that never answers holds up only
// the saves meant for it, not those for the daemon the host moved to (#4336).

import { hostEndpointKey } from '../stores/useHostConfigStore'
import { useHostStore } from '../stores/useHostStore'

/** Chain head per key; dropped once nothing is waiting on it. */
const queues = new Map<string, Promise<unknown>>()

const endpointOf = (hostId: string) => hostEndpointKey(useHostStore.getState().hosts[hostId])

/** Why a write was dropped. The endpoint holds the token: it is compared, never put in the message. */
export const hostMovedError = (hostId: string) => new Error(`host ${hostId} now points at another daemon`)

/**
 * Run `task` after everything already queued for this host's `collection` (the
 * daemon's name for it) at its endpoint, and resolve with its result. Rejects without running
 * it when the host has moved to another endpoint since this call. A task that
 * throws still lets the next one run.
 */
export function queueHostConfigSave<T>(hostId: string, collection: string, task: () => Promise<T>): Promise<T> {
  const queuedFor = endpointOf(hostId)
  const key = `${hostId}:${collection}\n${queuedFor}`
  const run = async () => {
    if (endpointOf(hostId) !== queuedFor) throw hostMovedError(hostId)
    return task()
  }
  const chained = (queues.get(key) ?? Promise.resolve()).then(run, run)
  queues.set(key, chained)
  void chained.catch(() => {}).then(() => { if (queues.get(key) === chained) queues.delete(key) })
  return chained
}
