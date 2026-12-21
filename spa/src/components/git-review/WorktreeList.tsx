// spa/src/components/git-review/WorktreeList.tsx — the repo's worktrees, opened under the control row by the branch name (spec §4.2).
// Read only, so a plain list and not a menu. Mounted while open: asked on every opening, and the answer lives here only.
import { useEffect, useState } from 'react'
import { Check, Lock } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { ConversationApiError } from '../../lib/conversations/api'
import { fetchGitWorktrees, type GitWorktree } from '../../lib/git-review/api'
import { errorKey } from './error-text'

type Result = { list: GitWorktree[] } | { error: string }

/** The caller re-keys it by the conversation. */
export function WorktreeList({ hostId, sessionId }: { hostId: string; sessionId: string }) {
  const t = useI18nStore((s) => s.t)
  const [result, setResult] = useState<Result | null>(null)
  useEffect(() => {
    const ac = new AbortController()
    fetchGitWorktrees(hostId, sessionId, ac.signal).then(
      (list) => { if (!ac.signal.aborted) setResult({ list }) },
      (e: unknown) => { if (!ac.signal.aborted) setResult({ error: e instanceof ConversationApiError ? e.code || 'unknown' : 'offline' }) },
    )
    return () => ac.abort()
  }, [hostId, sessionId])

  if (!result) return <div className="text-xs text-text-muted">{t('deck.loading')}</div>
  if ('error' in result) return <div className="text-xs text-status-error-text">{t(errorKey(result.error))}</div>
  return (
    // focusable: a repo can have dozens, and the keyboard has to be able to scroll them
    <ul aria-label={t('changes.worktrees')} tabIndex={0} className="max-h-48 overflow-y-auto rounded border border-border-subtle py-1 text-xs text-text-primary">
      {result.list.map((w) => (
        <li key={w.path} aria-current={w.current || undefined} title={w.branch ? `${w.branch}\n${w.path}` : w.path} className="flex items-center gap-2 px-2 py-0.5">
          <span className="flex w-3.5 shrink-0">{w.current && <Check size={14} />}</span>
          <span className="min-w-0 flex-1 truncate">{w.branch || w.path.split('/').filter(Boolean).pop() || w.path}</span>
          {w.locked && <Lock size={12} aria-label={t('changes.locked')} className="shrink-0 text-text-muted" />}
          {w.changed !== null && <span className="shrink-0 tabular-nums text-text-muted">{w.changed}</span>}
        </li>
      ))}
    </ul>
  )
}
