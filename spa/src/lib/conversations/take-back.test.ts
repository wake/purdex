// K-2b review fixes (plan D7): a take-back is matched against the snapshot taken when it started (instances (text, at), one to one),
// and a pane that let the conversation go while the daemon answered gets nothing applied.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { bindAdapter, clearAllAdapters } from './deck-adapter'
import { clearAllDrafts, draftKey, readDraft } from './draft-memory'
import { releasePane, retireStaleSessions } from './pane-release'
import type { RecallOutcome, SendOutcome } from './send'
import { SendQueue, UNDO_MS, clearAllSendQueues, type QueueEntry } from './send-queue'
import { HIDE_MS, clearAllTakeBack, inflightTakeBackCount, isRowHidden, setHeaderUserRows, takeBackQueued, useTakeBackState } from './take-back'

const P = 'p-tbu', H = 'h', S = 's1'
const KEY = draftKey(P, H, S)
const recalls: Array<(o: RecallOutcome) => void> = []
const takeBack = vi.fn(() => new Promise<RecallOutcome>((resolve) => { recalls.push(resolve) }))
const answer = async (o: RecallOutcome) => { recalls.shift()!(o); await vi.advanceTimersByTimeAsync(0) }

const entry = (id: string, text: string, claimAt?: number): QueueEntry =>
  ({ id, ids: [id], text, state: 'sent', mode: 'fill', createdAt: 0, undoUntil: 0, startedAt: 0, ...(claimAt !== undefined ? { claimAt, matched: true } : {}) })
function fakeQueue(list: QueueEntry[]) {
  const dismissed: string[] = []
  const queue = { entries: () => list, dismiss: (id: string) => { dismissed.push(id) } } as unknown as SendQueue
  return { queue, dismissed }
}
const stateOf = () => renderHook(() => useTakeBackState(KEY)).result.current

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
  recalls.length = 0; takeBack.mockClear()
  bindAdapter(KEY, { kind: 'terminal', canSend: () => true, recall: true, port: () => ({ submit: async () => ({ kind: 'accepted' as const }), interrupt: async () => ({ kind: 'accepted' as const }) }), upload: null, takeBack })
})
afterEach(() => { clearAllDrafts(); clearAllAdapters(); clearAllTakeBack(); clearAllSendQueues(); vi.useRealTimers() })

describe('matching the answer to the snapshot', () => {
  it('a multi-line queued message is recognised and its row hidden', async () => {
    setHeaderUserRows(KEY, [{ text: 'line one\nline two', at: 10 }, { text: 'next', at: 20 }])
    const p = takeBackQueued(KEY, fakeQueue([]).queue)
    await answer({ kind: 'back', text: 'line one\nline two\nnext' })
    await p
    expect(readDraft(KEY)).toBe('line one\nline two\nnext')
    expect(isRowHidden(stateOf(), { text: 'line one\nline two', at: 10 })).toBe(true)
    expect(isRowHidden(stateOf(), { text: 'next', at: 20 })).toBe(true)
  })

  it('a message the daemon has `entered` but no row lists does not spoil the match', async () => {
    const sends: Array<(o: SendOutcome) => void> = []
    const q = new SendQueue({ submit: () => new Promise<SendOutcome>((resolve) => { sends.push(resolve) }), interrupt: async () => ({ kind: 'accepted' as const }) })
    const send = async (text: string, o: SendOutcome) => {
      const id = q.enqueue(text)
      await vi.advanceTimersByTimeAsync(UNDO_MS)
      sends.shift()!(o)
      await vi.advanceTimersByTimeAsync(0)
      return id
    }
    const a = await send('aaa', { kind: 'network' })
    expect(q.entries()[0].state).toBe('maybe')
    q.setStages({ [a]: { client_msg_id: a, stage: 'entered', at: 1 } })
    await send('bbb', { kind: 'handed', mode: 'fill' })
    const rows = [{ text: 'bbb', at: Date.now() }]
    q.setHeaderQueue(rows)
    setHeaderUserRows(KEY, rows)
    const p = takeBackQueued(KEY, q)
    await answer({ kind: 'back', text: 'bbb' })
    await p
    expect(isRowHidden(stateOf(), rows[0])).toBe(true)
    expect(q.entries().map((e) => [e.text, e.state])).toEqual([['aaa', 'sent']])
  })

  it('two same-text App entries: only the one holding the claim is dismissed', async () => {
    setHeaderUserRows(KEY, [{ text: 'dup', at: 50 }])
    const { queue, dismissed } = fakeQueue([entry('old', 'dup', 5), entry('claimed', 'dup', 50)])
    const p = takeBackQueued(KEY, queue)
    await answer({ kind: 'back', text: 'dup' })
    await p
    expect(dismissed).toEqual(['claimed'])
  })

  it('a new same-text row arriving after the recall (different at) is visible at once', async () => {
    setHeaderUserRows(KEY, [{ text: 'a', at: 10 }])
    const p = takeBackQueued(KEY, fakeQueue([]).queue)
    await answer({ kind: 'back', text: 'a' })
    await p
    expect(isRowHidden(stateOf(), { text: 'a', at: 10 })).toBe(true)
    setHeaderUserRows(KEY, [{ text: 'a', at: 10 }, { text: 'a', at: 99 }])
    expect(isRowHidden(stateOf(), { text: 'a', at: 99 })).toBe(false)
    expect(isRowHidden(stateOf(), { text: 'a', at: 10 })).toBe(true)
    vi.advanceTimersByTime(HIDE_MS)
    expect(isRowHidden(stateOf(), { text: 'a', at: 10 })).toBe(false)
  })

  it('a header that changed between start and answer: draft updated, nothing hidden or dismissed', async () => {
    setHeaderUserRows(KEY, [{ text: 'a', at: 10 }])
    const { queue, dismissed } = fakeQueue([entry('e', 'a', 10)])
    const p = takeBackQueued(KEY, queue)
    setHeaderUserRows(KEY, [{ text: 'a', at: 10 }, { text: 'b', at: 11 }])
    await answer({ kind: 'back', text: 'a\nb' })
    await p
    expect(readDraft(KEY)).toBe('a\nb')
    expect(dismissed).toEqual([])
    expect(stateOf().hide).toBeNull()
    expect(stateOf().busy).toBe(false)
  })
})

describe('a pane that let the conversation go while the daemon answered', () => {
  const inFlight = () => {
    setHeaderUserRows(KEY, [{ text: 'a', at: 10 }])
    const { queue, dismissed } = fakeQueue([entry('e', 'a', 10)])
    return { p: takeBackQueued(KEY, queue), dismissed }
  }
  it('releasePane: no draft write, no dismiss, no timer', async () => {
    const { p, dismissed } = inFlight()
    releasePane(P)
    await answer({ kind: 'back', text: 'a' })
    await p
    expect(readDraft(KEY) ?? '').toBe('')
    expect(dismissed).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
    expect(stateOf().hide).toBeNull()
  })
  it('retireStaleSessions: likewise', async () => {
    const { p, dismissed } = inFlight()
    retireStaleSessions(P, H, 'other')
    await answer({ kind: 'back', text: 'a' })
    await p
    expect(readDraft(KEY) ?? '').toBe('')
    expect(dismissed).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('the invalidation token lives only while a take-back is in flight', () => {
  const start = () => {
    setHeaderUserRows(KEY, [{ text: 'a', at: 10 }])
    return takeBackQueued(KEY, fakeQueue([entry('e', 'a', 10)]).queue)
  }
  it('N releases with nothing in flight leave no entry', () => {
    for (let i = 0; i < 50; i++) { setHeaderUserRows(KEY, [{ text: 'a', at: i }]); releasePane(P); retireStaleSessions(P, H, 'other') }
    expect(inflightTakeBackCount()).toBe(0)
  })
  it('a release during a recall still discards the late result, and the entry is gone', async () => {
    const p = start()
    expect(inflightTakeBackCount()).toBe(1)
    releasePane(P)
    expect(inflightTakeBackCount()).toBe(0)
    await answer({ kind: 'back', text: 'a' })
    await p
    expect(readDraft(KEY) ?? '').toBe('')
    expect(inflightTakeBackCount()).toBe(0)
  })
  it('a take-back started after a release works normally; the old late answer does not remove its token', async () => {
    const old = start()
    releasePane(P)
    bindAdapter(KEY, { kind: 'terminal', canSend: () => true, recall: true, port: () => ({ submit: async () => ({ kind: 'accepted' as const }), interrupt: async () => ({ kind: 'accepted' as const }) }), upload: null, takeBack })
    const fresh = start()
    await answer({ kind: 'back', text: 'old' })
    await old
    expect(inflightTakeBackCount()).toBe(1)
    await answer({ kind: 'back', text: 'a' })
    await fresh
    expect(readDraft(KEY)).toContain('a')
    expect(inflightTakeBackCount()).toBe(0)
  })
  it('a failed take-back (notice) also clears the entry', async () => {
    const p = start()
    await answer({ kind: 'none' } as unknown as RecallOutcome)
    await p
    expect(inflightTakeBackCount()).toBe(0)
  })
  it('clearAllTakeBack empties it', () => {
    void start()
    expect(inflightTakeBackCount()).toBe(1)
    clearAllTakeBack()
    expect(inflightTakeBackCount()).toBe(0)
  })
})
