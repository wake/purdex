import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { treeList, TreeUnsupportedError } from './fs-tree-api'
import { useHostStore } from '../stores/useHostStore'

const fetchMock = vi.fn()

beforeEach(() => {
  useHostStore.setState({
    hosts: { h1: { id: 'h1', name: 'A', ip: '10.0.0.1', port: 7860, order: 0 } },
    hostOrder: ['h1'],
    activeHostId: 'h1',
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  fetchMock.mockReset()
  useHostStore.getState().reset()
})

const fail = (status: number, body: unknown) =>
  fetchMock.mockResolvedValue({ ok: false, status, text: async () => JSON.stringify(body) })

describe('treeList', () => {
  it('posts the session-cwd root, path and showHidden, and returns the body', async () => {
    const body = { root: '/p', entries: [], truncated: false }
    fetchMock.mockResolvedValue({ ok: true, json: async () => body })
    await expect(treeList('h1', 's1', 'src', true)).resolves.toEqual(body)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://10.0.0.1:7860/api/fs/tree/list')
    expect(JSON.parse(init.body)).toEqual({ root: { kind: 'session-cwd', sessionCode: 's1' }, path: 'src', showHidden: true })
  })

  it('maps a route-less 404 and a 405 to TreeUnsupportedError', async () => {
    fail(404, 'page not found')
    await expect(treeList('h1', 's1', '', false)).rejects.toBeInstanceOf(TreeUnsupportedError)
    fail(405, { error: 'x' })
    await expect(treeList('h1', 's1', '', false)).rejects.toBeInstanceOf(TreeUnsupportedError)
  })

  it('keeps a daemon not_found / session_not_found as a plain error', async () => {
    fail(404, { error: 'no such dir', code: 'not_found' })
    await expect(treeList('h1', 's1', 'x', false)).rejects.toMatchObject({ status: 404, fsCode: 'not_found' })
    fail(404, { error: 'gone', code: 'session_not_found' })
    await expect(treeList('h1', 's1', '', false)).rejects.not.toBeInstanceOf(TreeUnsupportedError)
  })

  it('rejects for a host that is not configured', async () => {
    await expect(treeList('nope', 's1', '', false)).rejects.toThrow(/no longer configured/)
  })
})
