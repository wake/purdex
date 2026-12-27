import { useId, useState, type ComponentProps } from 'react'
import { monacoLanguageId, monacoModelPath } from '../../lib/editor-language'
import { useThemeStore } from '../../stores/useThemeStore'
import { monacoThemeId } from '../../lib/monaco-theme'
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
  const activeThemeId = useThemeStore((s) => s.activeThemeId)
  const base = `diff-${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  // Fixed for the instance: the wrapper reuses a model at a known path without syncing its text, so the path must not follow the language.
  // shortcut: a language switched to or from a react one while this diff is open keeps the first script kind; the diff is read-only and short-lived, so sync like MonacoWrapper if that starts to matter.
  const [paths] = useState(() => ({ original: monacoModelPath(`${base}-original`, language), modified: monacoModelPath(`${base}-modified`, language) }))
  return (
    <DiffEditor
      originalModelPath={paths.original}
      modifiedModelPath={paths.modified}
      original={original}
      modified={modified}
      language={monacoLanguageId(language)}
      theme={monacoThemeId(activeThemeId)}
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
