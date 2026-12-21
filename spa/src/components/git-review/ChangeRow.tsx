// spa/src/components/git-review/ChangeRow.tsx — one file of the change list: its status, its path (truncated from the front, the file name kept), +N −M.
import type { ReactNode } from 'react'
import { FilePlus, FileMinus, PencilSimple, ArrowRight, Question, Warning, type Icon } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import type { GitFile } from '../../lib/git-review/api'

const ICON: Record<GitFile['status'], { Icon: Icon; tone: string }> = {
  modified: { Icon: PencilSimple, tone: 'text-status-warning-text' },
  added: { Icon: FilePlus, tone: 'text-status-success-text' },
  deleted: { Icon: FileMinus, tone: 'text-status-error-text' },
  renamed: { Icon: ArrowRight, tone: 'text-accent' },
  untracked: { Icon: Question, tone: 'text-text-muted' },
  conflicted: { Icon: Warning, tone: 'text-status-error-text' },
}

export function ChangeRow({ file, expanded, onToggle, children }: { file: GitFile; expanded: boolean; onToggle: () => void; children?: ReactNode }) {
  const t = useI18nStore((s) => s.t)
  const { Icon, tone } = ICON[file.status] ?? ICON.modified
  const cut = file.path.lastIndexOf('/') + 1
  return (
    <li data-testid="change-row">
      <button type="button" aria-expanded={expanded} onClick={onToggle} title={file.old_path ? `${file.old_path} → ${file.path}` : file.path} className="flex w-full cursor-pointer items-center gap-2 px-1 py-1 text-left text-xs hover:bg-surface-hover">
        <span title={t(`changes.status.${file.status}`)} className={`flex shrink-0 ${tone}`}><Icon size={14} /></span>
        <span className="flex min-w-0 flex-1 text-text-primary">
          {/* the folder gives way first, all of it; the name is cut, at its end, only when it is wider than the row */}
          {cut > 0 && <span dir="rtl" className="truncate text-left"><bdi>{file.path.slice(0, cut)}</bdi></span>}
          <span className="max-w-full shrink-0 truncate">{file.path.slice(cut)}</span>
        </span>
        {file.added !== null && file.removed !== null && (
          <span className="shrink-0 tabular-nums">
            <span className="text-status-success-text">+{file.added}</span> <span className="text-status-error-text">−{file.removed}</span>
          </span>
        )}
      </button>
      {children}
    </li>
  )
}
