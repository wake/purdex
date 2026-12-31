// spa/src/components/git-review/ReviewLine.tsx — the one line under the changes panel's control row: the branch's pull request and its
// checks. Reads the review memory only; the hook that asks lives in ChangesPanel.
import { useContext, useState, type MouseEvent } from 'react'
import { Check, CircleNotch, GitMerge, GitPullRequest, PaperPlaneRight, X } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { selectGitReviewFeedbackV1, useNexHostStore } from '../../stores/useNexHostStore'
import { closeFeedback, feedbackTaken, openFeedback, useReview } from '../../lib/git-review/review-memory'
import { buildFeedback } from '../../lib/git-review/feedback-message'
import { sendFeedback, useReviewSend } from '../../lib/git-review/send-review'
import { appLinkDeps, openLinkByClick } from '../../lib/link-open'
import { ConversationHostContext } from '../deck/conversation-host'

/** The errors with a sentence of their own. Any other one reads "unreadable"; a remote that is not GitHub draws nothing. */
const OWN_LINE = new Set(['cli_missing', 'cli_unauthenticated', 'rate_limited'])

/** A link only for an https url; anything else (an empty one included) is plain text. */
function Linked({ url, title, className, children }: { url: string; title?: string; className?: string; children: string }) {
  const hostId = useContext(ConversationHostContext)
  if (typeof url !== 'string' || !url.startsWith('https://')) return <span title={title} className={`text-text-primary ${className ?? ''}`}>{children}</span>
  const open = (e: MouseEvent) => { e.preventDefault(); openLinkByClick(url, e, appLinkDeps, hostId) }
  return <a href={url} title={title} onClick={open} className={`cursor-pointer text-accent hover:underline ${className ?? ''}`}>{children}</a>
}

/** The error's sentence key: an error of its own, or "unreadable"; none for a remote that is not GitHub. */
const errorLine = (e: string | undefined): string | null => (!e || e === 'remote_unsupported' ? null : OWN_LINE.has(e) ? e : 'unreadable')

/** A line that is only a link is one; the rest is text. */
function Body({ text }: { text: string }) {
  return <>{text.split('\n').map((l, i) => (
    <span key={i}>{i > 0 && '\n'}{/^https:\/\/\S+$/.test(l) ? <Linked url={l}>{l}</Linked> : l}</span>
  ))}</>
}

/** Where the feedback goes: the pane's conversation. `canSend`: the conversation can take a message now. */
export interface FeedbackTarget { paneKey: string; hostId: string; sessionId: string; canSend: boolean }

/** `at` is the place the panel shows now (`reviewPlace` of its status). Without a `target` the line cannot send feedback back. */
export function ReviewLine({ memoryKey, at, target }: { memoryKey: string; at: string | undefined; target?: FeedbackTarget }) {
  const t = useI18nStore((s) => s.t)
  const [open, setOpen] = useState(false)
  const kept = useReview(memoryKey)
  const supported = useNexHostStore(selectGitReviewFeedbackV1(target?.hostId ?? ''))
  const sending = useReviewSend(target?.sessionId ?? '').sending
  // checked here and not only when the hook asks: that is an effect, one painted frame after the status that names the new branch
  const state = kept?.at === at ? kept : undefined
  const pr = state?.review?.pr
  const fb = state?.feedback
  const messages = fb?.data ? buildFeedback(fb.data) : []
  if (!pr) {
    const k = errorLine(state?.error)
    return k ? <div className="text-xs text-text-muted">{t(`changes.review.error.${k}`)}</div> : null
  }
  const checks = state.review?.checks
  const kind = pr.state === 'open' && pr.draft ? 'draft' : pr.state
  const label = t(`changes.review.state.${kind}`)
  const Icon = kind === 'merged' ? GitMerge : GitPullRequest
  const tone = { open: 'text-status-success-text', draft: 'text-text-muted', merged: 'text-accent', closed: 'text-status-error-text' }[kind]
  const count = (n: number, key: string, color: string, Icon: typeof Check) => n > 0 && (
    <span aria-label={t(key, { n })} title={t(key, { n })} className={`flex items-center gap-0.5 ${color}`}><Icon size={14} />{n}</span>
  )
  const failing = checks?.failing ?? []
  const off = !target?.canSend || sending || fb?.loading === true
  const errorKey = errorLine(fb?.error)
  const taken = fb?.taken ?? 0
  // The preview closes only when every message was taken; after a send that stopped half way it stays, and sends the rest.
  const send = () => {
    const data = fb?.data
    if (!target || !data) return
    void sendFeedback({ paneKey: target.paneKey, hostId: target.hostId, sessionId: target.sessionId, texts: messages.slice(taken) })
      .then((n) => feedbackTaken(memoryKey, data, taken + n, messages.length))
  }
  const fbLabel = t('changes.review.feedback.button')
  const failed = count(checks?.failed ?? 0, 'changes.review.failed', 'text-status-error-text', X)
  return (
    <div>
      <div className="flex items-center gap-2 text-xs">
        {/* the title is on the span: an svg's title attribute shows no tooltip */}
        <span role="img" aria-label={label} title={label} className={`flex shrink-0 ${tone}`}><Icon size={14} /></span>
        <Linked url={pr.url} className="shrink-0">{`#${pr.number}`}</Linked>
        <span title={pr.title} className="min-w-0 flex-1 truncate text-text-primary">{pr.title}</span>
        <span className="flex shrink-0 items-center gap-2 tabular-nums">
          {count(checks?.passed ?? 0, 'changes.review.passed', 'text-status-success-text', Check)}
          {failed && (failing.length > 0
            ? <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="cursor-pointer hover:underline">{failed}</button>
            : failed)}
          {count(checks?.pending ?? 0, 'changes.review.pending', 'text-status-warning-text', CircleNotch)}
        </span>
        {target && supported && (
          <button type="button" aria-label={fbLabel} title={fbLabel} aria-busy={fb?.loading === true} disabled={off} onClick={() => openFeedback(memoryKey, target.hostId, target.sessionId)}
            className="flex shrink-0 cursor-pointer text-text-muted hover:text-text-primary disabled:cursor-default disabled:opacity-50 disabled:hover:text-text-muted">
            {fb?.loading ? <CircleNotch size={14} className="animate-spin" /> : <PaperPlaneRight size={14} />}
          </button>
        )}
      </div>
      {open && failing.length > 0 && (
        <ul className="pl-[22px] text-xs text-text-primary">
          {failing.map((f, i) => <li key={i} className="truncate"><Linked url={f.url} title={f.name}>{f.name}</Linked></li>)}
        </ul>
      )}
      {/* There from the press on, so that a screen reader reads the answer out when it is in: the error, that there is nothing, or how
          many messages are left to send. The messages themselves are other people's words and are not read out unasked. */}
      {fb && (
        <div role="status" className="pl-[22px] text-xs text-text-muted">
          {!fb.loading && (fb.error !== undefined ? <div className="pt-1">{t(`changes.review.error.${errorKey ?? 'unreadable'}`)}</div>
            : messages.length === 0 ? <div className="pt-1">{t('changes.review.feedback.empty')}</div>
              : <span className="sr-only">{t('changes.review.feedback.ready', { n: messages.length - taken })}</span>)}
        </div>
      )}
      {fb && !fb.loading && (
        <div className="space-y-1 pl-[22px] pt-1 text-xs">
          {messages.length > 0 && (
            <div className="max-h-64 space-y-1 overflow-y-auto">
              {messages.map((m, i) => <pre key={i} className={`whitespace-pre-wrap break-words text-xs text-text-primary ${i < taken ? 'opacity-50' : ''}`}><Body text={m} /></pre>)}
            </div>
          )}
          <div className="flex gap-2">
            {messages.length > 0 && (
              <button type="button" disabled={off} aria-busy={sending} onClick={send} className="cursor-pointer rounded bg-accent px-2 py-0.5 text-white disabled:cursor-default disabled:opacity-50">{t('changes.review.feedback.send')}</button>
            )}
            <button type="button" disabled={sending} onClick={() => closeFeedback(memoryKey)} className="cursor-pointer text-text-muted hover:text-text-primary disabled:cursor-default disabled:opacity-50 disabled:hover:text-text-muted">{t('changes.review.feedback.cancel')}</button>
          </div>
        </div>
      )}
    </div>
  )
}
