import { useEditor, EditorContent, type Editor } from '@tiptap/react'
import { NodeSelection } from '@tiptap/pm/state'
import { useEffect, useLayoutEffect, useRef } from 'react'
import { resolveRestoreSelection } from './tiptapSelection'
import { tiptapExtensions } from './tiptapExtensions'
import { TableBubbleMenu } from './TableBubbleMenu'
import type { TiptapViewState } from '../../stores/useEditorStore'
import type { ContentWidthOption } from '../../stores/useEditorSettingsStore'
import { useActivationFocus } from '../../hooks/useActivationFocus'

interface Props {
  content: string // raw markdown
  isActive: boolean
  /** This pane is its tab's focus target (`PaneRendererProps.isFocusTarget`); gates every programmatic focus. */
  isFocusTarget?: boolean
  initialViewState?: TiptapViewState | null
  contentWidth?: ContentWidthOption
  /** May return what the parent keeps for this markdown when that is not the markdown itself (the file's own line endings, its trailing newline). */
  onChange: (markdown: string) => string | void
  onViewStateChange?: (viewState: TiptapViewState) => void
  onSave: () => void
}

export function TiptapEditor({ content, isActive, isFocusTarget = false, initialViewState, contentWidth = 'narrow', onChange, onViewStateChange, onSave }: Props) {
  const onSaveRef = useRef(onSave)
  const containerRef = useRef<HTMLDivElement>(null)
  const isActiveRef = useRef(isActive)
  const isFocusTargetRef = useRef(isFocusTarget)
  const didRestoreRef = useRef(false)
  const editorRef = useRef<Editor | null>(null)
  const onViewStateChangeRef = useRef(onViewStateChange)
  const hasInitializedRef = useRef(false)

  const focusEditable = () => {
    // preventScroll: refocusing on tab re-activation (the isActive false→true
    // effect) must NOT scroll the caret into view — that jumps a scrolled
    // document back to the top on every tab switch. Scroll position is owned by
    // the container / restored viewState, never by focus.
    containerRef.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus({ preventScroll: true })
  }

  useEffect(() => {
    onSaveRef.current = onSave
  }, [onSave])

  useEffect(() => {
    onViewStateChangeRef.current = onViewStateChange
  }, [onViewStateChange])

  // Layout effect, declared before the ready handler below: that handler is a layout effect too and reads these refs
  // in the same commit, so they must already hold this render's values.
  useLayoutEffect(() => {
    isActiveRef.current = isActive
    isFocusTargetRef.current = isFocusTarget
  }, [isActive, isFocusTarget])

  // What the parent kept for the editor's last report: a `content` equal to it is the editor's own echo and must not be set again.
  // Not a flag: typing and undoing before the parent renders leaves `content` unchanged, and a flag would stay set.
  const lastEmittedRef = useRef<string | null>(null)

  const editor = useEditor({
    extensions: tiptapExtensions,
    content,
    contentType: 'markdown',
    onUpdate: ({ editor: ed }) => {
      const md = ed.getMarkdown()
      lastEmittedRef.current = onChange(md) ?? md
    },
    editorProps: {
      attributes: {
        class: 'tiptap-editor prose prose-invert max-w-none min-h-full py-4 focus:outline-none',
      },
      handleKeyDown: (_view, event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === 's') {
          event.preventDefault()
          onSaveRef.current()
          return true
        }
        return false
      },
    },
  })

  // Keep editorRef in sync for unmount cleanup. useLayoutEffect (not useEffect):
  // the unmount cleanup below is also a layout effect and reads editorRef +
  // didRestoreRef. If these were passive effects, an unmount right after the
  // editor-ready commit would run the layout cleanup BEFORE these passive effects
  // set the refs (editorRef still null, didRestoreRef still false) — silently
  // dropping the viewState (R2 defense D1).
  useLayoutEffect(() => {
    editorRef.current = editor ?? null
  }, [editor])

  // One-shot ready handler: restore selection + scroll BEFORE focus (AC8, I3).
  // useLayoutEffect so didRestoreRef ownership is set in the same commit phase the
  // unmount cleanup reads from (R2 defense D1).
  useLayoutEffect(() => {
    if (!editor) return
    if (didRestoreRef.current) return
    didRestoreRef.current = true
    const vs = initialViewState
    if (vs?.selection) {
      const sel = resolveRestoreSelection(editor.state.doc, vs.selection)
      editor.view.dispatch(editor.state.tr.setSelection(sel))
    }
    if (vs && containerRef.current) {
      containerRef.current.scrollTop = vs.scrollTop
    }
    // The editor becoming ready while active is the activation's focus (the activation effect below may have run
    // with nothing to focus yet): taken iff this pane is the focus target right now (spec §8.2).
    if (isActiveRef.current && isFocusTargetRef.current) focusEditable()
  }, [editor]) // eslint-disable-line react-hooks/exhaustive-deps

  // Sync external content changes (e.g., reload from disk).
  // Skip the very first render — useEditor already initialized with the content prop.
  useEffect(() => {
    if (!editor) return
    if (!hasInitializedRef.current) {
      hasInitializedRef.current = true
      return
    }
    if (content === lastEmittedRef.current) return
    editor.commands.setContent(content, { emitUpdate: false, contentType: 'markdown' })
    lastEmittedRef.current = content // the editor now shows this, so a later content equal to an older report is no echo
  }, [content, editor])

  // Focus only at activation and only as the focus target; a target change inside a visible tab never focuses.
  useActivationFocus(isActive, isFocusTarget, focusEditable)

  // Save viewState on unmount — useLayoutEffect cleanup runs before safelyDetachRef,
  // so containerRef.current is still valid when we read scrollTop (AC5, M2).
  // We intentionally read containerRef.current AT cleanup time (the unmount
  // scrollTop), not a mount-time snapshot — so the exhaustive-deps "copy to a
  // variable" suggestion does not apply here.
  useLayoutEffect(() => {
    return () => {
      // If the editor never became ready (restore never ran), this component
      // never took ownership of the viewState — writing back here would clobber
      // the stored tiptapViewState with scrollTop:0/selection:null (R1 P2).
      if (!didRestoreRef.current) return
      onViewStateChangeRef.current?.({
        // eslint-disable-next-line react-hooks/exhaustive-deps -- read live scrollTop at unmount
        scrollTop: containerRef.current?.scrollTop ?? 0,
        selection: editorRef.current
          ? {
              type: editorRef.current.state.selection instanceof NodeSelection ? 'node' : 'text',
              from: editorRef.current.state.selection.from,
              to: editorRef.current.state.selection.to,
            }
          : null,
      })
    }
  }, [])

  if (!editor) return null

  return (
    <div
      ref={containerRef}
      data-testid="tiptap-scroll-root"
      className="h-full min-h-0 overflow-auto"
      onMouseDown={(event) => {
        if ((event.target as HTMLElement).closest('[contenteditable="true"]')) return
        focusEditable()
      }}
    >
      <div
        className={`min-h-full ${
          contentWidth === 'full' ? 'max-w-none px-4' : 'max-w-[52em] mx-auto box-border px-4'
        } [&_.tiptap-editor]:min-h-full [&_.tiptap-editor]:cursor-text`}
      >
        <EditorContent editor={editor} />
        {/* Table maintenance affordance (T2.2b): shows itself only while the
            selection is inside a table, so it costs nothing on ordinary prose. */}
        <TableBubbleMenu editor={editor} />
      </div>
    </div>
  )
}
