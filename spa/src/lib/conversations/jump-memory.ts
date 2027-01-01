// spa/src/lib/conversations/jump-memory.ts — a request to bring one item of a pane's deck / chat into view (the right sidebar's "click one
// message", spec §4.3). The deck and the chat unmount with their tab, so the request lives outside the component, keyed like the ⌘F search
// (pane AND session). `seq` grows with every request: the reader that fulfilled one clears exactly that seq, never a newer request.
import { useSyncExternalStore } from 'react'

export interface JumpTarget {
  /** The `data-search-unit` of the element to centre. */
  unitId: string
  /** The turn that holds it: where to scroll when the unit has no element of its own. */
  turnIndex: number
}
export interface JumpRequest extends JumpTarget { seq: number }

const requests = new Map<string, JumpRequest>()
const listeners = new Map<string, Set<() => void>>()
let lastSeq = 0
/** The seq of each key's last request, kept after it is done: how a pending intent learns that a jump came after it. */
const lastOfKey = new Map<string, number>()

/** Keys that asked to be taken to the end once the live window shows, with the lastJumpSeq of the asking. */
const endOfKey = new Map<string, number>()

const notify = (key: string) => listeners.get(key)?.forEach((fn) => fn())

export function requestJump(key: string, target: JumpTarget): number {
  const seq = ++lastSeq
  requests.set(key, { seq, ...target })
  lastOfKey.set(key, seq)
  notify(key)
  return seq
}

export const lastJumpSeq = (key: string): number => lastOfKey.get(key) ?? 0

export const wantEnd = (key: string): void => { endOfKey.set(key, lastJumpSeq(key)) }

/** Takes the intent of `key`: true when there was one and no jump was asked for since (the later action wins, #4273). */
export function takeEnd(key: string): boolean {
  const at = endOfKey.get(key)
  endOfKey.delete(key)
  return at === lastJumpSeq(key)
}

export const readJump = (key: string): JumpRequest | null => requests.get(key) ?? null

/** Done with request `seq`: a newer request of the same key stays. */
export function clearJump(key: string, seq: number): void {
  if (requests.get(key)?.seq !== seq) return
  requests.delete(key)
  notify(key)
}

/** Every request and intent of a pane, whatever session it was on. `keep` spares the keys it returns true for. */
export function forgetJumpsOfPane(paneId: string, keep?: (key: string) => boolean): void {
  for (const key of new Set([...lastOfKey.keys(), ...endOfKey.keys()])) {
    if (!key.startsWith(`${paneId}\0`) || keep?.(key)) continue
    lastOfKey.delete(key)
    endOfKey.delete(key)
    if (requests.delete(key)) notify(key)
  }
}

export function useJumpState(key: string): JumpRequest | null {
  return useSyncExternalStore(
    (fn) => {
      let set = listeners.get(key)
      if (!set) { set = new Set(); listeners.set(key, set) }
      set.add(fn)
      return () => { set.delete(fn); if (set.size === 0) listeners.delete(key) }
    },
    () => readJump(key),
  )
}
