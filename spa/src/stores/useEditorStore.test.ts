import { describe, it, expect, beforeEach } from 'vitest'
import { useEditorStore } from './useEditorStore'
import type { EditorBufferMetadata } from './useEditorStore'

describe('useEditorStore', () => {
  beforeEach(() => {
    useEditorStore.getState().clearAllBuffers()
  })

  it('keeps shared buffer state separate from pane-local view state', () => {
    useEditorStore.getState().openBuffer('key1', 'hello', { language: 'typescript' })
    useEditorStore.getState().attachPane('pane-a', 'key1')
    useEditorStore.getState().attachPane('pane-b', 'key1')

    useEditorStore.getState().setEditorMode('pane-a', 'wysiwyg')
    useEditorStore.getState().setShowDiff('pane-a', true)
    useEditorStore.getState().updateCursor('pane-a', 10, 5)

    const state = useEditorStore.getState()
    expect(state.buffers.key1?.content).toBe('hello')
    expect(state.paneStates['pane-a']).toMatchObject({
      bufferKey: 'key1',
      editorMode: 'wysiwyg',
      showDiff: true,
      cursorPosition: { line: 10, column: 5 },
    })
    expect(state.paneStates['pane-b']).toMatchObject({
      bufferKey: 'key1',
      // null = no explicit choice yet; the component resolves the language
      // default (markdown → wysiwyg, else raw) at render time.
      editorMode: null,
      showDiff: false,
      cursorPosition: { line: 1, column: 1 },
    })
  })

  it('only closes a shared buffer when the last pane detaches', () => {
    useEditorStore.getState().openBuffer('key1', 'hello', { language: 'typescript' })
    useEditorStore.getState().attachPane('pane-a', 'key1')
    useEditorStore.getState().attachPane('pane-b', 'key1')

    useEditorStore.getState().closePane('pane-a')
    expect(useEditorStore.getState().buffers['key1']).toBeDefined()

    useEditorStore.getState().closePane('pane-b')
    expect(useEditorStore.getState().buffers['key1']).toBeUndefined()
  })

  it('switching a pane to another buffer resets pane-local state and releases the old buffer', () => {
    useEditorStore.getState().openBuffer('key-a', 'A', { language: 'typescript' })
    useEditorStore.getState().openBuffer('key-b', 'B', { language: 'markdown' })
    useEditorStore.getState().attachPane('pane-a', 'key-a')
    useEditorStore.getState().setEditorMode('pane-a', 'wysiwyg')
    useEditorStore.getState().setShowDiff('pane-a', true)
    useEditorStore.getState().updateCursor('pane-a', 8, 3)

    useEditorStore.getState().attachPane('pane-a', 'key-b')

    expect(useEditorStore.getState().buffers['key-a']).toBeUndefined()
    expect(useEditorStore.getState().paneStates['pane-a']).toMatchObject({
      bufferKey: 'key-b',
      // switching buffers resets pane-local state to fresh defaults; editorMode
      // null means "resolve language default at render" (key-b is markdown → wysiwyg).
      editorMode: null,
      showDiff: false,
      cursorPosition: { line: 1, column: 1 },
    })
  })

  it('renames a shared buffer key and preserves model identity', () => {
    useEditorStore.getState().openBuffer('old-key', 'hello', { language: 'typescript' })
    useEditorStore.getState().attachPane('pane-a', 'old-key')

    const modelId = useEditorStore.getState().buffers['old-key']?.modelId
    useEditorStore.getState().renameBuffer('old-key', 'new-key', {
      language: 'markdown',
      languageSource: 'extension',
    })

    expect(useEditorStore.getState().buffers['old-key']).toBeUndefined()
    expect(useEditorStore.getState().buffers['new-key']).toMatchObject({
      content: 'hello',
      modelId,
      language: 'markdown',
      languageSource: 'extension',
    })
    expect(useEditorStore.getState().paneStates['pane-a']?.bufferKey).toBe('new-key')
  })

  it('stores document metadata when opening a buffer', () => {
    useEditorStore.getState().openBuffer('key1', 'hello\r\nworld', {
      language: 'typescript',
      languageSource: 'extension',
    })

    expect(useEditorStore.getState().buffers['key1']).toMatchObject({
      language: 'typescript',
      languageSource: 'extension',
      eol: 'crlf',
      encoding: 'utf8',
    })
  })

  it('stores untitled document state when opening a buffer', () => {
    useEditorStore.getState().openBuffer('key1', '', {
      language: 'markdown',
      languageSource: 'template',
      untitled: {
        name: 'Untitled',
        suggestedExtension: '.md',
        hasBeenRenamed: false,
      },
    })

    expect(useEditorStore.getState().buffers['key1']?.untitled).toEqual({
      name: 'Untitled',
      suggestedExtension: '.md',
      hasBeenRenamed: false,
    })
  })

  it('allows manual language changes without changing content state', () => {
    useEditorStore.getState().openBuffer('key1', 'hello', { language: 'typescript' })

    useEditorStore.getState().setBufferLanguage('key1', 'markdown')

    expect(useEditorStore.getState().buffers['key1']).toMatchObject({
      language: 'markdown',
      languageSource: 'manual',
      content: 'hello',
      savedContent: 'hello',
      isDirty: false,
    })
  })

  it('preserves manual language when a buffer is renamed', () => {
    useEditorStore.getState().openBuffer('old-key', 'hello', {
      language: 'markdown',
      languageSource: 'manual',
    })

    useEditorStore.getState().renameBuffer('old-key', 'new-key', {
      language: 'markdown',
      languageSource: 'manual',
    })

    expect(useEditorStore.getState().buffers['new-key']).toMatchObject({
      language: 'markdown',
      languageSource: 'manual',
    })
  })

  it('updates untitled state when a buffer is renamed', () => {
    useEditorStore.getState().openBuffer('untitled:Untitled', '', {
      language: 'plaintext',
      languageSource: 'template',
      untitled: {
        name: 'Untitled',
        suggestedExtension: '.txt',
        hasBeenRenamed: false,
      },
    })

    useEditorStore.getState().renameBuffer('untitled:Untitled', 'untitled:notes.txt', {
      language: 'plaintext',
      languageSource: 'extension',
      untitled: {
        name: 'notes.txt',
        suggestedExtension: '.txt',
        hasBeenRenamed: true,
      },
    })

    expect(useEditorStore.getState().buffers['untitled:notes.txt']).toMatchObject({
      untitled: {
        name: 'notes.txt',
        suggestedExtension: '.txt',
        hasBeenRenamed: true,
      },
    })
  })

  it('opens a buffer with content', () => {
    useEditorStore.getState().openBuffer('key1', 'hello', { language: 'typescript' })
    const buf = useEditorStore.getState().buffers['key1']
    expect(buf).toBeDefined()
    expect(buf.content).toBe('hello')
    expect(buf.savedContent).toBe('hello')
    expect(buf.isDirty).toBe(false)
    expect(buf.language).toBe('typescript')
  })

  it('updateContent marks buffer as dirty', () => {
    useEditorStore.getState().openBuffer('key1', 'hello', { language: 'typescript' })
    useEditorStore.getState().updateContent('key1', 'hello world')
    const buf = useEditorStore.getState().buffers['key1']
    expect(buf.content).toBe('hello world')
    expect(buf.isDirty).toBe(true)
  })

  it('markSaved clears dirty flag', () => {
    useEditorStore.getState().openBuffer('key1', 'hello', { language: 'typescript' })
    useEditorStore.getState().updateContent('key1', 'changed')
    useEditorStore.getState().markSaved('key1')
    const buf = useEditorStore.getState().buffers['key1']
    expect(buf.isDirty).toBe(false)
    expect(buf.savedContent).toBe('changed')
  })

  it('what a save of unknown outcome sent is forgotten by the next save and by a reload', () => {
    useEditorStore.getState().openBuffer('key1', 'hello', { language: 'typescript' })
    useEditorStore.getState().setLastSent('key1', 'sent')
    useEditorStore.getState().markSaved('key1')
    expect(useEditorStore.getState().buffers['key1'].lastSent).toBeUndefined()
    useEditorStore.getState().setLastSent('key1', 'sent')
    useEditorStore.getState().reloadBuffer('key1', 'new')
    expect(useEditorStore.getState().buffers['key1'].lastSent).toBeUndefined()
  })

  it('closeBuffer removes the buffer', () => {
    useEditorStore.getState().openBuffer('key1', 'hello', { language: 'typescript' })
    useEditorStore.getState().closeBuffer('key1')
    expect(useEditorStore.getState().buffers['key1']).toBeUndefined()
  })

  it('reloadBuffer replaces content without marking dirty', () => {
    useEditorStore.getState().openBuffer('key1', 'old', { language: 'typescript' })
    useEditorStore.getState().reloadBuffer('key1', 'new')
    const buf = useEditorStore.getState().buffers['key1']
    expect(buf.content).toBe('new')
    expect(buf.savedContent).toBe('new')
    expect(buf.isDirty).toBe(false)
    expect(buf.eol).toBe('lf')
  })

  it('updateCursor stores cursor position', () => {
    useEditorStore.getState().openBuffer('key1', '', { language: 'plaintext' })
    useEditorStore.getState().attachPane('pane-a', 'key1')
    useEditorStore.getState().updateCursor('pane-a', 10, 5)
    const pane = useEditorStore.getState().paneStates['pane-a']
    expect(pane.cursorPosition).toEqual({ line: 10, column: 5 })
  })

  it('markSaved updates lastStat when stat is provided', () => {
    useEditorStore.getState().openBuffer('key1', 'hello', { language: 'typescript' })
    const stat = { mtime: 2000, size: 50 }
    useEditorStore.getState().markSaved('key1', stat)
    const buf = useEditorStore.getState().buffers['key1']
    expect(buf.lastStat).toEqual({ mtime: 2000, size: 50 })
  })

  it('markSaved preserves existing lastStat when no stat provided', () => {
    const initialStat = { mtime: 1000, size: 30 }
    useEditorStore.getState().openBuffer('key1', 'hello', { language: 'typescript' }, initialStat)
    useEditorStore.getState().markSaved('key1')
    const buf = useEditorStore.getState().buffers['key1']
    expect(buf.lastStat).toEqual({ mtime: 1000, size: 30 })
  })

  it('markSaved without a new baseline keeps mtime and size but drops the old stamp and hash', () => {
    useEditorStore.getState().openBuffer('key1', 'hello', { language: 'typescript' }, { mtime: 1000, size: 30, stamp: 's', sha256: 'old' })
    useEditorStore.getState().markSaved('key1')
    expect(useEditorStore.getState().buffers['key1'].lastStat).toEqual({ mtime: 1000, size: 30 })
  })

  it('tiptapViewState defaults to null and saveTiptapViewState writes it (AC4)', () => {
    const store = useEditorStore.getState()
    store.openBuffer('k1', 'hello', { language: 'markdown' })
    store.attachPane('p1', 'k1')
    expect(useEditorStore.getState().paneStates['p1'].tiptapViewState).toBeNull()

    store.saveTiptapViewState('p1', { scrollTop: 120, selection: { type: 'text', from: 3, to: 7 } })
    expect(useEditorStore.getState().paneStates['p1'].tiptapViewState).toEqual({
      scrollTop: 120,
      selection: { type: 'text', from: 3, to: 7 },
    })
  })

  it('saveTiptapViewState on a missing pane is a no-op (AC4)', () => {
    const before = useEditorStore.getState().paneStates
    useEditorStore.getState().saveTiptapViewState('nope', { scrollTop: 1, selection: null })
    expect(useEditorStore.getState().paneStates).toBe(before)
  })

  // --- T2.4: the shape of the file as loaded ---------------------------------
  //
  // `eol` is a live property of the current content — `normalizeMetadata`
  // recomputes it on every updateContent/reloadBuffer — so it cannot say what
  // the file looked like on disk. `sourceEol` / `sourceTrailingNewline` can:
  // they are written once per load and never move while the user edits.

  it('records the loaded line ending and trailing newline (T2.4)', () => {
    useEditorStore.getState().openBuffer('crlf', 'a\r\nb\r\n', { language: 'markdown' })
    useEditorStore.getState().openBuffer('lf', 'a\nb', { language: 'markdown' })

    expect(useEditorStore.getState().buffers['crlf']).toMatchObject({
      sourceEol: 'crlf',
      sourceTrailingNewline: true,
    })
    expect(useEditorStore.getState().buffers['lf']).toMatchObject({
      sourceEol: 'lf',
      sourceTrailingNewline: false,
    })
  })

  it('sourceMixedEol follows Monaco: CR-led endings over half -> crlf, else lf, one kind -> null', () => {
    const open = (c: string) => { useEditorStore.getState().clearAllBuffers(); useEditorStore.getState().openBuffer('m', c, { language: 'plaintext' }); return useEditorStore.getState().buffers['m']!.sourceMixedEol }
    expect(open('a\r\nb\nc\n')).toBe('lf')
    expect(open('a\r\nb\r\nc\n')).toBe('crlf')
    expect(open('a\r\nb\n')).toBe('lf')
    expect(open('a\rb\r\nc\n')).toBe('crlf')
    expect(open('a\r\nb\r\n')).toBeNull()
    expect(open('a\nb\n')).toBeNull()
    expect(open('abc')).toBeNull()
  })

  it('reloadBuffer recomputes sourceMixedEol, updateContent leaves it', () => {
    useEditorStore.getState().openBuffer('m', 'a\r\nb\nc\n', { language: 'plaintext' })
    useEditorStore.getState().updateContent('m', 'a\nb\nc\n')
    expect(useEditorStore.getState().buffers['m']!.sourceMixedEol).toBe('lf')
    useEditorStore.getState().reloadBuffer('m', 'a\r\nb\r\nc\r\n')
    expect(useEditorStore.getState().buffers['m']!.sourceMixedEol).toBeNull()
    useEditorStore.getState().reloadBuffer('m', 'a\r\nb\r\nc\r\nd\n')
    expect(useEditorStore.getState().buffers['m']!.sourceMixedEol).toBe('crlf')
  })

  it('a file with lone CRs is marked too: Monaco rewrites every one of them', () => {
    const open = (c: string) => { useEditorStore.getState().clearAllBuffers(); useEditorStore.getState().openBuffer('m', c, { language: 'plaintext' }); return useEditorStore.getState().buffers['m']!.sourceMixedEol }
    expect(open('a\rb\r')).toBe('crlf')
    expect(open('a\rb\r\n')).toBe('crlf')
    expect(open('a\rb\nc\nd\n')).toBe('lf')
    expect(open('')).toBeNull()
    expect(open('a\r\nb')).toBeNull()
  })

  it('a mixed buffer keeps the original endings except the edit, whatever EOL Monaco hands over', () => {
    const st = useEditorStore
    st.getState().openBuffer('m', 'a\r\nb\nc\rd\n', { language: 'plaintext' })
    st.getState().updateContent('m', 'a\nbX\nc\nd\n')
    expect(st.getState().buffers['m']!.content).toBe('a\r\nbX\nc\rd\n')
    expect(st.getState().buffers['m']!.isDirty).toBe(true)
  })

  it('an undo to the normalized original is clean and equals savedContent', () => {
    const st = useEditorStore
    st.getState().openBuffer('m', 'a\r\nb\nc\n', { language: 'plaintext' })
    st.getState().updateContent('m', 'a\nbX\nc\n')
    st.getState().updateContent('m', 'a\nb\nc\n')
    const b = st.getState().buffers['m']!
    expect(b.isDirty).toBe(false)
    expect(b.content).toBe(b.savedContent)
  })

  it('a non-mixed buffer stores what it is given', () => {
    useEditorStore.getState().openBuffer('m', 'a\r\nb\r\n', { language: 'plaintext' })
    useEditorStore.getState().updateContent('m', 'a\nb\nc\n')
    expect(useEditorStore.getState().buffers['m']!.content).toBe('a\nb\nc\n')
  })

  it('a save keeps the file mixed and the next update restores against what was written', () => {
    const st = useEditorStore
    st.getState().openBuffer('m', 'a\r\nb\nc\n', { language: 'plaintext' })
    st.getState().updateContent('m', 'a\nb\nc\nd\n')
    st.getState().markSaved('m')
    expect(st.getState().buffers['m']!.sourceMixedEol).not.toBeNull()
    st.getState().updateContent('m', 'a\nb\nc\ndX\n')
    expect(st.getState().buffers['m']!.content).toBe('a\r\nb\nc\ndX\n')
  })

  it('a save that leaves one kind of ending keeps restoring: the editor still holds the model it loaded in its own EOL', () => {
    const st = useEditorStore
    st.getState().openBuffer('m', 'a\r\nb\r\nc\n', { language: 'plaintext' }) // CRLF-led: Monaco's model is CRLF
    st.getState().updateContent('m', 'c\r\n') // a and b deleted
    expect(st.getState().buffers['m']!.content).toBe('c\n')
    st.getState().markSaved('m')
    st.getState().updateContent('m', 'cX\r\n')
    expect(st.getState().buffers['m']!.content).toBe('cX\n')
    expect(st.getState().buffers['m']!.sourceMixedEol).toBe('crlf')
  })

  it('leaves the source shape alone while the content changes, unlike eol (T2.4)', () => {
    useEditorStore.getState().openBuffer('key1', 'a\r\nb\r\n', { language: 'markdown' })

    // Editing away every CRLF and the trailing newline: `eol` follows the draft,
    // the source shape does not — it still describes the file on disk.
    useEditorStore.getState().updateContent('key1', 'a\nb')

    expect(useEditorStore.getState().buffers['key1']).toMatchObject({
      eol: 'lf',
      sourceEol: 'crlf',
      sourceTrailingNewline: true,
    })
  })

  it('re-derives the source shape when the file is reloaded from disk (T2.4)', () => {
    useEditorStore.getState().openBuffer('key1', 'a\r\nb\r\n', { language: 'markdown' })
    useEditorStore.getState().reloadBuffer('key1', 'a\nb')

    expect(useEditorStore.getState().buffers['key1']).toMatchObject({
      sourceEol: 'lf',
      sourceTrailingNewline: false,
    })
  })

  it('carries the source shape across markSaved and renameBuffer (T2.4)', () => {
    useEditorStore.getState().openBuffer('old', 'a\r\nb\r\n', { language: 'markdown' })
    useEditorStore.getState().updateContent('old', 'a\r\nb\r\nc\r\n')
    useEditorStore.getState().markSaved('old', { mtime: 5, size: 9 })
    useEditorStore.getState().renameBuffer('old', 'new', { language: 'markdown' })

    expect(useEditorStore.getState().buffers['new']).toMatchObject({
      sourceEol: 'crlf',
      sourceTrailingNewline: true,
    })
  })

  // Preservation relies on the partial-merge shape of `renameBuffer`
  // (`{ ...buffer, ...metadata }`) rather than on any special case, so it holds
  // only as long as the source shape stays OUT of `EditorBufferMetadata`. This
  // pins that: a caller passing every metadata field must not be able to reach
  // these two.
  it('cannot be clobbered by a metadata caller that passes everything (T2.4)', () => {
    useEditorStore.getState().openBuffer('old', 'a\r\nb\r\n', { language: 'markdown' })
    useEditorStore.getState().renameBuffer('old', 'new', {
      language: 'plaintext',
      languageSource: 'manual',
      eol: 'lf',
      encoding: 'utf8',
      untitled: undefined,
    })

    expect(useEditorStore.getState().buffers['new']).toMatchObject({
      language: 'plaintext',
      eol: 'lf',
      sourceEol: 'crlf',
      sourceTrailingNewline: true,
    })
  })

  // Leading blank lines belong to the same family: Tiptap drops them at parse
  // time, so the only place they can survive is the buffer.

  it('records how many blank lines the file opened with', () => {
    useEditorStore.getState().openBuffer('none', '# Title\n', { language: 'markdown' })
    useEditorStore.getState().openBuffer('one', '\n# Title\n', { language: 'markdown' })
    useEditorStore.getState().openBuffer('three', '\n\n\n# Title\n', { language: 'markdown' })
    useEditorStore.getState().openBuffer('crlf', '\r\n\r\n# Title\r\n', { language: 'markdown' })

    expect(useEditorStore.getState().buffers['none'].sourceLeadingBlankLines).toBe(0)
    expect(useEditorStore.getState().buffers['one'].sourceLeadingBlankLines).toBe(1)
    expect(useEditorStore.getState().buffers['three'].sourceLeadingBlankLines).toBe(3)
    expect(useEditorStore.getState().buffers['crlf'].sourceLeadingBlankLines).toBe(2)
  })

  // A file of nothing but newlines is the degenerate case: it serializes to the
  // empty string, so the recorded shape is the ONLY thing that can put it back.
  // Reporting 0 for all of them (the original behaviour) collapsed `\n\n` to a
  // single `\n` on the first Live Mode edit — a file losing lines it still had.
  // The count is one short of the newlines present because the last one is
  // already accounted for by `sourceTrailingNewline`.
  it('records the line count of a file that is only newlines', () => {
    useEditorStore.getState().openBuffer('one', '\n', { language: 'markdown' })
    useEditorStore.getState().openBuffer('two', '\n\n', { language: 'markdown' })
    useEditorStore.getState().openBuffer('three', '\n\n\n', { language: 'markdown' })
    useEditorStore.getState().openBuffer('crlf-two', '\r\n\r\n', { language: 'markdown' })
    useEditorStore.getState().openBuffer('empty', '', { language: 'markdown' })

    expect(useEditorStore.getState().buffers['one'].sourceLeadingBlankLines).toBe(0)
    expect(useEditorStore.getState().buffers['two'].sourceLeadingBlankLines).toBe(1)
    expect(useEditorStore.getState().buffers['three'].sourceLeadingBlankLines).toBe(2)
    expect(useEditorStore.getState().buffers['crlf-two'].sourceLeadingBlankLines).toBe(1)
    expect(useEditorStore.getState().buffers['empty'].sourceLeadingBlankLines).toBe(0)
  })

  it('leaves the leading blank line count alone while the content changes', () => {
    useEditorStore.getState().openBuffer('key1', '\n\n# Title\n', { language: 'markdown' })
    useEditorStore.getState().updateContent('key1', '# Title changed')

    expect(useEditorStore.getState().buffers['key1'].sourceLeadingBlankLines).toBe(2)
  })

  it('re-derives the leading blank line count when the file is reloaded', () => {
    useEditorStore.getState().openBuffer('key1', '\n\n# Title\n', { language: 'markdown' })
    useEditorStore.getState().reloadBuffer('key1', '# Title\n')

    expect(useEditorStore.getState().buffers['key1'].sourceLeadingBlankLines).toBe(0)
  })

  // Keeping the source shape out of `EditorBufferMetadata` makes it unreachable
  // through the TYPE, which is not the same as unreachable at runtime: a caller
  // casting its way past the signature would silently rewrite the file's shape
  // and, with it, what the next save writes to disk. `renameBuffer` therefore
  // re-asserts the buffer's own values after the merge instead of trusting the
  // spread order.
  it('survives a metadata caller that casts the source shape keys in', () => {
    useEditorStore.getState().openBuffer('old', '\n\na\r\nb\r\n', { language: 'markdown' })

    useEditorStore.getState().renameBuffer('old', 'new', {
      language: 'plaintext',
      sourceEol: 'lf',
      sourceTrailingNewline: false,
      sourceLeadingBlankLines: 0,
    } as unknown as Partial<EditorBufferMetadata>)

    expect(useEditorStore.getState().buffers['new']).toMatchObject({
      language: 'plaintext',
      sourceEol: 'crlf',
      sourceTrailingNewline: true,
      sourceLeadingBlankLines: 2,
    })
  })
})

describe('useEditorStore read-only buffers', () => {
  beforeEach(() => {
    useEditorStore.getState().clearAllBuffers()
    useEditorStore.getState().openBuffer('ro', 'lossy \uFFFD text', { language: 'plaintext', readOnly: true })
  })

  it('is opened with readOnly set and ignores updateContent', () => {
    useEditorStore.getState().updateContent('ro', 'typed')
    expect(useEditorStore.getState().buffers.ro).toMatchObject({ readOnly: true, content: 'lossy \uFFFD text', isDirty: false })
  })

  it('markSaved never moves a read-only buffer', () => {
    useEditorStore.getState().markSaved('ro', { mtime: 9, size: 9 })
    expect(useEditorStore.getState().buffers.ro).toMatchObject({ savedContent: 'lossy \uFFFD text', lastStat: null })
  })

  it('a reload (restore reconcile, external change) keeps it read-only and clean', () => {
    useEditorStore.getState().reloadBuffer('ro', 'fresh', { mtime: 2, size: 5 }, 'utf8')
    expect(useEditorStore.getState().buffers.ro).toMatchObject({ readOnly: true, isDirty: false, content: 'fresh' })
  })

  it('an ordinary buffer is not read-only', () => {
    useEditorStore.getState().openBuffer('rw', 'a', { language: 'plaintext' })
    expect(useEditorStore.getState().buffers.rw.readOnly).toBeFalsy()
  })
})

describe('releasePane and markSaved content', () => {
  beforeEach(() => {
    useEditorStore.getState().clearAllBuffers()
  })

  it('releasePane drops a clean buffer with its last pane and keeps a dirty one', () => {
    const s = useEditorStore.getState()
    s.openBuffer('clean', 'a', { language: 'plaintext' })
    s.openBuffer('dirty', 'a', { language: 'plaintext' })
    s.updateContent('dirty', 'b')
    s.attachPane('p1', 'clean')
    s.attachPane('p2', 'dirty')
    s.releasePane('p1', 'clean')
    s.releasePane('p2', 'dirty')
    expect(useEditorStore.getState().buffers.clean).toBeUndefined()
    expect(useEditorStore.getState().buffers.dirty).toMatchObject({ content: 'b', isDirty: true })
    expect(useEditorStore.getState().paneStates).toEqual({})
  })

  it('closePane still drops a dirty buffer (the explicit discard callers rely on it)', () => {
    const s = useEditorStore.getState()
    s.openBuffer('dirty', 'a', { language: 'plaintext' })
    s.updateContent('dirty', 'b')
    s.attachPane('p', 'dirty')
    s.closePane('p', 'dirty')
    expect(useEditorStore.getState().buffers.dirty).toBeUndefined()
  })

  it('attachPane rebinding keeps the dirty buffer it leaves', () => {
    const s = useEditorStore.getState()
    s.openBuffer('x', 'a', { language: 'plaintext' })
    s.updateContent('x', 'b')
    s.attachPane('p', 'x')
    s.attachPane('p', 'y')
    expect(useEditorStore.getState().buffers.x?.isDirty).toBe(true)
  })

  it('markSaved takes the written content as savedContent and recomputes isDirty', () => {
    const s = useEditorStore.getState()
    s.openBuffer('k', 'a', { language: 'plaintext' })
    s.updateContent('k', 'abc')
    s.markSaved('k', undefined, 'ab')
    expect(useEditorStore.getState().buffers.k).toMatchObject({ savedContent: 'ab', isDirty: true })
    s.markSaved('k', undefined, 'abc')
    expect(useEditorStore.getState().buffers.k).toMatchObject({ savedContent: 'abc', isDirty: false })
  })
})

describe('useEditorStore conflict', () => {
  const changed = { kind: 'changed' as const, meta: { mtime: 2, size: 3 }, disk: { text: 'disk', encoding: 'utf8' as const }, dismissed: false, comparing: false }

  beforeEach(() => {
    useEditorStore.getState().clearAllBuffers()
    useEditorStore.getState().openBuffer('k', 'base', { language: 'plaintext' }, { mtime: 1, size: 4 })
  })

  it('a buffer without a conflict carries no conflict field value', () => {
    expect(useEditorStore.getState().buffers.k.conflict).toBeUndefined()
  })

  it('sets and clears the conflict without touching the content or the baseline', () => {
    useEditorStore.getState().updateContent('k', 'mine')
    useEditorStore.getState().setConflict('k', changed)
    expect(useEditorStore.getState().buffers.k).toMatchObject({ conflict: changed, content: 'mine', lastStat: { mtime: 1, size: 4 } })
    useEditorStore.getState().setConflict('k', null)
    expect(useEditorStore.getState().buffers.k.conflict).toBeUndefined()
  })

  it('setBaseline moves only the baseline', () => {
    useEditorStore.getState().updateContent('k', 'mine')
    useEditorStore.getState().setBaseline('k', { mtime: 9, size: 9, stamp: 's' })
    expect(useEditorStore.getState().buffers.k).toMatchObject({ lastStat: { mtime: 9, size: 9, stamp: 's' }, content: 'mine', savedContent: 'base', isDirty: true })
  })

  it('markSaved and reloadBuffer clear the conflict; renameBuffer carries it', () => {
    useEditorStore.getState().setConflict('k', changed)
    useEditorStore.getState().renameBuffer('k', 'k2')
    expect(useEditorStore.getState().buffers.k2.conflict).toEqual(changed)
    useEditorStore.getState().markSaved('k2', { mtime: 3, size: 4 })
    expect(useEditorStore.getState().buffers.k2.conflict).toBeUndefined()
    useEditorStore.getState().setConflict('k2', changed)
    useEditorStore.getState().reloadBuffer('k2', 'new')
    expect(useEditorStore.getState().buffers.k2.conflict).toBeUndefined()
  })

  it('ignores a buffer that is gone', () => {
    useEditorStore.getState().setConflict('nope', changed)
    useEditorStore.getState().setBaseline('nope', { mtime: 1, size: 1 })
    expect(useEditorStore.getState().buffers.nope).toBeUndefined()
  })
})
