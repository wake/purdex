// spa/src/lib/team/relay-quota-wire.test.ts — the relay-quota wire shapes at the trust boundary (plan RQ-A Task 1; daemon
// `internal/team/wire_quota.go` after D1 / D2): rows are accepted whole or rejected whole, values are integers 0-99, every
// carrier of a pair has a `rev`.
import { describe, it, expect } from 'vitest'
import { parseSessionQuotas } from './relay-quota-wire'

const row = (over: Record<string, unknown> = {}) => ({
  session_id: 's1', root_session_id: 'r1', title: 'Lead A', address: 'mlab/lead-a-xx', is_lead: true,
  self_left: 3, member_pool_left: 2, rev: 7, ...over,
})

describe('parseSessionQuotas', () => {
  it('accepts a good array, and the title is optional', () => {
    const { title: _t, ...noTitle } = row({ session_id: 's2' })
    expect(parseSessionQuotas([row(), noTitle])).toEqual([row(), noTitle])
  })

  it('an empty array is a successful read with no session', () => {
    expect(parseSessionQuotas([])).toEqual([])
  })

  it('rejects whole on null, a non-array, or any malformed row (no silent partial list)', () => {
    expect(parseSessionQuotas(null)).toBeNull()
    expect(parseSessionQuotas({})).toBeNull()
    expect(parseSessionQuotas('x')).toBeNull()
    for (const bad of [
      row({ session_id: '' }), row({ session_id: 5 }), row({ root_session_id: undefined }), row({ address: 1 }),
      row({ is_lead: 'yes' }), row({ title: 3 }), row({ self_left: '3' }), row({ member_pool_left: undefined }),
      row({ rev: -1 }), row({ rev: 1.5 }), row({ rev: undefined }),
    ]) {
      expect(parseSessionQuotas([row(), bad])).toBeNull()
    }
  })

  it('rejects values outside 0-99 or not integers', () => {
    for (const v of [-1, 100, 3.5, NaN, Infinity]) {
      expect(parseSessionQuotas([row({ self_left: v })])).toBeNull()
      expect(parseSessionQuotas([row({ member_pool_left: v })])).toBeNull()
    }
    expect(parseSessionQuotas([row({ self_left: 0, member_pool_left: 99 })])).not.toBeNull()
  })
})
