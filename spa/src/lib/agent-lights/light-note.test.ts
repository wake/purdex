import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { lightNoteOf, lightTitle } from './light-note'
import { useI18nStore } from '../../stores/useI18nStore'
import type { NormalizedEvent } from '../../stores/useAgentStore'

const ev = (extra: Partial<NormalizedEvent>): NormalizedEvent =>
  ({ agent_type: 'cc', status: 'idle', raw_event_name: 'PdxStop', broadcast_ts: 1, ...extra })
const t = () => useI18nStore.getState().t
const failed = (reason: string, message: string) => ({ kind: 'failed' as const, reason, message })

beforeEach(() => useI18nStore.getState().setLocale('zh-TW'))

describe('lightNoteOf', () => {
  it('interrupted only on idle', () => {
    expect(lightNoteOf('running', ev({ outcome: 'interrupted' }))).toBeUndefined()
    expect(lightNoteOf('idle', ev({ outcome: 'interrupted' }))).toEqual({ kind: 'interrupted' })
  })

  it('failed only on error, with reason and message', () => {
    const e = ev({ outcome: 'failed', failure: { kind: 'rate_limit', message: 'try later' } })
    expect(lightNoteOf('error', e)).toEqual(failed('rate_limit', 'try later'))
    expect(lightNoteOf('idle', e)).toBeUndefined()
  })

  it('nothing without the fields, without an event, or for an unknown outcome', () => {
    expect(lightNoteOf('idle', ev({}))).toBeUndefined()
    expect(lightNoteOf('error', ev({}))).toBeUndefined()
    expect(lightNoteOf('idle', undefined)).toBeUndefined()
    expect(lightNoteOf('idle', ev({ outcome: 'whatever' }))).toBeUndefined()
  })
})

describe('lightTitle', () => {
  const stale = { kind: 'stale' as const, staleMs: 42 * 60_000, receivedAt: Date.now() }
  const interrupted = { kind: 'interrupted' as const }

  it.each([
    ['zh-TW', ['執行中', '連線逾時：42 分鐘沒有更新', '等使用者回答', '執行完成', '使用者終止', '錯誤停止']],
    ['en', ['Running', 'Connection timed out: no update for 42 min', 'Waiting for the user', 'Finished', 'Stopped by the user', 'Stopped on error']],
  ] as const)('%s: one name per state', (locale, names) => {
    useI18nStore.getState().setLocale(locale)
    expect([
      lightTitle('running', undefined, false, t()),
      lightTitle('running', stale, false, t()),
      lightTitle('waiting', undefined, false, t()),
      lightTitle('idle', undefined, true, t()),
      lightTitle('idle', interrupted, false, t()),
      lightTitle('error', undefined, false, t()),
    ]).toEqual(names)
  })

  it('the stale name alone, for the workspace pill', () => {
    expect(t()('agent.light.timed_out')).toBe('連線逾時')
  })

  it('a stopped turn wins over an unread one; a read idle light and no status say nothing', () => {
    expect(lightTitle('idle', interrupted, true, t())).toBe('使用者終止')
    expect(lightTitle('idle', undefined, false, t())).toBeUndefined()
    expect(lightTitle(undefined, undefined, true, t())).toBeUndefined()
  })

  it('a note that does not match the status is ignored', () => {
    expect(lightTitle('running', interrupted, false, t())).toBe('執行中')
    expect(lightTitle('waiting', stale, false, t())).toBe('等使用者回答')
    expect(lightTitle('idle', failed('rate_limit', ''), false, t())).toBeUndefined()
    expect(lightTitle('error', stale, false, t())).toBe('錯誤停止')
  })

  it('a known code, with and without a message', () => {
    expect(lightTitle('error', failed('rate_limit', 'try later'), false, t())).toBe('錯誤停止：額度用完：try later')
    expect(lightTitle('error', failed('rate_limit', ''), false, t())).toBe('錯誤停止：額度用完')
  })

  it('English uses a half-width colon', () => {
    useI18nStore.getState().setLocale('en')
    expect(lightTitle('error', failed('server_error', 'x'), false, t())).toBe('Stopped on error: Server error: x')
  })

  it('a message is not reinterpreted by the substitution', () => {
    expect(lightTitle('error', failed('rate_limit', 'a $& {{reason}}'), false, t())).toBe('錯誤停止：額度用完：a $& {{reason}}')
  })

  it.each(['nope', 'constructor', '__proto__', ''])('an unknown code %j shows the message alone', (code) => {
    expect(lightTitle('error', failed(code, 'boom'), false, t())).toBe('錯誤停止：boom')
    expect(lightTitle('error', failed(code, ''), false, t())).toBe('錯誤停止')
  })
})

describe('stale (stale_ms)', () => {
  afterEach(() => vi.useRealTimers())

  it('only on running, with the local receive time', () => {
    const e = ev({ status: 'running', stale_ms: 42 * 60_000, received_at: 1000 })
    expect(lightNoteOf('running', e)).toEqual({ kind: 'stale', staleMs: 42 * 60_000, receivedAt: 1000 })
    expect(lightNoteOf('waiting', e)).toBeUndefined()
    expect(lightNoteOf('running', ev({ status: 'running' }))).toBeUndefined()
  })

  it('the title adds the time since receipt, rounded down, at the moment it is asked for', () => {
    vi.useFakeTimers({ now: 1000 })
    const note = { kind: 'stale' as const, staleMs: 42 * 60_000, receivedAt: 1000 }
    expect(lightTitle('running', note, false, t())).toBe('連線逾時：42 分鐘沒有更新')
    vi.setSystemTime(1000 + 3 * 60_000 + 59_000)
    expect(lightTitle('running', note, false, t())).toBe('連線逾時：45 分鐘沒有更新')
    vi.setSystemTime(1000 - 60 * 60_000) // the wall clock was set back
    expect(lightTitle('running', note, false, t())).toBe('連線逾時：42 分鐘沒有更新')
  })
})
