// spa/src/lib/nex/transcript-search.daemon-cases.test.ts — the daemon's search matches what this side's search bar matches: both run
// every case of the same file (spec §5.3).
import { describe, it, expect } from 'vitest'
// node:fs / node:path / __dirname are untyped under tsconfig.app.json (see src/index.css.test.ts); they work at runtime.
// @ts-expect-error node:fs is untyped here.
import { readFileSync } from 'node:fs'
// @ts-expect-error node:path is untyped here.
import { resolve } from 'node:path'
import { normalizeQuery, searchPattern } from './transcript-search'

interface Case { q: string; text: string; valid: boolean; match: boolean }
// @ts-expect-error __dirname is untyped here.
const cases = JSON.parse(readFileSync(resolve(__dirname, '../../../../internal/module/conversation/testdata/search-match-cases.json'), 'utf8')) as Case[]

describe('the search bar runs the shared cases', () => {
  it('has cases', () => { expect(cases.length).toBeGreaterThan(20) })
  it.each(cases.map((c) => [JSON.stringify(c.q), JSON.stringify(c.text), c] as const))('q %s in %s', (_q, _t, c) => {
    expect(normalizeQuery(c.q) !== null).toBe(c.valid)
    expect(searchPattern(c.q)?.test(c.text) ?? false).toBe(c.match)
  })
})
