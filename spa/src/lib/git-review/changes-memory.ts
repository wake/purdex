// spa/src/lib/git-review/changes-memory.ts — what the changes panel remembers per pane AND conversation (spec §4.4): the scope, the
// latest status and its error. A tab-hosted view unmounts when its tab is switched away, so this lives outside the component, and
// the status is kept so the list (and the scroll in panel-memory) is back before the next query answers. Memory only.
import { useSyncExternalStore } from 'react'
import { ConversationApiError } from '../conversations/api'
import { fetchGitStatus, type GitScope, type GitStatus } from './api'

export interface ChangesState {
  scope: GitScope
  status?: GitStatus
  /** The latest status's base branch name, kept apart from it: the scope toggle stays drawn while the other range loads. */
  base?: string
  /** The last query's error code ('offline' for a network failure); the old `status` stays. */
  error?: string
  loading: boolean
}

export const changesKey = (paneId: string, binding: string): string => `${paneId}\0${binding}`

const states = new Map<string, ChangesState>()
const listeners = new Map<string, Set<() => void>>()
/** The request that may still write for a key: an answer from any other one is dropped. */
const inflight = new Map<string, { ac: AbortController }>()

function put(key: string, s: ChangesState): void {
  states.set(key, s)
  listeners.get(key)?.forEach((fn) => fn())
}

export const readChanges = (key: string): ChangesState | undefined => states.get(key)

/** Switches the range: the other range's list is not this one's, so it goes. The caller asks again. */
export function setChangesScope(key: string, scope: GitScope): void {
  if (states.get(key)?.scope === scope) return
  put(key, { scope, base: states.get(key)?.base, loading: false })
}

/** A request is in flight. */
export const changesBusy = (key: string): boolean => inflight.has(key)

/** Stops the request in flight (a pane going to the back): not an error, the old data stays. */
export function cancelChanges(key: string): void {
  const cur = inflight.get(key)
  if (!cur) return
  cur.ac.abort()
  inflight.delete(key)
  const s = states.get(key)
  if (s?.loading) put(key, { ...s, loading: false })
}

export function refreshChanges(key: string, hostId: string, sessionId: string): void {
  inflight.get(key)?.ac.abort()
  const cur = states.get(key) ?? { scope: 'uncommitted' as const, loading: false }
  const me = { ac: new AbortController() }
  inflight.set(key, me)
  put(key, { ...cur, loading: true })
  const stale = () => inflight.get(key) !== me || states.get(key)?.scope !== cur.scope
  fetchGitStatus(hostId, sessionId, cur.scope, me.ac.signal).then(
    (status) => {
      if (stale()) return
      inflight.delete(key)
      put(key, { scope: cur.scope, status, base: status.base, loading: false })
    },
    (e: unknown) => {
      if (stale()) return
      inflight.delete(key)
      put(key, { ...states.get(key)!, loading: false, error: e instanceof ConversationApiError ? e.code || 'unknown' : 'offline' })
    },
  )
}

function forgetWhere(match: (key: string) => boolean): void {
  for (const key of [...states.keys(), ...inflight.keys()]) {
    if (!match(key)) continue
    inflight.get(key)?.ac.abort()
    inflight.delete(key)
    if (states.delete(key)) listeners.get(key)?.forEach((fn) => fn())
  }
}

/** Every conversation of the pane except `keep` (the one it shows now). */
export const forgetChangesOfPane = (paneId: string, keep?: string): void => forgetWhere((k) => k.startsWith(`${paneId}\0`) && k !== keep)

export function clearAllChanges(): void {
  forgetWhere(() => true)
}

function subscribe(key: string, fn: () => void): () => void {
  let set = listeners.get(key)
  if (!set) { set = new Set(); listeners.set(key, set) }
  set.add(fn)
  return () => {
    set.delete(fn)
    if (set.size === 0) listeners.delete(key)
  }
}

export function useChanges(key: string): ChangesState | undefined {
  return useSyncExternalStore((fn) => subscribe(key, fn), () => states.get(key))
}
