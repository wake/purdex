// A line an editor pane should scroll to once it shows its file. Keyed by pane id, not buffer key: the same file may
// also be open in another tab's secondary pane (they share a buffer), and that already-mounted editor would take it first.
import { useSyncExternalStore } from 'react'

export interface RevealPos {
  line: number
  /** UTF-16 column, 1-based. */
  column: number
}

const pending = new Map<string, RevealPos>()
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((l) => l())

export function requestReveal(paneId: string, pos: RevealPos): void {
  pending.set(paneId, pos)
  notify()
}

export const peekReveal = (paneId: string): RevealPos | undefined => pending.get(paneId)

/** Read and delete. */
export function takeReveal(paneId: string): RevealPos | undefined {
  const pos = pending.get(paneId)
  if (pos) {
    pending.delete(paneId)
    notify()
  }
  return pos
}

export const forgetReveal = (paneId: string): void => { takeReveal(paneId) }

export const clearAllReveals = (): void => { pending.clear(); notify() }

export function subscribeReveal(l: () => void): () => void {
  listeners.add(l)
  return () => { listeners.delete(l) }
}

export function usePendingReveal(paneId: string): RevealPos | undefined {
  return useSyncExternalStore(subscribeReveal, () => peekReveal(paneId))
}
