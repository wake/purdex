// One row per download of a browser pane, between the find bar and the page. The rows take their own height: the
// page is a native view and would cover anything laid over it. Main keeps the list; nothing is held here.
import { CircleNotch, File, WarningCircle, X } from '@phosphor-icons/react'
import { useI18nStore } from '../stores/useI18nStore'
import type { BrowserViewState } from '../hooks/useBrowserViewState'

interface BrowserDownloadRowsProps {
  paneId: string
  rows: NonNullable<BrowserViewState['downloads']>
}

const BUTTON = 'shrink-0 p-1 rounded text-text-muted hover:text-text-primary hover:bg-surface-hover'

export function BrowserDownloadRows({ paneId, rows }: BrowserDownloadRowsProps) {
  const t = useI18nStore((s) => s.t)
  return (
    // Always mounted: a live region added with its text is not announced.
    <div aria-live="polite" className="shrink-0 max-h-1/2 overflow-y-auto">
      {rows.map(({ id, name, state }) => (
        <div key={id} className="flex items-center gap-1.5 px-3 py-1 border-b border-border-subtle bg-surface-secondary">
          {state === 'active' ? <CircleNotch size={14} aria-hidden="true" className="shrink-0 text-text-muted animate-spin" />
            : state === 'failed' ? <WarningCircle size={14} aria-hidden="true" className="shrink-0 text-text-muted" />
            : <File size={14} aria-hidden="true" className="shrink-0 text-text-muted" />}
          <span title={name} className="min-w-0 flex-1 truncate text-sm text-text-primary">{name}</span>
          {state === 'failed' && <span className="shrink-0 text-xs text-text-muted">{t('browser.download.failed')}</span>}
          {state === 'unmarked' && <span className="shrink-0 text-xs text-text-muted">{t('browser.download.unmarked')}</span>}
          {(state === 'done' || state === 'unmarked') && (
            <button type="button" className="shrink-0 text-xs text-accent-base hover:underline cursor-pointer"
              onClick={() => window.electronAPI?.browserViewDownloadShow?.(paneId, id)}>
              {t('browser.download.show')}
            </button>
          )}
          <button type="button" className={BUTTON} title={t('common.close')} aria-label={t('common.close')}
            onClick={() => window.electronAPI?.browserViewDownloadDismiss?.(paneId, id)}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  )
}
