// spa/src/stores/useEditorStore.ts
import { create } from 'zustand'
import type { editor } from 'monaco-editor'
import type { FileMeta } from '../lib/fs-backend'
import type { UntitledDocumentState } from '../types/tab'
import { restoreLineEndings } from '../lib/editor-eol'

export type EditorMode = 'raw' | 'wysiwyg'
export type EditorLanguageSource = 'extension' | 'template' | 'manual'
export type EditorEol = 'lf' | 'crlf'
export type EditorEncoding = 'utf8' | 'utf8-bom'

export interface EditorBufferMetadata {
  language: string
  languageSource: EditorLanguageSource
  eol: EditorEol
  encoding: EditorEncoding
  untitled?: UntitledDocumentState
  /** Lossy-decoded view of a non-text file: never editable, never written back. Not persisted; a reopen decides again. */
  readOnly?: boolean
}

/** The disk disagrees with the buffer and the user has not chosen yet; the baseline stays put until they do. */
export type EditorConflict =
  // meta: the version the banner shows, and the condition of "overwrite". disk null: that version is not text, or too large.
  // writing: an overwrite is on its way; kept here, not in the pane, so every pane of the buffer waits for it and a remount does not forget.
  | { kind: 'changed'; meta: FileMeta; disk: { text: string; encoding: EditorEncoding } | null; dismissed: boolean; comparing: boolean; writing?: boolean }
  | { kind: 'deleted'; dismissed: boolean; writing?: boolean }

export interface EditorBuffer extends EditorBufferMetadata {
  content: string
  savedContent: string
  isDirty: boolean
  lastStat: FileMeta | null
  conflict?: EditorConflict
  /** What the last save whose outcome is unknown sent: if the disk holds it, that save did land. Forgotten by the next load or save. */
  lastSent?: string
  modelId: string
  // Spec 2.4 — the shape of the file AS LOADED, so Live Mode can serialize back
  // into it. Deliberately not part of `EditorBufferMetadata`: `eol` there is
  // recomputed from the current draft on every `updateContent`, which is exactly
  // why it cannot answer "what did the file look like?". These are written only
  // by `openBuffer` / `reloadBuffer` and are immutable for the rest of the
  // buffer's life; keeping them out of the metadata type is also what stops a
  // future metadata caller from merging over them.
  sourceEol: EditorEol
  /** Set when the file on disk mixes CRLF and LF (or has lone CR): the one ending Monaco normalizes its model to. The store keeps `content` in disk form (`restoreLineEndings`), so a save keeps every line's own ending. null = not mixed. Moves on reload and save. */
  sourceMixedEol: 'crlf' | 'lf' | null
  sourceTrailingNewline: boolean
  /**
   * Blank lines at the very start of the file. Tiptap drops them at parse time
   * and can never serialize them back, so without this record a file that opens
   * with a blank line cannot round-trip losslessly.
   */
  sourceLeadingBlankLines: number
}

/** The load-time half of `EditorBuffer`, as one movable unit. */
type SourceShape = Pick<EditorBuffer, 'sourceEol' | 'sourceMixedEol' | 'sourceTrailingNewline' | 'sourceLeadingBlankLines'>

export interface TiptapViewState {
  scrollTop: number
  selection: { type: 'text' | 'node'; from: number; to: number } | null
}

export interface EditorPaneState {
  bufferKey: string
  // null = no explicit user choice yet → resolve to the language default at
  // render time (markdown → 'wysiwyg' Live Mode, everything else → 'raw').
  // A concrete value means the user picked it; that survives remounts.
  editorMode: EditorMode | null
  showDiff: boolean
  cursorPosition: { line: number; column: number }
  monacoViewState: editor.ICodeEditorViewState | null
  tiptapViewState: TiptapViewState | null
}

interface EditorState {
  buffers: Record<string, EditorBuffer>
  paneStates: Record<string, EditorPaneState>
  openBuffer: (key: string, content: string, metadata: Partial<EditorBufferMetadata> & Pick<EditorBufferMetadata, 'language'>, stat?: FileMeta) => void
  attachPane: (paneId: string, bufferKey: string) => void
  updateContent: (key: string, content: string) => void
  /** `content` is what was actually written; typing during the write stays dirty. */
  markSaved: (key: string, stat?: FileMeta, content?: string) => void
  renameBuffer: (oldKey: string, newKey: string, metadata?: Partial<EditorBufferMetadata>) => void
  setBufferLanguage: (key: string, language: string) => void
  closeBuffer: (key: string) => void
  closePane: (paneId: string, expectedBufferKey?: string) => void
  /** Like `closePane`, but the last reference going away keeps a dirty buffer. */
  releasePane: (paneId: string, expectedBufferKey?: string) => void
  reloadBuffer: (key: string, content: string, stat?: FileMeta, encoding?: EditorEncoding) => void
  setEditorMode: (paneId: string, mode: EditorMode) => void
  setShowDiff: (paneId: string, showDiff: boolean) => void
  updateCursor: (paneId: string, line: number, column: number) => void
  saveMonacoViewState: (paneId: string, viewState: editor.ICodeEditorViewState | null) => void
  saveTiptapViewState: (paneId: string, viewState: TiptapViewState | null) => void
  setConflict: (key: string, conflict: EditorConflict | null) => void
  setLastSent: (key: string, text: string) => void
  /** Moves the baseline only: the disk has the content the buffer was loaded from, with a newer stamp. */
  setBaseline: (key: string, stat: FileMeta) => void
  clearAllBuffers: () => void
}

let nextModelId = 1

function createPaneState(bufferKey: string): EditorPaneState {
  return {
    bufferKey,
    editorMode: null,
    showDiff: false,
    cursorPosition: { line: 1, column: 1 },
    monacoViewState: null,
    tiptapViewState: null,
  }
}

function createModelId(): string {
  const modelId = `editor-model-${nextModelId}`
  nextModelId += 1
  return modelId
}

function detectEol(content: string): EditorEol {
  return content.includes('\r\n') ? 'crlf' : 'lf'
}

/**
 * The ending Monaco will rewrite the file to, or null when it keeps it as is (pieceTreeTextBufferBuilder `_getEOL` and `create`):
 * CR-led endings over half -> CRLF, else LF; it rewrites whenever a lone CR is there, or CRLF and LF both are.
 */
function mixedEolTarget(content: string): 'crlf' | 'lf' | null {
  const crlf = (content.match(/\r\n/g) ?? []).length
  const cr = (content.match(/\r(?!\n)/g) ?? []).length
  const lf = (content.match(/(?<!\r)\n/g) ?? []).length
  if (cr === 0 && (crlf === 0 || lf === 0)) return null
  return crlf + cr > (crlf + cr + lf) / 2 ? 'crlf' : 'lf'
}

/**
 * Blank lines before the first line with any content.
 *
 * A file made of nothing but newlines is the degenerate case, and it is the one
 * that used to lose data: Tiptap serializes it to the empty string, so this
 * count plus `sourceTrailingNewline` is the whole of what can rebuild it, and
 * reporting 0 for every such file collapsed `\n\n` back to a single `\n`. What
 * it must report there is one short of the newlines present, because the last of
 * them is what `sourceTrailingNewline` already stands for.
 */
function countLeadingBlankLines(content: string): number {
  const leading = /^(?:\r?\n)*/.exec(content)?.[0] ?? ''
  const count = (leading.match(/\n/g) ?? []).length
  if (leading.length !== content.length) return count
  return Math.max(0, count - 1)
}

/**
 * The immutable-after-load half of the buffer (spec 2.4). Derived from the bytes
 * as loaded, never from the metadata override — a caller may declare `eol` for
 * the status bar, but the file's own shape is not up for negotiation.
 */
function detectSourceShape(content: string): SourceShape {
  return {
    sourceEol: detectEol(content),
    sourceMixedEol: mixedEolTarget(content),
    sourceTrailingNewline: content.endsWith('\n'),
    sourceLeadingBlankLines: countLeadingBlankLines(content),
  }
}

/**
 * The load-time shape as it stands on an existing buffer, for re-asserting after
 * a metadata merge. Only a reload may move it (`detectSourceShape`), so anything
 * a caller happened to spread in has to be overwritten rather than tolerated:
 * these values decide what the next save writes to disk, and keeping them out of
 * `EditorBufferMetadata` only makes them unreachable through the type.
 */
function keepSourceShape(buffer: EditorBuffer): SourceShape {
  return {
    sourceEol: buffer.sourceEol,
    sourceMixedEol: buffer.sourceMixedEol,
    sourceTrailingNewline: buffer.sourceTrailingNewline,
    sourceLeadingBlankLines: buffer.sourceLeadingBlankLines,
  }
}

function normalizeMetadata(content: string, metadata: Partial<EditorBufferMetadata> & Pick<EditorBufferMetadata, 'language'>): EditorBufferMetadata {
  return {
    language: metadata.language,
    languageSource: metadata.languageSource ?? 'extension',
    eol: metadata.eol ?? detectEol(content),
    encoding: metadata.encoding ?? 'utf8',
    untitled: metadata.untitled,
    ...(metadata.readOnly && { readOnly: true }),
  }
}

/** Unsaved edits are the user's only copy: only a clean buffer may disappear with its last pane. */
function withoutCleanBuffer(buffers: Record<string, EditorBuffer>, key: string): Record<string, EditorBuffer> {
  if (buffers[key]?.isDirty) return buffers
  const { [key]: _removed, ...rest } = buffers
  return rest
}

export const useEditorStore = create<EditorState>()((set) => ({
  buffers: {},
  paneStates: {},

  openBuffer: (key, content, metadata, stat) => set((s) => {
    if (s.buffers[key]) return s
    return {
      buffers: {
        ...s.buffers,
        [key]: {
          content,
          savedContent: content,
          isDirty: false,
          ...normalizeMetadata(content, metadata),
          ...detectSourceShape(content),
          lastStat: stat ?? null,
          modelId: createModelId(),
        },
      },
    }
  }),

  attachPane: (paneId, bufferKey) => set((s) => {
    const currentPaneState = s.paneStates[paneId]
    if (!currentPaneState) {
      return {
        paneStates: {
          ...s.paneStates,
          [paneId]: createPaneState(bufferKey),
        },
      }
    }
    if (currentPaneState.bufferKey === bufferKey) return s

    const nextPaneStates = {
      ...s.paneStates,
      [paneId]: createPaneState(bufferKey),
    }
    const stillReferenced = Object.entries(nextPaneStates).some(([otherPaneId, state]) =>
      otherPaneId !== paneId && state.bufferKey === currentPaneState.bufferKey,
    )
    if (stillReferenced) {
      return { paneStates: nextPaneStates }
    }

    return {
      buffers: withoutCleanBuffer(s.buffers, currentPaneState.bufferKey),
      paneStates: nextPaneStates,
    }
  }),

  updateContent: (key, newContent) => set((s) => {
    const buf = s.buffers[key]
    if (!buf || buf.readOnly) return s
    // Monaco hands over its model's single EOL; a mixed file is stored in disk form so the save keeps each line's ending.
    const content = buf.sourceMixedEol !== null ? restoreLineEndings(buf.savedContent, newContent) : newContent
    return {
      buffers: {
        ...s.buffers,
        [key]: {
          ...buf,
          content,
          isDirty: content !== buf.savedContent,
          eol: detectEol(content),
        },
      },
    }
  }),

  markSaved: (key, stat, content) => set((s) => {
    const buf = s.buffers[key]
    if (!buf || buf.readOnly) return s
    const savedContent = content ?? buf.content
    return {
      buffers: {
        ...s.buffers,
        [key]: {
          ...buf,
          savedContent,
          isDirty: buf.content !== savedContent,
          sourceMixedEol: mixedEolTarget(savedContent), // a save writes the restored text, so the file stays mixed; the mark is recomputed from what was written
          // A stamp or hash of an older write would later look like a conflict, so only mtime and size carry over.
          lastStat: stat ?? (buf.lastStat && { mtime: buf.lastStat.mtime, size: buf.lastStat.size }),
          conflict: undefined,
          lastSent: undefined,
        },
      },
    }
  }),

  renameBuffer: (oldKey, newKey, metadata) => set((s) => {
    const buffer = s.buffers[oldKey]
    if (!buffer || oldKey === newKey) return s

    const { [oldKey]: _removed, ...restBuffers } = s.buffers
    const paneStates = Object.fromEntries(
      Object.entries(s.paneStates).map(([paneId, paneState]) => [
        paneId,
        paneState.bufferKey === oldKey ? { ...paneState, bufferKey: newKey } : paneState,
      ]),
    )

    return {
      buffers: {
        ...restBuffers,
        [newKey]: {
          ...buffer,
          ...metadata,
          ...keepSourceShape(buffer),
        },
      },
      paneStates,
    }
  }),

  setBufferLanguage: (key, language) => set((s) => {
    const buffer = s.buffers[key]
    if (!buffer) return s
    return {
      buffers: {
        ...s.buffers,
        [key]: {
          ...buffer,
          language,
          languageSource: 'manual',
        },
      },
    }
  }),

  closeBuffer: (key) => set((s) => {
    const { [key]: _removed, ...rest } = s.buffers
    return { buffers: rest }
  }),

  closePane: (paneId, expectedBufferKey) => set((s) => {
    const paneState = s.paneStates[paneId]
    if (!paneState) return s
    if (expectedBufferKey && paneState.bufferKey !== expectedBufferKey) return s

    const { [paneId]: _removed, ...restPaneStates } = s.paneStates
    const stillReferenced = Object.values(restPaneStates).some((state) => state.bufferKey === paneState.bufferKey)
    if (stillReferenced) {
      return { paneStates: restPaneStates }
    }

    const { [paneState.bufferKey]: _removedBuffer, ...restBuffers } = s.buffers
    return {
      buffers: restBuffers,
      paneStates: restPaneStates,
    }
  }),

  releasePane: (paneId, expectedBufferKey) => set((s) => {
    const paneState = s.paneStates[paneId]
    if (!paneState) return s
    if (expectedBufferKey && paneState.bufferKey !== expectedBufferKey) return s

    const { [paneId]: _removed, ...restPaneStates } = s.paneStates
    const stillReferenced = Object.values(restPaneStates).some((state) => state.bufferKey === paneState.bufferKey)
    if (stillReferenced) return { paneStates: restPaneStates }
    return { buffers: withoutCleanBuffer(s.buffers, paneState.bufferKey), paneStates: restPaneStates }
  }),

  reloadBuffer: (key, content, stat, encoding) => set((s) => {
    const buf = s.buffers[key]
    if (!buf) return s
    return {
      buffers: {
        ...s.buffers,
        [key]: {
          ...buf,
          content,
          savedContent: content,
          isDirty: false,
          eol: detectEol(content),
          // A reload IS a load: the file on disk changed shape, so the shape the
          // serializer must write back changes with it.
          ...detectSourceShape(content),
          lastStat: stat ?? buf.lastStat,
          encoding: encoding ?? buf.encoding,
          conflict: undefined,
          lastSent: undefined,
        },
      },
    }
  }),

  setEditorMode: (paneId, mode) => set((s) => {
    const paneState = s.paneStates[paneId]
    if (!paneState) return s
    return {
      paneStates: {
        ...s.paneStates,
        [paneId]: {
          ...paneState,
          editorMode: mode,
        },
      },
    }
  }),

  setShowDiff: (paneId, showDiff) => set((s) => {
    const paneState = s.paneStates[paneId]
    if (!paneState) return s
    return {
      paneStates: {
        ...s.paneStates,
        [paneId]: {
          ...paneState,
          showDiff,
        },
      },
    }
  }),

  updateCursor: (paneId, line, column) => set((s) => {
    const paneState = s.paneStates[paneId]
    if (!paneState) return s
    return {
      paneStates: {
        ...s.paneStates,
        [paneId]: {
          ...paneState,
          cursorPosition: { line, column },
        },
      },
    }
  }),

  saveMonacoViewState: (paneId, viewState) => set((s) => {
    const paneState = s.paneStates[paneId]
    if (!paneState) return s
    return {
      paneStates: {
        ...s.paneStates,
        [paneId]: {
          ...paneState,
          monacoViewState: viewState,
        },
      },
    }
  }),

  saveTiptapViewState: (paneId, viewState) => set((s) => {
    const paneState = s.paneStates[paneId]
    if (!paneState) return s
    return {
      paneStates: {
        ...s.paneStates,
        [paneId]: {
          ...paneState,
          tiptapViewState: viewState,
        },
      },
    }
  }),

  setLastSent: (key, text) => set((s) => {
    const buf = s.buffers[key]
    return buf ? { buffers: { ...s.buffers, [key]: { ...buf, lastSent: text } } } : s
  }),

  setConflict: (key, conflict) => set((s) => {
    const buf = s.buffers[key]
    if (!buf) return s
    return { buffers: { ...s.buffers, [key]: { ...buf, conflict: conflict ?? undefined } } }
  }),

  setBaseline: (key, stat) => set((s) => {
    const buf = s.buffers[key]
    if (!buf) return s
    return { buffers: { ...s.buffers, [key]: { ...buf, lastStat: stat } } }
  }),

  clearAllBuffers: () => {
    nextModelId = 1
    set({ buffers: {}, paneStates: {} })
  },
}))
