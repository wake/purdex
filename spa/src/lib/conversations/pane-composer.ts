// spa/src/lib/conversations/pane-composer.ts — which draft a pane's input is writing to now, for text that comes from outside it (a picked
// element, spec §5.4). The input says so itself: a key guessed from the pane's record may be one a /clear has left behind.
import { useEffect } from 'react'
import { prependToDraft } from './draft-recall'

const WAIT_MS = 30_000

type Waiting = { text: string; until: number; stillMeant: () => boolean; lost: () => void; timer: ReturnType<typeof setTimeout> }

/** A draft key; null: the pane is mounted and has no input, for sure. */
type Registration = { key: string | null }

/** What the mounted components of a pane said; the last one counts. No entry: not known (not mounted, or still reading). */
const registrations = new Map<string, Registration[]>()
const waiting = new Map<string, Waiting[]>()

const current = (paneId: string): string | null | undefined => registrations.get(paneId)?.at(-1)?.key
export const composerOf = (paneId: string): string | undefined => current(paneId) ?? undefined
export const hasNoComposer = (paneId: string): boolean => current(paneId) === null

function takeWaiting(paneId: string): Waiting[] {
  const taken = waiting.get(paneId) ?? []
  waiting.delete(paneId)
  for (const { timer } of taken) clearTimeout(timer)
  return taken
}

function register(paneId: string, key: string | null): () => void {
  const own: Registration = { key }
  registrations.set(paneId, [...(registrations.get(paneId) ?? []), own])
  for (const { text, until, stillMeant, lost } of takeWaiting(paneId)) {
    // the timer can be late: the Mac slept
    if (key !== null && Date.now() < until && stillMeant()) prependToDraft(key, text)
    else lost()
  }
  return () => {
    const rest = (registrations.get(paneId) ?? []).filter((other) => other !== own)
    if (rest.length) registrations.set(paneId, rest)
    else registrations.delete(paneId)
  }
}

/** The mounted input of a pane says which draft is its own; null: it has no box to type in; undefined: that is not known yet. Call it after `subscribeRecall`, or the text lands unseen. */
export function usePaneComposer(paneId: string, key: string | null | undefined): void {
  useEffect(() => (key === undefined ? undefined : register(paneId, key)), [paneId, key])
}

/** A pane that draws no input at all says so here. Only what is certain: something still being read is not "none". */
export function useNoPaneComposer(paneId: string, none: boolean): void {
  useEffect(() => (none ? register(paneId, null) : undefined), [paneId, none])
}

/**
 * Into the pane's input now, or as soon as it is there. `lost` is called once if the text is not going in: the pane has no input, shows another
 * conversation by then (`stillMeant`, asked when an input comes), is released, or no input came in 30 seconds.
 */
export function insertIntoPane(paneId: string, text: string, stillMeant: () => boolean = () => true, lost: () => void = () => {}): void {
  const key = current(paneId)
  if (key === null) return lost()
  if (key !== undefined) return prependToDraft(key, text)
  const entry: Waiting = {
    text, until: Date.now() + WAIT_MS, stillMeant, lost,
    timer: setTimeout(() => {
      waiting.set(paneId, (waiting.get(paneId) ?? []).filter((other) => other !== entry))
      lost()
    }, WAIT_MS),
  }
  waiting.set(paneId, [...(waiting.get(paneId) ?? []), entry])
}

/** Text waiting for a pane that is not open any more: no input is coming, also when the closed tab is kept to be reopened. */
export function loseWaitingOutside(open: ReadonlySet<string>): void {
  for (const paneId of [...waiting.keys()]) if (!open.has(paneId)) forgetPaneComposer(paneId)
}

export function forgetPaneComposer(paneId: string): void {
  for (const { lost } of takeWaiting(paneId)) lost()
}
