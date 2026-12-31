import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ConversationApiError } from '../../lib/conversations/api'
import type { GitReview, GitReviewFeedback } from '../../lib/git-review/api'
import { buildFeedback } from '../../lib/git-review/feedback-message'
import { changesKey } from '../../lib/git-review/changes-memory'
import { clearAllReviews, readReview, refreshReview } from '../../lib/git-review/review-memory'
import { useI18nStore } from '../../stores/useI18nStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { ReviewLine } from './ReviewLine'
import { ConversationHostContext } from '../deck/conversation-host'

const { deps, fetchMock, feedbackMock, sendFeedback, sendState } = vi.hoisted(() => ({
  deps: { openBrowserTab: vi.fn(), openExternal: vi.fn() }, fetchMock: vi.fn(), feedbackMock: vi.fn(), sendFeedback: vi.fn(), sendState: { sending: false },
}))
vi.mock('../../lib/link-open', async (orig) => ({ ...(await orig<typeof import('../../lib/link-open')>()), appLinkDeps: deps }))
vi.mock('../../lib/git-review/api', () => ({ fetchGitReview: fetchMock, fetchGitReviewFeedback: feedbackMock }))
vi.mock('../../lib/git-review/send-review', () => ({ sendFeedback, useReviewSend: () => sendState }))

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

beforeEach(() => { cleanup(); clearAllReviews(); fetchMock.mockReset(); feedbackMock.mockReset(); sendFeedback.mockReset(); sendState.sending = false
  useNexHostStore.setState({ byHost: { h: { daemonCapabilities: ['git.review.v1', 'git.review.feedback.v1'] } } } as never); deps.openBrowserTab.mockClear(); deps.openExternal.mockClear() })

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

describe('sending the PR feedback back', () => {
  const data: GitReviewFeedback = {
    provider: 'github', pr: { number: 12, url: 'https://github.com/o/r/pull/12' },
    checks: [{ name: 'lint', url: 'https://github.com/o/r/actions/runs/1/job/2', log: 'Error: unused x', log_truncated: false }],
    checks_omitted: 0,
    threads: [{ path: 'a.go', line: 10, outdated: false, url: '', comments: [{ author: 'alice', body: '這裡要處理 nil', truncated: false }], comments_omitted: 0 }],
    threads_omitted: 0,
  }
  const label = () => t('changes.review.feedback.button')
  const button = () => screen.queryByRole('button', { name: label() })
  const mountSend = (canSend = true) => render(<ReviewLine memoryKey={KEY} at="b" target={{ paneKey: 'p', hostId: 'h', sessionId: 's', canSend }} />)
  const open = async (canSend = true, answer: GitReviewFeedback | Error = data) => {
    await seed({ provider: 'github', pr: pr() })
    if (answer instanceof Error) feedbackMock.mockRejectedValue(answer); else feedbackMock.mockResolvedValue(answer)
    const v = mountSend(canSend)
    fireEvent.click(button()!)
    await waitFor(() => expect(readReview(KEY)?.feedback?.loading).toBe(false))
    return v
  }

  it('is an icon button at the end of the line, named by its label and title', async () => {
    await seed({ provider: 'github', pr: pr() })
    mountSend()
    const b = button()!
    expect(b).toHaveAttribute('title', label())
    expect(b.textContent).toBe('')
    expect(b.closest('.flex.items-center.gap-2.text-xs')?.lastElementChild).toBe(b)
  })

  it.each([
    ['the host does not list the capability', () => useNexHostStore.setState({ byHost: { h: { daemonCapabilities: ['git.review.v1'] } } } as never)],
    ['there is no PR', () => undefined],
  ])('not drawn when %s', async (_n, arrange) => {
    await seed({ provider: 'github', pr: pr() })
    arrange()
    if (_n === 'there is no PR') { cleanup(); clearAllReviews(); await seed({ provider: 'github', pr: null }) }
    mountSend()
    expect(button()).toBeNull()
  })

  it('not drawn when the line is not told what to send to', async () => {
    await seed({ provider: 'github', pr: pr() })
    mount()
    expect(button()).toBeNull()
  })

  it('disabled when the conversation cannot take a message, and while a send is running', async () => {
    await seed({ provider: 'github', pr: pr() })
    mountSend(false)
    expect(button()).toBeDisabled()
    cleanup()
    sendState.sending = true
    mountSend()
    expect(button()).toBeDisabled()
  })

  it('asks while it spins, then shows each message that would go out in a block of its own', async () => {
    await seed({ provider: 'github', pr: pr() })
    let answer!: (d: GitReviewFeedback) => void
    feedbackMock.mockReturnValue(new Promise((r) => { answer = r }))
    mountSend()
    fireEvent.click(button()!)
    expect(feedbackMock.mock.calls[0].slice(0, 2)).toEqual(['h', 's'])
    expect(button()).toHaveAttribute('aria-busy', 'true')
    expect(button()).toBeDisabled() // a second press while it asks would ask again
    expect(screen.queryByRole('button', { name: t('changes.review.feedback.cancel') })).toBeNull() // no preview yet, so nothing to cancel
    expect(button()!.querySelector('svg')?.getAttribute('class')).toContain('animate-spin')
    expect(screen.getByRole('status').textContent).toBe('') // there before the answer, so that the answer is read out
    await act(async () => { answer(data) })
    // a screen reader is told the answer is in and how many messages; the content, other people's words, is not read out unasked
    expect(screen.getByRole('status').textContent).toBe(t('changes.review.feedback.ready', { n: buildFeedback(data).length }))
    expect(screen.getByRole('status').querySelector('pre')).toBeNull()
    expect(screen.getByText(t('changes.review.feedback.ready', { n: buildFeedback(data).length })).className).toContain('sr-only') // said, not drawn
    const blocks = [...document.querySelectorAll('pre')].map((p) => p.textContent)
    expect(blocks).toEqual(buildFeedback(data))
    expect(blocks.length).toBeGreaterThan(0)
    expect(document.querySelector('pre')!.parentElement!.className).toMatch(/max-h-64.*overflow-y-auto/)
    expect(screen.getByRole('button', { name: t('changes.review.feedback.send') })).toBeEnabled()
    expect(screen.getByRole('button', { name: t('changes.review.feedback.cancel') })).toBeInTheDocument()
  })

  it('the preview sits under the failing checks list', async () => {
    await seed({ provider: 'github', pr: pr(), checks: checks({ failed: 1, failing: [{ name: 'lint', url: '' }] }) })
    feedbackMock.mockResolvedValue(data)
    mountSend()
    fireEvent.click(screen.getByRole('button', { name: t('changes.review.failed', { n: 1 }) }))
    fireEvent.click(button()!)
    const pre = await screen.findAllByText(/失敗的 check：lint/)
    const list = screen.getByRole('list')
    expect(list.compareDocumentPosition(pre[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('a link on a line of its own is clickable, and goes the way the PR link does', async () => {
    await open()
    const a = screen.getByRole('link', { name: 'https://github.com/o/r/actions/runs/1/job/2' })
    fireEvent.click(a)
    expect(deps.openBrowserTab).toHaveBeenCalledWith('https://github.com/o/r/actions/runs/1/job/2')
    expect(document.querySelector('pre')!.textContent).toBe(buildFeedback(data)[0])
  })

  it('a link with anything after it on its line is text', async () => {
    await open(true, { ...data, checks: [{ ...data.checks[0], url: 'https://github.com/o/r/x and more' }] })
    expect(document.querySelector('pre')!.textContent).toContain('https://github.com/o/r/x and more')
    expect(screen.queryByRole('link', { name: /and more/ })).toBeNull()
  })

  it('send hands over exactly the messages shown, and closes the preview once all of them were taken', async () => {
    await open()
    let taken!: (n: number) => void
    sendFeedback.mockReturnValue(new Promise<number>((r) => { taken = r }))
    const shown = [...document.querySelectorAll('pre')].map((p) => p.textContent)
    fireEvent.click(screen.getByRole('button', { name: t('changes.review.feedback.send') }))
    expect(sendFeedback).toHaveBeenCalledWith({ paneKey: 'p', hostId: 'h', sessionId: 's', texts: shown })
    expect(shown).toEqual(buildFeedback(data))
    expect(document.querySelector('pre')).not.toBeNull() // still there while it sends
    await act(async () => { taken(shown.length) })
    expect(readReview(KEY)?.feedback).toBeUndefined()
    expect(document.querySelector('pre')).toBeNull()
  })

  it('a send that stopped half way keeps the preview: what was taken is dimmed, and the next press sends only the rest', async () => {
    const log = Array.from({ length: 30 }, (_, i) => `line ${i} ${'y'.repeat(60)}`).join('\n')
    const big = { ...data, checks: ['a', 'b', 'c'].map((name) => ({ name, url: '', log, log_truncated: false })) }
    await open(true, big)
    const shown = buildFeedback(big)
    expect(shown.length).toBeGreaterThan(2)
    const pres = () => [...document.querySelectorAll('pre')]
    const press = () => fireEvent.click(screen.getByRole('button', { name: t('changes.review.feedback.send') }))
    sendFeedback.mockResolvedValueOnce(1)
    press()
    await waitFor(() => expect(readReview(KEY)?.feedback?.taken).toBe(1))
    expect(pres().map((p) => p.className.includes('opacity-50'))).toEqual(shown.map((_, i) => i === 0))
    expect(screen.getByRole('status').textContent).toBe(t('changes.review.feedback.ready', { n: shown.length - 1 })) // what is left to send
    sendFeedback.mockResolvedValueOnce(shown.length - 1)
    press()
    expect(sendFeedback).toHaveBeenLastCalledWith({ paneKey: 'p', hostId: 'h', sessionId: 's', texts: shown.slice(1) })
    await waitFor(() => expect(document.querySelector('pre')).toBeNull())
  })

  it('while a send is running cancel is off, and the send button says it is busy', async () => {
    const v = await open()
    sendState.sending = true
    v.rerender(<ReviewLine memoryKey={KEY} at="b" target={{ paneKey: 'p', hostId: 'h', sessionId: 's', canSend: true }} />)
    expect(screen.getByRole('button', { name: t('changes.review.feedback.cancel') })).toBeDisabled()
    expect(screen.getByRole('button', { name: t('changes.review.feedback.send') })).toHaveAttribute('aria-busy', 'true')
  })

  it('cancel closes it and sends nothing', async () => {
    await open()
    fireEvent.click(screen.getByRole('button', { name: t('changes.review.feedback.cancel') }))
    expect(sendFeedback).not.toHaveBeenCalled()
    expect(document.querySelector('pre')).toBeNull()
  })

  it('send is off when the conversation cannot take a message', async () => {
    const v = await open()
    v.rerender(<ReviewLine memoryKey={KEY} at="b" target={{ paneKey: 'p', hostId: 'h', sessionId: 's', canSend: false }} />)
    expect(screen.getByRole('button', { name: t('changes.review.feedback.send') })).toBeDisabled()
  })

  it('nothing to send: one sentence and only cancel', async () => {
    await open(true, { ...data, checks: [], threads: [] })
    expect(screen.getByText(t('changes.review.feedback.empty'))).toBeInTheDocument()
    expect(screen.getByRole('status').textContent).toBe(t('changes.review.feedback.empty'))
    expect(screen.queryByRole('button', { name: t('changes.review.feedback.send') })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t('changes.review.feedback.cancel') }))
    expect(screen.queryByText(t('changes.review.feedback.empty'))).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it.each([
    ['cli_missing', 'cli_missing'], ['cli_unauthenticated', 'cli_unauthenticated'], ['rate_limited', 'rate_limited'],
    ['provider_failed', 'unreadable'], ['busy', 'unreadable'], ['provider_timeout', 'unreadable'],
  ])('failing with %s says %s, with cancel and no send', async (code, key) => {
    await open(true, err(code))
    expect(screen.getAllByText(t(`changes.review.error.${key}`))).not.toHaveLength(0)
    expect(screen.queryByRole('button', { name: t('changes.review.feedback.send') })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t('changes.review.feedback.cancel') }))
    expect(readReview(KEY)?.feedback).toBeUndefined()
  })

  it('a network failure reads like an unreadable one', async () => {
    await open(true, new TypeError('x'))
    expect(screen.getByText(t('changes.review.error.unreadable'))).toBeInTheDocument()
    expect(screen.getByRole('status').textContent).toBe(t('changes.review.error.unreadable'))
  })
})

it('a loopback link opens on the host of the conversation the panel belongs to, any other one without a host', async () => {
  vi.stubGlobal('electronAPI', { openHostBrowserView: vi.fn() })
  try {
    await seed({ provider: 'github', pr: pr(), checks: checks({ failed: 1, failing: [{ name: 'lint', url: 'https://localhost:3000/1' }] }) })
    render(<ConversationHostContext.Provider value="h"><ReviewLine memoryKey={KEY} at="b" /></ConversationHostContext.Provider>)
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    fireEvent.click(screen.getByRole('link', { name: 'lint' }))
    fireEvent.click(screen.getByRole('link', { name: '#12' }))
    expect(deps.openBrowserTab.mock.calls).toEqual([['https://localhost:3000/1', 'h'], ['https://github.com/o/r/pull/12']])
  } finally { vi.unstubAllGlobals() }
})
