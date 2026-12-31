// spa/src/components/dock/useDockCards.ts — the dock's cards over time (U3 plan D8, spec §7). A card is bound to its approval:
// when the approval is no longer open the card locks at once (「題目已變更」), or says what the terminal answered
// (「已在終端機回答：X」), and goes away after a moment. A card whose answer THIS dock just sent goes away without the lock.
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ANSWERED_NOTE_MS, LOCK_CLOSE_MS, openAsks, terminalAnswerText, type CardPhase, type OpenAsk } from '../../lib/conversations/asks'
import { dockKey, forgetDockDraft } from '../../lib/conversations/dock-memory'
import { dockSends, subscribeDockSends, type DockSend } from '../../lib/conversations/dock-send-memory'
import type { ConversationApproval, ConversationItem } from '../../lib/conversations/types'

export interface DockCard {
  ask: OpenAsk
  phase: CardPhase
  /** The answer this pane sent for the approval, if any: it follows the id, so a card redrawn, or drawn again on return, keeps it. */
  send: DockSend | undefined
}

/** `hidden`: this dock's own answer is in flight and the approval has already closed — shown only if that send fails. */
interface Closing {
  ask: OpenAsk
  until: number
  hidden?: boolean
  /** `until` already counts the 「已在終端機回答」 note's own 3 s (set once, when the terminal's answer is first known). */
  noted?: boolean
}

/** A card that just stopped being open and was not answered here: the note when the terminal's answer is known, else the lock. */
function closingEntry(ask: OpenAsk, items: readonly ConversationItem[]): Closing {
  const said = terminalAnswerText(items, ask.toolUseId) !== null
  return { ask, until: Date.now() + (said ? ANSWERED_NOTE_MS : LOCK_CLOSE_MS), noted: said }
}

/** Closing cards first (they leave in a moment), then the open ones in the order the daemon holds them. */
export function useDockCards(paneKey: string, scope: string, approvals: readonly ConversationApproval[], items: readonly ConversationItem[]): DockCard[] {
  const open = openAsks(approvals)
  const seen = useRef(new Map<string, OpenAsk>())
  const [closing, setClosing] = useState<Closing[]>([])
  const sends = useSyncExternalStore(subscribeDockSends, dockSends)
  const itemsRef = useRef(items)
  useEffect(() => { itemsRef.current = items }, [items])

  // Another conversation (/clear, a relay, another host): the old one's approvals leaving are not closings of this one's.
  useEffect(() => {
    seen.current.clear()
    setClosing([])
  }, [scope])

  // The approvals the dock saw open and now does not see: they closed.
  const openKey = open.map((a) => a.id).join('\0')
  useEffect(() => {
    const nowOpen = new Map(open.map((a) => [a.id, a] as const))
    const gone: Closing[] = []
    for (const [id, ask] of seen.current) {
      if (nowOpen.has(id)) continue
      seen.current.delete(id)
      const key = dockKey(paneKey, id)
      forgetDockDraft(key)
      const state = dockSends().get(key)?.state
      // Our own answer is in flight: its close is ours — unless the send turns out to have lost (the next effect).
      if (state === 'sending') gone.push({ ask, until: Infinity, hidden: true })
      else if (state !== 'sent') gone.push(closingEntry(ask, itemsRef.current))
    }
    for (const [id, ask] of nowOpen) seen.current.set(id, ask)
    // One that is open again had not closed: a dropped connection empties the approvals until the next snapshot.
    setClosing((c) => (gone.length > 0 || c.some((x) => nowOpen.has(x.ask.id)) ? [...c.filter((x) => !nowOpen.has(x.ask.id)), ...gone] : c))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `open` is derived from `approvals`; its ids are the key
  }, [openKey, paneKey])

  // A hidden entry's send has its result. Gone through: the close was ours, the entry goes. Not: another client won, the lock shows after all.
  useEffect(() => {
    const ended = closing.filter((x) => x.hidden && sends.get(dockKey(paneKey, x.ask.id))?.state !== 'sending')
    if (ended.length === 0) return
    const ours = new Set(ended.filter((x) => sends.get(dockKey(paneKey, x.ask.id))?.state === 'sent'))
    setClosing((c) => c.filter((x) => !ours.has(x)).map((x) => (ended.includes(x) ? closingEntry(x.ask, itemsRef.current) : x)))
  }, [closing, sends, paneKey])

  // The terminal's answer lands in the transcript after the approval closed (about half a second later). Until it does the card
  // is the lock; the moment it does the card becomes the note, and the note gets its own 3 s from there — once per card.
  useEffect(() => {
    setClosing((c) => {
      const now = Date.now()
      let changed = false
      const next = c.map((x) => {
        if (x.noted || x.hidden || x.until <= now || terminalAnswerText(items, x.ask.toolUseId) === null) return x
        changed = true
        return { ...x, until: now + ANSWERED_NOTE_MS, noted: true }
      })
      return changed ? next : c
    })
  }, [items])

  // A closing card leaves when its time is up.
  useEffect(() => {
    if (closing.length === 0) return
    const next = Math.min(...closing.map((c) => c.until))
    if (!Number.isFinite(next)) return // only hidden entries: they wait for their send
    const timer = setTimeout(() => setClosing((c) => c.filter((x) => x.until > Date.now())), Math.max(0, next - Date.now()))
    return () => clearTimeout(timer)
  }, [closing])

  return [
    ...closing.filter((c) => !c.hidden).map((c): DockCard => {
      const text = terminalAnswerText(items, c.ask.toolUseId)
      return { ask: c.ask, phase: text !== null ? { kind: 'answered_in_terminal', text } : { kind: 'changed' }, send: undefined }
    }),
    ...open.map((ask): DockCard => ({ ask, phase: { kind: 'open' }, send: sends.get(dockKey(paneKey, ask.id)) })),
  ]
}
