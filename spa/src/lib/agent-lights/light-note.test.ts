import { describe, it, expect, beforeEach } from 'vitest'
import { lightNoteOf, lightNoteTitle } from './light-note'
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

describe('lightNoteTitle', () => {
  it('interrupted', () => {
    expect(lightNoteTitle({ kind: 'interrupted' }, t())).toBe('已中斷')
  })

  it('a known code, with and without a message', () => {
    expect(lightNoteTitle(failed('rate_limit', 'try later'), t())).toBe('額度用完：try later')
    expect(lightNoteTitle(failed('rate_limit', ''), t())).toBe('額度用完')
  })

  it('English uses a half-width colon', () => {
    useI18nStore.getState().setLocale('en')
    expect(lightNoteTitle(failed('server_error', 'x'), t())).toBe('Server error: x')
  })

  it('a message is not reinterpreted by the substitution', () => {
    expect(lightNoteTitle(failed('rate_limit', 'a $& {{reason}}'), t())).toBe('額度用完：a $& {{reason}}')
  })

  it.each(['nope', 'constructor', '__proto__', ''])('an unknown code %j shows the message alone', (code) => {
    expect(lightNoteTitle(failed(code, 'boom'), t())).toBe('boom')
    expect(lightNoteTitle(failed(code, ''), t())).toBeUndefined()
  })

  it('no note, no title', () => {
    expect(lightNoteTitle(undefined, t())).toBeUndefined()
  })
})
