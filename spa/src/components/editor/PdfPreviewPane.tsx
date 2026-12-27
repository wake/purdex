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
  // Keyed by the file it was read for, so while another file loads the old PDF (or its error) is not shown under the new name.
  const [loaded, setLoaded] = useState<{ filePath: string; url?: string; error?: string } | null>(null)
  const objectUrl = loaded?.filePath === filePath ? loaded.url ?? null : null
  const error = loaded?.filePath === filePath ? loaded.error ?? null : null
  const backend = getFsBackend(source)

  useEffect(() => {
    if (!backend) return

    let url: string | null = null
    let stale = false

    backend.read(filePath)
      .then((data) => {
        if (stale) return
        url = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: 'application/pdf' }))
        setLoaded({ filePath, url })
      })
      .catch((err: Error) => {
        if (!stale) setLoaded({ filePath, error: err.message })
      })

    return () => { stale = true; if (url) URL.revokeObjectURL(url) }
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
