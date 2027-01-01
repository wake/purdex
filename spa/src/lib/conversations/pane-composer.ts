// spa/src/lib/conversations/pane-composer.ts — which draft a pane's input is writing to now, for text that comes from outside it (a picked
// element, spec §5.4). The input says so itself: a key guessed from the pane's record may be one a /clear has left behind.
import { useEffect } from 'react'
import { prependToDraft } from './draft-recall'

const WAIT_MS = 30_000

const composers = new Map<string, string>()
const waiting = new Map<string, { text: string; until: number; stillMeant: () => boolean }[]>()

export const composerOf = (paneId: string): string | undefined => composers.get(paneId)

/** The mounted input of a pane says which draft is its own; undefined: it has no box to type in. Call it after `subscribeRecall`, or the text lands unseen. */
export function usePaneComposer(paneId: string, key: string | undefined): void {
  useEffect(() => {
    if (key === undefined) return
    composers.set(paneId, key)
    const texts = waiting.get(paneId) ?? []
    waiting.delete(paneId)
    for (const { text, until, stillMeant } of texts) if (Date.now() < until && stillMeant()) prependToDraft(key, text)
    return () => { if (composers.get(paneId) === key) composers.delete(paneId) }
  }, [paneId, key])
}

/**
 * Into the pane's input now, or as soon as it is there; dropped after 30 seconds, not to turn up long after. `stillMeant` is asked when an
 * input comes: the pane may show another conversation by then.
 */
export function insertIntoPane(paneId: string, text: string, stillMeant: () => boolean = () => true): void {
  const key = composers.get(paneId)
  if (key !== undefined) prependToDraft(key, text)
  else waiting.set(paneId, [...(waiting.get(paneId) ?? []).filter(({ until }) => Date.now() < until), { text, until: Date.now() + WAIT_MS, stillMeant }])
}

export function forgetPaneComposer(paneId: string): void {
  waiting.delete(paneId)
}
