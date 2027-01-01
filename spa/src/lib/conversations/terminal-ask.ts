// spa/src/lib/conversations/terminal-ask.ts — a question with no open card (#4634): the terminal's dialog is up but no approval
// carries it, so after a moment the dock draws it read-only. One value feeds the card, the placeholder and the quick replies.
import { useEffect, useState } from 'react'
import type { DeckFooterContext } from '../../components/deck/footer-context'
import { openAsks, parseAsk, type OpenAsk } from './asks'
import type { ConversationDoc } from './model'
import type { StepItem } from './types'

/** Covers the two gaps that close by themselves: the dialog is up before its card opens, and a card closes before the answer is written. */
export const TERMINAL_ASK_HOLD_MS = 3000

/** The ask as it stands now (before the hold): connected, at the end, `waiting`, no open card, and the last running step is the question. */
export function terminalWaitingAsk(doc: ConversationDoc): OpenAsk | null {
  // Detached, the last turn held is not the current one.
  if (!doc.approvalsKnown || doc.detached || doc.header?.status !== 'waiting' || openAsks(doc.approvals).length > 0) return null
  // The LAST running step of any kind: one running after the question may be what is waited on (a permission), and the question an old one.
  const step = doc.turns.at(-1)?.items.filter((i): i is StepItem => i.type === 'step' && (i as StepItem).status === 'running').at(-1)
  // By tool name: another tool's input may carry `questions` too, and it waiting is a permission prompt, not a question.
  if (step?.tool !== 'AskUserQuestion') return null
  // Read as an approval's payload is (the same untrusted shape); the prefix keeps its id apart from any approval's.
  return parseAsk({ id: `terminal:${step.id}`, kind: 'hook_ask', payload: { tool_use_id: step.id, terminal_only: true, questions: step.question?.questions } })
}

/** `ask` once the same one has stood for the whole hold; null at once when it goes or another takes its place. */
export function useHeldAsk(ask: OpenAsk | null): OpenAsk | null {
  const id = ask?.id ?? null
  const [held, setHeld] = useState<string | null>(null)
  useEffect(() => {
    if (id === null) return
    const timer = setTimeout(() => setHeld(id), TERMINAL_ASK_HOLD_MS)
    return () => { clearTimeout(timer); setHeld(null) }
  }, [id])
  return held === id ? ask : null
}

/** The footer context with the held ask in it. A worker has no terminal view to answer in: its context is left as it is. */
export function withTerminalAsk(ctx: DeckFooterContext, ask: OpenAsk | null): DeckFooterContext {
  if (!ask || !ctx.onSwitchToTerminal) return ctx
  return { ...ctx, terminalAsk: ask, asking: true, askingInTerminal: true }
}
