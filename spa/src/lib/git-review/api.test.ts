import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ConversationApiError } from '../conversations/api'
import { fetchGitFile, fetchGitReview, fetchGitReviewFeedback, fetchGitWorktrees, fetchGitStatus } from './api'
import { selectGitFileV1, selectGitReviewFeedbackV1, selectGitReviewV1, useNexHostStore } from '../../stores/useNexHostStore'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../host-api', () => ({ pinnedHostFetch: fetchMock }))

const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }))
beforeEach(() => fetchMock.mockReset())

describe('fetchGitStatus', () => {
  it.each(['uncommitted', 'base'] as const)('asks the pinned host with the encoded session id and the %s scope', async (scope) => {
    fetchMock.mockImplementation(() => json(200, { rev: 'r' }))
    const ac = new AbortController()
    await expect(fetchGitStatus('h1', 'a/b c', scope, ac.signal)).resolves.toEqual({ rev: 'r' })
    expect(fetchMock.mock.calls[0][0]).toBe('h1')
    expect(fetchMock.mock.calls[0][1]).toBe(`/api/conversations/claude/a%2Fb%20c/git/status?scope=${scope}`)
    expect(fetchMock.mock.calls[0][2].signal).toBe(ac.signal)
  })

  it.each([[409, 'no_base'], [404, 'not_a_repo'], [503, 'busy'], [504, 'git_timeout'], [500, '']])('%i %s keeps the status and the code', async (status, code) => {
    fetchMock.mockImplementation(() => json(status, code ? { error: code } : {}))
    const err = await fetchGitStatus('h1', 's', 'base').catch((e) => e)
    expect(err).toBeInstanceOf(ConversationApiError)
    expect([err.status, err.code]).toEqual([status, code])
  })
})

describe('fetchGitFile', () => {
  it.each(['a b.go', 'x?y#z&w%20.go', '中文/檔案.ts', 'a=b&scope=base'])('sends root, rev, scope and path %j back unchanged and keeps the answer', async (path) => {
    fetchMock.mockImplementation(() => json(200, { path, kind: 'text', original: 'a', modified: 'b' }))
    const ac = new AbortController()
    await expect(fetchGitFile('h1', 'a/b', { scope: 'base', root: '/r o&ot', rev: 'abc', path }, ac.signal)).resolves.toMatchObject({ kind: 'text' })
    const [host, url, init] = fetchMock.mock.calls[0]
    const u = new URL(url, 'http://x')
    expect([host, u.pathname, init.signal]).toEqual(['h1', '/api/conversations/claude/a%2Fb/git/file', ac.signal])
    expect(Object.fromEntries(u.searchParams)).toEqual({ scope: 'base', root: '/r o&ot', rev: 'abc', path })
  })

  it.each([[409, 'stale_rev'], [409, 'root_changed'], [504, 'git_timeout']])('%i %s keeps the code', async (status, code) => {
    fetchMock.mockImplementation(() => json(status, { error: code }))
    const err = await fetchGitFile('h', 's', { scope: 'base', root: '/r', rev: 'x', path: 'p' }).catch((e) => e)
    expect([err.status, err.code]).toEqual([status, code])
  })
})

describe('fetchGitWorktrees', () => {
  it('asks the pinned host and returns the list', async () => {
    fetchMock.mockImplementation(() => json(200, { worktrees: [{ path: '/a', branch: 'b', current: true, locked: false, changed: null }] }))
    const ac = new AbortController()
    await expect(fetchGitWorktrees('h1', 'a/b', ac.signal)).resolves.toEqual([{ path: '/a', branch: 'b', current: true, locked: false, changed: null }])
    expect(fetchMock.mock.calls[0].slice(0, 2)).toEqual(['h1', '/api/conversations/claude/a%2Fb/git/worktrees'])
    expect(fetchMock.mock.calls[0][2].signal).toBe(ac.signal)
  })
})

describe('selectGitFileV1', () => {
  it.each([[['git.file.v1'], true], [['git.status.v1'], false], [undefined, false]])('%j -> %s', (caps, want) => {
    useNexHostStore.setState({ byHost: { h: { daemonCapabilities: caps } } } as never)
    expect(selectGitFileV1('h')(useNexHostStore.getState())).toBe(want)
    expect(selectGitFileV1('other')(useNexHostStore.getState())).toBe(false)
  })
})

describe('fetchGitReview', () => {
  it('asks the pinned host with the encoded session id and returns the answer', async () => {
    const body = { provider: 'github', pr: { number: 12, url: 'https://x/12', title: 't', state: 'open', draft: false }, checks: { passed: 1, failed: 0, pending: 0, failing: [] } }
    fetchMock.mockImplementation(() => json(200, body))
    const ac = new AbortController()
    await expect(fetchGitReview('h1', 'a/b c', ac.signal)).resolves.toEqual(body)
    expect(fetchMock.mock.calls[0].slice(0, 2)).toEqual(['h1', '/api/conversations/claude/a%2Fb%20c/git/review'])
    expect(fetchMock.mock.calls[0][2].signal).toBe(ac.signal)
  })

  it.each([[400, 'cli_missing'], [401, 'cli_unauthenticated'], [429, 'rate_limited'], [503, 'busy'], [501, 'remote_unsupported']])('%i %s keeps the code', async (status, code) => {
    fetchMock.mockImplementation(() => json(status, { error: code }))
    const err = await fetchGitReview('h', 's').catch((e) => e)
    expect(err).toBeInstanceOf(ConversationApiError)
    expect([err.status, err.code]).toEqual([status, code])
  })
})

describe('selectGitReviewV1', () => {
  it.each([[['git.review.v1'], true], [['git.file.v1'], false], [undefined, false]])('%j -> %s', (caps, want) => {
    useNexHostStore.setState({ byHost: { h: { daemonCapabilities: caps } } } as never)
    expect(selectGitReviewV1('h')(useNexHostStore.getState())).toBe(want)
    expect(selectGitReviewV1('other')(useNexHostStore.getState())).toBe(false)
  })
})

describe('fetchGitReviewFeedback', () => {
  it('asks the pinned host with the encoded session id and returns the answer', async () => {
    const body = { provider: 'github', pr: null, checks: [], checks_omitted: 0, threads: [], threads_omitted: 0 }
    fetchMock.mockImplementation(() => json(200, body))
    const ac = new AbortController()
    await expect(fetchGitReviewFeedback('h1', 'a/b c', ac.signal)).resolves.toEqual(body)
    expect(fetchMock.mock.calls[0].slice(0, 2)).toEqual(['h1', '/api/conversations/claude/a%2Fb%20c/git/review/feedback'])
    expect(fetchMock.mock.calls[0][2].signal).toBe(ac.signal)
  })

  it.each([[400, 'cli_missing'], [401, 'cli_unauthenticated'], [429, 'rate_limited'], [503, 'busy']])('%i %s keeps the code', async (status, code) => {
    fetchMock.mockImplementation(() => json(status, { error: code }))
    const err = await fetchGitReviewFeedback('h', 's').catch((e) => e)
    expect(err).toBeInstanceOf(ConversationApiError)
    expect([err.status, err.code]).toEqual([status, code])
  })
})

describe('selectGitReviewFeedbackV1', () => {
  it.each([[['git.review.feedback.v1'], true], [['git.review.v1'], false], [undefined, false]])('%j -> %s', (caps, want) => {
    useNexHostStore.setState({ byHost: { h: { daemonCapabilities: caps } } } as never)
    expect(selectGitReviewFeedbackV1('h')(useNexHostStore.getState())).toBe(want)
    expect(selectGitReviewFeedbackV1('other')(useNexHostStore.getState())).toBe(false)
  })
})
