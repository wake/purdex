// spa/src/lib/conversations/dock-send-memory.ts — the answers a dock has sent (#4416): on its way, gone through, or failed. A card
// unmounts with its tab and is drawn anew when its questions are replaced, and the send's result comes back all the same, so this
// lives outside the component, under the same key as the draft (`dockKey`). Memory only; the answer itself is not kept.
import type { AskDecideResult } from './asks'

/** What a card says about a send that failed; `changed` is not one (the approval's close shows the lock). */
export type DockSendFailure = Exclude<AskDecideResult, { ok: true } | { reason: 'changed' }>

export type DockSend =
  | { state: 'sending' }
  /** It went through: the approval's close, already seen or still to come, is ours. */
  | { state: 'sent' }
  /** `sig`: the questions of the card that showed it first (`dockSignature`); null until one does. Another card does not repeat it. */
  | { state: 'failed'; failure: DockSendFailure; sig: string | null }

let sends: ReadonlyMap<string, DockSend> = new Map()
const listeners = new Set<() => void>()

function set(key: string, send: DockSend | null): void {
  const next = new Map(sends)
  if (send) next.set(key, send)
  else next.delete(key)
  sends = next
  for (const l of [...listeners]) l()
}

export const dockSends = (): ReadonlyMap<string, DockSend> => sends

export function subscribeDockSends(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const beginDockSend = (key: string): void => set(key, { state: 'sending' })

export function endDockSend(key: string, r: AskDecideResult): void {
  if (sends.get(key)?.state !== 'sending') return // its pane closed meanwhile
  if (r.ok) set(key, { state: 'sent' })
  else set(key, r.reason === 'changed' ? null : { state: 'failed', failure: r, sig: null })
}

/** The card with questions `sig` shows the failure: it is that card's from here on. */
export function showDockFailure(key: string, sig: string): void {
  const s = sends.get(key)
  if (s?.state === 'failed' && s.sig === null) set(key, { ...s, sig })
}

/** The reader touched the card: what it said of the last send goes. */
export function dismissDockFailure(key: string): void {
  if (sends.get(key)?.state === 'failed') set(key, null)
}

/** Forgets how a send ended; one still on its way stays. */
export function forgetDockSend(key: string): void {
  const s = sends.get(key)
  if (s && s.state !== 'sending') set(key, null)
}

/** Forgets every send of a pane (it closed). */
export function forgetDockSendsOfPane(paneKey: string): void {
  for (const key of [...sends.keys()]) if (key.startsWith(`${paneKey}\0`)) set(key, null)
}
