import { useId, type ComponentProps } from 'react'
import { monacoLanguageId, monacoModelPath } from '../../lib/editor-language'
import { DiffEditor } from './monaco-lazy'

type EditorProps = ComponentProps<typeof DiffEditor>

interface Props {
  original: string
  modified: string
  language: string
  onMount?: EditorProps['onMount']
  /** Merged over the defaults; these win. */
  options?: EditorProps['options']
}

export function DiffView({ original, modified, language, onMount, options }: Props) {
  const base = `diff-${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  return (
    <DiffEditor
      originalModelPath={monacoModelPath(`${base}-original`, language)}
      modifiedModelPath={monacoModelPath(`${base}-modified`, language)}
      original={original}
      modified={modified}
      language={monacoLanguageId(language)}
      theme="vs-dark"
      onMount={onMount}
      options={{
        readOnly: true,
        renderSideBySide: true,
        automaticLayout: true,
        fontSize: 13,
        ...options,
      }}
    />
  )
}
