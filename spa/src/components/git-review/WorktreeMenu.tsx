// spa/src/components/git-review/WorktreeMenu.tsx — the branch name in the control row; opened, a read-only list of the repo's worktrees (spec §3.4).
// Asked on every opening, never remembered: the answer lives here only. Esc and the outside click are the shared Menu's.
import { useEffect, useRef, useState } from 'react'
import { Lock } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { ConversationApiError } from '../../lib/conversations/api'
import { fetchGitWorktrees, type GitWorktree } from '../../lib/git-review/api'
import { Menu, type MenuEntry } from '../Menu'
import { errorKey } from './error-text'

type Result = { list: GitWorktree[] } | { error: string }

export function WorktreeMenu({ hostId, sessionId, label }: { hostId: string; sessionId: string; label: string }) {
  const t = useI18nStore((s) => s.t)
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [result, setResult] = useState<Result | null>(null)

  // Closing, a new conversation and unmounting all cancel the request; its late answer is dropped by the same signal.
  useEffect(() => {
    if (!open) return
    const ac = new AbortController()
    fetchGitWorktrees(hostId, sessionId, ac.signal).then(
      (list) => { if (!ac.signal.aborted) setResult({ list }) },
      (e: unknown) => { if (!ac.signal.aborted) setResult({ error: e instanceof ConversationApiError ? e.code || 'unknown' : 'offline' }) },
    )
    return () => { ac.abort(); setResult(null) }
  }, [open, hostId, sessionId])

  const close = () => setOpen(false)
  const items: MenuEntry[] = !result ? [] : 'error' in result
    ? [{ id: 'error', label: t(errorKey(result.error)), disabled: true, onSelect: () => {} }]
    : result.list.map((w) => ({
      id: w.path, label: w.branch || w.path.split('/').filter(Boolean).pop() || w.path, title: w.path, checked: w.current,
      hint: w.changed === null ? undefined : String(w.changed), trailing: w.locked ? <Lock size={12} aria-label={t('changes.locked')} /> : undefined,
      onSelect: () => {},
    }))
  return (
    <>
      <button ref={trigger} type="button" aria-haspopup="menu" aria-expanded={open} aria-busy={open && !result} onClick={() => setOpen((o) => !o)}
        className="min-w-0 flex-1 cursor-pointer truncate text-left text-text-primary hover:underline">{label}</button>
      <Menu trigger={trigger} open={open && result !== null} onClose={close} items={items} label={t('changes.worktrees')} testId="worktree-menu" />
    </>
  )
}
