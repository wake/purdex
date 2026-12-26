import { describe, it, expect } from 'vitest'
import { byProvider, parseReadings, parseSessions, tightest, windowKey, type QuotaReading, type QuotaWindow } from './quota'

const NOW = 1_800_000_000_000
const w = (over: Partial<QuotaWindow> = {}): QuotaWindow => ({ kind: '5h', minutes: 300, percent_used: 10, resets_at: NOW + 3_600_000, at: NOW, ...over })
const r = (provider: string, windows: QuotaWindow[]): QuotaReading => ({ provider, account_id: 'a', state: 'ok', windows, balances: [] })

describe('parseReadings', () => {
  it('drops a reading without provider / account_id and a window without a finite percent_used; ignores unknown fields', () => {
    const out = parseReadings({ readings: [
      null, 'x', { account_id: 'a' }, { provider: 'claude' },
      { provider: 'claude', account_id: 'a', plan: 'max', extra: 1, windows: [{ kind: '5h', percent_used: 'x' }, null, { kind: '7d', percent_used: 40, resets_at: 5, at: 6 }], balances: [{ kind: 'credits', remaining: 3 }, {}] },
    ] })
    expect(out).toHaveLength(1)
    expect(out[0].windows).toEqual([{ kind: '7d', label: undefined, minutes: undefined, percent_used: 40, resets_at: 5, at: 6 }])
    expect(out[0].balances.map((b) => b.kind)).toEqual(['credits'])
    expect(out[0].plan).toBe('max')
  })
  it.each([[null], [{}], [{ readings: 3 }], ['x']])('a body of %j is no readings', (j) => expect(parseReadings(j)).toEqual([]))
  it('reads selected only when it is true', () => {
    const out = parseReadings({ readings: [{ provider: 'claude', account_id: 'a', selected: true }, { provider: 'claude', account_id: 'b', selected: 'yes' }] })
    expect(out.map((x) => x.selected)).toEqual([true, undefined])
  })
})

describe('parseSessions', () => {
  it('keeps string pairs only; an older daemon without it is none', () => {
    expect(parseSessions({ sessions: { s1: 'a', s2: 3, '': 'b' } })).toEqual({ s1: 'a' })
    expect(parseSessions({ readings: [] })).toEqual({})
    expect(parseSessions(null)).toEqual({})
  })
})

describe('windowKey', () => {
  it('is (kind, label, minutes): same kind with another label or length is another window', () => {
    expect(windowKey(w())).toBe(windowKey(w({ percent_used: 99 })))
    expect(windowKey(w())).not.toBe(windowKey(w({ label: 'Fable' })))
    expect(windowKey(w())).not.toBe(windowKey(w({ minutes: 301 })))
  })
})

describe('tightest', () => {
  it('takes the highest used share; a tie goes to the later reset; none is null', () => {
    expect(tightest(r('claude', [w({ percent_used: 20 }), w({ kind: '7d', percent_used: 60 })]), NOW)!.window.kind).toBe('7d')
    expect(tightest(r('claude', [w({ percent_used: 50, resets_at: NOW + 1000 }), w({ kind: '7d', percent_used: 50, resets_at: NOW + 9000 })]), NOW)!.window.kind).toBe('7d')
    expect(tightest(r('claude', []), NOW)).toBeNull()
  })
  it('a window whose reset has passed counts 0% used, so the next tightest takes over; all expired still gives a window', () => {
    const rd = r('claude', [w({ percent_used: 95, resets_at: NOW + 1000 }), w({ kind: '7d', percent_used: 40 })])
    expect(tightest(rd, NOW)!.window.kind).toBe('5h')
    expect(tightest(rd, NOW + 2000)!.window.kind).toBe('7d')
    const all = tightest(r('claude', [w({ percent_used: 95, resets_at: NOW - 1 })]), NOW)!
    expect(all.view.pct).toBe(0)
  })
})

describe('byProvider', () => {
  it('orders claude, codex, gemini, grok, then the rest alphabetically; a provider without windows is not one', () => {
    const out = byProvider([r('zed', [w()]), r('grok', [w()]), r('opencode', [w()]), r('codex', [w()]), r('gemini', []), r('claude', [w()]), r('aa', [w()])])
    expect(out.map((x) => x.provider)).toEqual(['claude', 'codex', 'grok', 'aa', 'opencode', 'zed'])
  })

  const acct = (provider: string, id: string, over: Partial<QuotaReading> = {}): QuotaReading => ({ ...r(provider, [w()]), account_id: id, ...over })
  it('claude: the account of this session, else the selected one, else the first; the others: the selected one, else the first', () => {
    const rs = [acct('claude', 'c1'), acct('claude', 'c2', { selected: true }), acct('claude', 'c3'), acct('codex', 'x1'), acct('codex', 'x2', { selected: true })]
    expect(byProvider(rs, 'c3').map((x) => x.account_id)).toEqual(['c3', 'x2'])
    expect(byProvider(rs).map((x) => x.account_id)).toEqual(['c2', 'x2'])
    expect(byProvider(rs, 'gone').map((x) => x.account_id)).toEqual(['c2', 'x2']) // a session account with no reading here
    expect(byProvider([acct('claude', 'c1'), acct('claude', 'c2')]).map((x) => x.account_id)).toEqual(['c1'])
  })

  it('the account is picked first: one without windows is not swapped for another account that has some', () => {
    const rs = [acct('claude', 'c1'), acct('claude', 'c2', { windows: [] }), acct('codex', 'x1', { windows: [], selected: true }), acct('codex', 'x2'), acct('grok', 'g1')]
    expect(byProvider(rs, 'c2').map((x) => x.account_id)).toEqual(['g1']) // claude and codex go to the list only
    expect(byProvider([acct('claude', 'c1', { windows: [] }), acct('claude', 'c2', { windows: [], selected: true })]).map((x) => x.account_id)).toEqual(['c2'])
  })

  it('when no provider has a window: all of them, still one each', () => {
    expect(byProvider([r('codex', []), r('codex', []), r('claude', [])]).map((x) => x.provider)).toEqual(['claude', 'codex'])
  })
})
