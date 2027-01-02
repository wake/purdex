// spa/src/lib/conversations/send-queue-lost.test.ts — deck-send-lingering P1c (C2): what became of a message the daemon's ledger lost. `unsure` is the safe
// answer: a wrong `absent` invites a second send, a wrong `read` drops a message that never arrived.
import { describe, it, expect } from 'vitest'
import { coveredFrom, judgeLost, judgeQueue, type LostEntry, type LostEvidence, type LostVerdict, type TrackedEntry } from './send-queue-lost'
import type { QueueEntry } from './send-queue'
import type { ConversationItem, HeaderQueued, Turn, UserItem } from './types'

const NOW = 5_000_000 // the App's clock; the host's runs on its own
const lost = (id: string, hostFrom: number, text = 'hi', over: Partial<LostEntry> = {}): LostEntry => ({ id, text, hostFrom, appSince: NOW - 60_000, ...over })
const item = (id: string, at: number, text = 'hi', over: Partial<UserItem> = {}): UserItem => ({ type: 'user', id, at, index: 0, text, source: 'user', ...over })
const row = (at: number, text = 'hi', source = 'user'): HeaderQueued => ({ text, at, source })
const ev = (over: Partial<LostEvidence> = {}): LostEvidence => ({ items: [], shownRows: [], rawRows: [], queueCut: false, stages: {}, live: true, coveredFrom: -Infinity, ...over })

const read = (itemId: string): LostVerdict => ({ kind: 'read', itemId })
const queued = (r: HeaderQueued): LostVerdict => ({ kind: 'queued', row: r })
const absent: LostVerdict = { kind: 'absent' }
const unsure: LostVerdict = { kind: 'unsure' }

const long = 'x'.repeat(1999) + '😀' // 2000 code points, 2001 UTF-16 units
const a = lost('a', 10_000)
const b = lost('b', 20_000)

interface Case { name: string; lost?: LostEntry[]; tracked?: TrackedEntry[]; ev?: Partial<LostEvidence>; owned?: string[]; want: LostVerdict[] }
const cases: Case[] = [
  { name: 'nothing anywhere, 60 s after the hand-out and the loss', want: [absent] },
  { name: 'not 60 s yet', lost: [{ ...a, appSince: NOW - 59_999 }], want: [unsure] },
  { name: 'seen on the queue: never absent', lost: [{ ...a, sawQueued: true }], want: [unsure] },
  { name: 'seen on the queue: its item still settles it', lost: [{ ...a, sawQueued: true }], ev: { items: [item('u1', 11_000)] }, want: [read('u1')] },
  { name: 'the stream is not live', ev: { live: false, items: [item('u1', 11_000)] }, want: [unsure] },

  { name: 'a shown row', ev: { shownRows: [row(11_000)], rawRows: [row(11_000)] }, want: [queued(row(11_000))] },
  { name: 'a shown row wins over an item', ev: { shownRows: [row(11_000)], items: [item('u1', 12_000)] }, want: [queued(row(11_000))] },
  { name: 'a row another id\'s stage names is not mine', ev: { shownRows: [row(11_000)], rawRows: [row(11_000)], stages: { z: { client_msg_id: 'z', stage: 'queued', at: 1, queue_at: 11_000 } } }, want: [unsure] },
  { name: 'a peer row is not mine', ev: { shownRows: [row(11_000, 'hi', 'peer')], rawRows: [row(11_000, 'hi', 'peer')] }, want: [absent] },
  { name: 'a row 10 s after the Enter', ev: { shownRows: [row(20_000)], rawRows: [row(20_000)] }, want: [queued(row(20_000))] },
  { name: 'a row later than that is another send\'s, and holds the conclusion back', ev: { shownRows: [row(20_001)], rawRows: [row(20_001)] }, want: [unsure] },
  { name: 'a row too late shows that another sent the text: the item may be theirs', ev: { shownRows: [row(20_001)], rawRows: [row(20_001)], items: [item('u1', 11_000)] }, want: [unsure] },
  { name: 'an item has no such limit: it may be read off the queue minutes later', ev: { items: [item('u1', 300_000)] }, want: [read('u1')] },
  { name: 'two lost, a row for each and one too late for both', lost: [a, b], ev: { shownRows: [row(11_000), row(21_000), row(30_001)] }, want: [queued(row(11_000)), queued(row(21_000))] },
  { name: 'two lost, two rows only the second can have: neither', lost: [a, b], ev: { shownRows: [row(21_000), row(22_000)] }, want: [unsure, unsure] },
  { name: 'a late row may be a tracked one\'s with no entered_at: unsure, even with an item', tracked: [{ text: 'hi' }], ev: { shownRows: [row(60_000)], items: [item('u1', 11_000)] }, want: [unsure] },
  { name: 'idle: nothing shown, the raw header still has the row', ev: { rawRows: [row(11_000)] }, want: [unsure] },
  { name: 'a raw row older than the start still holds the conclusion back', ev: { rawRows: [row(1_000)] }, want: [unsure] },
  { name: 'queue_cut', ev: { queueCut: true }, want: [unsure] },

  { name: 'an item', ev: { items: [item('u1', 11_000)] }, want: [read('u1')] },
  { name: 'an item read off the queue', ev: { items: [item('u1', 11_000, 'hi', { source: 'queued' })] }, want: [read('u1')] },
  { name: 'white space compares as one space (the daemon\'s rule)', lost: [lost('a', 10_000, 'one\n\ntwo  three')], ev: { items: [item('u1', 11_000, ' one two\u0085three\n')] }, want: [read('u1')] },
  { name: 'an item 500 ms before the start', ev: { items: [item('u1', 9_500)] }, want: [read('u1')] },
  { name: 'an item 501 ms before the start', ev: { items: [item('u1', 9_499)] }, want: [absent] },
  { name: 'an item of a peer', ev: { items: [item('u1', 11_000, 'hi', { source: 'peer' })] }, want: [absent] },
  { name: 'an item already claimed or reserved', ev: { items: [item('u1', 11_000)] }, owned: ['u1'], want: [absent] },
  { name: 'an item with a client_msg_id', ev: { items: [item('u1', 11_000, 'hi', { client_msg_id: 'other' })] }, want: [absent] },
  { name: 'an item a stage names', ev: { items: [item('u1', 11_000)], stages: { z: { client_msg_id: 'z', stage: 'read', at: 1, item_id: 'u1' } } }, want: [absent] },

  { name: 'loaded from exactly the start less the slack (older turns unloaded)', ev: { coveredFrom: 9_500 }, want: [absent] },
  { name: 'not loaded that far back', ev: { coveredFrom: 9_501 }, want: [unsure] },
  { name: 'a truncated user message in range', ev: { items: [item('u1', 11_000, 'other', { truncated: true })] }, want: [unsure] },
  { name: 'a truncated item whose cut text is the message\'s is not its echo', ev: { items: [item('u1', 11_000, 'hi', { truncated: true })] }, want: [unsure] },
  { name: 'an item with an image and the same text is not its echo', ev: { items: [item('u1', 11_000, 'hi', { images: [{ media_type: 'image/png', bytes: 1 }] })] }, want: [unsure] },
  { name: 'an item with an image in range, whatever its text', ev: { items: [item('u1', 11_000, 'other', { images: [{ media_type: 'image/png', bytes: 1 }] })] }, want: [unsure] },
  { name: 'a truncated user message before the range', ev: { items: [item('u1', 9_000, 'other', { truncated: true })] }, want: [absent] },

  { name: 'a user message that holds the text among other words (merged queued messages)', ev: { items: [item('u1', 11_000, 'hi\nand more')] }, want: [unsure] },
  { name: 'a holding message before the range', ev: { items: [item('u1', 9_000, 'hi\nand more')] }, want: [absent] },
  { name: 'a slash command is never absent', lost: [lost('a', 10_000, '/compact')], want: [unsure] },
  { name: 'a command with arguments on the next line is never absent', lost: [lost('a', 10_000, '/cmd\narg')], want: [unsure] },
  { name: 'a lone slash is never absent', lost: [lost('a', 10_000, '/')], want: [unsure] },
  { name: 'a message that starts with a file path can be absent', lost: [lost('a', 10_000, '/private/tmp/a.zip look')], want: [absent] },
  { name: 'so can one with the path on its own line', lost: [lost('a', 10_000, '/private/tmp/a.zip\nlook')], want: [absent] },
  { name: 'a path message is still read', lost: [lost('a', 10_000, '/private/tmp/a.zip\nlook')], ev: { items: [item('u1', 11_000, '/private/tmp/a.zip\nlook')] }, want: [read('u1')] },
  { name: 'a path message is still queued', lost: [lost('a', 10_000, '/private/tmp/a.zip\nlook')], ev: { shownRows: [row(11_000, '/private/tmp/a.zip\nlook')], rawRows: [row(11_000, '/private/tmp/a.zip\nlook')] }, want: [queued(row(11_000, '/private/tmp/a.zip\nlook'))] },
  { name: 'a shell line is never absent', lost: [lost('a', 10_000, '!ls')], want: [unsure] },
  { name: 'a memory line is never absent', lost: [lost('a', 10_000, '#note')], want: [unsure] },
  { name: 'a text that starts like a tag is never absent: its queue row is not shown', lost: [lost('a', 10_000, '<system-reminder>x</system-reminder>')], want: [unsure] },
  { name: 'nor with space before the tag', lost: [lost('a', 10_000, '  \n<System-reminder>')], want: [unsure] },
  { name: 'a `<` that opens no tag is an ordinary message', lost: [lost('a', 10_000, '< 3')], want: [absent] },
  { name: 'a command is still read', lost: [lost('a', 10_000, '/compact')], ev: { items: [item('u1', 11_000, '/compact')] }, want: [read('u1')] },
  { name: 'a command is still queued', lost: [lost('a', 10_000, '/compact')], ev: { shownRows: [row(11_000, '/compact')], rawRows: [row(11_000, '/compact')] }, want: [queued(row(11_000, '/compact'))] },

  { name: 'two lost, only an item after the second: neither is settled', lost: [a, b], ev: { items: [item('u1', 21_000)] }, want: [unsure, unsure] },
  { name: 'two lost, two items after both: one each, in order', lost: [b, a], ev: { items: [item('u2', 22_000), item('u1', 21_000)] }, want: [read('u2'), read('u1')] },
  { name: 'two lost, one item between them: it may be the first\'s written late: neither', lost: [a, b], ev: { items: [item('u1', 11_000)] }, want: [unsure, unsure] },
  { name: 'an item 200 ms before the second\'s start: neither', lost: [a, b], ev: { items: [item('u1', 19_800)] }, want: [unsure, unsure] },
  { name: 'two items, both before the second\'s start: neither', lost: [a, b], ev: { items: [item('u1', 11_000), item('u2', 12_000)] }, want: [unsure, unsure] },
  { name: 'one message, two items: the first', ev: { items: [item('u2', 12_000), item('u1', 11_000)] }, want: [read('u1')] },
  { name: 'three of one text, one item after the second\'s start: all unsure', lost: [a, b, lost('c', 30_000)], ev: { items: [item('u1', 24_000)] }, want: [unsure, unsure, unsure] },
  { name: 'a competitor with no entered_at and an item between two starts: none', lost: [a, lost('b', 30_000)], tracked: [{ text: 'hi' }], ev: { items: [item('u1', 21_000)] }, want: [unsure, unsure] },
  { name: 'two lost, one item between and one after', lost: [a, b], ev: { items: [item('u1', 11_000), item('u2', 21_000)] }, want: [read('u1'), read('u2')] },
  { name: 'three of one text, two items: all unsure', lost: [a, b, lost('c', 30_000)], ev: { items: [item('u1', 31_000), item('u2', 32_000)] }, want: [unsure, unsure, unsure] },
  { name: 'two lost, one row', lost: [a, b], ev: { shownRows: [row(21_000)], rawRows: [row(21_000)] }, want: [unsure, unsure] },
  { name: 'a tracked one before it, one item for the two: unsure', lost: [b], tracked: [{ text: 'hi', hostFrom: 10_000 }], ev: { items: [item('u1', 11_000)] }, want: [unsure] },
  { name: 'a tracked one after it, one item after both', tracked: [{ text: 'hi', hostFrom: 20_000 }], ev: { items: [item('u1', 21_000)] }, want: [unsure] },
  { name: 'a tracked one with no entered_at, an item left over', tracked: [{ text: 'hi' }], ev: { items: [item('u1', 11_000)] }, want: [unsure] },
  { name: 'a tracked one with no entered_at, no item', tracked: [{ text: 'hi' }], want: [absent] },
  { name: 'a tracked one of another text', tracked: [{ text: 'bye' }], ev: { items: [item('u1', 11_000)] }, want: [read('u1')] },

  { name: 'a long message is found by its cut row', lost: [lost('a', 10_000, long + 'tail')], ev: { shownRows: [row(11_000, long)], rawRows: [row(11_000, long)] }, want: [queued(row(11_000, long))] },
  { name: 'a long message\'s cut row in the raw header only', lost: [lost('a', 10_000, long + 'tail')], ev: { rawRows: [row(11_000, long)] }, want: [unsure] },
  {
    name: 'a row at the cut that two messages fit: neither, even with a row each could have', lost: [lost('a', 10_000, long + 'one'), lost('b', 20_000, long + 'two')],
    ev: { shownRows: [row(11_000, long), row(21_000, long)] }, want: [unsure, unsure],
  },
]

describe('judgeLost', () => {
  it.each(cases)('$name', (c) => {
    const list = c.lost ?? [a]
    const got = judgeLost(list, c.tracked ?? [], ev(c.ev), new Set(c.owned), NOW)
    expect(list.map((e) => got.get(e.id))).toEqual(c.want)
  })
})

describe('judgeQueue', () => {
  const entry = (id: string, over: Partial<QueueEntry>): QueueEntry => ({ id, ids: [id], text: 'hi', state: 'sent', createdAt: 0, undoUntil: 0, startedAt: 0, handedAt: 0, mode: 'fill', ...over })

  it('a message that already claimed a row is not waiting for another: the lost one takes the row left over', () => {
    const a1 = entry('a', { matched: true, claimAt: 21_000, claimText: 'hi', stage: { stage: 'queued', at: 1, entered_at: 10_000, queue_at: 21_000 } })
    const b1 = entry('b', { state: 'maybe', lost: { from: 20_000, at: 0, sawQueued: false }, stage: { stage: 'unknown', at: 1, reason: 'ledger_lost' } })
    const rows = [row(21_000), row(22_000)]
    judgeQueue([a1, b1], [], ev({ shownRows: rows, rawRows: rows, stages: { a: { client_msg_id: 'a', stage: 'queued', at: 1, queue_at: 21_000 } } }), new Set(), NOW)
    expect(b1.stage).toMatchObject({ stage: 'queued', queue_at: 22_000 })
  })

  // both orders: the earlier row catches an exclusion that only counts the other pane's claim (`onRow`) but leaves its row, the later one no exclusion at all
  it.each([['the earlier', 21_000, 22_000], ['the later', 22_000, 21_000]])('a row another pane\'s message claimed is not this one\'s (it holds %s row)', (_name, theirs, mine) => {
    const a1 = entry('a', { matched: true, claimAt: theirs, claimText: 'hi', stage: { stage: 'queued', at: 1, entered_at: 10_000 } })
    const b1 = entry('b', { state: 'maybe', lost: { from: 20_000, at: 0, sawQueued: false }, stage: { stage: 'unknown', at: 1, reason: 'ledger_lost' } })
    const rows = [row(21_000), row(22_000)]
    judgeQueue([b1], [], ev({ shownRows: rows, rawRows: rows }), new Set(), NOW, [a1])
    expect(b1.stage).toMatchObject({ stage: 'queued', queue_at: mine })
    expect(a1.stage).toMatchObject({ stage: 'queued', at: 1 }) // read, never written
  })
})

const step = (at: number): ConversationItem => ({ type: 'step', id: `s${at}`, at, index: 1 }) as ConversationItem
const turn = (index: number, items: ConversationItem[] = [], omitted_items?: number): Turn => ({ id: `t${index}`, index, started_at: (index + 1) * 1000, outcome: 'done', items, ...(omitted_items ? { omitted_items } : {}) })

describe('coveredFrom', () => {
  it.each([
    ['everything loaded', [turn(0), turn(1)], false, false, -Infinity],
    ['older turns not loaded', [turn(3), turn(4)], true, false, 4000],
    ['a window around a jump', [turn(0)], false, true, Infinity],
    ['nothing held but older exists', [], true, false, Infinity],
    ['a turn with omitted steps: from its first item that is not the person\'s', [turn(0), turn(1, [item('u', 1500), step(2500)], 3), turn(2)], false, false, 2500],
    ['a turn with omitted steps and only the person\'s items', [turn(0, [item('u', 1500)], 3), turn(1)], false, false, Infinity],
  ] as const)('%s', (_name, turns, more, detached, want) => {
    expect(coveredFrom(turns, more, detached)).toBe(want)
  })
})
