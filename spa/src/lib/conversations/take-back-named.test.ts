// The daemon names the rows a recall took (`recalled`, #4523): only those leave the App's queue, whatever the text says.
// docs/specs/2027-01-01-deck-person-text-spec.md B. Real SendQueue, so the marks are the ones the App itself writes.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { bindAdapter, clearAllAdapters } from './deck-adapter'
import { clearAllDrafts, draftKey, readDraft } from './draft-memory'
import type { RecallOutcome, SendOutcome } from './send'
import { SendQueue, UNDO_MS, clearAllSendQueues } from './send-queue'
import { clearAllTakeBack, isRowHidden, setHeaderUserRows, takeBackQueued, useTakeBackState } from './take-back'

const KEY = draftKey('p-tbn', 'h', 's1')
const T = 1_000_000
let answerRecall: (o: RecallOutcome) => void
const takeBack = () => new Promise<RecallOutcome>((resolve) => { answerRecall = resolve })

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(T)
  bindAdapter(KEY, { kind: 'terminal', canSend: () => true, recall: true, port: () => ({ submit: async () => ({ kind: 'accepted' as const }), interrupt: async () => ({ kind: 'accepted' as const }) }), upload: null, takeBack })
  setHeaderUserRows(KEY, [])
})
afterEach(() => { clearAllDrafts(); clearAllAdapters(); clearAllTakeBack(); clearAllSendQueues(); vi.useRealTimers() })

function realQueue() {
  const sends: Array<(o: SendOutcome) => void> = []
  const q = new SendQueue({ submit: () => new Promise<SendOutcome>((resolve) => { sends.push(resolve) }), interrupt: async () => ({ kind: 'accepted' as const }) })
  q.setStagesMode(true)
  const settle = async (o: SendOutcome) => { sends.shift()!(o); await vi.advanceTimersByTimeAsync(0) }
  const send = async (text: string, o: SendOutcome = { kind: 'handed', mode: 'fill' }) => {
    const id = q.enqueue(text)
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    await settle(o)
    return id
  }
  /** The daemon's ledger says `stage` of each id; an id left out is one it does not know. */
  const stages = (all: Record<string, string>) =>
    q.setStages(Object.fromEntries(Object.entries(all).map(([id, stage]) => [id, { client_msg_id: id, stage, at: 1, entered_at: T }])))
  return { q, send, settle, stages }
}
const list = (q: SendQueue, ...texts: string[]) => {
  const rows = texts.map((text) => ({ text, at: T }))
  q.setHeaderQueue(rows)
  setHeaderUserRows(KEY, rows)
  return rows
}
const takeBackWith = async (q: SendQueue, text: string, recalled: Array<{ at: number; text: string; client_msg_id?: string }>) => {
  const p = takeBackQueued(KEY, q)
  answerRecall({ kind: 'back', text, recalled })
  await vi.advanceTimersByTimeAsync(0)
  await p
}
const left = (q: SendQueue) => q.entries().map((e) => e.text)
/** Two `hi` handed one after the other, each holding its own row of one time (the second is handed at T + 3000, so the rows are stamped T + 1500). */
const twoClaimed = async (q: SendQueue) => {
  const rows = [{ text: 'hi', at: T + 1500 }, { text: 'hi', at: T + 1500 }]
  q.setHeaderQueue(rows)
  setHeaderUserRows(KEY, rows)
  expect(q.entries().map((e) => e.claimAt)).toEqual([T + 1500, T + 1500])
}
const hidden = (row: { text: string; at: number }) => isRowHidden(renderHook(() => useTakeBackState(KEY)).result.current, row)

describe('a take-back answered with `recalled`', () => {
  it('two unplaced entries `a`, `b` against one terminal message `a\\nb`: both stay, the text comes back', async () => {
    const { q, send, stages } = realQueue()
    stages({ [await send('a')]: 'entered' })
    stages({ [q.entries()[0].id]: 'entered', [await send('b')]: 'entered' })
    await takeBackWith(q, 'a\nb', [{ at: T, text: 'a\nb' }])
    expect(readDraft(KEY)).toBe('a\nb')
    expect(left(q)).toEqual(['a', 'b'])
  })

  it('the same text, not named by the daemon: it stays', async () => {
    const { q, send, stages } = realQueue()
    stages({ [await send('dup')]: 'entered' })
    await takeBackWith(q, 'dup', [{ at: T, text: 'dup' }])
    expect(left(q)).toEqual(['dup'])
  })

  it('a retried message named by its new id is taken off', async () => {
    const { q, send, settle } = realQueue()
    const first = await send('hi', { kind: 'refused', reason: 'busy', status: 429 })
    await vi.advanceTimersByTimeAsync(1000)
    await settle({ kind: 'handed', mode: 'fill' })
    const retry = q.entries()[0].ids[1]
    expect(retry).not.toBe(first)
    await takeBackWith(q, 'anything', [{ at: T, text: 'hi', client_msg_id: retry }])
    expect(left(q)).toEqual([])
  })

  it('the ledger was restarted (no id): the entry that claimed the row goes', async () => {
    const { q, send, stages } = realQueue()
    stages({ [await send('hi')]: 'entered' })
    list(q, 'hi')
    stages({})
    expect(q.entries()[0].lost).toBeDefined()
    await takeBackWith(q, 'anything', [{ at: T, text: 'hi' }])
    expect(left(q)).toEqual([])
  })

  it('restarted, and the App has itself judged it `queued` since: it goes', async () => {
    const { q, send, stages } = realQueue()
    stages({ [await send('hi')]: 'entered' })
    stages({})
    const rows = list(q, 'hi')
    const shown = rows.map((r) => ({ ...r, source: 'user' }))
    q.setEvidence({ items: [], stages: {}, shownRows: shown, rawRows: shown, queueCut: false, coveredFrom: -Infinity, live: true })
    expect(q.entries()[0]).toMatchObject({ stage: { stage: 'queued' }, lost: {}, claimAt: T })
    await takeBackWith(q, 'anything', [{ at: T, text: 'hi' }])
    expect(left(q)).toEqual([])
  })

  it('a claim the ledger still speaks of (`entered`) does not make the row its own', async () => {
    const { q, send, stages } = realQueue()
    stages({ [await send('hi')]: 'entered' })
    list(q, 'hi')
    await takeBackWith(q, 'hi', [{ at: T, text: 'hi' }])
    expect(left(q)).toEqual(['hi'])
  })

  it('two rows of one millisecond: A had left, only the terminal\'s B came back: A stays', async () => {
    const { q, send, stages } = realQueue()
    stages({ [await send('A')]: 'entered' })
    list(q, 'A')
    stages({})
    list(q, 'A', 'B')
    await takeBackWith(q, 'B', [{ at: T, text: 'B' }])
    expect(left(q)).toEqual(['A'])
  })

  it('the answer comes before the restarted daemon\'s empty snapshot (the App still says `queued`): it goes and stays gone', async () => {
    const { q, send, stages } = realQueue()
    stages({ [await send('hi')]: 'queued' })
    list(q, 'hi')
    await takeBackWith(q, 'hi', [{ at: T, text: 'hi' }])
    expect(left(q)).toEqual([])
    stages({})
    expect(left(q)).toEqual([])
  })

  it('a `queued` one the daemon could not name (its text was evicted from the ledger) goes by its claim', async () => {
    const { q, send, stages } = realQueue()
    stages({ [await send('hi')]: 'queued' })
    list(q, 'hi')
    await takeBackWith(q, 'anything', [{ at: T, text: 'hi' }])
    expect(left(q)).toEqual([])
  })

  it('an unnamed row never takes the entry a later row names', async () => {
    const { q, send } = realQueue()
    const first = await send('hi')
    await send('hi')
    await twoClaimed(q)
    await takeBackWith(q, 'anything', [{ at: T + 1500, text: 'hi' }, { at: T + 1500, text: 'hi', client_msg_id: first }])
    expect(left(q)).toEqual([])
  })

  it('one row takes one claiming entry', async () => {
    const { q, send } = realQueue()
    await send('hi')
    await send('hi')
    await twoClaimed(q)
    await takeBackWith(q, 'hi', [{ at: T + 1500, text: 'hi' }])
    expect(left(q)).toEqual(['hi'])
  })

  it('an old claim and another row of the same time with other text: it stays', async () => {
    const { q, send } = realQueue()
    await send('a')
    list(q, 'a')
    list(q, 'b')
    await takeBackWith(q, 'b', [{ at: T, text: 'b' }])
    expect(left(q)).toEqual(['a'])
  })

  it('an empty `recalled` takes nothing off; the rows are still hidden', async () => {
    const { q, send } = realQueue()
    await send('hi')
    const rows = list(q, 'hi')
    await takeBackWith(q, 'hi', [])
    expect(left(q)).toEqual(['hi'])
    expect(hidden(rows[0])).toBe(true)
  })

  it('every row shown at the press is hidden, whether or not the text matches', async () => {
    const { q } = realQueue()
    const rows = list(q, 'x', 'y')
    await takeBackWith(q, 'something else', [{ at: T, text: 'x' }])
    expect(rows.map(hidden)).toEqual([true, true])
  })
})
