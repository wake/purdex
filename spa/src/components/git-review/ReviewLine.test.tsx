import { describe, it, expect, vi, beforeEach } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { ConversationApiError } from '../../lib/conversations/api'
import type { GitReview } from '../../lib/git-review/api'
import { changesKey } from '../../lib/git-review/changes-memory'
import { clearAllReviews, refreshReview } from '../../lib/git-review/review-memory'
import { useI18nStore } from '../../stores/useI18nStore'
import { ReviewLine } from './ReviewLine'

const { deps, fetchMock } = vi.hoisted(() => ({ deps: { openBrowserTab: vi.fn(), openExternal: vi.fn() }, fetchMock: vi.fn() }))
vi.mock('../../lib/link-open', async (orig) => ({ ...(await orig<typeof import('../../lib/link-open')>()), appLinkDeps: deps }))
vi.mock('../../lib/git-review/api', () => ({ fetchGitReview: fetchMock }))

const t = (k: string, p?: Record<string, string | number>) => useI18nStore.getState().t(k, p)
const KEY = changesKey('p', 'h\0s')
const pr = (over: Partial<NonNullable<GitReview['pr']>> = {}) => ({ number: 12, url: 'https://github.com/o/r/pull/12', title: 'Add the thing', state: 'open' as const, draft: false, ...over })
const checks = (over: Partial<NonNullable<GitReview['checks']>> = {}) => ({ passed: 0, failed: 0, pending: 0, failing: [], ...over })
/** Puts an answer (or an error, with `old` kept) in the memory the line reads. */
async function seed(review: GitReview | Error, old?: GitReview) {
  if (old) { fetchMock.mockResolvedValueOnce(old); refreshReview(KEY, 'h', 's', 'b'); await new Promise((r) => setTimeout(r, 0)) }
  if (review instanceof Error) fetchMock.mockRejectedValueOnce(review); else fetchMock.mockResolvedValueOnce(review)
  refreshReview(KEY, 'h', 's', 'b')
  await new Promise((r) => setTimeout(r, 0))
}
const err = (code: string) => new ConversationApiError(500, code)
const mount = (at = 'b') => render(<ReviewLine memoryKey={KEY} at={at} />)

beforeEach(() => { cleanup(); clearAllReviews(); fetchMock.mockReset(); deps.openBrowserTab.mockClear(); deps.openExternal.mockClear() })

describe('the state icon', () => {
  it.each([
    [{ state: 'open' }, 'changes.review.state.open', 'text-status-success-text'],
    [{ state: 'open', draft: true }, 'changes.review.state.draft', 'text-text-muted'],
    [{ state: 'merged' }, 'changes.review.state.merged', 'text-accent'],
    [{ state: 'merged', draft: true }, 'changes.review.state.merged', 'text-accent'],
    [{ state: 'closed' }, 'changes.review.state.closed', 'text-status-error-text'],
  ] as const)('%j', async (over, key, color) => {
    await seed({ provider: 'github', pr: pr(over) })
    mount()
    const icon = screen.getByLabelText(t(key))
    expect(icon).toHaveAttribute('title', t(key))
    expect(icon).toBeInstanceOf(HTMLElement) // an svg's title attribute shows no tooltip
    expect(icon.getAttribute('class')).toContain(color)
  })

  it('merged has a drawing of its own', async () => {
    await seed({ provider: 'github', pr: pr({ state: 'merged' }) })
    const merged = mount().getByLabelText(t('changes.review.state.merged')).innerHTML
    cleanup(); clearAllReviews()
    await seed({ provider: 'github', pr: pr() })
    expect(mount().getByLabelText(t('changes.review.state.open')).innerHTML).not.toBe(merged)
  })

  it('draws the number, and the title with the whole title on hover', async () => {
    await seed({ provider: 'github', pr: pr() })
    mount()
    expect(screen.getByText('#12')).toBeInTheDocument()
    expect(screen.getByText('Add the thing')).toHaveAttribute('title', 'Add the thing')
  })
})

describe('the numbers', () => {
  it('draws only the ones above zero, each with its label', async () => {
    await seed({ provider: 'github', pr: pr(), checks: checks({ passed: 5, pending: 2 }) })
    mount()
    expect(screen.getByLabelText(t('changes.review.passed', { n: 5 }))).toHaveTextContent('5')
    expect(screen.getByLabelText(t('changes.review.passed', { n: 5 }))).toHaveAttribute('title', t('changes.review.passed', { n: 5 }))
    expect(screen.getByLabelText(t('changes.review.pending', { n: 2 }))).toHaveTextContent('2')
    expect(screen.queryByLabelText(t('changes.review.failed', { n: 0 }))).toBeNull()
  })

  it('draws no numbers when there are no checks', async () => {
    await seed({ provider: 'github', pr: pr() })
    mount()
    expect(screen.queryByLabelText(/passed|failed|running|通過|失敗|進行中/)).toBeNull()
  })

  it('a failed count with names is a button that opens and closes the list; a failed count without names is not a button', async () => {
    await seed({ provider: 'github', pr: pr(), checks: checks({ failed: 1, failing: [{ name: 'lint', url: 'https://ci/1' }, { name: 'unit', url: '' }] }) })
    mount()
    const btn = screen.getByRole('button', { name: t('changes.review.failed', { n: 1 }) })
    expect(btn).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('lint')).toBeNull()
    fireEvent.click(btn)
    expect(btn).toHaveAttribute('aria-expanded', 'true')
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(within(items[0]).getByRole('link', { name: 'lint' })).toHaveAttribute('href', 'https://ci/1')
    expect(within(items[1]).queryByRole('link')).toBeNull()
    expect(items[1]).toHaveTextContent('unit')
    fireEvent.click(btn)
    expect(screen.queryByText('lint')).toBeNull()
    cleanup(); clearAllReviews()
    await seed({ provider: 'github', pr: pr(), checks: checks({ failed: 1 }) })
    mount()
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByLabelText(t('changes.review.failed', { n: 1 }))).toBeInTheDocument()
  })
})

describe('the links', () => {
  it('a plain click on #12 opens an app tab, Shift or Cmd the system browser, and the page does not navigate', async () => {
    await seed({ provider: 'github', pr: pr(), checks: checks({ failed: 1, failing: [{ name: 'lint', url: 'https://ci/1' }] }) })
    mount()
    const a = screen.getByRole('link', { name: '#12' })
    expect(a).toHaveAttribute('href', 'https://github.com/o/r/pull/12')
    expect(fireEvent.click(a)).toBe(false)
    expect(deps.openBrowserTab).toHaveBeenCalledWith('https://github.com/o/r/pull/12')
    fireEvent.click(a, { shiftKey: true })
    fireEvent.click(a, { metaKey: true })
    expect(deps.openExternal).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: t('changes.review.failed', { n: 1 }) }))
    fireEvent.click(screen.getByRole('link', { name: 'lint' }))
    expect(deps.openBrowserTab).toHaveBeenLastCalledWith('https://ci/1')
  })

  it('an empty url is text, not a link; so is one that is not https', async () => {
    await seed({ provider: 'github', pr: pr({ url: '' }) })
    mount()
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText('#12').className).toContain('text-text-primary') // text that is no link still has a colour of its own
    cleanup(); clearAllReviews()
    await seed({ provider: 'github', pr: pr({ url: 'javascript:alert(1)' }) })
    mount()
    expect(screen.queryByRole('link')).toBeNull()
  })
})

describe('without a PR', () => {
  it.each([
    ['cli_missing', 'changes.review.error.cli_missing'], ['cli_unauthenticated', 'changes.review.error.cli_unauthenticated'],
    ['rate_limited', 'changes.review.error.rate_limited'], ['provider_timeout', 'changes.review.error.unreadable'],
    ['provider_failed', 'changes.review.error.unreadable'], ['busy', 'changes.review.error.unreadable'],
    // a code nobody listed still says the state could not be read: an empty line would read as "no pull request"
    ['forbidden', 'changes.review.error.unreadable'], ['offline', 'changes.review.error.unreadable'],
    ['not_a_repo', 'changes.review.error.unreadable'], ['unknown_thing', 'changes.review.error.unreadable'],
    ['constructor', 'changes.review.error.unreadable'],
  ])('%s is one line of muted text', async (code, key) => {
    await seed(err(code))
    const { container } = mount()
    expect(container).toHaveTextContent(t(key))
    expect(container.textContent).toBe(t(key))
  })

  it('a remote that is not GitHub draws nothing', async () => {
    await seed(err('remote_unsupported'))
    const { container } = mount()
    expect(container).toBeEmptyDOMElement()
  })

  it('draws nothing when there is no answer yet, or the branch has no PR', async () => {
    const { container } = mount()
    expect(container).toBeEmptyDOMElement()
    await seed({ provider: 'github', pr: null })
    expect(container).toBeEmptyDOMElement()
  })

  it('an answer for another place is not drawn, in the very render that learns of the new place: neither its pull request nor its error', async () => {
    await seed({ provider: 'github', pr: pr() })
    const v = mount()
    expect(screen.getByText('#12')).toBeInTheDocument()
    v.rerender(<ReviewLine memoryKey={KEY} at="other" />)
    expect(v.container).toBeEmptyDOMElement()
    v.rerender(<ReviewLine memoryKey={KEY} at={undefined} />)
    expect(v.container).toBeEmptyDOMElement()
    cleanup(); clearAllReviews()
    await seed(err('cli_missing'))
    expect(mount('other').container).toBeEmptyDOMElement()
  })

  it('a response of another shape (no url at all) is text and does not throw', async () => {
    await seed({ provider: 'github', pr: pr({ url: undefined as never }), checks: checks({ failed: 1, failing: [{ name: 'lint' } as never] }) })
    mount()
    expect(screen.getByText('#12')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText('lint')).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('an error after an old answer draws the old answer only', async () => {
    await seed(err('rate_limited'), { provider: 'github', pr: pr() })
    const { container } = mount()
    expect(screen.getByText('#12')).toBeInTheDocument()
    expect(container).not.toHaveTextContent(t('changes.review.error.rate_limited'))
  })
})
