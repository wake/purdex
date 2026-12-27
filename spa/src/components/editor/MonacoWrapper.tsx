import type { BeforeMount, OnMount } from '@monaco-editor/react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type { editor } from 'monaco-editor'
import { useThemeStore } from '../../stores/useThemeStore'
import { monacoThemeId } from '../../lib/monaco-theme'
import { useEditorSettingsStore } from '../../stores/useEditorSettingsStore'
import { useActivationFocus } from '../../hooks/useActivationFocus'
import { monacoLanguageId, monacoModelPath } from '../../lib/editor-language'
import { toSingleEol } from '../../lib/editor-eol'
import { Editor } from './monaco-lazy'
import type { RevealPos } from '../../lib/editor-reveal'

type Monaco = Parameters<BeforeMount>[0]

// Monaco once it has loaded (it is one instance for the app): models outlive a mount, so the first render of a remount can read the
// EOL of the model it is about to take.
let loadedMonaco: Monaco | null = null

// Models are kept (`keepCurrentModel`), and @monaco-editor/react takes a model it finds at `path` as is, without syncing `value`. The path
// follows the language (.tsx/.jsx script kind), so switching back, or remounting, can land on a model with older text: bring it up to the
// buffer before the wrapper picks it, or the next keystroke would write that older text back. Equal text is left alone (keeps undo).
function syncModelAt(monaco: Monaco, path: string, content: string): void {
  const model = monaco.editor.getModel(monaco.Uri.parse(path))
  if (model && model.getValue() !== content) model.setValue(content)
}

interface Props {
  content: string
  language: string
  modelId: string
  isActive: boolean
  /** This pane is its tab's focus target (`PaneRendererProps.isFocusTarget`); gates every programmatic focus. */
  isFocusTarget?: boolean
  readOnly?: boolean
  /** The file on disk mixes line endings: `content` is in disk form, Monaco gets it in its model's one EOL. */
  mixedEol?: 'crlf' | 'lf' | null
  initialViewState: editor.ICodeEditorViewState | null
  onChange: (value: string) => void
  onCursorChange: (line: number, column: number) => void
  onViewStateChange: (viewState: editor.ICodeEditorViewState | null) => void
  onSave: () => void
  /** A line to scroll to; applied once the editor exists, then `onRevealed` tells the owner to drop it. */
  reveal?: RevealPos
  onRevealed?: () => void
}

export function MonacoWrapper({ content, language, modelId, isActive, isFocusTarget = false, readOnly = false, mixedEol = null, initialViewState, onChange, onCursorChange, onViewStateChange, onSave, reveal, onRevealed }: Props) {
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null)
  const onSaveRef = useRef(onSave)
  const onViewStateChangeRef = useRef(onViewStateChange)
  const isActiveRef = useRef(isActive)
  const isFocusTargetRef = useRef(isFocusTarget)
  const revealRef = useRef(reveal)
  const onRevealedRef = useRef(onRevealed)
  const activeThemeId = useThemeStore((s) => s.activeThemeId)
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

  const path = monacoModelPath(modelId, language)
  const monacoRef = useRef<Monaco | null>(null)
  const pathRef = useRef(path)
  // @monaco-editor/react replaces the whole model whenever `value !== editor.getValue()`, so the value must be in the model's own EOL.
  const modelValue = useMemo(() => {
    if (!mixedEol) return content
    const model = loadedMonaco?.editor.getModel(loadedMonaco.Uri.parse(path))
    const eol = model ? model.getEOL() : mixedEol === 'crlf' ? '\r\n' : '\n'
    return toSingleEol(content, eol as '\r\n' | '\n')
  }, [content, path, mixedEol])
  const contentRef = useRef(modelValue)
  useLayoutEffect(() => { contentRef.current = modelValue }, [modelValue])
  // A layout effect runs before the wrapper's own (passive) path effect, which is where it would pick the model up.
  useLayoutEffect(() => {
    if (pathRef.current === path) return
    pathRef.current = path
    if (monacoRef.current) syncModelAt(monacoRef.current, path, contentRef.current)
  }, [path])

  // The wrapper swaps text in with executeEdits, which keeps the model's EOL; only setValue re-detects it. Content that arrives from outside
  // (reload, draft restore) with another EOL would leave the model on the old one and the next keystroke would write it back. Layout effect: runs
  // before the wrapper's passive value effect, which then finds nothing to replace. Costs the undo history, only when the EOL kind changed.
  useLayoutEffect(() => {
    if (mixedEol || !content.includes('\n')) return
    const model = loadedMonaco?.editor.getModel(loadedMonaco.Uri.parse(path))
    if (model && model.getEOL() !== (content.includes('\r\n') ? '\r\n' : '\n')) model.setValue(content)
  }, [content, path, mixedEol])

  const handleBeforeMount: BeforeMount = useCallback((monaco) => {
    monacoRef.current = monaco
    loadedMonaco = monaco
    syncModelAt(monaco, pathRef.current, contentRef.current) // the model this mount will take, if one is held already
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
      path={path}
      value={modelValue}
      language={monacoLanguageId(language)}
      theme={monacoThemeId(activeThemeId)}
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
