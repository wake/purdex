// spa/src/components/git-review/ChangesPanel.tsx — the right panel's changes content (spec §4.2): the control row, the file list.
import { useMemo, useState } from 'react'
import { ArrowsClockwise } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { useReviewCommentsStore, type ReviewComment } from '../../stores/useReviewCommentsStore'
import { changesKey, readChanges, refreshChanges, setChangesScope, toggleChangesFile, useChanges } from '../../lib/git-review/changes-memory'
import { stepsDone } from '../../lib/git-review/steps-done'
import { placeComments } from '../../lib/git-review/comment-place'
import { sendReview, useReviewSend } from '../../lib/git-review/send-review'
import { reviewPlace } from '../../lib/git-review/review-memory'
import { adapterOf } from '../../lib/conversations/deck-adapter'
import { draftKey } from '../../lib/conversations/draft-memory'
import { outcomeMessage, type SendOutcome } from '../../lib/conversations/send'
import type { Capabilities } from '../../lib/conversations/types'
import type { GitScope } from '../../lib/git-review/api'
import type { PanelTurn } from '../../lib/conversations/panel-resolve'
import { useChangesRefresh } from '../../hooks/useChangesRefresh'
import { useGitReview } from '../../hooks/useGitReview'
import { ReviewLine } from './ReviewLine'
import { ChangeRow } from './ChangeRow'
import { CommentList } from './CommentList'
import { FilePath } from './FilePath'
import { SendReviewButton } from './SendReviewButton'
import { errorKey } from './error-text'
import { WorktreeList } from './WorktreeList'
import { FileDiff } from './FileDiff'

interface Props {
  paneKey: string
  /** `conversationBinding`: host + session id. */
  binding: string
  /** The pane is in front of its tab (not focus). */
  visible: boolean
  /** The conversation's header status. */
  status: string
  turns: PanelTurn[]
  /** REQUIRED. The conversation's live capabilities: whether a message can be sent. */
  capabilities: Capabilities | undefined
}

/** The two things only a comment send can run into (the lock, the storage) have words of their own; the rest are the input's. */
function sendNote(o: SendOutcome): { key: string; params?: Record<string, string | number>; tone: 'ok' | 'warn' | 'error' } {
  if (o.kind === 'busy') return { key: 'changes.comment.not_sent_busy', tone: 'warn' }
  if (o.kind === 'rejected' && o.code === 'storage') return { key: 'changes.comment.not_sent_storage', tone: 'error' }
  return outcomeMessage(o)
}
const TONE = { ok: 'text-text-muted', warn: 'text-status-warning-text', error: 'text-status-error-text' }

export function ChangesPanel({ paneKey, binding, visible, status, turns, capabilities }: Props) {
  const t = useI18nStore((s) => s.t)
  const [hostId, sessionId] = binding.split('\0')
  const key = changesKey(paneKey, binding)
  useChangesRefresh({ key, hostId, sessionId, visible, running: status === 'running', stepsDone: stepsDone(turns) })
  const state = useChanges(key)
  const askReviewAgain = useGitReview({ key, hostId, sessionId, visible, status: state?.status })
  const [listOpen, setListOpen] = useState(false)
  const scope = state?.scope ?? 'uncommitted'
  const shown = state?.status
  const busy = state?.loading === true || state?.fileLoading === true
  const mine = useReviewCommentsStore((c) => c.byConversation[sessionId]?.comments)
  // Waiting to go out: saved, not open for editing, not sent. A file that is not in the list (another range, a cut list, no status yet) has its comments listed at the end.
  const { unsent, elsewhere } = useMemo(() => {
    const inList = new Set(shown?.files.map((f) => f.path))
    const unsent = new Map<string, number>()
    const outside = new Map<string, ReviewComment[]>()
    for (const c of mine ?? []) {
      if (c.body !== '' && c.draft === undefined && c.sentAt === undefined) unsent.set(c.path, (unsent.get(c.path) ?? 0) + 1)
      if (!inList.has(c.path)) outside.set(c.path, [...(outside.get(c.path) ?? []), c])
    }
    const elsewhere = [...outside].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, list]) => ({ path, list: [...list].sort((a, b) => a.line - b.line) }))
    return { unsent, elsewhere }
  }, [mine, shown])
  const send = useReviewSend(sessionId)
  const waiting = [...unsent.values()].reduce((a, b) => a + b, 0)
  // The open file's comments go by where its lines are now; every other file's by the line they were left on
  const startSend = () => {
    const open = readChanges(key)
    const file = open?.file
    const now = new Map<string, number>()
    if (open?.expanded && file?.kind === 'text') {
      for (const [line, list] of placeComments((mine ?? []).filter((c) => c.path === open.expanded), file.modified ?? '').at) for (const c of list) now.set(c.id, line)
    }
    void sendReview({ paneKey, hostId, sessionId, lineOf: (c) => now.get(c.id) ?? c.line })
  }
  const note = send.note ? sendNote(send.note.outcome) : null
  const branch = shown ? shown.branch || shown.rev.slice(0, 8) : ''
  const choose = (s: GitScope) => { setChangesScope(key, s); refreshChanges(key, hostId, sessionId) }
  const seg = (s: GitScope, text: string) => (
    <button type="button" aria-pressed={scope === s} onClick={() => scope !== s && choose(s)}
      className={`cursor-pointer px-2 py-0.5 ${scope === s ? 'bg-surface-hover text-text-primary' : 'text-text-muted hover:text-text-primary'}`}>{text}</button>
  )
  return (
    <div data-testid="changes-panel" className="space-y-2">
      <div className="flex items-center gap-2 text-xs">
        {shown
          ? <button type="button" title={branch} aria-expanded={listOpen} onClick={() => setListOpen((o) => !o)} className="min-w-0 flex-1 cursor-pointer truncate text-left text-text-primary hover:underline">{branch}</button>
          : <span className="flex-1" />}
        {state?.base && (
          <div className="flex shrink-0 overflow-hidden rounded border border-border-subtle">{seg('uncommitted', t('changes.uncommitted'))}{seg('base', state.base)}</div>
        )}
        <SendReviewButton paneKey={paneKey} hostId={hostId} sessionId={sessionId} capabilities={capabilities} count={waiting} sending={send.sending} onSend={startSend} />
        <button type="button" aria-label={t('changes.refresh')} aria-busy={busy} onClick={() => { askReviewAgain(); refreshChanges(key, hostId, sessionId) }}
          className="flex shrink-0 cursor-pointer text-text-muted hover:text-text-primary">
          <ArrowsClockwise size={14} className={busy ? 'animate-spin' : undefined} />
        </button>
      </div>
      <ReviewLine memoryKey={key} at={state?.status && reviewPlace(state.status)} target={{ paneKey, hostId, sessionId, canSend: adapterOf(draftKey(paneKey, hostId, sessionId))?.canSend(capabilities) === true }} />
      {note && <div role="status" className={`text-xs ${TONE[note.tone]}`}>{t(note.key, note.params)}</div>}
      {shown && listOpen && visible && <WorktreeList key={binding} hostId={hostId} sessionId={sessionId} />}
      {state?.error && <div data-testid="changes-error" className="text-xs text-status-error-text">{t(errorKey(state.error))}</div>}
      {shown && (shown.files.length === 0
        ? !state?.error && <div className="text-sm text-text-muted">{t('changes.empty')}</div>
        : <ul>{shown.files.map((f) => <ChangeRow key={f.path} file={f} comments={unsent.get(f.path)} expanded={state?.expanded === f.path} onToggle={() => toggleChangesFile(key, hostId, sessionId, f.path)}>{state?.expanded === f.path && <FileDiff memoryKey={key} path={f.path} />}</ChangeRow>)}</ul>)}
      {shown?.truncated && <div className="text-xs text-text-muted">{t('changes.truncated')}</div>}
      {elsewhere.length > 0 && (
        <ul data-testid="comments-elsewhere">
          {elsewhere.map((e) => (
            <li key={e.path}>
              <div title={e.path} className="flex px-1 py-1 text-xs"><FilePath path={e.path} /></div>
              <CommentList sid={sessionId} comments={e.list} />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
