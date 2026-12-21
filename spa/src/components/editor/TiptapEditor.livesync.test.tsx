// Real editor, no tiptap mocks: the editor's own update must not swallow the next reload from disk.
import { useState } from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { Editor } from '@tiptap/react'
import { TiptapEditor } from './TiptapEditor'

const editorOf = () => (document.querySelector('.ProseMirror') as (HTMLElement & { editor?: Editor }) | null)?.editor

/** A parent that keeps the file in its own shape, as the pane does: here, with the trailing newline the serializer drops. */
function Kept({ initial }: { initial: string }) {
  const [content, setContent] = useState(initial)
  return <TiptapEditor content={content} isActive={false} onSave={() => {}} onChange={(md) => { const kept = `${md}\n`; setContent(kept); return kept }} />
}

describe('TiptapEditor external reload (real editor)', () => {
  it('typing and undoing within one render does not make the next reload look like its own echo', async () => {
    const props = { isActive: false, onSave: () => {} }
    // The parent mirrors what onChange says, as the buffer does.
    const seen: string[] = []
    const { rerender } = render(<TiptapEditor content="hello" onChange={(md) => { seen.push(md) }} {...props} />)
    await waitFor(() => expect(editorOf()).toBeTruthy())
    const ed = editorOf()!
    // Types a character and takes it back before the parent rendered the first one: the prop never moves.
    act(() => {
      ed.chain().insertContentAt(6, '!').run()
      ed.chain().deleteRange({ from: 6, to: 7 }).run()
    })
    expect(seen).toEqual(['hello!', 'hello'])
    rerender(<TiptapEditor content="hello" onChange={(md) => { seen.push(md) }} {...props} />)

    rerender(<TiptapEditor content="reloaded from disk" onChange={(md) => { seen.push(md) }} {...props} />)
    await waitFor(() => expect(ed.getMarkdown().trim()).toBe('reloaded from disk'))
  })

  it('after a reload from outside, the text it reported before is no longer its echo', async () => {
    const props = { isActive: false, onSave: () => {}, onChange: () => {} }
    const { rerender } = render(<TiptapEditor content="hello" {...props} />)
    await waitFor(() => expect(editorOf()).toBeTruthy())
    const ed = editorOf()!
    act(() => { ed.chain().insertContentAt(6, '!').run() })
    rerender(<TiptapEditor content="hello!" {...props} />)
    rerender(<TiptapEditor content="reloaded" {...props} />)
    await waitFor(() => expect(ed.getMarkdown().trim()).toBe('reloaded'))
    rerender(<TiptapEditor content="hello!" {...props} />)
    await waitFor(() => expect(ed.getMarkdown().trim()).toBe('hello!'))
  })

  it('its own edit coming back in the shape the parent keeps is still its echo: the document is not set again under the cursor', async () => {
    render(<Kept initial={'hello world\n'} />)
    await waitFor(() => expect(editorOf()).toBeTruthy())
    const ed = editorOf()!
    act(() => { ed.chain().setTextSelection(3).insertContent('!').run() })
    expect(ed.getMarkdown()).toBe('he!llo world')
    expect(ed.state.selection.from).toBe(4)
  })
})
