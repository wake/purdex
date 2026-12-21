// spa/src/components/git-review/CommentCard.tsx — one inline comment (spec §5.1): a box while it is open, its text with edit and delete once saved.
import { useLayoutEffect, useRef, type KeyboardEvent } from 'react'
import { Check, PencilSimple, Trash, X } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { useReviewCommentsStore, type ReviewComment } from '../../stores/useReviewCommentsStore'
import { normalizePrompt } from '../../lib/conversations/send-plan'
import { fits } from '../../lib/git-review/review-message'

interface Props {
  sid: string
  comment: ReviewComment
  /** The line it is shown at now; the larger of this and the saved line decides whether the text fits. */
  line: number
  /** After it was saved, cancelled or deleted: the caller puts the focus back where it came from. */
  onDone?: () => void
}

const ICON = 'flex cursor-pointer text-text-muted hover:text-text-primary disabled:cursor-default disabled:opacity-40 disabled:hover:text-text-muted'

export function CommentCard({ sid, comment, line, onDone }: Props) {
  const t = useI18nStore((s) => s.t)
  const act = useReviewCommentsStore.getState
  const open = comment.draft !== undefined
  const box = useRef<HTMLTextAreaElement>(null)
  const draft = comment.draft ?? ''

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    el.focus({ preventScroll: true }) // the editor is put in view by whoever opened the card, once the zone has its height
    el.setSelectionRange(el.value.length, el.value.length)
    // a Monaco zone may not be in the page yet in the commit that made the card
    if (document.activeElement !== el) requestAnimationFrame(() => el.focus())
  }, [open])

  const body = normalizePrompt(draft)
  const ok = fits({ path: comment.path, line: Math.max(line, comment.line), lineText: comment.lineText, body })
  const save = () => { if (!ok) return; act().save(sid, comment.id); onDone?.() }
  const cancel = () => { act().cancel(sid, comment.id); onDone?.() }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    e.stopPropagation() // the editor and the panel have keys of their own
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Escape') { e.preventDefault(); cancel() } else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save() }
  }
  // The editor and the panel listen for pointer and key events around the card: none of them is theirs
  const stop = { onMouseDown: (e: { stopPropagation(): void }) => e.stopPropagation(), onClick: (e: { stopPropagation(): void }) => e.stopPropagation() }

  if (open) {
    return (
      <div data-testid="comment-card" {...stop} className="mx-2 rounded border border-border-subtle bg-surface-elevated px-2 py-1 text-xs">
        <textarea ref={box} rows={1} value={draft} aria-label={t('changes.comment.placeholder')} onKeyDown={onKeyDown} onKeyUp={(e) => e.stopPropagation()}
          onChange={(e) => act().setDraft(sid, comment.id, e.target.value)}
          // it grows with its text, 8 lines at most: by CSS, since the card is first drawn in a zone Monaco has not shown yet, where nothing can be measured
          className="field-sizing-content block max-h-32 w-full resize-none overflow-y-auto bg-transparent leading-4 text-text-primary outline-none" />
        {!ok && <div className="text-status-error-text">{t('changes.comment.too_long')}</div>}
        <div className="flex justify-end gap-2">
          <button type="button" aria-label={t('changes.comment.cancel')} title={t('changes.comment.cancel')} onClick={cancel} className={ICON}><X size={14} /></button>
          <button type="button" aria-label={t('changes.comment.save')} title={t('changes.comment.save')} disabled={!ok} onClick={save} className={ICON}><Check size={14} /></button>
        </div>
      </div>
    )
  }
  const sent = comment.sentAt !== undefined
  return (
    <div data-testid="comment-card" {...stop} className={`group mx-2 flex items-start gap-2 rounded border border-border-subtle bg-surface-elevated px-2 py-1 text-xs ${sent ? 'opacity-60' : ''}`}>
      <div className="min-w-0 flex-1 whitespace-pre-wrap break-words leading-4 text-text-primary">{comment.body}</div>
      <div className="flex shrink-0 gap-2 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
        <button type="button" aria-label={t('changes.comment.edit')} title={t('changes.comment.edit')} onClick={() => act().edit(sid, comment.id)} className={ICON}><PencilSimple size={14} /></button>
        <button type="button" aria-label={t('changes.comment.delete')} title={t('changes.comment.delete')} onClick={() => { act().remove(sid, comment.id); onDone?.() }} className={ICON}><Trash size={14} /></button>
      </div>
      {sent && <Check size={14} aria-label={t('changes.comment.sent')} className="shrink-0 text-text-muted" />}
    </div>
  )
}
