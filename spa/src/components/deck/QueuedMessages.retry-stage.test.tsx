// #4532: a busy retry takes a new id; the first attempt's stage must not speak for the entry.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { QueuedMessages } from './QueuedMessages'
import { SendQueue, UNDO_MS, clearAllSendQueues } from '../../lib/conversations/send-queue'
import type { SendOutcome, SendPort } from '../../lib/conversations/send'
import { useI18nStore } from '../../stores/useI18nStore'

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
afterEach(() => { cleanup(); vi.useRealTimers(); clearAllSendQueues() })

async function retriedThen(outcome: SendOutcome, full: 'none' | 'first' = 'none') {
  const calls: { id: string; resolve: (o: SendOutcome) => void }[] = []
  const port: SendPort = {
    submit: (_text, id) => new Promise((resolve) => { calls.push({ id, resolve }) }),
    interrupt: () => Promise.resolve({ kind: 'accepted' }),
  }
  const q = new SendQueue(port)
  q.setStagesMode(true)
  const first = q.enqueue('hi')
  await vi.advanceTimersByTimeAsync(UNDO_MS)
  calls[0].resolve({ kind: 'refused', reason: 'busy', status: 429 })
  await vi.advanceTimersByTimeAsync(0)
  q.setStages({ [first]: { client_msg_id: first, stage: 'failed', reason: 'busy', at: 1_003_000 } })
  await vi.advanceTimersByTimeAsync(1000)
  calls[1].resolve(outcome)
  await vi.advanceTimersByTimeAsync(0)
  // the reconnect's full list has neither id, or only the first one
  q.setStages(full === 'none' ? {} : { [first]: { client_msg_id: first, stage: 'failed', reason: 'busy', at: 1_003_000 } })
  render(<QueuedMessages entries={q.entries()} onUndo={() => {}} onResend={() => {}} onDismiss={() => {}} />)
  return screen.getByTestId('queued-message').textContent
}

const t = (k: string) => useI18nStore.getState().t(k)

describe('the reason after a busy retry', () => {
  // guard: green before the fix (an answered refusal speaks for itself)
  it('a retry refused for another reason says that reason', async () => {
    const text = await retriedThen({ kind: 'refused', reason: 'input_not_empty', status: 409 })
    expect(text).toContain(t('deck.send.refused.input_not_empty'))
    expect(text).not.toContain(t('deck.send.refused.busy'))
    expect(screen.getByRole('button', { name: t('deck.send.retry') })).toBeTruthy()
  })
  it.each([
    ['rejected', { kind: 'rejected', status: 404, code: 'no_session', typed: true }, 'deck.send.refused_other', 'none'],
    ['no_instance', { kind: 'no_instance' }, 'deck.send.no_instance', 'none'],
    ['no_instance, the first id still listed', { kind: 'no_instance' }, 'deck.send.no_instance', 'first'],
    ['unknown', { kind: 'unknown' }, 'deck.send.unknown', 'first'],
  ] as const)('a retry answered %s does not say busy', async (_name, outcome, key, full) => {
    const text = await retriedThen(outcome, full)
    expect(text).toContain(t(key))
    expect(text).not.toContain(t('deck.send.refused.busy'))
  })
})
