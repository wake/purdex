// spa/src/components/git-review/ChangesPanel.tsx — the right panel's changes content (spec §4.2): the control row, the file list.
import { useState } from 'react'
import { ArrowsClockwise } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { changesKey, refreshChanges, setChangesScope, toggleChangesFile, useChanges } from '../../lib/git-review/changes-memory'
import { stepsDone } from '../../lib/git-review/steps-done'
import type { GitScope } from '../../lib/git-review/api'
import type { PanelTurn } from '../../lib/conversations/panel-resolve'
import { useChangesRefresh } from '../../hooks/useChangesRefresh'
import { ChangeRow } from './ChangeRow'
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
}

export function ChangesPanel({ paneKey, binding, visible, status, turns }: Props) {
  const t = useI18nStore((s) => s.t)
  const [hostId, sessionId] = binding.split('\0')
  const key = changesKey(paneKey, binding)
  useChangesRefresh({ key, hostId, sessionId, visible, running: status === 'running', stepsDone: stepsDone(turns) })
  const state = useChanges(key)
  const [listOpen, setListOpen] = useState(false)
  const scope = state?.scope ?? 'uncommitted'
  const shown = state?.status
  const busy = state?.loading === true || state?.fileLoading === true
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
        <button type="button" aria-label={t('changes.refresh')} aria-busy={busy} onClick={() => refreshChanges(key, hostId, sessionId)}
          className="flex shrink-0 cursor-pointer text-text-muted hover:text-text-primary">
          <ArrowsClockwise size={14} className={busy ? 'animate-spin' : undefined} />
        </button>
      </div>
      {shown && listOpen && visible && <WorktreeList key={binding} hostId={hostId} sessionId={sessionId} />}
      {state?.error && <div data-testid="changes-error" className="text-xs text-status-error-text">{t(errorKey(state.error))}</div>}
      {shown && (shown.files.length === 0
        ? !state?.error && <div className="text-sm text-text-muted">{t('changes.empty')}</div>
        : <ul>{shown.files.map((f) => <ChangeRow key={f.path} file={f} expanded={state?.expanded === f.path} onToggle={() => toggleChangesFile(key, hostId, sessionId, f.path)}>{state?.expanded === f.path && <FileDiff memoryKey={key} path={f.path} />}</ChangeRow>)}</ul>)}
      {shown?.truncated && <div className="text-xs text-text-muted">{t('changes.truncated')}</div>}
    </div>
  )
}
