// spa/src/components/editor/PdfPreviewPane.tsx
import { useEffect, useState } from 'react'
import type { PaneRendererProps } from '../../lib/module-registry'
import { getFsBackend } from '../../lib/fs-backend'
import type { FileSource } from '../../types/fs'

// Outer component does kind guard to avoid hooks-after-early-return
export function PdfPreviewPane({ pane }: PaneRendererProps) {
  const content = pane.content
  if (content.kind !== 'pdf-preview') return null
  return <PdfPreviewPaneInner source={content.source} filePath={content.filePath} />
}

function PdfPreviewPaneInner({ source, filePath }: { source: FileSource; filePath: string }) {
  const backend = getFsBackend(source)
  // Keyed by the file and backend it was read from, so while another one loads the old PDF (or its error) is not shown under the new name.
  const [loaded, setLoaded] = useState<{ backend: unknown; filePath: string; url?: string; error?: string } | null>(null)
  const current = loaded?.filePath === filePath && loaded.backend === backend ? loaded : null
  const objectUrl = current?.url ?? null
  const error = current?.error ?? null

  useEffect(() => {
    if (!backend) return

    let url: string | null = null
    let stale = false

    backend.read(filePath)
      .then((data) => {
        if (stale) return
        url = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: 'application/pdf' }))
        setLoaded({ backend, filePath, url })
      })
      .catch((err: Error) => {
        if (!stale) setLoaded({ backend, filePath, error: err.message })
      })

    // Clearing on cleanup too: switching away and straight back must not reuse the URL just revoked (or an old error).
    return () => { stale = true; if (url) URL.revokeObjectURL(url); setLoaded(null) }
  }, [backend, filePath])

  if (!backend) return <div className="flex-1 flex items-center justify-center text-red-400 text-xs">No FS backend</div>

  if (error) return <div className="flex-1 flex items-center justify-center text-red-400 text-xs">{error}</div>
  if (!objectUrl) return <div className="flex-1 flex items-center justify-center text-text-muted text-xs">Loading...</div>

  const fileName = filePath.split('/').pop() ?? ''

  return (
    <div className="h-full w-full flex flex-col overflow-hidden">
      <div className="px-3 py-1 border-b border-border-subtle bg-surface-secondary text-xs text-text-secondary truncate">
        {fileName}
      </div>
      <div className="flex-1 min-h-0 bg-surface-primary">
        <embed type="application/pdf" src={objectUrl} title={fileName} className="w-full h-full border-0" />
      </div>
    </div>
  )
}
