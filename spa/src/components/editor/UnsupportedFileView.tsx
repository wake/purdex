import { useState } from 'react'
import { DownloadSimple, FileText } from '@phosphor-icons/react'
import { useI18nStore } from '../../stores/useI18nStore'
import { getFsBackend } from '../../lib/fs-backend'
import { fsErrorText } from '../../lib/fs-error'
import { triggerDownload } from '../../lib/download-file'
import { formatBytes } from '../../lib/conversations/attachment-format'
import { fileName } from './editor-pane-naming'
import type { FileSource } from '../../types/fs'

interface Props {
  source: FileSource
  filePath: string
  size: number | null
  onOpenReadOnly: () => Promise<void>
}

const BUTTON = 'flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs disabled:opacity-50'

export function UnsupportedFileView({ source, filePath, size, onOpenReadOnly }: Props) {
  const t = useI18nStore((s) => s.t)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const name = fileName(filePath)

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await action()
    } catch (err) {
      setError(fsErrorText(err, t))
    } finally {
      setBusy(false)
    }
  }

  const download = () => run(async () => {
    const backend = getFsBackend(source)
    if (!backend) throw new Error(t('editor.load_error.no_backend'))
    const blob = await (backend.readBlob?.(filePath) ?? backend.read(filePath).then((bytes) => new Blob([bytes as BlobPart])))
    triggerDownload(blob, name)
  })

  return (
    <div
      data-testid="unsupported-file"
      className="h-full w-full flex flex-col items-center justify-center gap-2 px-6 text-center"
    >
      <div className="max-w-full text-xs break-words text-text-primary">{name}</div>
      {size !== null && <div className="text-xs text-text-muted">{formatBytes(size)}</div>}
      {error && <div data-testid="unsupported-error" className="max-w-full text-xs break-words text-red-400">{error}</div>}
      <div className="mt-1 flex items-center gap-2">
        <button
          type="button"
          data-testid="unsupported-open-read-only"
          disabled={busy}
          onClick={() => void run(onOpenReadOnly)}
          className={`${BUTTON} bg-accent text-text-inverse hover:bg-accent-hover`}
        >
          <FileText size={14} />
          {t('editor.unsupported.open_read_only')}
        </button>
        <button
          type="button"
          data-testid="unsupported-download"
          disabled={busy}
          onClick={() => void download()}
          className={`${BUTTON} bg-surface-hover text-text-primary hover:bg-surface-elevated`}
        >
          <DownloadSimple size={14} />
          {t('editor.unsupported.download')}
        </button>
      </div>
    </div>
  )
}
