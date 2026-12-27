// spa/src/lib/team/relay-quota.test.ts — the last first-page read of each host (journal v5 §3.9): one place both the unattended
// panel and the team settings take the rows from, so a re-read made for either shows in both.
import { describe, it, expect, beforeEach } from 'vitest'
import { useRelayQuotaStore, quotaHostIds } from './relay-quota'
import type { SessionQuota } from './types'

const H = 'h1'
const row = (over: Partial<SessionQuota> = {}): SessionQuota => ({
  session_id: 's1', root_session_id: 'r1', address: 'mlab/a-xx', is_lead: true, self_left: 3, member_pool_left: 2, rev: 5, ...over,
})
const st = () => useRelayQuotaStore.getState()

beforeEach(() => st().reset())

describe('quotaHostIds', () => {
  it('names every host that holds a read (so a removed host\'s read goes with it)', () => {
    st().setRead('d', { ok: true, quotas: [] }, 0)
    st().setRead('e', { ok: false, code: 'x' }, 0)
    expect([...quotaHostIds(st())].sort()).toEqual(['d', 'e'])
  })
})

describe('the last read of a host', () => {
  it('keeps the host\'s last answer whole: rows, an unreadable array, or the failure code', () => {
    st().setRead(H, { ok: true, quotas: [row()] }, 0)
    expect(st().reads[H]).toEqual({ ok: true, quotas: [row()] })
    st().setRead(H, { ok: true, quotasFailed: true }, 0)
    expect(st().reads[H]).toEqual({ ok: true, quotasFailed: true }) // replaced, not merged
    st().setRead(H, { ok: false, code: 'timeout' }, 0)
    expect(st().reads[H]).toEqual({ ok: false, code: 'timeout' })
    expect(st().reads.h2).toBeUndefined()
  })

  it('an answer read before the host was forgotten (re-pointed or removed) is dropped', () => {
    const epoch = st().epochs[H] ?? 0
    st().forgetHost(H)
    st().setRead(H, { ok: true, quotas: [row()] }, epoch)
    expect(st().reads[H]).toBeUndefined()
    st().setRead(H, { ok: true, quotas: [row({ session_id: 'new' })] }, st().epochs[H])
    expect(st().reads[H]).toEqual({ ok: true, quotas: [row({ session_id: 'new' })] })
  })

  it('fence (the connection went away or came back): a new generation — the read is dropped and the old connection\'s answer lands nowhere', () => {
    st().setRead(H, { ok: true, quotas: [row()] }, 0)
    const epoch = st().epochs[H] ?? 0
    st().fence(H)
    expect(st().reads[H]).toBeUndefined()
    expect(st().epochs[H]).toBe(epoch + 1)
    st().setRead(H, { ok: true, quotas: [] }, epoch) // the old connection's read ends late
    expect(st().reads[H]).toBeUndefined()
  })

  it('forgetHost drops that host\'s read only; reset drops every read', () => {
    st().setRead(H, { ok: true, quotas: [] }, 0)
    st().setRead('h2', { ok: false, code: 'x' }, 0)
    st().forgetHost(H)
    expect(st().reads).toEqual({ h2: { ok: false, code: 'x' } })
    st().reset()
    expect(st().reads).toEqual({})
  })
})
