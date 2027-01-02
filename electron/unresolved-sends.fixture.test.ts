// electron/unresolved-sends.fixture.test.ts — the main process accepts what the page writes: the SPA's test
// (send-queue-main-memory.format.test.ts) holds its snapshot to the same fixture.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { UnresolvedSends, type HeldSends } from './unresolved-sends'

const fixture = JSON.parse(readFileSync(join(__dirname, 'unresolved-sends.fixture.json'), 'utf8')) as HeldSends

describe('the format of what is written', () => {
  it('the fixture is accepted and read back field for field', () => {
    const store = new UnresolvedSends(() => 1_100_000)
    const page = { isDestroyed: () => false }
    expect(store.put(page, 'p1', '|h|s', fixture, [])).toBe(true)
    expect(store.take({ isDestroyed: () => false }, 'p2', '|h|s')![0].held).toStrictEqual(fixture)
  })
})
