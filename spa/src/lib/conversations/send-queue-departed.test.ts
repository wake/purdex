import { describe, it, expect, beforeEach } from 'vitest'
import type { QueueEntry } from './send-queue'
import type { LostEvidence } from './send-queue-lost'
import { clearDeparted, conversationOf, departedOf, recordDeparted, settleDeparted } from './send-queue-departed'

const entry = (over: Partial<QueueEntry>): QueueEntry => ({ id: 'a', ids: ['a'], text: 'x', state: 'maybe', createdAt: 0, undoUntil: 0, startedAt: 0, ...over })

describe('what is remembered of a message that left', () => {
  beforeEach(clearDeparted)

  it('keys a conversation without its pane', () => {
    expect(conversationOf('p1|h|s')).toBe('|h|s')
  })

  it('keeps what was sent, without the box; not what never was', () => {
    recordDeparted('c', [
      entry({ id: 'undo', state: 'undo' }),
      entry({ id: 'refused', state: 'failed' }),
      entry({ id: 'verdict', state: 'failed', lost: { from: 1, at: 1, sawQueued: false } }),
      entry({ id: 'going', state: 'sending', held: { draft: 'x', chips: [] } }),
      entry({ id: 'read', stage: { stage: 'read', at: 1, item_id: 'u1' } }),
    ])
    expect(departedOf('c')!.entries.map((e) => [e.id, e.held])).toEqual([['verdict', undefined], ['going', undefined]])
    expect([...departedOf('c')!.owned]).toEqual(['u1'])
  })

  it('the daemon speaking of it again replaces the App\'s verdict', () => {
    recordDeparted('c', [entry({ state: 'failed', lost: { from: 1, at: 1, sawQueued: false }, stage: { stage: 'failed', at: 1, reason: 'not_delivered' } })])
    const ev: LostEvidence = { items: [], shownRows: [], rawRows: [], queueCut: false, live: true, coveredFrom: 0, stages: { a: { client_msg_id: 'a', stage: 'entered', at: 9, entered_at: 9 } } }
    settleDeparted('c', ev)
    expect(departedOf('c')!.entries[0]).toMatchObject({ state: 'maybe', stage: { stage: 'entered', entered_at: 9 } })
    expect(departedOf('c')!.entries[0].lost).toBeUndefined()
  })

  it('one the daemon calls `read` is gone, its item owned', () => {
    recordDeparted('c', [entry({})])
    const ev: LostEvidence = { items: [], shownRows: [], rawRows: [], queueCut: false, live: true, coveredFrom: 0, stages: { a: { client_msg_id: 'a', stage: 'read', at: 9, item_id: 'u9' } } }
    settleDeparted('c', ev)
    expect(departedOf('c')!.entries).toEqual([])
    expect([...departedOf('c')!.owned]).toEqual(['u9'])
  })

  it('a row the daemon named is its claim, shown yet or not', () => {
    recordDeparted('c', [entry({ stage: { stage: 'queued', at: 1, queue_at: 7 } })])
    expect(departedOf('c')!.entries[0]).toMatchObject({ matched: true, claimAt: 7, claimText: 'x' })
  })
})
