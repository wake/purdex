import { describe, it, expect, vi, beforeEach } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import type { GitReview, GitStatus } from '../../lib/git-review/api'
import { changesKey, clearAllChanges } from '../../lib/git-review/changes-memory'
import { clearAllReviews, refreshReview } from '../../lib/git-review/review-memory'
import { conversationBinding } from '../../lib/conversations/panel-memory'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { ChangesPanel } from './ChangesPanel'

const gitStatus = vi.hoisted(() => vi.fn())
const gitReview = vi.hoisted(() => vi.fn())
vi.mock('../../lib/git-review/api', () => ({ fetchGitStatus: gitStatus, fetchGitFile: vi.fn(), fetchGitReview: gitReview }))

const BIND = conversationBinding('h', 's')
const status = (): GitStatus => ({ root: '/r', branch: 'feat', scope: 'uncommitted', rev: 'abcdef0123456789', base: 'origin/main', files: [], truncated: false })
const review: GitReview = { provider: 'github', pr: { number: 12, url: 'https://x/12', title: 'Add the thing', state: 'open', draft: false }, checks: { passed: 3, failed: 0, pending: 0, failing: [] } }
const panel = (visible = true) => <ChangesPanel paneKey="p" binding={BIND} visible={visible} status="idle" turns={[]} capabilities={undefined} />
const mount = () => render(panel())
const caps = (c: string[]) => useNexHostStore.setState({ byHost: { h: { daemonCapabilities: c } } } as never)

beforeEach(() => {
  cleanup(); clearAllChanges(); clearAllReviews()
  gitStatus.mockReset().mockResolvedValue(status())
  gitReview.mockReset().mockResolvedValue(review)
  caps(['git.review.v1'])
})

describe('the review line in the changes panel', () => {
  it('draws under the control row and above the file list', async () => {
    mount()
    const line = await screen.findByText('Add the thing')
    const row = screen.getByRole('button', { name: 'feat' }).parentElement!
    expect(row.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(row.nextElementSibling?.contains(line)).toBe(true)
  })

  it('asks once for the status it got', async () => {
    mount()
    await screen.findByText('Add the thing')
    expect(gitReview).toHaveBeenCalledTimes(1)
    expect(gitReview.mock.calls[0].slice(0, 2)).toEqual(['h', 's'])
  })

  it('without the capability asks nothing and draws nothing', async () => {
    caps([])
    mount()
    await screen.findByText('feat')
    expect(gitReview).not.toHaveBeenCalled()
    expect(screen.queryByText('Add the thing')).toBeNull()
  })

  it('does not draw the pull request it remembers for another branch (nothing has to be asked for that)', async () => {
    refreshReview(changesKey('p', BIND), 'h', 's', '/r\0old')
    await waitFor(() => expect(gitReview).toHaveBeenCalledTimes(1))
    caps([]) // so the hook asks nothing and the memory keeps the other branch's answer: only the line can leave it out
    mount()
    await screen.findByText('feat')
    expect(screen.queryByText('Add the thing')).toBeNull()
  })

  it('follows the pane to the back and to the front: it asks again as soon as the pane is in front', async () => {
    const v = mount()
    await v.findByText('Add the thing')
    gitStatus.mockReturnValue(new Promise(() => {})) // no new status: only the pane coming to the front can be what asks
    v.rerender(panel(false))
    v.rerender(panel())
    await waitFor(() => expect(gitReview).toHaveBeenCalledTimes(2))
  })

  it('coming back from another tab draws the remembered answer at once, before any new one', async () => {
    const first = mount()
    await first.findByText('Add the thing')
    first.unmount()
    gitStatus.mockReturnValue(new Promise(() => {}))
    gitReview.mockReturnValue(new Promise(() => {}))
    mount()
    expect(screen.getByText('Add the thing')).toBeInTheDocument()
    await waitFor(() => expect(gitStatus).toHaveBeenCalledTimes(2))
  })
})
