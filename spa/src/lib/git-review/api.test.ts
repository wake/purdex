import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ConversationApiError } from '../conversations/api'
import { fetchGitStatus } from './api'
import { selectGitFileV1, useNexHostStore } from '../../stores/useNexHostStore'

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

describe('selectGitFileV1', () => {
  it.each([[['git.file.v1'], true], [['git.status.v1'], false], [undefined, false]])('%j -> %s', (caps, want) => {
    useNexHostStore.setState({ byHost: { h: { daemonCapabilities: caps } } } as never)
    expect(selectGitFileV1('h')(useNexHostStore.getState())).toBe(want)
    expect(selectGitFileV1('other')(useNexHostStore.getState())).toBe(false)
  })
})
