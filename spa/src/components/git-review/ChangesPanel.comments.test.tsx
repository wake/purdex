import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ConversationApiError } from '../../lib/conversations/api'
import type { GitFile, GitFileContent, GitStatus } from '../../lib/git-review/api'
import { clearAllChanges } from '../../lib/git-review/changes-memory'
import { conversationBinding } from '../../lib/conversations/panel-memory'
import { useI18nStore } from '../../stores/useI18nStore'
import { useReviewCommentsStore } from '../../stores/useReviewCommentsStore'
import { ChangesPanel } from './ChangesPanel'

const gitStatus = vi.hoisted(() => vi.fn())
const gitFile = vi.hoisted(() => vi.fn())
vi.mock('../../lib/git-review/api', () => ({ fetchGitStatus: gitStatus, fetchGitFile: gitFile }))
// the editor is not the subject here: it never mounts, so no card is drawn into a zone; what is listed outside it is
vi.mock('../editor/monaco-lazy', () => ({ DiffEditor: () => <div data-testid="monaco-diff" /> }))

const t = (k: string, p?: Record<string, string | number>) => useI18nStore.getState().t(k, p)
const S = 's'
const f = (path: string, status: GitFile['status'] = 'modified'): GitFile => ({ path, status, added: 2, removed: 1 })
const status = (files: GitFile[], over: Partial<GitStatus> = {}): GitStatus => ({ root: '/r', branch: 'feat', scope: 'uncommitted', rev: 'abcdef0123456789', files, truncated: false, ...over })
const mount = () => render(<ChangesPanel paneKey="p" binding={conversationBinding('h', S)} visible status="idle" turns={[]} capabilities={undefined} />)
const st = () => useReviewCommentsStore.getState()
const list = () => st().byConversation[S]?.comments ?? []
const text = (modified: string): GitFileContent => ({ path: 'a.go', kind: 'text', original: 'old', modified })
const rowOf = (name: string) => screen.getAllByTestId('change-row').find((r) => r.textContent?.includes(name))!

/** A saved comment. */
function saved(path: string, line: number, lineText: string, body = 'fix'): string {
  const id = st().open(S, path, line, lineText)
  st().setDraft(S, id, body)
  st().save(S, id)
  return id
}

beforeEach(() => {
  cleanup(); clearAllChanges(); gitStatus.mockReset(); gitFile.mockReset().mockReturnValue(new Promise(() => {}))
  localStorage.clear(); useReviewCommentsStore.setState({ byConversation: {} })
})

describe('the number on the file row', () => {
  it('counts what is waiting to go out: not an open card, not a sent one; it sits left of +N −M, named for the reader', async () => {
    const a = saved('a.go', 1, 'x'); saved('a.go', 2, 'y')
    const sent = saved('a.go', 3, 'z'); st().markSent(S, [sent], 1)
    st().open(S, 'a.go', 4, 'w') // an open new card
    void a
    gitStatus.mockResolvedValue(status([f('a.go'), f('b.go')]))
    mount()
    await waitFor(() => expect(screen.getAllByTestId('change-row')).toHaveLength(2))
    const badge = within(rowOf('a.go')).getByLabelText(t('changes.comment.unsent', { n: 2 }))
    expect(badge).toHaveTextContent('2')
    expect(badge.className).toContain('text-accent')
    const plus = within(rowOf('a.go')).getByText('+2')
    expect(badge.compareDocumentPosition(plus) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(rowOf('b.go')).queryByLabelText(/\d/)).toBeNull()
  })
})

describe('comments the diff cannot place', () => {
  const lostHeads = () => screen.queryAllByTestId('comment-line')

  it('in the open file, above the diff, each with its old line number and the line it was on; they can be deleted', async () => {
    saved('a.go', 7, 'gone := 1', 'was here'); saved('a.go', 2, 'still', 'found')
    gitStatus.mockResolvedValue(status([f('a.go')]))
    gitFile.mockResolvedValue(text('one\nstill\nthree'))
    mount()
    await waitFor(() => expect(screen.getAllByTestId('change-row')).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: /a\.go/ }))
    await screen.findByTestId('monaco-diff')
    expect(lostHeads()).toHaveLength(1)
    expect(lostHeads()[0]).toHaveTextContent('L7')
    expect(lostHeads()[0]).toHaveTextContent('gone := 1')
    expect(screen.getByText('was here')).toBeInTheDocument()
    expect(screen.queryByText('found')).toBeNull() // placed on its line: that is the editor's, not this list's
    expect(lostHeads()[0].compareDocumentPosition(screen.getByTestId('monaco-diff')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: t('changes.comment.delete') }))
    expect(list().map((c) => c.body)).toEqual(['found'])
  })

  it('a file that has no text to show (binary) lists all of its comments there', async () => {
    saved('a.go', 7, 'x', 'on binary')
    gitStatus.mockResolvedValue(status([f('a.go')]))
    gitFile.mockResolvedValue({ path: 'a.go', kind: 'binary' })
    mount()
    await waitFor(() => expect(screen.getAllByTestId('change-row')).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: /a\.go/ }))
    expect(await screen.findByText('on binary')).toBeInTheDocument()
    expect(lostHeads()[0]).toHaveTextContent('L7')
  })

  it('a file that could not be read still shows them, and they can be deleted', async () => {
    saved('a.go', 7, 'x', 'on error')
    gitStatus.mockResolvedValue(status([f('a.go')]))
    gitFile.mockRejectedValue(new ConversationApiError(500, 'git_failed'))
    mount()
    await waitFor(() => expect(screen.getAllByTestId('change-row')).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: /a\.go/ }))
    expect(await screen.findByText('on error')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: t('changes.comment.delete') }))
    expect(list()).toEqual([])
  })

  it('a closed row lists nothing: its comments are counted on the row, and shown when it opens', async () => {
    saved('a.go', 7, 'x', 'closed')
    gitStatus.mockResolvedValue(status([f('a.go')]))
    mount()
    await waitFor(() => expect(screen.getAllByTestId('change-row')).toHaveLength(1))
    expect(screen.queryByText('closed')).toBeNull()
  })
})

describe('comments of a file that is not in the list', () => {
  const tail = () => screen.getByTestId('comments-elsewhere')

  it('are at the end of the list under the file name, each with its line, and can be edited and deleted', async () => {
    saved('gone/dir/old.go', 5, 'return err', 'wrap it')
    gitStatus.mockResolvedValue(status([f('a.go')]))
    mount()
    await waitFor(() => expect(screen.getAllByTestId('change-row')).toHaveLength(1))
    expect(tail()).toHaveTextContent('old.go')
    expect(tail()).toHaveTextContent('gone/dir/')
    expect(within(tail()).getByTestId('comment-line')).toHaveTextContent('L5')
    expect(within(tail()).getByTestId('comment-line')).toHaveTextContent('return err')
    expect(screen.getAllByTestId('change-row')[0].compareDocumentPosition(tail()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(within(tail()).getByRole('button', { name: t('changes.comment.edit') }))
    const box = within(tail()).getByRole('textbox')
    expect(box).toHaveFocus()
    fireEvent.change(box, { target: { value: 'wrap it twice' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(list()[0].body).toBe('wrap it twice')
    fireEvent.click(within(tail()).getByRole('button', { name: t('changes.comment.delete') }))
    expect(list()).toEqual([])
    expect(screen.queryByTestId('comments-elsewhere')).toBeNull()
  })

  it('a cut list does not say the file is gone: its comments are listed all the same', async () => {
    saved('beyond.go', 5, 'x', 'past the cut')
    gitStatus.mockResolvedValue(status([f('a.go')], { truncated: true }))
    mount()
    expect(await screen.findByText('past the cut')).toBeInTheDocument()
    expect(screen.getByText(t('changes.truncated'))).toBeInTheDocument()
  })

  it('are there before the status has come, and when it could not be read', async () => {
    saved('a.go', 5, 'x', 'early')
    let fail!: (e: unknown) => void
    gitStatus.mockReturnValue(new Promise((_, rej) => { fail = rej }))
    mount()
    expect(screen.getByText('early')).toBeInTheDocument()
    await act(async () => { fail(new ConversationApiError(404, 'not_a_repo')); await Promise.resolve() })
    expect(await screen.findByText(t('changes.error.not_a_repo'))).toBeInTheDocument()
    expect(screen.getByText('early')).toBeInTheDocument()
  })

  it('a comment is in one place only: a file in the list does not get one', async () => {
    saved('a.go', 5, 'x', 'in the list')
    gitStatus.mockResolvedValue(status([f('a.go')]))
    mount()
    await waitFor(() => expect(screen.getAllByTestId('change-row')).toHaveLength(1))
    expect(screen.queryByTestId('comments-elsewhere')).toBeNull()
  })

  it('the other conversations\' comments are not listed', async () => {
    const id = st().open('other', 'x.go', 1, 'q'); st().setDraft('other', id, 'not mine'); st().save('other', id)
    gitStatus.mockResolvedValue(status([f('a.go')]))
    mount()
    await waitFor(() => expect(screen.getAllByTestId('change-row')).toHaveLength(1))
    expect(screen.queryByText('not mine')).toBeNull()
  })
})
