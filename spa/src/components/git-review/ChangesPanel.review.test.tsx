import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { GitReview, GitStatus } from '../../lib/git-review/api'
import { changesKey, clearAllChanges } from '../../lib/git-review/changes-memory'
import { clearAllReviews, refreshReview } from '../../lib/git-review/review-memory'
import { conversationBinding } from '../../lib/conversations/panel-memory'
import { bindAdapter, clearAllAdapters, type DeckAdapter } from '../../lib/conversations/deck-adapter'
import { draftKey } from '../../lib/conversations/draft-memory'
import { useI18nStore } from '../../stores/useI18nStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import en from '../../locales/en.json'
import zhTW from '../../locales/zh-TW.json'
import { ChangesPanel } from './ChangesPanel'

const gitStatus = vi.hoisted(() => vi.fn())
const gitReview = vi.hoisted(() => vi.fn())
const gitFeedback = vi.hoisted(() => vi.fn())
vi.mock('../../lib/git-review/api', () => ({ fetchGitStatus: gitStatus, fetchGitFile: vi.fn(), fetchGitReview: gitReview, fetchGitReviewFeedback: gitFeedback }))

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

describe('a Gitea pull request in the changes panel', () => {
  const t = (k: string) => useI18nStore.getState().t(k)
  beforeEach(() => {
    gitStatus.mockImplementation(async () => status()) // a new object per answer, as a real fetch gives
    gitReview.mockResolvedValue({ ...review, provider: 'gitea' })
  })

  it('is asked again by the refresh button, not by switching the range', async () => {
    mount()
    await screen.findByText('Add the thing')
    fireEvent.click(screen.getByRole('button', { name: 'origin/main' }))
    await screen.findByRole('button', { name: 'feat' }) // the other range's list is in
    expect(gitStatus).toHaveBeenCalledTimes(2)
    expect(gitReview).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: t('changes.refresh') }))
    await waitFor(() => expect(gitReview).toHaveBeenCalledTimes(2))
  })
})

describe('an answer for another branch', () => {
  it('is not shown, and the next list asks again', async () => {
    gitStatus.mockImplementation(async () => status())
    gitReview.mockResolvedValueOnce({ ...review, provider: 'gitea', branch: 'other' })
    mount()
    await waitFor(() => expect(gitReview).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(screen.queryByText('Add the thing')).toBeNull()
    gitReview.mockResolvedValue({ ...review, provider: 'gitea', branch: status().branch })
    fireEvent.click(screen.getByRole('button', { name: 'origin/main' }))
    await screen.findByText('Add the thing')
  })
})

describe('the feedback preview in the changes panel', () => {
  const feedback = { provider: 'github', pr: { number: 12, url: 'https://x/12' }, checks: [{ name: 'lint', url: '', log: 'boom', log_truncated: false }], checks_omitted: 0, threads: [], threads_omitted: 0 }
  const adapter: DeckAdapter = { kind: 'terminal', canSend: () => true, recall: false, port: () => ({ interrupt: async () => ({ kind: 'accepted' }), submit: async () => ({ kind: 'accepted' }) }), upload: null }
  const t = (k: string) => useI18nStore.getState().t(k)
  const open = async () => {
    fireEvent.click(await screen.findByRole('button', { name: t('changes.review.feedback.button') }))
    await screen.findByText(/失敗的 check：lint/)
  }

  beforeEach(() => {
    clearAllAdapters(); bindAdapter(draftKey('p', 'h', 's'), adapter)
    gitFeedback.mockReset().mockResolvedValue(feedback)
    caps(['git.review.v1', 'git.review.feedback.v1'])
  })

  it('is still open when the tab is switched away and back, and asks nothing again', async () => {
    const first = mount()
    await open()
    first.unmount()
    gitStatus.mockReturnValue(new Promise(() => {}))
    gitReview.mockReturnValue(new Promise(() => {}))
    mount()
    expect(screen.getByText(/失敗的 check：lint/)).toBeInTheDocument()
    expect(gitFeedback).toHaveBeenCalledTimes(1)
  })

  it('the button is off when the conversation cannot take a message, and when there is none', async () => {
    clearAllAdapters(); bindAdapter(draftKey('p', 'h', 's'), { ...adapter, canSend: () => false })
    const first = mount()
    expect(await screen.findByRole('button', { name: t('changes.review.feedback.button') })).toBeDisabled()
    first.unmount()
    clearAllAdapters()
    mount()
    expect(await screen.findByRole('button', { name: t('changes.review.feedback.button') })).toBeDisabled()
  })

  it('is gone when the branch changes', async () => {
    mount()
    await open()
    gitStatus.mockResolvedValue({ ...status(), branch: 'other' })
    fireEvent.click(screen.getByRole('button', { name: t('changes.refresh') }))
    await screen.findByRole('button', { name: 'other' })
    await waitFor(() => expect(screen.queryByText(/失敗的 check：lint/)).toBeNull())
  })
})

describe('the feedback words', () => {
  it.each(['button', 'send', 'cancel', 'empty', 'ready'])('%s is in both language files', (k) => {
    for (const f of [en, zhTW] as Array<Record<string, string>>) expect(f[`changes.review.feedback.${k}`]?.length).toBeGreaterThan(0)
  })
})

describe('the pull request error words', () => {
  it.each(['cli_unauthenticated', 'rate_limited'])('%s names no one provider, in both language files', (k) => {
    for (const f of [en, zhTW] as Array<Record<string, string>>) expect(f[`changes.review.error.${k}`]).not.toMatch(/\bgh\b|GitHub| gh /)
  })
})
