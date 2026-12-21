import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ConversationApiError } from '../conversations/api'
import type { GitStatus } from './api'
import { cancelChanges, changesKey, clearAllChanges, readChanges, refreshChanges, setChangesScope } from './changes-memory'
import { conversationBinding } from '../conversations/panel-memory'
import { releasePane, retireStaleSessions } from '../conversations/pane-release'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('./api', () => ({ fetchGitStatus: fetchMock }))

const K = changesKey('p1', conversationBinding('h', 's'))
const st = (rev: string, scope: 'uncommitted' | 'base' = 'uncommitted'): GitStatus => ({ root: '/r', branch: 'b', scope, rev, files: [], truncated: false })
/** A request that answers when the test says so. */
function pending() {
  const calls: Array<{ scope: string; signal?: AbortSignal; ok: (s: GitStatus) => void; fail: (e: unknown) => void }> = []
  fetchMock.mockImplementation((_h: string, _s: string, scope: string, signal?: AbortSignal) => new Promise((ok, fail) => { calls.push({ scope, signal, ok, fail } as never) }))
  return calls
}
const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => { clearAllChanges(); fetchMock.mockReset() })

describe('refreshChanges', () => {
  it('marks loading, then keeps the answer', async () => {
    const calls = pending()
    refreshChanges(K, 'h', 's')
    expect(readChanges(K)).toMatchObject({ scope: 'uncommitted', loading: true })
    calls[0].ok(st('r1'))
    await flush()
    expect(readChanges(K)).toMatchObject({ loading: false, status: { rev: 'r1' } })
  })

  it('a newer request cancels the older one and the older answer is dropped', async () => {
    const calls = pending()
    refreshChanges(K, 'h', 's')
    refreshChanges(K, 'h', 's')
    expect(calls[0].signal?.aborted).toBe(true)
    calls[0].ok(st('old'))
    await flush()
    expect(readChanges(K)?.status).toBeUndefined()
    calls[1].ok(st('new'))
    await flush()
    expect(readChanges(K)?.status?.rev).toBe('new')
  })

  it('an answer for a scope that has since been switched is dropped', async () => {
    const calls = pending()
    refreshChanges(K, 'h', 's')
    setChangesScope(K, 'base')
    calls[0].ok(st('stale'))
    await flush()
    expect(readChanges(K)).toMatchObject({ scope: 'base', loading: false })
    expect(readChanges(K)?.status).toBeUndefined()
  })

  it('remembers the base name across a scope switch, until another status names one', async () => {
    const calls = pending()
    refreshChanges(K, 'h', 's')
    calls[0].ok({ ...st('r1'), base: 'origin/main' })
    await flush()
    setChangesScope(K, 'base')
    expect(readChanges(K)).toMatchObject({ scope: 'base', base: 'origin/main' })
    expect(readChanges(K)?.status).toBeUndefined()
  })

  it('a status with no base clears the name: the agent moved to a repo that has none', async () => {
    const calls = pending()
    refreshChanges(K, 'h', 's')
    calls[0].ok({ ...st('r1'), base: 'origin/main' })
    await flush()
    refreshChanges(K, 'h', 's')
    calls[1].ok(st('r2'))
    await flush()
    expect(readChanges(K)?.base).toBeUndefined()
  })
  it('a failure keeps the old data and records the code; no code at all is offline', async () => {
    const calls = pending()
    refreshChanges(K, 'h', 's')
    calls[0].ok(st('r1'))
    await flush()
    refreshChanges(K, 'h', 's')
    calls[1].fail(new ConversationApiError(503, 'busy'))
    await flush()
    expect(readChanges(K)).toMatchObject({ error: 'busy', loading: false, status: { rev: 'r1' } })
    refreshChanges(K, 'h', 's')
    calls[2].fail(new TypeError('Failed to fetch'))
    await flush()
    expect(readChanges(K)?.error).toBe('offline')
  })

  it('a success clears the error', async () => {
    const calls = pending()
    refreshChanges(K, 'h', 's')
    calls[0].fail(new ConversationApiError(409, 'no_base'))
    await flush()
    refreshChanges(K, 'h', 's')
    calls[1].ok(st('r2'))
    await flush()
    expect(readChanges(K)?.error).toBeUndefined()
  })

  it('cancelling is not an error and leaves the old data alone', async () => {
    const calls = pending()
    refreshChanges(K, 'h', 's')
    calls[0].ok(st('r1'))
    await flush()
    refreshChanges(K, 'h', 's')
    cancelChanges(K)
    expect(calls[1].signal?.aborted).toBe(true)
    calls[1].fail(new DOMException('x', 'AbortError'))
    await flush()
    expect(readChanges(K)).toMatchObject({ loading: false, status: { rev: 'r1' } })
    expect(readChanges(K)?.error).toBeUndefined()
  })
})

describe('release', () => {
  it('releasePane forgets the pane, and an answer that comes after does not plant it back', async () => {
    const calls = pending()
    refreshChanges(K, 'h', 's')
    releasePane('p1')
    expect(readChanges(K)).toBeUndefined()
    expect(calls[0].signal?.aborted).toBe(true)
    calls[0].ok(st('late'))
    await flush()
    expect(readChanges(K)).toBeUndefined()
  })

  it('retireStaleSessions drops the pane\'s other conversations only', () => {
    pending()
    const other = changesKey('p1', conversationBinding('h', 'old'))
    const elsewhere = changesKey('p2', conversationBinding('h', 'old'))
    for (const k of [K, other, elsewhere]) setChangesScope(k, 'base')
    retireStaleSessions('p1', 'h', 's')
    expect([readChanges(K), readChanges(other), readChanges(elsewhere)].map(Boolean)).toEqual([true, false, true])
  })
})
