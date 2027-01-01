// What the Stop button says (#4619): its own words, never those of a message being sent.
import { describe, it, expect } from 'vitest'
import en from '../../locales/en.json'
import zhTW from '../../locales/zh-TW.json'
import { interruptMessage, type SendOutcome } from './send'

const sent = { key: 'deck.send.interrupt_sent', tone: 'ok' }
const unsure = { key: 'deck.send.interrupt_unsure', tone: 'warn' }
const failed = { key: 'deck.send.refused.interrupt_failed', tone: 'warn' }
const rejected = (code: string) => ({ key: 'deck.send.interrupt_rejected', params: { code }, tone: 'error' })

const CASES: [string, SendOutcome, object][] = [
  // the terminal's route (the session mod's)
  ['accepted', { kind: 'accepted' }, sent],
  ['dropped not_running', { kind: 'dropped', reason: 'not_running' }, { key: 'deck.send.refused.not_running', tone: 'warn' }],
  ['dropped interrupt_failed', { kind: 'dropped', reason: 'interrupt_failed' }, failed],
  ['dropped session_changed', { kind: 'dropped', reason: 'session_changed' }, failed],
  ['dropped unknown reason', { kind: 'dropped', reason: 'weird_code' }, failed],
  ['no_mod', { kind: 'no_mod' }, { key: 'deck.send.no_mod', tone: 'error' }],
  ['timeout', { kind: 'timeout' }, unsure],
  ['busy', { kind: 'busy' }, unsure],
  ['unknown', { kind: 'unknown' }, unsure],
  ['not_owner', { kind: 'not_owner' }, unsure],
  ['network', { kind: 'network' }, unsure],
  ['rejected', { kind: 'rejected', status: 429, code: 'too_many_pending' }, rejected('too_many_pending')],
  ['rejected with no code', { kind: 'rejected', status: 404, code: '' }, rejected('404')],
  // a worker's own codes
  ['worker interrupt_unconfirmed', { kind: 'rejected', status: 409, code: 'interrupt_unconfirmed' }, { key: 'execution.error.interrupt_unconfirmed', tone: 'error' }],
  ['worker engine_timeout', { kind: 'rejected', status: 504, code: 'engine_timeout' }, rejected('engine_timeout')],
  ['worker pane_closed', { kind: 'rejected', status: 0, code: 'pane_closed' }, { key: 'deck.send.pane_closed', tone: 'warn' }],
]

// keys that say a message was, was not, or may have been sent
const SEND_KEYS = ['accepted', 'handed', 'handed_keys', 'busy', 'timeout', 'unknown', 'not_owner', 'network', 'rejected', 'refused_other', 'refused.owner_changed'].map((k) => `deck.send.${k}`)

describe('interruptMessage', () => {
  it.each(CASES)('%s', (_name, outcome, message) => {
    expect(interruptMessage(outcome)).toEqual(message)
  })

  it('no outcome of Stop is said with the words of a send', () => {
    expect(CASES.map(([, o]) => interruptMessage(o).key).filter((k) => SEND_KEYS.includes(k))).toEqual([])
  })

  it('has its words in both locales', () => {
    const keys = ['deck.send.interrupt_sent', 'deck.send.interrupt_unsure', 'deck.send.interrupt_rejected'] as const
    expect(keys.map((k) => (en as Record<string, string>)[k])).toEqual(['Interrupt sent', 'It may not have been interrupted; check whether it is still running', 'Not interrupted ({{code}})'])
    expect(keys.map((k) => (zhTW as Record<string, string>)[k])).toEqual(['已送出中斷', '可能沒有中斷，請看是否還在執行', '沒有中斷（{{code}}）'])
  })
})
