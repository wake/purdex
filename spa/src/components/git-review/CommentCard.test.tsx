import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useReviewCommentsStore } from '../../stores/useReviewCommentsStore'
import { useI18nStore } from '../../stores/useI18nStore'
import { fits } from '../../lib/git-review/review-message'
import { CommentCard } from './CommentCard'

const S = 's1'
const st = () => useReviewCommentsStore.getState()
const t = (k: string) => useI18nStore.getState().t(k)
const list = () => st().byConversation[S]?.comments ?? []

function Harness({ id, onDone }: { id: string; onDone?: () => void }) {
  const c = useReviewCommentsStore((s) => s.byConversation[S]?.comments.find((x) => x.id === id))
  return c ? <CommentCard sid={S} comment={c} line={c.line} onDone={onDone} /> : <div data-testid="gone" />
}
const openCard = (draft = '') => { const id = st().open(S, 'a.go', 3, 'x := 1'); if (draft) st().setDraft(S, id, draft); return id }
const savedCard = (body = 'fix this') => { const id = openCard(body); st().save(S, id); return id }
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement

beforeEach(() => { cleanup(); localStorage.clear(); useReviewCommentsStore.setState({ byConversation: {} }) })
afterEach(() => cleanup())

describe('an open card', () => {
  it('takes the focus with the caret at the end, and typing goes to the draft', () => {
    render(<Harness id={openCard('abc')} />)
    expect(box()).toHaveFocus()
    expect([box().selectionStart, box().selectionEnd]).toEqual([3, 3])
    fireEvent.change(box(), { target: { value: 'abcd' } })
    expect(list()[0].draft).toBe('abcd')
  })

  it('Enter saves and tells the caller; Shift+Enter is a new line and saves nothing', () => {
    const done = vi.fn()
    render(<Harness id={openCard('fix')} onDone={done} />)
    fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true })
    expect(list()[0].draft).toBe('fix')
    expect(done).not.toHaveBeenCalled()
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(list()[0]).toMatchObject({ body: 'fix' })
    expect(list()[0].draft).toBeUndefined()
    expect(done).toHaveBeenCalledTimes(1)
  })

  it('Esc cancels: a new card goes, an edited one keeps its saved text; the key goes no further (it must not close the panel)', () => {
    const outer = vi.fn()
    document.addEventListener('keydown', outer)
    const id = openCard('draft')
    const done = vi.fn()
    const r = render(<Harness id={id} onDone={done} />)
    fireEvent.keyDown(box(), { key: 'Escape' })
    expect(list()).toHaveLength(0)
    expect(done).toHaveBeenCalledTimes(1)
    r.unmount()
    const id2 = savedCard('keep')
    st().edit(S, id2)
    st().setDraft(S, id2, 'changed')
    render(<Harness id={id2} />)
    fireEvent.keyDown(box(), { key: 'Escape' })
    expect(list()[0]).toMatchObject({ body: 'keep' })
    expect(list()[0].draft).toBeUndefined()
    expect(outer).not.toHaveBeenCalled()
    document.removeEventListener('keydown', outer)
  })

  it('a key inside the box does not reach the parents', () => {
    const outer = vi.fn()
    const { container } = render(<div onKeyDown={outer} onMouseDown={outer} onClick={outer}><Harness id={openCard()} /></div>)
    fireEvent.keyDown(box(), { key: 'a' })
    fireEvent.mouseDown(box())
    fireEvent.click(container.querySelector('button')!)
    expect(outer).not.toHaveBeenCalled()
  })

  it.each([['isComposing', { isComposing: true }], ['keyCode 229', { keyCode: 229 }]])('Enter and Esc while composing (%s) do nothing', (_n, init) => {
    render(<Harness id={openCard('ni')} />)
    fireEvent.keyDown(box(), { key: 'Enter', ...init })
    fireEvent.keyDown(box(), { key: 'Escape', ...init })
    expect(list()[0]).toMatchObject({ body: '', draft: 'ni' })
  })

  it('the two icon buttons: cancel and save, each named', () => {
    const id = openCard('fix')
    render(<Harness id={id} />)
    fireEvent.click(screen.getByRole('button', { name: t('changes.comment.save') }))
    expect(list()[0]).toMatchObject({ body: 'fix' })
    act(() => st().edit(S, id))
    fireEvent.click(screen.getByRole('button', { name: t('changes.comment.cancel') }))
    expect(list()[0].draft).toBeUndefined()
  })

  it('a text too long for one message says so under the box, and neither Enter nor the button saves it', () => {
    render(<Harness id={openCard('x'.repeat(5000))} />)
    expect(screen.getByText(t('changes.comment.too_long'))).toBeInTheDocument()
    expect(screen.getByRole('button', { name: t('changes.comment.save') })).toBeDisabled()
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(list()[0].draft).toBeDefined()
  })

  it('the line it is measured with is the larger of the shown line and the saved one', () => {
    // "path:line" is part of the message: the same text fits next to line 1 and not next to a 9-digit line
    let n = 3800
    while (fits({ path: 'a.go', line: 999999999, lineText: 'x := 1', body: 'x'.repeat(n) })) n++
    const c = { id: 'i', path: 'a.go', line: 1, lineText: 'x := 1', body: '', draft: 'x'.repeat(n) }
    expect(fits({ path: 'a.go', line: 1, lineText: 'x := 1', body: c.draft })).toBe(true)
    const tooLong = () => screen.queryByText(t('changes.comment.too_long')) !== null
    const { rerender } = render(<CommentCard sid={S} comment={c} line={1} />)
    expect(tooLong()).toBe(false)
    rerender(<CommentCard sid={S} comment={c} line={999999999} />)
    expect(tooLong()).toBe(true)
    rerender(<CommentCard sid={S} comment={{ ...c, line: 999999999 }} line={1} />)
    expect(tooLong()).toBe(true)
  })
})

describe('a saved card', () => {
  it('shows the text as typed, with edit and delete that appear on hover or focus without leaving the layout', () => {
    render(<Harness id={savedCard('line one\nline two')} />)
    const text = screen.getByText(/line one/)
    expect(text.className).toContain('whitespace-pre-wrap')
    expect(text.textContent).toBe('line one\nline two')
    const edit = screen.getByRole('button', { name: t('changes.comment.edit') })
    expect(edit.parentElement?.className).toMatch(/opacity-0/)
    expect(edit.parentElement?.className).toMatch(/group-focus-within:opacity-100/)
    expect(edit.parentElement?.className).not.toMatch(/hidden/)
  })

  it('edit opens it on its saved text and focuses; delete removes it and tells the caller', () => {
    const done = vi.fn()
    render(<Harness id={savedCard('fix')} onDone={done} />)
    fireEvent.click(screen.getByRole('button', { name: t('changes.comment.edit') }))
    expect(box().value).toBe('fix')
    expect(box()).toHaveFocus()
    fireEvent.keyDown(box(), { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: t('changes.comment.delete') }))
    expect(list()).toHaveLength(0)
    expect(done).toHaveBeenCalledTimes(2)
  })

  it('a sent one is faded and carries a check named sent', () => {
    const id = savedCard('fix')
    st().markSent(S, [id], 1)
    const { container } = render(<Harness id={id} />)
    expect(container.firstElementChild?.className).toContain('opacity-60')
    expect(screen.getByLabelText(t('changes.comment.sent'))).toBeInTheDocument()
  })
})
