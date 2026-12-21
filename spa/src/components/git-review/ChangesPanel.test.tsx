import { describe, it, expect, vi, beforeEach } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ConversationApiError } from '../../lib/conversations/api'
import type { GitFile, GitStatus } from '../../lib/git-review/api'
import { clearAllChanges } from '../../lib/git-review/changes-memory'
import { conversationBinding } from '../../lib/conversations/panel-memory'
import { useI18nStore } from '../../stores/useI18nStore'
import { ChangesPanel } from './ChangesPanel'

const gitStatus = vi.hoisted(() => vi.fn())
const gitFile = vi.hoisted(() => vi.fn())
vi.mock('../../lib/git-review/api', () => ({ fetchGitStatus: gitStatus, fetchGitFile: gitFile }))

const t = (k: string) => useI18nStore.getState().t(k)
const BIND = conversationBinding('h', 's')
const f = (path: string, status: GitFile['status'], added: number | null = 1, removed: number | null = 0, more: Partial<GitFile> = {}): GitFile => ({ path, status, added, removed, ...more })
const status = (over: Partial<GitStatus> = {}): GitStatus => ({ root: '/r', branch: 'feat', scope: 'uncommitted', rev: 'abcdef0123456789', base: 'origin/main', files: [], truncated: false, ...over })
const mount = () => render(<ChangesPanel paneKey="p" binding={BIND} visible status="idle" turns={[]} capabilities={undefined} />)
const rows = () => screen.queryAllByTestId('change-row')

beforeEach(() => { cleanup(); clearAllChanges(); gitStatus.mockReset(); gitFile.mockReset().mockReturnValue(new Promise(() => {})) })

describe('the file list', () => {
  it('a row per file: the status as a title, the path, +N −M; rename title carries the old path; null counts draw nothing', async () => {
    gitStatus.mockResolvedValue(status({ files: [
      f('a/b/mod.go', 'modified', 3, 1), f('new.go', 'renamed', 0, 0, { old_path: 'old.go' }), f('x.png', 'untracked', null, null, { binary: true }),
      f('c.go', 'conflicted'), f('d.go', 'deleted', 0, 9), f('e.go', 'added', 5, 0),
    ] }))
    mount()
    await waitFor(() => expect(rows()).toHaveLength(6))
    const [mod, ren, bin] = rows()
    expect(within(mod).getByTitle(t('changes.status.modified'))).toBeInTheDocument()
    expect(mod).toHaveTextContent('a/b/mod.go')
    expect(mod).toHaveTextContent('+3')
    expect(mod).toHaveTextContent('−1')
    expect(within(ren).getByRole('button')).toHaveAttribute('title', 'old.go → new.go') // on the row, not on the diff under it
    expect(bin).not.toHaveTextContent(/[+−]\d/)
    for (const s of ['conflicted', 'deleted', 'added', 'renamed', 'untracked']) expect(screen.getAllByTitle(t(`changes.status.${s}`)).length).toBeGreaterThan(0)
  })

  it('says so when there are no changes; says when the list was cut', async () => {
    gitStatus.mockResolvedValue(status())
    mount()
    expect(await screen.findByText(t('changes.empty'))).toBeInTheDocument()
    expect(screen.queryByText(t('changes.truncated'))).toBeNull()
    cleanup(); clearAllChanges()
    gitStatus.mockResolvedValue(status({ files: [f('a', 'added')], truncated: true }))
    mount()
    expect(await screen.findByText(t('changes.truncated'))).toBeInTheDocument()
    expect(screen.queryByText(t('changes.empty'))).toBeNull()
  })
})

describe('the control row', () => {
  it('names the branch, or the first 8 of the rev when detached', async () => {
    gitStatus.mockResolvedValue(status({ branch: '' }))
    mount()
    expect(await screen.findByText('abcdef01')).toBeInTheDocument()
    cleanup(); clearAllChanges()
    gitStatus.mockResolvedValue(status())
    mount()
    expect(await screen.findByText('feat')).toBeInTheDocument()
  })

  it('switches between uncommitted and the base branch, asking each time; no base, no toggle', async () => {
    gitStatus.mockResolvedValue(status())
    mount()
    const un = await screen.findByRole('button', { name: t('changes.uncommitted') })
    const base = screen.getByRole('button', { name: 'origin/main' })
    expect([un.getAttribute('aria-pressed'), base.getAttribute('aria-pressed')]).toEqual(['true', 'false'])
    gitStatus.mockResolvedValue(status({ scope: 'base', files: [f('only-base', 'added')] }))
    fireEvent.click(base)
    await waitFor(() => expect(rows()).toHaveLength(1))
    expect(gitStatus.mock.calls[1][2]).toBe('base')
    expect(screen.getByRole('button', { name: 'origin/main' })).toHaveAttribute('aria-pressed', 'true')
    cleanup(); clearAllChanges()
    gitStatus.mockResolvedValue(status({ base: undefined }))
    mount()
    await screen.findByText(t('changes.empty'))
    expect(screen.queryByRole('button', { name: t('changes.uncommitted') })).toBeNull()
  })

  it('the refresh button asks again and says it is busy meanwhile', async () => {
    gitStatus.mockResolvedValue(status())
    mount()
    const btn = await screen.findByRole('button', { name: t('changes.refresh') })
    expect(btn).not.toHaveAttribute('aria-busy', 'true')
    let done!: (s: GitStatus) => void
    gitStatus.mockReturnValue(new Promise((r) => { done = r }))
    fireEvent.click(btn)
    expect(btn).toHaveAttribute('aria-busy', 'true')
    done(status())
    await waitFor(() => expect(btn).not.toHaveAttribute('aria-busy', 'true'))
  })
})

describe('errors', () => {
  it('one sentence per code, an unknown code gets the generic one', async () => {
    gitStatus.mockRejectedValue(new ConversationApiError(404, 'not_a_repo'))
    mount()
    expect(await screen.findByText(t('changes.error.not_a_repo'))).toBeInTheDocument()
    cleanup(); clearAllChanges()
    gitStatus.mockRejectedValue(new ConversationApiError(418, 'teapot'))
    mount()
    expect(await screen.findByText(t('changes.error.unknown'))).toBeInTheDocument()
  })

  it('a failed refresh keeps the old list and puts the error above it', async () => {
    gitStatus.mockResolvedValue(status({ files: [f('kept.go', 'modified')] }))
    mount()
    await waitFor(() => expect(rows()).toHaveLength(1))
    gitStatus.mockRejectedValue(new ConversationApiError(503, 'busy'))
    fireEvent.click(screen.getByRole('button', { name: t('changes.refresh') }))
    const err = await screen.findByText(t('changes.error.busy'))
    expect(rows()).toHaveLength(1)
    expect(err.compareDocumentPosition(rows()[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('opening a file', () => {
  const open = (name: string) => screen.getByRole('button', { name: new RegExp(name) })
  it('a click opens it and asks for it, one at a time; the same row again closes it', async () => {
    gitStatus.mockResolvedValue(status({ files: [f('a.go', 'modified'), f('b.go', 'added')] }))
    mount()
    await waitFor(() => expect(rows()).toHaveLength(2))
    expect(open('a.go')).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(open('a.go'))
    expect(open('a.go')).toHaveAttribute('aria-expanded', 'true')
    expect(gitFile.mock.calls[0].slice(0, 3)).toEqual(['h', 's', { scope: 'uncommitted', root: '/r', rev: 'abcdef0123456789', path: 'a.go' }])
    fireEvent.click(open('b.go'))
    expect([open('a.go').getAttribute('aria-expanded'), open('b.go').getAttribute('aria-expanded')]).toEqual(['false', 'true'])
    fireEvent.click(open('b.go'))
    expect(open('b.go')).toHaveAttribute('aria-expanded', 'false')
  })

  it('reading a file shows on the refresh button', async () => {
    gitStatus.mockResolvedValue(status({ files: [f('a.go', 'modified')] }))
    mount()
    await waitFor(() => expect(rows()).toHaveLength(1))
    const btn = screen.getByRole('button', { name: t('changes.refresh') })
    expect(btn).not.toHaveAttribute('aria-busy', 'true')
    fireEvent.click(open('a.go'))
    expect(btn).toHaveAttribute('aria-busy', 'true')
  })

  it('is still open when the panel is mounted again (the tab was switched away and back)', async () => {
    gitStatus.mockResolvedValue(status({ files: [f('a.go', 'modified')] }))
    mount()
    await waitFor(() => expect(rows()).toHaveLength(1))
    fireEvent.click(open('a.go'))
    cleanup()
    mount()
    expect(open('a.go')).toHaveAttribute('aria-expanded', 'true')
  })
})
