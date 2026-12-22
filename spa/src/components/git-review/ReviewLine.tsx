// spa/src/components/git-review/ReviewLine.tsx — the one line under the changes panel's control row: the branch's pull request and its
// checks. Reads the review memory only; the hook that asks lives in ChangesPanel.
import { useState, type MouseEvent } from 'react'
import { Check, CircleNotch, GitMerge, GitPullRequest, X } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { useReview } from '../../lib/git-review/review-memory'
import { appLinkDeps, openLinkByClick } from '../../lib/link-open'

/** The errors with a sentence of their own. Any other one reads "unreadable"; a remote that is not GitHub draws nothing. */
const OWN_LINE = new Set(['cli_missing', 'cli_unauthenticated', 'rate_limited'])

/** A link only for an https url; anything else (an empty one included) is plain text. */
function Linked({ url, title, className, children }: { url: string; title?: string; className?: string; children: string }) {
  if (typeof url !== 'string' || !url.startsWith('https://')) return <span title={title} className={`text-text-primary ${className ?? ''}`}>{children}</span>
  const open = (e: MouseEvent) => { e.preventDefault(); openLinkByClick(url, e, appLinkDeps) }
  return <a href={url} title={title} onClick={open} className={`cursor-pointer text-accent hover:underline ${className ?? ''}`}>{children}</a>
}

/** `at` is the place the panel shows now (`reviewPlace` of its status). */
export function ReviewLine({ memoryKey, at }: { memoryKey: string; at: string | undefined }) {
  const t = useI18nStore((s) => s.t)
  const [open, setOpen] = useState(false)
  const kept = useReview(memoryKey)
  // checked here and not only when the hook asks: that is an effect, one painted frame after the status that names the new branch
  const state = kept?.at === at ? kept : undefined
  const pr = state?.review?.pr
  if (!pr) {
    const e = state?.error
    const k = !e || e === 'remote_unsupported' ? null : OWN_LINE.has(e) ? e : 'unreadable'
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
      </div>
      {open && failing.length > 0 && (
        <ul className="pl-[22px] text-xs text-text-primary">
          {failing.map((f, i) => <li key={i} className="truncate"><Linked url={f.url} title={f.name}>{f.name}</Linked></li>)}
        </ul>
      )}
    </div>
  )
}
