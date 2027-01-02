// spa/src/lib/conversations/send-refusal.ts — why the terminal route did not send (deck-send-lingering P2b): one table from the daemon's reason to its
// words and to what may be done about it. The words are keys in the locale files; the codes are never shown.
import type { SendOutcome } from './send'

/** A 「重置後送出」: `expectedInput` is the composer text the person was shown (none for a scrolled terminal). */
export interface Reset { expectedInput?: string }

interface Row {
  tone?: 'warn'
  /** The person can put it right in the terminal. */
  terminal?: true
  /** `input`: only with the whole composer text to compare against. `plain`: nothing to compare. */
  reset?: 'input' | 'plain'
}

const ROWS: Record<string, Row> = {
  input_not_empty: { terminal: true, reset: 'input' },
  input_has_attachment: { terminal: true },
  pane_busy: { terminal: true, reset: 'plain' },
  waiting: { terminal: true },
  dialog_open: { terminal: true },
  not_claude: { terminal: true },
  not_in_front: { terminal: true },
  no_owner_yet: { terminal: true },
  tmux_unavailable: { terminal: true },
  generation: {},
  owner_changed: {},
  busy: { tone: 'warn' },
  not_running: { tone: 'warn' }, // an interrupt that found no turn running
  interrupt_failed: { tone: 'warn' }, // the mod's interrupt call threw: the turn may still run
  text_left_in_terminal: { tone: 'warn' },
}

const rowOf = (reason: string): Row | undefined => (Object.hasOwn(ROWS, reason) ? ROWS[reason] : undefined)

/** The composer text worth showing, and so worth clearing: one of only blank characters cannot be seen. */
export const shownInput = (input: string | undefined): string | undefined => (input?.trim() ? input : undefined)

/** The words for a refusal or a `failed` stage. `input`: the composer text is shown under them. */
export function refusalMessage(reason: string, input?: string): { key: string; tone: 'warn' | 'error' } {
  const row = rowOf(reason)
  if (!row) return { key: 'deck.send.refused_other', tone: 'error' }
  return { key: `deck.send.refused.${reason}${reason === 'input_not_empty' && shownInput(input) ? '_shown' : ''}`, tone: row.tone ?? 'error' }
}

/** What the refused bubble offers besides dismiss. `canReset`: the host declares the reset route and the pane knows its conversation. */
export function actionsOf(o: Extract<SendOutcome, { kind: 'refused' }>, canReset: boolean): { reset?: Reset; terminal: boolean; retry: boolean } {
  const row = rowOf(o.reason)
  let reset: Reset | undefined
  if (canReset && row?.reset === 'plain') reset = {}
  if (canReset && row?.reset === 'input' && shownInput(o.input) && !o.inputTruncated) reset = { expectedInput: o.input }
  return { ...(reset ? { reset } : {}), terminal: row?.terminal === true, retry: !reset }
}
