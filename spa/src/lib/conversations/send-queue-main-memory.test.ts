// What the page is ready to write and when it bothers to (#4554): the page id, the fields the main process would refuse, and the ordinary case.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { clearAllSendQueues } from './send-queue'
import { fakeMain, heldEntry, openPage } from './send-queue-main-memory.fixture'
import { recordDeparted, type Departed } from './send-queue-departed'
import { heldOf } from './send-queue-main-memory'
import type { QueueEntry } from './send-queue'

let main: ReturnType<typeof fakeMain>
const flush = () => vi.advanceTimersByTimeAsync(0)

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); main = fakeMain(); main.install() })
afterEach(() => { vi.unstubAllGlobals(); clearAllSendQueues(); main.uninstall(); vi.useRealTimers() })

it('an origin without crypto.randomUUID (the dev page over HTTP) loads the send queue, and reads and writes', async () => {
  const real = crypto
  vi.stubGlobal('crypto', { getRandomValues: (a: Uint8Array) => real.getRandomValues(a) })
  vi.resetModules() // the whole import graph is loaded again, without it
  const loading = import('./send-queue')
  await expect(loading).resolves.toBeDefined()
  const fresh = await loading
  const departed = await import('./send-queue-departed')
  const port = { submit: async () => ({ kind: 'accepted' as const }), interrupt: async () => ({ kind: 'accepted' as const }) }
  main.uninstall()
  fresh.sendQueueFor('p|h|none', () => port).setStagesMode(true)
  main.install()
  const q = fresh.sendQueueFor('p|h|s', () => port)
  await flush()
  departed.recordDeparted('|h|s', [heldEntry('a')])
  q.setStagesMode(true)
  expect(main.held().map((e) => e.id)).toEqual(['a'])
  expect(main.take.mock.calls[0][0]).toMatch(/^[0-9a-z]{6,}$/)
  expect(main.put.mock.calls[0][0]).toBe(main.take.mock.calls[0][0])
  fresh.clearAllSendQueues()
})

const sentOnly = (entries: QueueEntry[], owned: string[] = [], spent: Departed['spent'] = []): Departed => ({ entries, owned: new Set(owned), spent })
const staged = heldEntry('x').stage!
const lost = { from: 1, at: 1, sawQueued: false }

describe('one the main process would refuse is left out, not the whole write', () => {
  it.each<[string, Record<string, unknown>]>([
    ['id', { id: '' }],
    ['ids, none', { ids: [] }],
    ['ids, 33', { ids: Array.from({ length: 33 }, (_, i) => `i${i}`) }],
    ['ids, a long one', { ids: ['i'.repeat(257)] }],
    ['text', { text: 'x'.repeat(1_000_001) }],
    ['createdAt', { createdAt: NaN }],
    ['undoUntil', { undoUntil: '1' }],
    ['startedAt', { startedAt: Infinity }],
    ['settledAt', { settledAt: '1' }],
    ['handedAt', { handedAt: NaN }],
    ['claimAt', { claimAt: '1' }],
    ['claimText', { claimText: 1 }],
    ['mode', { mode: 'other' }],
    ['stage.stage', { stage: { ...staged, stage: '' } }],
    ['stage.at', { stage: { ...staged, at: '1' } }],
    ['stage.reason', { stage: { ...staged, reason: '' } }],
    ['stage.item_id', { stage: { ...staged, item_id: 1 } }],
    ['stage.mode', { stage: { ...staged, mode: 'other' } }],
    ['stage.entered_at', { stage: { ...staged, entered_at: '1' } }],
    ['stage.queue_at', { stage: { ...staged, queue_at: '1' } }],
    ['lost.from', { lost: { ...lost, from: '1' } }],
    ['lost.at', { lost: { ...lost, at: NaN } }],
    ['lost.sawQueued', { lost: { ...lost, sawQueued: 1 } }],
  ])('%s', (_field, bad) => {
    const held = heldOf(sentOnly([{ ...heldEntry('bad'), ...bad } as QueueEntry, heldEntry('good', { lost })]))
    expect(held.entries.map((e) => e.id)).toEqual(['good'])
  })
})

it('the last 500 owned and the last 100 spent go', () => {
  const held = heldOf(sentOnly([heldEntry('a')], Array.from({ length: 501 }, (_, i) => `o${i}`), Array.from({ length: 101 }, (_, i) => ({ text: 's', at: i }))))
  expect([held.owned.length, held.owned[0], held.spent.length, held.spent[0].at]).toEqual([500, 'o1', 100, 1])
})

it('with nothing to keep, judging does not gather what the queue holds', async () => {
  const p = openPage()
  await flush()
  const gather = vi.spyOn(p.q, 'addSent')
  for (let i = 0; i < 5; i++) p.see({})
  expect(gather).not.toHaveBeenCalled()
  recordDeparted('|h|s', [heldEntry('a')])
  p.see({})
  expect(gather).toHaveBeenCalled()
})
