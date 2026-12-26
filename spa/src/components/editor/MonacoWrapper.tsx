import type { BeforeMount, OnMount } from '@monaco-editor/react'
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import type { editor } from 'monaco-editor'
import { useEditorSettingsStore } from '../../stores/useEditorSettingsStore'
import { useActivationFocus } from '../../hooks/useActivationFocus'
import { monacoLanguageId, monacoModelPath } from '../../lib/editor-language'
import { Editor } from './monaco-lazy'
import type { RevealPos } from '../../lib/editor-reveal'

// One path per model for the model's lifetime (models are kept, `keepCurrentModel`): @monaco-editor/react reuses an existing model at a
// path without syncing `value`, so a path that changed with the language and later changed back would show stale text and lose edits.
// shortcut: the script kind (.tsx/.jsx) is the one of the first language seen; a later switch to/from a react language keeps it.
const modelPaths = new Map<string, string>()
function pinnedModelPath(modelId: string, language: string): string {
  let p = modelPaths.get(modelId)
  if (p === undefined) { p = monacoModelPath(modelId, language); modelPaths.set(modelId, p) }
  return p
}

// Custom dark theme: match VSCode's current-line highlight (subtle
// background tint) instead of Monaco's default thin border. Everything
// else inherits from `vs-dark`.
const PURDEX_THEME_ID = 'purdex-dark'
const PURDEX_THEME_DATA: editor.IStandaloneThemeData = {
  base: 'vs-dark',
  inherit: true,
  rules: [],
  colors: {
    'editor.lineHighlightBackground': '#FFFFFF0D',
    'editor.lineHighlightBorder': '#00000000',
  },
}

interface Props {
  content: string
  language: string
  modelId: string
  isActive: boolean
  /** This pane is its tab's focus target (`PaneRendererProps.isFocusTarget`); gates every programmatic focus. */
  isFocusTarget?: boolean
  readOnly?: boolean
  initialViewState: editor.ICodeEditorViewState | null
  onChange: (value: string) => void
  onCursorChange: (line: number, column: number) => void
  onViewStateChange: (viewState: editor.ICodeEditorViewState | null) => void
  onSave: () => void
  /** A line to scroll to; applied once the editor exists, then `onRevealed` tells the owner to drop it. */
  reveal?: RevealPos
  onRevealed?: () => void
}

export function MonacoWrapper({ content, language, modelId, isActive, isFocusTarget = false, readOnly = false, initialViewState, onChange, onCursorChange, onViewStateChange, onSave, reveal, onRevealed }: Props) {
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null)
  const onSaveRef = useRef(onSave)
  const onViewStateChangeRef = useRef(onViewStateChange)
  const isActiveRef = useRef(isActive)
  const isFocusTargetRef = useRef(isFocusTarget)
  const revealRef = useRef(reveal)
  const onRevealedRef = useRef(onRevealed)
  const tabSize = useEditorSettingsStore((s) => s.tabSize)
  const insertSpaces = useEditorSettingsStore((s) => s.insertSpaces)
  const wordWrap = useEditorSettingsStore((s) => s.wordWrap)
  const lineNumbers = useEditorSettingsStore((s) => s.lineNumbers)
  const minimap = useEditorSettingsStore((s) => s.minimap)
  const fontSize = useEditorSettingsStore((s) => s.fontSize)

  useEffect(() => {
    onSaveRef.current = onSave
  }, [onSave])

  useEffect(() => {
    onViewStateChangeRef.current = onViewStateChange
  }, [onViewStateChange])

  // Layout effect: Monaco calls onMount from its own (child) passive effect, which runs before this component's
  // passive effects in the same commit — the refs must already be current by then.
  useLayoutEffect(() => {
    isActiveRef.current = isActive
    isFocusTargetRef.current = isFocusTarget
    revealRef.current = reveal
    onRevealedRef.current = onRevealed
  }, [isActive, isFocusTarget, reveal, onRevealed])

  // Cleared as it is applied: the owner's `onRevealed` re-renders later, and that stale prop must not scroll twice.
  const applyReveal = useCallback((ed: editor.IStandaloneCodeEditor) => {
    const r = revealRef.current
    if (!r) return
    revealRef.current = undefined
    ed.setPosition({ lineNumber: r.line, column: r.column })
    ed.revealLineInCenter(r.line)
    onRevealedRef.current?.()
  }, [])

  useEffect(() => {
    if (reveal && editorRef.current) applyReveal(editorRef.current)
  }, [reveal, applyReveal])

  const handleBeforeMount: BeforeMount = useCallback((monaco) => {
    monaco.editor.defineTheme(PURDEX_THEME_ID, PURDEX_THEME_DATA)
  }, [])

  const handleMount: OnMount = useCallback((ed, monaco) => {
    editorRef.current = ed
    if (initialViewState) {
      ed.restoreViewState(initialViewState)
    }
    applyReveal(ed) // after the restore, or the saved scroll position wins
    // Monaco loads asynchronously, so the editor often mounts AFTER the activation below already ran with no editor
    // to focus. Mounting while active is therefore the activation's focus — taken iff this pane is still the focus
    // target right now (spec §8.2). When both paths do fire, they focus the same editor, which is harmless.
    if (isActiveRef.current && isFocusTargetRef.current) {
      ed.focus()
    }
    ed.addAction({
      id: 'purdex-save',
      label: 'Save',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
      run: () => onSaveRef.current(),
    })
    ed.onDidChangeCursorPosition((e) => {
      onCursorChange(e.position.lineNumber, e.position.column)
    })
  }, [initialViewState, onCursorChange, applyReveal])

  useEffect(() => {
    return () => {
      onViewStateChangeRef.current(editorRef.current?.saveViewState() ?? null)
      editorRef.current = null
    }
  }, [])

  // Focus only at activation and only as the focus target; a target change inside a visible tab never focuses.
  useActivationFocus(isActive, isFocusTarget, () => editorRef.current?.focus())

  return (
    <Editor
      path={pinnedModelPath(modelId, language)}
      value={content}
      language={monacoLanguageId(language)}
      theme={PURDEX_THEME_ID}
      beforeMount={handleBeforeMount}
      onChange={(value) => onChange(value ?? '')}
      onMount={handleMount}
      keepCurrentModel={true}
      options={{
        minimap: { enabled: minimap },
        fontSize,
        lineNumbers,
        wordWrap,
        tabSize,
        insertSpaces,
        scrollBeyondLastLine: true,
        automaticLayout: true,
        readOnly,
      }}
    />
  )
}
