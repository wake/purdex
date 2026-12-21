import { Suspense } from 'react'
import { DiffEditor } from './monaco-lazy'

interface Props {
  original: string
  modified: string
  language: string
}

export function DiffView({ original, modified, language }: Props) {
  return (
    <Suspense fallback={<div className="flex-1 flex items-center justify-center text-text-muted text-xs">Loading editor...</div>}>
    <DiffEditor
      original={original}
      modified={modified}
      language={language}
      theme="vs-dark"
      options={{
        readOnly: true,
        renderSideBySide: true,
        automaticLayout: true,
        fontSize: 13,
      }}
    />
    </Suspense>
  )
}
