import { WarningCircle } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import type { EditorConflict } from '../../stores/useEditorStore'

const BUTTON = 'rounded-md px-2 py-0.5 text-xs bg-surface-hover text-text-primary hover:bg-surface-elevated disabled:opacity-50'

interface Props {
  conflict: EditorConflict | undefined
  onReload: () => void
  onKeep: () => void
  onCompare: () => void
  onOverwrite: () => void
  /** An overwrite is on its way: every answer waits for it. */
  busy?: boolean
}

export function EditorConflictBanner({ conflict, onReload, onKeep, onCompare, onOverwrite, busy = false }: Props) {
  const t = useI18nStore((s) => s.t)
  if (!conflict || conflict.dismissed) return null
  const deleted = conflict.kind === 'deleted'
  const hasDisk = conflict.kind === 'changed' && !!conflict.disk
  const comparing = conflict.kind === 'changed' && conflict.comparing
  return (
    <div
      data-testid="editor-conflict-banner"
      data-conflict={conflict.kind}
      className="shrink-0 flex items-center gap-1.5 px-3 py-1 border-b border-border-subtle text-xs text-text-secondary"
    >
      <WarningCircle size={14} className="shrink-0" />
      <span>{t(deleted ? 'editor.conflict.deleted' : 'editor.conflict.changed')}</span>
      {hasDisk && <button type="button" data-testid="conflict-reload" disabled={busy} onClick={onReload} className={BUTTON}>{t('editor.conflict.reload')}</button>}
      <button type="button" data-testid="conflict-keep" disabled={busy} onClick={onKeep} className={BUTTON}>{t('editor.conflict.keep')}</button>
      {hasDisk && <button type="button" data-testid="conflict-compare" aria-pressed={comparing} disabled={busy} onClick={onCompare} className={BUTTON}>{t('editor.conflict.compare')}</button>}
      <button type="button" data-testid="conflict-overwrite" disabled={busy} onClick={onOverwrite} className={BUTTON}>{t(deleted ? 'editor.conflict.save_back' : 'editor.conflict.overwrite')}</button>
    </div>
  )
}
