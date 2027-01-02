// spa/src/components/deck/PendingTail.late-row.test.tsx — #4628: a same-text row typed in the terminal long after the App's Enter is drawn as its own line,
// and 「強制送出」 still goes out for it.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { PendingTail } from './PendingTail'
import { clearAllSendQueues, sendQueueFor, UNDO_MS } from '../../lib/conversations/send-queue'
import { draftKey } from '../../lib/conversations/draft-memory'
import { clearAllTakeBack } from '../../lib/conversations/take-back'
import type { SendNowOutcome, SendOutcome, SendPort } from '../../lib/conversations/send'
import type { HeaderQueued } from '../../lib/conversations/types'

const KEY = draftKey('p', 'h', 's')
const port: SendPort = {
  submit: () => Promise.resolve<SendOutcome>({ kind: 'handed', mode: 'fill' }),
  interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
}
const ENTER = 1_001_500

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
afterEach(() => { cleanup(); vi.useRealTimers(); clearAllSendQueues(); clearAllTakeBack() })

async function sentAndEntered(rowAt: number) {
  const q = sendQueueFor(KEY, () => port)
  q.setStagesMode(true)
  q.setEvidence({ items: [], stages: {}, shownRows: [], rawRows: [], queueCut: false, coveredFrom: Infinity, live: true, linked: true })
  let id = ''
  act(() => { id = q.enqueue('one') })
  await act(() => vi.advanceTimersByTimeAsync(UNDO_MS))
  act(() => q.setStages({ [id]: { client_msg_id: id, stage: 'entered', at: ENTER, entered_at: ENTER } }))
  const rows: HeaderQueued[] = [{ text: 'one', at: rowAt, source: 'user' }]
  act(() => q.setHeaderQueue(rows))
  render(<PendingTail paneKey="p" hostId="h" sessionId="s" entries={q.entries()} queued={rows} layout="deck" />)
  return q
}

describe('a queue row and a message of the App with its text', () => {
  it('is one bubble when the row follows the Enter at the usual speed', async () => {
    await sentAndEntered(ENTER + 300)
    expect(screen.getAllByTestId('queued-message')).toHaveLength(1)
    expect(screen.queryAllByTestId('header-queued')).toHaveLength(0)
  })

  it('is drawn apart when the row is too late', async () => {
    await sentAndEntered(ENTER + 60_000)
    expect(screen.getAllByTestId('queued-message')).toHaveLength(1)
    expect(screen.getAllByTestId('header-queued')).toHaveLength(1)
  })

  it('a late row is sent now, once, after the App\'s message is no longer waited for', async () => {
    const q = await sentAndEntered(ENTER + 60_000)
    const run = vi.fn(() => Promise.resolve<SendNowOutcome>({ kind: 'sent_now' }))
    act(() => q.sendNow(run))
    await act(() => vi.advanceTimersByTimeAsync(120_000))
    expect(run).toHaveBeenCalledTimes(1)
  })
})
