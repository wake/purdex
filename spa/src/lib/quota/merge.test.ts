import { describe, it, expect } from 'vitest'
import { mergeReadings, sortAccounts } from './merge'
import type { QuotaReading, QuotaWindow } from './quota'

const NOW = 1_800_000_000_000
const H = 3_600_000
const w = (kind: string, used: number, at: number, extra: Partial<QuotaWindow> = {}): QuotaWindow => ({ kind, percent_used: used, at, resets_at: NOW + 2 * H, minutes: kind === '5h' ? 300 : 10080, ...extra })
const r = (over: Partial<QuotaReading> = {}): QuotaReading => ({ provider: 'claude', account_id: 'a', state: 'ok', windows: [], balances: [], at: NOW, ...over })

describe('mergeReadings', () => {
  it('one row per provider+account, however many hosts', () => {
    const m = mergeReadings([{ hostId: 'h1', reading: r() }, { hostId: 'h2', reading: r() }, { hostId: 'h1', reading: r({ account_id: 'b' }) }, { hostId: 'h1', reading: r({ provider: 'codex' }) }])
    expect(m).toHaveLength(3)
    expect(m.find((x) => x.reading.account_id === 'a')!.hosts).toEqual(['h1', 'h2'])
  })

  it('each window takes the host whose own `at` is newest', () => {
    const [m] = mergeReadings([
      { hostId: 'h1', reading: r({ windows: [w('5h', 10, NOW - 5), w('7d', 50, NOW)] }) },
      { hostId: 'h2', reading: r({ windows: [w('5h', 20, NOW - 1), w('7d', 40, NOW - 9)] }) },
    ])
    const by = (kind: string) => m.windows.find((x) => x.item.kind === kind)!
    expect([by('5h').hostId, by('5h').item.percent_used]).toEqual(['h2', 20])
    expect([by('7d').hostId, by('7d').item.percent_used]).toEqual(['h1', 50])
  })

  it('a window without its own `at` counts as read when its reading was; equal times keep the first host', () => {
    const bare = (used: number): QuotaWindow => ({ ...w('5h', used, 0), at: undefined })
    const at = (a: number, b: number) => mergeReadings([{ hostId: 'h1', reading: r({ at: a, windows: [bare(90)] }) }, { hostId: 'h2', reading: r({ at: b, windows: [bare(10)] }) }])[0].windows[0].hostId
    expect(at(NOW - 5, NOW)).toBe('h2')
    expect(at(NOW, NOW)).toBe('h1')
  })

  it('windows of the same kind but another label or length do not overwrite each other', () => {
    const [m] = mergeReadings([
      { hostId: 'h1', reading: r({ windows: [w('model', 10, NOW, { label: 'Fable' }), w('model', 20, NOW, { label: 'Opus' }), w('5h', 1, NOW, { minutes: 300 }), w('5h', 2, NOW - 1, { minutes: 60 })] }) },
      { hostId: 'h2', reading: r({ windows: [w('model', 30, NOW - 3, { label: 'Fable' })] }) },
    ])
    expect(m.windows).toHaveLength(4)
    expect(m.windows.find((x) => x.item.label === 'Fable')!.item.percent_used).toBe(10)
  })

  it('balances and plan come whole from the reading with the newest `at`, with its host', () => {
    const [m] = mergeReadings([
      { hostId: 'h1', reading: r({ at: NOW - 10, plan: 'Pro', balances: [{ kind: 'credits', remaining: 5 }] }) },
      { hostId: 'h2', reading: r({ at: NOW, plan: 'Max', balances: [{ kind: 'extra_usage', remaining: 1 }] }) },
    ])
    expect(m.reading.plan).toBe('Max')
    expect(m.balances).toEqual([{ item: { kind: 'extra_usage', remaining: 1 }, hostId: 'h2' }])
  })

  it('state is not merged: every host keeps its own', () => {
    const [m] = mergeReadings([{ hostId: 'h1', reading: r() }, { hostId: 'h2', reading: r({ state: 'login_expired' }) }])
    expect(m.states.map((s) => [s.hostId, s.state])).toEqual([['h1', 'ok'], ['h2', 'login_expired']])
  })
})

describe('sortAccounts', () => {
  it('tightest first; no window last; a rolled-over window counts as 0% used', () => {
    const list = mergeReadings([
      { hostId: 'h', reading: r({ account_id: 'low', windows: [w('5h', 10, NOW)] }) },
      { hostId: 'h', reading: r({ account_id: 'none' }) },
      { hostId: 'h', reading: r({ account_id: 'high', windows: [w('5h', 95, NOW)] }) },
      { hostId: 'h', reading: r({ account_id: 'rolled', windows: [w('5h', 99, NOW, { resets_at: NOW - 1 })] }) },
    ])
    expect(sortAccounts(list, NOW).map((x) => x.reading.account_id)).toEqual(['high', 'low', 'rolled', 'none'])
  })
})
