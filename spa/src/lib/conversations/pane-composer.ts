// spa/src/lib/conversations/pane-composer.ts — which draft a pane's input is writing to now, for text that comes from outside it (a picked
// element, spec §5.4). The input says so itself: a key guessed from the pane's record may be one a /clear has left behind.
import { useEffect } from 'react'
import { prependToDraft } from './draft-recall'

const WAIT_MS = 30_000

type Waiting = { text: string; stillMeant: () => boolean; lost: () => void; timer: ReturnType<typeof setTimeout> }

/** A draft key; null: the pane is mounted and has no input, for sure. No entry: not known (not mounted, or still reading). */
const composers = new Map<string, string | null>()
const waiting = new Map<string, Waiting[]>()

export const composerOf = (paneId: string): string | undefined => composers.get(paneId) ?? undefined
export const hasNoComposer = (paneId: string): boolean => composers.get(paneId) === null

function takeWaiting(paneId: string): Waiting[] {
  const taken = waiting.get(paneId) ?? []
  waiting.delete(paneId)
  for (const { timer } of taken) clearTimeout(timer)
  return taken
}

function register(paneId: string, key: string | null): () => void {
  composers.set(paneId, key)
  for (const { text, stillMeant, lost } of takeWaiting(paneId)) {
    if (key !== null && stillMeant()) prependToDraft(key, text)
    else lost()
  }
  return () => { if (composers.get(paneId) === key) composers.delete(paneId) }
}

/** The mounted input of a pane says which draft is its own; undefined: it has no box to type in. Call it after `subscribeRecall`, or the text lands unseen. */
export function usePaneComposer(paneId: string, key: string | undefined): void {
  useEffect(() => register(paneId, key ?? null), [paneId, key])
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
  const key = composers.get(paneId)
  if (key === null) return lost()
  if (key !== undefined) return prependToDraft(key, text)
  const entry: Waiting = {
    text, stillMeant, lost,
    timer: setTimeout(() => {
      waiting.set(paneId, (waiting.get(paneId) ?? []).filter((other) => other !== entry))
      lost()
    }, WAIT_MS),
  }
  waiting.set(paneId, [...(waiting.get(paneId) ?? []), entry])
}

/** Text waiting for a pane that is not on screen any more: no input is coming, also when the closed tab is kept to be reopened. */
export function loseWaitingOutside(onScreen: ReadonlySet<string>): void {
  for (const paneId of [...waiting.keys()]) if (!onScreen.has(paneId)) forgetPaneComposer(paneId)
}

export function forgetPaneComposer(paneId: string): void {
  for (const { lost } of takeWaiting(paneId)) lost()
}
