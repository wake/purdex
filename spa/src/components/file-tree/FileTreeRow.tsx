import { CaretDown, CaretRight } from '@phosphor-icons/react'
import { ICON_MAP } from '../tab-icon-map'
import { fileIconForPath } from '../../lib/file-icon'
import { useI18nStore } from '../../stores/useI18nStore'
import { FileTreeInput } from './FileTreeInput'

export type FileTreeRowData =
  | { kind: 'entry'; path: string; name: string; isDir: boolean; depth: number; size: number }
  | { kind: 'draft'; path: string; depth: number; isDir: boolean }
  | { kind: 'truncated'; path: string; depth: number }
  | { kind: 'error'; path: string; depth: number; message: string }

interface Props {
  /** DOM id, so the tree can point aria-activedescendant at the selected row. */
  id: string
  row: FileTreeRowData
  selected: boolean
  expanded: boolean
  /** The row is a name box (a draft row, or an entry being renamed). */
  edit?: Omit<React.ComponentProps<typeof FileTreeInput>, 'label'>
  onContextMenu?: (row: Extract<FileTreeRowData, { kind: 'entry' }>, el: HTMLElement) => void
  onActivate: (row: Extract<FileTreeRowData, { kind: 'entry' }>) => void
  onRetry: (path: string) => void
}

export const FILE_TREE_ROW_HEIGHT = 24

export function FileTreeRow({ id, row, selected, expanded, edit, onContextMenu, onActivate, onRetry }: Props) {
  const t = useI18nStore((s) => s.t)
  const pad = { paddingLeft: 8 + row.depth * 16, height: FILE_TREE_ROW_HEIGHT }

  if (row.kind === 'draft') {
    const Icon = ICON_MAP[fileIconForPath('', { isDir: row.isDir, expanded: false })] ?? ICON_MAP.File
    return (
      <div style={pad} className="flex items-center gap-1.5 pr-3 text-xs">
        <span className="w-3 shrink-0" />
        <Icon size={14} className="shrink-0 text-text-muted" />
        {edit && <FileTreeInput {...edit} label={t(row.isDir ? 'file_tree.new_folder' : 'file_tree.new_file')} />}
      </div>
    )
  }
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
      onContextMenu={(e) => { e.preventDefault(); onContextMenu?.(row, e.currentTarget) }}
      className={
        'flex items-center gap-1.5 pr-3 text-xs cursor-pointer text-text-primary ' +
        (selected ? 'bg-surface-active' : 'hover:bg-surface-hover')
      }
    >
      {row.isDir ? (expanded ? <CaretDown size={12} className="shrink-0 text-text-muted" /> : <CaretRight size={12} className="shrink-0 text-text-muted" />) : <span className="w-3 shrink-0" />}
      <Icon size={14} className="shrink-0 text-text-muted" />
      {edit ? <FileTreeInput {...edit} label={t('file_tree.rename')} /> : <span className="truncate">{row.name}</span>}
    </div>
  )
}
