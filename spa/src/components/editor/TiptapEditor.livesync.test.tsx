// Real editor, no tiptap mocks: the editor's own update must not swallow the next reload from disk.
import { act, render, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { Editor } from '@tiptap/react'
import { TiptapEditor } from './TiptapEditor'

const editorOf = () => (document.querySelector('.ProseMirror') as (HTMLElement & { editor?: Editor }) | null)?.editor

describe('TiptapEditor external reload (real editor)', () => {
  it('typing and undoing within one render does not make the next reload look like its own echo', async () => {
    const props = { isActive: false, onSave: () => {} }
    // The parent mirrors what onChange says, as the buffer does.
    const seen: string[] = []
    const { rerender } = render(<TiptapEditor content="hello" onChange={(md) => seen.push(md)} {...props} />)
    await waitFor(() => expect(editorOf()).toBeTruthy())
    const ed = editorOf()!
    // Types a character and takes it back before the parent rendered the first one: the prop never moves.
    act(() => {
      ed.chain().insertContentAt(6, '!').run()
      ed.chain().deleteRange({ from: 6, to: 7 }).run()
    })
    expect(seen).toEqual(['hello!', 'hello'])
    rerender(<TiptapEditor content="hello" onChange={(md) => seen.push(md)} {...props} />)

    rerender(<TiptapEditor content="reloaded from disk" onChange={(md) => seen.push(md)} {...props} />)
    await waitFor(() => expect(ed.getMarkdown().trim()).toBe('reloaded from disk'))
  })
})
