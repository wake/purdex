import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ConversationApiError } from '../conversations/api'
import type { GitFile, GitFileContent, GitStatus } from './api'
import { cancelChanges, changesBusy, changesKey, clearAllChanges, readChanges, refreshChanges, setChangesScope, setDiffHeight, setDiffView, toggleChangesFile } from './changes-memory'
import { conversationBinding } from '../conversations/panel-memory'
import { releasePane } from '../conversations/pane-release'

const statusMock = vi.hoisted(() => vi.fn())
const fileMock = vi.hoisted(() => vi.fn())
vi.mock('./api', () => ({ fetchGitStatus: statusMock, fetchGitFile: fileMock }))

const K = changesKey('p1', conversationBinding('h', 's'))
const file = (path: string): GitFile => ({ path, status: 'modified', added: 1, removed: 0 })
const st = (rev: string, paths = ['a.go', 'b.go']): GitStatus => ({ root: '/r', branch: 'b', scope: 'uncommitted', rev, files: paths.map(file), truncated: false })
const content = (path: string, modified = 'x'): GitFileContent => ({ path, kind: 'text', original: '', modified })
const flush = () => new Promise((r) => setTimeout(r, 0))

type Call<T> = { args: unknown[]; signal?: AbortSignal; ok: (v: T) => void; fail: (e: unknown) => void }
function pend<T>(mock: ReturnType<typeof vi.fn>, signalAt: number): Call<T>[] {
  const calls: Call<T>[] = []
  mock.mockImplementation((...args: unknown[]) => new Promise<T>((ok, fail) => { calls.push({ args, signal: args[signalAt] as AbortSignal, ok, fail }) }))
  return calls
}
const stale = () => new ConversationApiError(409, 'stale_rev')

let sCalls: Call<GitStatus>[]
let fCalls: Call<GitFileContent>[]

/** A list is on screen: one status answered. */
async function withStatus(rev = 'r1') {
  refreshChanges(K, 'h', 's')
  sCalls[sCalls.length - 1].ok(st(rev))
  await flush()
}

beforeEach(() => {
  clearAllChanges(); statusMock.mockReset(); fileMock.mockReset()
  sCalls = pend<GitStatus>(statusMock, 3)
  fCalls = pend<GitFileContent>(fileMock, 3)
})

describe('expanding a file', () => {
  it('asks with the status\'s scope, root and rev; the answer is kept; the same row again collapses and forgets it', async () => {
    await withStatus('r1')
    toggleChangesFile(K, 'h', 's', 'a.go')
    expect(fCalls[0].args.slice(0, 3)).toEqual(['h', 's', { scope: 'uncommitted', root: '/r', rev: 'r1', path: 'a.go' }])
    expect(readChanges(K)).toMatchObject({ expanded: 'a.go', fileLoading: true })
    fCalls[0].ok(content('a.go'))
    await flush()
    expect(readChanges(K)).toMatchObject({ expanded: 'a.go', fileLoading: false, file: { path: 'a.go' } })
    setDiffHeight(K, 200); setDiffView(K, 'a.go', {} as never)
    toggleChangesFile(K, 'h', 's', 'a.go')
    expect(readChanges(K)).toMatchObject({ expanded: undefined, file: undefined, diffHeight: undefined, diffView: undefined })
  })

  it('only one is open: the second row replaces the first, and the first one\'s late answer does not replace the second\'s', async () => {
    await withStatus()
    toggleChangesFile(K, 'h', 's', 'a.go')
    toggleChangesFile(K, 'h', 's', 'b.go')
    expect(fCalls[0].signal?.aborted).toBe(true)
    fCalls[1].ok(content('b.go'))
    await flush()
    fCalls[0].ok(content('a.go'))
    await flush()
    expect(readChanges(K)).toMatchObject({ expanded: 'b.go', file: { path: 'b.go' } })
    fCalls[0].fail(new DOMException('x', 'AbortError'))
    await flush()
    expect(readChanges(K)?.fileError).toBeUndefined()
  })

  it('the place in a file that is not the open one any more is not kept (its editor goes after the next row opened)', async () => {
    await withStatus()
    toggleChangesFile(K, 'h', 's', 'a.go')
    toggleChangesFile(K, 'h', 's', 'b.go')
    setDiffView(K, 'a.go', {} as never)
    expect(readChanges(K)?.diffView).toBeUndefined()
    setDiffView(K, 'b.go', {} as never)
    expect(readChanges(K)?.diffView).toEqual({})
  })

  it('a refused file keeps its code and asks nothing more when it is not a stale one', async () => {
    await withStatus()
    toggleChangesFile(K, 'h', 's', 'a.go')
    fCalls[0].fail(new ConversationApiError(504, 'git_timeout'))
    await flush()
    expect(readChanges(K)).toMatchObject({ fileError: 'git_timeout', fileLoading: false })
    expect([sCalls.length, fCalls.length]).toEqual([1, 1])
  })

  it('without a status there is nothing to ask against', () => {
    toggleChangesFile(K, 'h', 's', 'a.go')
    expect(fileMock).not.toHaveBeenCalled()
  })
})

describe('stale_rev and root_changed', () => {
  it.each(['stale_rev', 'root_changed'])('%s: the status is asked again, then the file once more with the new rev', async (code) => {
    await withStatus('r1')
    toggleChangesFile(K, 'h', 's', 'a.go')
    fCalls[0].fail(new ConversationApiError(409, code))
    await flush()
    expect(sCalls).toHaveLength(2)
    sCalls[1].ok(st('r2'))
    await flush()
    expect(fCalls[1].args[2]).toMatchObject({ rev: 'r2', path: 'a.go' })
    fCalls[1].ok(content('a.go'))
    await flush()
    expect(readChanges(K)).toMatchObject({ file: { path: 'a.go' }, fileLoading: false })
    expect(readChanges(K)?.fileError).toBeUndefined()
  })

  it('a daemon that always says stale_rev: 2 file requests and 1 extra status in all, then silence', async () => {
    await withStatus('r1')
    toggleChangesFile(K, 'h', 's', 'a.go')
    fCalls[0].fail(stale())
    await flush()
    sCalls[1].ok(st('r2'))
    await flush()
    fCalls[1].fail(stale())
    await flush()
    await flush()
    expect([sCalls.length, fCalls.length]).toEqual([2, 2])
    expect(readChanges(K)).toMatchObject({ expanded: 'a.go', fileError: 'stale_rev', fileLoading: false, loading: false })
  })

  it('the next ordinary status has a new allowance', async () => {
    await withStatus('r1')
    toggleChangesFile(K, 'h', 's', 'a.go')
    fCalls[0].fail(stale()); await flush()
    sCalls[1].ok(st('r2')); await flush()
    fCalls[1].fail(stale()); await flush()
    refreshChanges(K, 'h', 's')
    sCalls[2].ok(st('r3')); await flush()
    expect(fCalls).toHaveLength(3)
    fCalls[2].fail(stale()); await flush()
    expect(sCalls).toHaveLength(4)
  })

  it('the extra status failing stops there: the file shows the error it had', async () => {
    await withStatus()
    toggleChangesFile(K, 'h', 's', 'a.go')
    fCalls[0].fail(stale()); await flush()
    sCalls[1].fail(new ConversationApiError(503, 'busy')); await flush()
    expect(readChanges(K)).toMatchObject({ error: 'busy', fileError: 'stale_rev', fileLoading: false })
    expect([sCalls.length, fCalls.length]).toEqual([2, 1])
  })

  it('another file opened during the extra status keeps its own retry', async () => {
    await withStatus('r1')
    toggleChangesFile(K, 'h', 's', 'a.go')
    fCalls[0].fail(stale())
    await flush()
    toggleChangesFile(K, 'h', 's', 'b.go')
    sCalls[1].ok(st('r2'))
    await flush()
    expect(fCalls[2].args[2]).toMatchObject({ rev: 'r2', path: 'b.go' })
    fCalls[2].fail(stale())
    await flush()
    expect(sCalls).toHaveLength(3) // b.go's own extra status
    expect(readChanges(K)?.fileError).toBeUndefined()
  })

  it('another file opened during the extra status does not get the first one\'s error when that status fails', async () => {
    await withStatus()
    toggleChangesFile(K, 'h', 's', 'a.go')
    fCalls[0].fail(stale())
    await flush()
    toggleChangesFile(K, 'h', 's', 'b.go')
    sCalls[1].fail(new ConversationApiError(503, 'busy'))
    await flush()
    expect(readChanges(K)).toMatchObject({ expanded: 'b.go', error: 'busy', fileError: undefined, fileLoading: true })
  })

  it('the file gone from the new list collapses instead of asking', async () => {
    await withStatus()
    toggleChangesFile(K, 'h', 's', 'a.go')
    fCalls[0].fail(stale()); await flush()
    sCalls[1].ok(st('r2', ['b.go'])); await flush()
    expect(fCalls).toHaveLength(1)
    expect(readChanges(K)).toMatchObject({ expanded: undefined, file: undefined, fileError: undefined })
  })
})

describe('a status answer with a file open', () => {
  it('asks the open file again; the same content keeps the same object', async () => {
    await withStatus()
    toggleChangesFile(K, 'h', 's', 'a.go')
    fCalls[0].ok(content('a.go')); await flush()
    const before = readChanges(K)!.file
    refreshChanges(K, 'h', 's')
    sCalls[1].ok(st('r2')); await flush()
    expect(readChanges(K)?.file).toBe(before) // old content stays on screen while it loads
    fCalls[1].ok(content('a.go')); await flush()
    expect(readChanges(K)?.file).toBe(before)
    refreshChanges(K, 'h', 's')
    sCalls[2].ok(st('r3')); await flush()
    fCalls[2].ok(content('a.go', 'changed')); await flush()
    expect(readChanges(K)?.file).not.toBe(before)
    expect(readChanges(K)?.file?.modified).toBe('changed')
  })

  it('a file that left the list collapses', async () => {
    await withStatus()
    toggleChangesFile(K, 'h', 's', 'a.go')
    fCalls[0].ok(content('a.go')); await flush()
    refreshChanges(K, 'h', 's')
    sCalls[1].ok(st('r2', ['b.go'])); await flush()
    expect(readChanges(K)).toMatchObject({ expanded: undefined, file: undefined })
    expect(fCalls).toHaveLength(1)
  })
})

describe('cancelling and forgetting', () => {
  it('cancelChanges (the pane went to the back) aborts the file request too, and the open file stays', async () => {
    await withStatus()
    toggleChangesFile(K, 'h', 's', 'a.go')
    cancelChanges(K)
    expect(fCalls[0].signal?.aborted).toBe(true)
    fCalls[0].fail(new DOMException('x', 'AbortError')); await flush()
    expect(readChanges(K)).toMatchObject({ expanded: 'a.go', fileLoading: false })
    expect(readChanges(K)?.fileError).toBeUndefined()
  })

  it('switching the range drops the open file and its request', async () => {
    await withStatus()
    toggleChangesFile(K, 'h', 's', 'a.go')
    setChangesScope(K, 'base')
    expect(fCalls[0].signal?.aborted).toBe(true)
    fCalls[0].ok(content('a.go')); await flush()
    expect(readChanges(K)).toMatchObject({ scope: 'base' })
    expect(readChanges(K)?.expanded).toBeUndefined()
    expect(readChanges(K)?.file).toBeUndefined()
  })

  it('a file being read counts as busy: a finished step must not restart it over and over on a slow host', async () => {
    await withStatus()
    expect(changesBusy(K)).toBe(false)
    toggleChangesFile(K, 'h', 's', 'a.go')
    expect(changesBusy(K)).toBe(true)
    fCalls[0].ok(content('a.go'))
    await flush()
    expect(changesBusy(K)).toBe(false)
  })

  it('the file leaving the list drops its request too: the late answer does not come back as a file nobody opened', async () => {
    await withStatus()
    toggleChangesFile(K, 'h', 's', 'a.go')
    refreshChanges(K, 'h', 's')
    sCalls[1].ok(st('r2', ['b.go']))
    await flush()
    expect(fCalls[0].signal?.aborted).toBe(true)
    fCalls[0].ok(content('a.go'))
    await flush()
    expect(readChanges(K)).toMatchObject({ expanded: undefined, file: undefined })
  })

  it('a refresh that replaces the extra status and then fails does not leave the file loading for ever', async () => {
    await withStatus()
    toggleChangesFile(K, 'h', 's', 'a.go')
    fCalls[0].fail(stale())
    await flush()
    refreshChanges(K, 'h', 's')
    sCalls[2].fail(new ConversationApiError(503, 'busy'))
    await flush()
    expect(readChanges(K)).toMatchObject({ error: 'busy', fileLoading: false })
  })

  it('releasing the pane aborts the file request and an answer after it plants nothing', async () => {
    await withStatus()
    toggleChangesFile(K, 'h', 's', 'a.go')
    releasePane('p1')
    expect(fCalls[0].signal?.aborted).toBe(true)
    fCalls[0].ok(content('a.go')); await flush()
    expect(readChanges(K)).toBeUndefined()
  })
})
