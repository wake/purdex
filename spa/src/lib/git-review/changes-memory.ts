// spa/src/lib/git-review/changes-memory.ts — what the changes panel remembers per pane AND conversation (spec §4.4): the scope, the
// latest status and its error. A tab-hosted view unmounts when its tab is switched away, so this lives outside the component, and
// the status is kept so the list (and the scroll in panel-memory) is back before the next query answers. Memory only.
import { useSyncExternalStore } from 'react'
import type { editor } from 'monaco-editor'
import { ConversationApiError } from '../conversations/api'
import { fetchGitFile, fetchGitStatus, type GitFileContent, type GitScope, type GitStatus } from './api'

/** Monaco's own view state. It knows the line, not only the pixels: those differ between side by side and inline. */
type DiffPlace = ReturnType<editor.IStandaloneCodeEditor['saveViewState']>

export interface ChangesState {
  scope: GitScope
  status?: GitStatus
  /** The latest status's base branch name, kept apart from it: the scope toggle stays drawn while the other range loads. */
  base?: string
  /** The last query's error code ('offline' for a network failure); the old `status` stays. */
  error?: string
  loading: boolean
  /** The one file whose diff is open, and what it shows. They survive a tab switch; the next query refreshes them. */
  expanded?: string
  file?: GitFileContent
  /** The file request's error code; the old `file` stays. */
  fileError?: string
  fileLoading?: boolean
  /** The diff's height, so a return finds the outer scroll's room already there, and the place in its modified side. */
  diffHeight?: number
  diffView?: DiffPlace
}

const NO_FILE = { expanded: undefined, file: undefined, fileError: undefined, fileLoading: undefined, diffHeight: undefined, diffView: undefined }

export const changesKey = (paneId: string, binding: string): string => `${paneId}\0${binding}`
/** The conversation id of a key made by `changesKey` (pane, host, session). */
export const sessionOfChangesKey = (key: string): string => key.split('\0')[2] ?? ''

const states = new Map<string, ChangesState>()
const listeners = new Map<string, Set<() => void>>()
/**
 * The request that may still write for a key: an answer from any other one is dropped. `retryFor`: the error code of the open file
 * that sent it; that file is asked once more after it and no more, and shows the code if this fails. Opening another file clears it.
 */
const inflight = new Map<string, { ac: AbortController; retryFor?: string }>()
/** Same for the open file's request. */
const fileInflight = new Map<string, { ac: AbortController }>()

function abortFile(key: string): void {
  fileInflight.get(key)?.ac.abort()
  fileInflight.delete(key)
}

function put(key: string, s: ChangesState): void {
  states.set(key, s)
  listeners.get(key)?.forEach((fn) => fn())
}

export const readChanges = (key: string): ChangesState | undefined => states.get(key)

/** Switches the range: the other range's list is not this one's, so it goes. The caller asks again. */
export function setChangesScope(key: string, scope: GitScope): void {
  if (states.get(key)?.scope === scope) return
  abortFile(key)
  put(key, { scope, base: states.get(key)?.base, loading: false })
}

/** A request is in flight: the status, or the open file that a new status would read again from the start. */
export const changesBusy = (key: string): boolean => inflight.has(key) || fileInflight.has(key)

/** Stops the request in flight (a pane going to the back): not an error, the old data stays. */
export function cancelChanges(key: string): void {
  inflight.get(key)?.ac.abort()
  inflight.delete(key)
  abortFile(key)
  const s = states.get(key)
  if (s?.loading || s?.fileLoading) put(key, { ...s, loading: false, fileLoading: false })
}

export function refreshChanges(key: string, hostId: string, sessionId: string): void {
  runStatus(key, hostId, sessionId)
}

function runStatus(key: string, hostId: string, sessionId: string, retryFor?: string): void {
  inflight.get(key)?.ac.abort()
  const cur = states.get(key) ?? { scope: 'uncommitted' as const, loading: false }
  const me: { ac: AbortController; retryFor?: string } = { ac: new AbortController(), retryFor }
  inflight.set(key, me)
  put(key, { ...cur, loading: true })
  const stale = () => inflight.get(key) !== me || states.get(key)?.scope !== cur.scope
  fetchGitStatus(hostId, sessionId, cur.scope, me.ac.signal).then(
    (status) => {
      if (stale()) return
      inflight.delete(key)
      put(key, { ...states.get(key)!, status, base: status.base, loading: false, error: undefined })
      const open = states.get(key)!.expanded
      if (!open) return
      if (status.files.some((f) => f.path === open)) loadFile(key, hostId, sessionId, open, !me.retryFor)
      else { abortFile(key); put(key, { ...states.get(key)!, ...NO_FILE }) }
    },
    (e: unknown) => {
      if (stale()) return
      inflight.delete(key)
      // no file request: this one, or one it replaced, was the extra status a stale file was waiting for
      put(key, { ...states.get(key)!, loading: false, error: errCode(e), fileLoading: fileInflight.has(key), ...(me.retryFor ? { fileError: me.retryFor } : {}) })
    },
  )
}

const errCode = (e: unknown): string => (e instanceof ConversationApiError ? e.code || 'unknown' : 'offline')

/** The one way a file is read. `retry`: a stale answer may ask the status again and then this once more. */
function loadFile(key: string, hostId: string, sessionId: string, path: string, retry: boolean): void {
  const cur = states.get(key)
  const st = cur?.status
  if (!cur || !st || cur.expanded !== path) return
  fileInflight.get(key)?.ac.abort()
  const me = { ac: new AbortController() }
  fileInflight.set(key, me)
  put(key, { ...cur, fileLoading: true })
  fetchGitFile(hostId, sessionId, { scope: cur.scope, root: st.root, rev: st.rev, path }, me.ac.signal).then(
    (f) => {
      if (fileInflight.get(key) !== me) return
      fileInflight.delete(key)
      const c = states.get(key)!
      const same = c.file && c.file.path === f.path && c.file.kind === f.kind && c.file.original === f.original && c.file.modified === f.modified
      put(key, { ...c, file: same ? c.file : f, fileError: undefined, fileLoading: false })
    },
    (e: unknown) => {
      if (fileInflight.get(key) !== me) return
      fileInflight.delete(key)
      const code = errCode(e)
      if (retry && (code === 'stale_rev' || code === 'root_changed')) { runStatus(key, hostId, sessionId, code); return }
      put(key, { ...states.get(key)!, fileLoading: false, fileError: code })
    },
  )
}

/** A row was clicked: open its diff (closing the other), or close it when it is the open one. */
export function toggleChangesFile(key: string, hostId: string, sessionId: string, path: string): void {
  const cur = states.get(key)
  if (!cur) return
  abortFile(key)
  const st = inflight.get(key)
  if (st) st.retryFor = undefined
  if (cur.expanded === path) { put(key, { ...cur, ...NO_FILE }); return }
  put(key, { ...cur, ...NO_FILE, expanded: path })
  loadFile(key, hostId, sessionId, path, true)
}

/** Height and place do not notify: nothing draws from them, the next mount reads them. */
export function setDiffHeight(key: string, h: number): void {
  const s = states.get(key)
  if (s) s.diffHeight = h
}
/** Ignored for a file that is not the open one any more: its editor goes only after the next one was opened. */
export function setDiffView(key: string, path: string, view: DiffPlace): void {
  const s = states.get(key)
  if (s?.expanded === path) s.diffView = view
}

function forgetWhere(match: (key: string) => boolean): void {
  for (const key of [...states.keys(), ...inflight.keys(), ...fileInflight.keys()]) {
    if (!match(key)) continue
    abortFile(key)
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
