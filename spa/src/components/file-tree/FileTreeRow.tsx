import { CaretDown, CaretRight } from '@phosphor-icons/react'
import { ICON_MAP } from '../tab-icon-map'
import { fileIconForPath } from '../../lib/file-icon'
import { useI18nStore } from '../../stores/useI18nStore'

export type FileTreeRowData =
  | { kind: 'entry'; path: string; name: string; isDir: boolean; depth: number; size: number }
  | { kind: 'truncated'; path: string; depth: number }
  | { kind: 'error'; path: string; depth: number; message: string }

interface Props {
  /** DOM id, so the tree can point aria-activedescendant at the selected row. */
  id: string
  row: FileTreeRowData
  selected: boolean
  expanded: boolean
  onActivate: (row: Extract<FileTreeRowData, { kind: 'entry' }>) => void
  onRetry: (path: string) => void
}

export const FILE_TREE_ROW_HEIGHT = 24

export function FileTreeRow({ id, row, selected, expanded, onActivate, onRetry }: Props) {
  const t = useI18nStore((s) => s.t)
  const pad = { paddingLeft: 8 + row.depth * 16, height: FILE_TREE_ROW_HEIGHT }

  if (row.kind === 'truncated') {
    return <div style={pad} className="flex items-center pr-3 text-xs text-text-muted">{t('file_tree.truncated')}</div>
  }
  if (row.kind === 'error') {
    return (
      <div style={pad} className="flex items-center gap-2 pr-3 text-xs text-status-error">
        <span className="truncate">{row.message}</span>
        <button type="button" onClick={() => onRetry(row.path)} className="shrink-0 underline">{t('file_tree.retry')}</button>
      </div>
    )
  }

  const Icon = ICON_MAP[fileIconForPath(row.path, { isDir: row.isDir, expanded })] ?? ICON_MAP.File
  return (
    <div
      id={id}
      role="treeitem"
      aria-selected={selected}
      aria-expanded={row.isDir ? expanded : undefined}
      data-testid="file-tree-row"
      data-path={row.path}
      style={pad}
      onClick={() => onActivate(row)}
      className={
        'flex items-center gap-1.5 pr-3 text-xs cursor-pointer text-text-primary ' +
        (selected ? 'bg-surface-active' : 'hover:bg-surface-hover')
      }
    >
      {row.isDir ? (expanded ? <CaretDown size={12} className="shrink-0 text-text-muted" /> : <CaretRight size={12} className="shrink-0 text-text-muted" />) : <span className="w-3 shrink-0" />}
      <Icon size={14} className="shrink-0 text-text-muted" />
      <span className="truncate">{row.name}</span>
    </div>
  )
}
