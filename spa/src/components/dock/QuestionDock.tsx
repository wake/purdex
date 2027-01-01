// spa/src/components/dock/QuestionDock.tsx — the dock (U3 spec §7, plan D8): the open question of the conversation as one card above
// the input, shared by the deck and the chat. Questions only (a `hook_ask`; permission prompts are P8b). Every card is bound to
// its approval: when it closes or changes the card locks at once, with no queued taps and no retry. What the reader has picked or
// typed lives in `dock-memory` (the dock unmounts with its tab; the question is still open when they return).
import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { ChatCircleDots, Check } from '@phosphor-icons/react'
import { answerAsk, buildAnswers, checkReply, replyToAsk, type AskDecideResult, type OpenAsk, type ReplyRefusal } from '../../lib/conversations/asks'
import { dockKey, dockSignature, readDockDraft, writeDockDraft, type DockDraft } from '../../lib/conversations/dock-memory'
import { beginDockSend, dismissDockFailure, endDockSend, showDockFailure } from '../../lib/conversations/dock-send-memory'
import { noteDeckPane } from '../../lib/conversations/fold-memory'
import { selectAskChatV1, useNexHostStore } from '../../stores/useNexHostStore'
import { useI18nStore } from '../../stores/useI18nStore'
import type { DeckFooterContext } from '../deck/footer-context'
import { useDockCards, type DockCard } from './useDockCards'

const REPLY_REFUSAL_KEY: Record<ReplyRefusal, string> = {
  empty: 'deck.dock.reply_empty', too_long: 'deck.dock.reply_too_long', bad_characters: 'deck.dock.reply_bad',
}

export function QuestionDock({ ctx }: { ctx: DeckFooterContext }) {
  const cards = useDockCards(ctx.paneKey, `${ctx.hostId}\0${ctx.sessionId}`, ctx.approvals, ctx.approvalsKnown, ctx.items)
  const askChat = useNexHostStore(selectAskChatV1(ctx.hostId))
  useEffect(() => noteDeckPane(ctx.paneKey), [ctx.paneKey])
  const t = useI18nStore((s) => s.t)
  // The card-less ask stands in only when there is no card at all (a closing one's note included), and leaves none behind.
  const card: DockCard | undefined = cards[0] ?? (ctx.terminalAsk && { ask: ctx.terminalAsk, phase: { kind: 'open' }, send: undefined })
  if (!card) return null
  return (
    <div data-testid="question-dock" data-question-dock className="flex min-h-0 flex-col border-t border-border-subtle px-3 pt-2">
      {/* re-keyed by approval and by its questions: a card for another request (or the same id asked anew) is another card, with its own draft */}
      <AskCard key={`${card.ask.id}\0${dockSignature(card.ask.questions)}`} card={card} ctx={ctx} askChat={askChat} />
      {cards.length > 1 && <div data-testid="dock-more" className="mt-1 shrink-0 deck-t-down text-text-muted">{t('deck.dock.more', { n: cards.length - 1 })}</div>}
    </div>
  )
}

interface CardProps {
  card: DockCard
  ctx: DeckFooterContext
  askChat: boolean
}

function AskCard({ card, ctx, askChat }: CardProps) {
  const t = useI18nStore((s) => s.t)
  const { ask, phase, send } = card
  const pending = send?.state === 'sending'
  const key = dockKey(ctx.paneKey, ask.id)
  const [draft, setDraft] = useState<DockDraft>(() => readDockDraft(key, ask.questions))
  const [refusal, setRefusal] = useState<ReplyRefusal | null>(null) // of the reply as typed: nothing was sent
  const sig = dockSignature(ask.questions)
  const failed = send?.state === 'failed' && (send.sig === null || send.sig === sig) ? send.failure : null
  useEffect(() => { if (send?.state === 'failed') showDockFailure(key, sig) }, [send, key, sig])
  const scroll = useRef<HTMLDivElement>(null)
  const update = (next: DockDraft) => { setDraft(next); writeDockDraft(key, next); setRefusal(null); dismissDockFailure(key) }

  if (phase.kind === 'changed') {
    return <Shell><div data-testid="dock-locked" role="status" className="min-h-0 overflow-y-auto py-2 deck-t-up text-text-muted">{t('deck.dock.changed')}</div></Shell>
  }
  if (phase.kind === 'answered_in_terminal') {
    return <Shell><div data-testid="dock-answered-terminal" role="status" className="min-h-0 overflow-y-auto py-2 deck-t-up text-text-muted">{t('deck.dock.answered_terminal', { text: phase.text })}</div></Shell>
  }

  const readOnly = ask.terminalOnly || failed?.reason === 'terminal_only'
  const rejected = failed?.reason === 'rejected' ? failed.message : '' // the daemon's own words; the card stays open to be fixed
  const failure = refusal ? REPLY_REFUSAL_KEY[refusal] : failed?.reason === 'network' ? 'deck.dock.err_network' : failed?.reason === 'failed' ? 'deck.dock.err_failed' : null
  const answers = buildAnswers(ask.questions, draft.picks)
  // one question at a time; a read-only card has nothing to page through and lists them all
  const paged = !readOnly && ask.questions.length > 1
  const last = !paged || draft.page === ask.questions.length - 1
  const pageAnswered = buildAnswers([ask.questions[draft.page]], [draft.picks[draft.page]]) !== null
  // only the person's own page turn moves the focus (the button under it may go off or away): the new question is drawn first
  const turn = (by: number) => {
    flushSync(() => update({ ...draft, page: draft.page + by }))
    const box = scroll.current
    const control = box?.querySelector<HTMLElement>('[data-testid="dock-option"], [data-testid="dock-other"]')
    if (!box || !control) return
    // below what can be seen: the question takes it, so no key lands on an option nobody sees
    const seen = control.getBoundingClientRect().bottom <= box.getBoundingClientRect().bottom
    ;(seen ? control : box.querySelector<HTMLElement>('[data-testid="dock-question"]'))?.focus({ preventScroll: true })
  }

  const settle = async (decide: () => Promise<AskDecideResult>) => {
    setRefusal(null)
    beginDockSend(key) // before the send: the approval's close can outrun the answer, and it must read as ours
    endDockSend(key, await decide()) // kept outside the card: by now it may be unmounted, or another one
  }
  const submit = () => { if (answers && !pending) void settle(() => answerAsk(ctx.hostId, ask.id, answers)) }
  const sendReply = () => {
    if (pending) return
    const r = checkReply(draft.reply)
    if (!r.ok) { setRefusal(r.reason); return }
    void settle(() => replyToAsk(ctx.hostId, ask.id, r.text))
  }

  return (
    <Shell>
      <div className="mb-2 flex shrink-0 items-center gap-2 deck-t-up font-medium text-text-primary">
        <ChatCircleDots size={16} weight="fill" className="shrink-0 text-accent" />
        <span>{t('deck.dock.title')}</span>
        {paged && !draft.replying && (
          <span data-testid="dock-page" role="img" aria-label={t('deck.dock.page_label', { n: draft.page + 1, total: ask.questions.length })} className="ml-auto deck-t-down text-text-muted">
            {t('deck.dock.page', { n: draft.page + 1, total: ask.questions.length })}
          </span>
        )}
      </div>
      {/* only this scrolls; keyed by page, so a new question starts at its top */}
      <div ref={scroll} key={draft.page} data-testid="dock-scroll" className="min-h-0 overflow-y-auto">
        {readOnly ? <ReadOnlyQuestions ask={ask} /> : draft.replying ? null : (
          <Questions ask={ask} draft={draft} disabled={pending} onChange={update} />
        )}
        {draft.replying && !readOnly && (
          <textarea
            data-testid="dock-reply" value={draft.reply} rows={3} disabled={pending} placeholder={t('deck.dock.reply_placeholder')} aria-label={t('deck.dock.reply_placeholder')}
            onChange={(e) => update({ ...draft, reply: e.target.value })}
            className="mb-2 w-full resize-none rounded border border-border-subtle bg-surface-primary px-2 py-1 deck-t-up text-text-primary"
          />
        )}
      </div>
      {readOnly && <div data-testid="dock-terminal-only" className="mb-2 shrink-0 deck-t-down text-text-muted">{t('deck.dock.terminal_only')}</div>}
      {rejected && <div data-testid="dock-rejected" role="alert" title={rejected} className="mb-1 line-clamp-3 shrink-0 deck-t-down text-status-error">{rejected}</div>}
      {failure && <div data-testid="dock-failure" role="alert" className="mb-1 shrink-0 deck-t-down text-status-error">{t(failure)}</div>}
      <div className="flex shrink-0 flex-wrap items-center gap-2 pb-2">
        {readOnly ? (
          <button type="button" data-testid="dock-open-terminal" onClick={ctx.onSwitchToTerminal} className={BTN_PRIMARY}>{t('deck.dock.open_terminal')}</button>
        ) : draft.replying ? (
          <>
            <button type="button" data-testid="dock-send-reply" disabled={pending} onClick={sendReply} className={BTN_PRIMARY}>{t('deck.dock.reply_send')}</button>
            <button type="button" data-testid="dock-back" disabled={pending} onClick={() => update({ ...draft, replying: false })} className={BTN}>{t('deck.dock.back')}</button>
          </>
        ) : (
          <>
            {paged && draft.page > 0 && <button type="button" data-testid="dock-prev" disabled={pending} onClick={() => turn(-1)} className={BTN}>{t('deck.dock.prev')}</button>}
            {last ? (
              <button type="button" data-testid="dock-submit" disabled={!answers || pending} onClick={submit} className={BTN_PRIMARY}>{t('deck.dock.submit')}</button>
            ) : (
              <button type="button" data-testid="dock-next" disabled={!pageAnswered || pending} onClick={() => turn(1)} className={BTN_PRIMARY}>{t('deck.dock.next')}</button>
            )}
            {askChat && <button type="button" data-testid="dock-chat" disabled={pending} onClick={() => update({ ...draft, replying: true })} className={BTN}>{t('deck.dock.chat')}</button>}
          </>
        )}
        {!readOnly && <button type="button" data-testid="dock-terminal" onClick={ctx.onSwitchToTerminal} className={BTN}>{t('deck.dock.terminal')}</button>}
      </div>
    </Shell>
  )
}

const BTN = 'rounded border border-border-subtle px-3 py-1 deck-t-down text-text-secondary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50'
const BTN_PRIMARY = 'rounded bg-accent px-3 py-1 deck-t-down text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50'

function Shell({ children }: { children: React.ReactNode }) {
  return <div data-testid="dock-card" className="flex min-h-0 flex-col rounded-lg border border-accent/40 bg-surface-secondary px-3 pt-2">{children}</div>
}

function ReadOnlyQuestions({ ask }: { ask: OpenAsk }) {
  return (
    <div className="mb-2 space-y-2">
      {ask.questions.map((q, i) => (
        <div key={i} data-testid="dock-question">
          {q.header && <div className="deck-t-down text-text-muted">{q.header}</div>}
          <div className="deck-t-up text-text-primary">{q.question}</div>
          <ul className="deck-t-down text-text-secondary">{q.options.map((o, oi) => <li key={oi}>· {o.label}</li>)}</ul>
        </div>
      ))}
    </div>
  )
}

function Questions({ ask, draft, disabled, onChange }: { ask: OpenAsk; draft: DockDraft; disabled: boolean; onChange: (d: DockDraft) => void }) {
  const t = useI18nStore((s) => s.t)
  const setPick = (i: number, pick: DockDraft['picks'][number]) => onChange({ ...draft, picks: draft.picks.map((p, j) => (j === i ? pick : p)) })
  const i = draft.page
  const q = ask.questions[i]
  const pick = draft.picks[i]
  const toggle = (label: string) => {
    const on = pick.chosen.includes(label)
    const chosen = q.multiple ? (on ? pick.chosen.filter((c) => c !== label) : [...pick.chosen, label]) : (on ? [] : [label])
    // a single-select answers with one thing: picking an option drops the free text, typing free text drops the pick
    setPick(i, { chosen, other: q.multiple ? pick.other : '' })
  }
  return (
    <div className="mb-2">
      <div data-testid="dock-question" tabIndex={-1} role={q.multiple ? 'group' : 'radiogroup'} aria-label={q.question}>
        {q.header && <div className="deck-t-down text-text-muted">{q.header}</div>}
        <div className="deck-t-up text-text-primary">{q.question}{q.multiple && <span className="ml-1 deck-t-down text-text-muted">{t('deck.dock.multi')}</span>}</div>
        <div className="mt-1 flex flex-col gap-1">
          {q.options.map((o, oi) => {
            const on = pick.chosen.includes(o.label)
            return (
              <button
                key={oi} type="button" data-testid="dock-option" data-chosen={on} role={q.multiple ? 'checkbox' : 'radio'} aria-checked={on} disabled={disabled} onClick={() => toggle(o.label)}
                className={`flex items-center gap-2 rounded border px-2 py-1 text-left deck-t-up ${on ? 'border-accent bg-accent/10 text-text-primary' : 'border-border-subtle text-text-secondary hover:text-text-primary'}`}
              >
                {q.multiple ? (
                  <span data-testid="dock-mark" data-shape="check" className="flex h-4 w-4 shrink-0 items-center justify-center rounded border border-border-subtle">{on && <Check size={10} weight="bold" />}</span>
                ) : (
                  <span data-testid="dock-mark" data-shape="radio" className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-border-subtle">{on && <span className="h-2 w-2 rounded-full bg-accent" />}</span>
                )}
                <span>{o.label}{o.description && <span className="ml-1 deck-t-down text-text-muted">— {o.description}</span>}</span>
              </button>
            )
          })}
          <input
            type="text" data-testid="dock-other" value={pick.other} disabled={disabled} placeholder={t('deck.dock.other')} aria-label={t('deck.dock.other')}
            onChange={(e) => setPick(i, { chosen: q.multiple ? pick.chosen : [], other: e.target.value })}
            className="rounded border border-border-subtle bg-surface-primary px-2 py-1 deck-t-up text-text-primary"
          />
        </div>
      </div>
    </div>
  )
}
