// What the page writes is what the main process accepts: both sides read one fixture (electron/unresolved-sends.fixture.json, #4554).
// @ts-expect-error node:fs is untyped here (index.css.test.ts)
import { readFileSync } from 'node:fs'
// @ts-expect-error node:path is untyped here (index.css.test.ts)
import { resolve } from 'node:path'
import { describe, it, expect } from 'vitest'
import { addLeft, type Departed } from './send-queue-departed'
import { heldOf } from './send-queue-main-memory'
import type { QueueEntry } from './send-queue'

// @ts-expect-error __dirname is untyped here
const fixture = JSON.parse(readFileSync(resolve(__dirname, '../../../../electron/unresolved-sends.fixture.json'), 'utf8')) as HeldSends

describe('the format of what is written', () => {
  it('is the fixture: the fields of the spec and nothing of the composer', () => {
    // a queue entry carries more than is stored; one in the send buffer is not sent at all
    const local = { held: { draft: 'synthetic draft', chips: [] }, outcome: { kind: 'unknown' }, resent: true, reset: {}, busyRetries: 1, stagesHost: true, rush: {} }
    const entries = fixture.entries.map((e) => ({ ...e, ...local }) as unknown as QueueEntry)
    const buffered: QueueEntry = { ...entries[0], id: 'buffered', state: 'undo' }
    const sent: Departed = { entries: [], owned: new Set(), spent: [] }
    addLeft(sent, [...entries, buffered], fixture.owned, fixture.spent)
    expect(JSON.parse(JSON.stringify(heldOf(sent)))).toStrictEqual(fixture)
  })
})
