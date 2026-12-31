// spa/src/lib/conversations/dock-memory.ts — what the reader has typed into an open question card (U3 plan D8): the picked
// options, the 「其他」 text, and the reply in words. The dock unmounts with its tab, and the question is still open when the
// reader comes back, so this lives outside the component, keyed by pane and approval (a card is bound to its approval id).
// Memory only; a card that closes forgets its entry.
import type { AskQuestion, Pick } from './asks'
import { forgetDockSendsOfPane } from './dock-send-memory'

export interface DockDraft {
  picks: Pick[]
  /** The card is in 「改成跟 agent 聊聊」 mode. */
  replying: boolean
  reply: string
  /** Which question the card shows. */
  page: number
  /** `dockSignature` of the questions this was typed against. */
  sig: string
}

const drafts = new Map<string, DockDraft>()

export const dockKey = (paneKey: string, approvalId: string): string => `${paneKey}\0${approvalId}`

/** What makes it the same card under one approval id (question-dock pages spec §2.4). */
export const dockSignature = (questions: readonly AskQuestion[]): string => JSON.stringify(questions.map((q) => [q.question, q.multiple, q.options.map((o) => o.label)]))

export const emptyDraft = (questions: readonly AskQuestion[]): DockDraft => ({ picks: questions.map(() => ({ chosen: [], other: '' })), replying: false, reply: '', page: 0, sig: dockSignature(questions) })

export function readDockDraft(key: string, questions: readonly AskQuestion[]): DockDraft {
  const d = drafts.get(key)
  if (!d || d.sig !== dockSignature(questions)) {
    drafts.delete(key) // a draft of replaced questions is void, even if the first ones come back
    return emptyDraft(questions)
  }
  return Number.isInteger(d.page) && d.page >= 0 && d.page < questions.length ? d : { ...d, page: 0 }
}

export function writeDockDraft(key: string, draft: DockDraft): void {
  drafts.set(key, draft)
}

export function forgetDockDraft(key: string): void {
  drafts.delete(key)
}

/** Forgets every draft of a pane, and what it sent (it closed). */
export function forgetDockDraftsOfPane(paneKey: string): void {
  for (const key of [...drafts.keys()]) if (key.startsWith(`${paneKey}\0`)) drafts.delete(key)
  forgetDockSendsOfPane(paneKey)
}
