// spa/src/components/deck/PendingTail.lingering.test.tsx — a message the daemon says is still in Claude Code's queue never offers 「再送一次」, however long it waits.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { PendingTail } from './PendingTail'
import { clearAllSendQueues, sendQueueFor, UNDO_MS } from '../../lib/conversations/send-queue'
import { draftKey } from '../../lib/conversations/draft-memory'
import type { SendOutcome, SendPort } from '../../lib/conversations/send'

const resolvers: Array<(o: SendOutcome) => void> = []
const port: SendPort = {
  submit: () => new Promise<SendOutcome>((resolve) => { resolvers.push(resolve) }),
  interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); resolvers.length = 0 })
afterEach(() => { cleanup(); vi.useRealTimers(); clearAllSendQueues() })

async function after10Minutes(stage?: string) {
  const q = sendQueueFor(draftKey('p', 'h', 's'), () => port)
  const id = q.enqueue('hi')
  await vi.advanceTimersByTimeAsync(UNDO_MS)
  resolvers[0]({ kind: 'handed', mode: 'fill' })
  await vi.advanceTimersByTimeAsync(0)
  if (stage) q.setStages({ [id]: { client_msg_id: id, stage, at: 1_003_000 } })
  await vi.advanceTimersByTimeAsync(10 * 60_000)
  render(<PendingTail paneKey="p" hostId="h" sessionId="s" entries={q.entries()} queued={[]} />)
  return q
}
const resend = () => screen.queryByRole('button', { name: /Send again/ })

describe('10 minutes later', () => {
  it('queued for 10 minutes: still sent, no 「再送一次」', async () => {
    const q = await after10Minutes('queued')
    expect(q.entries()[0].state).toBe('sent')
    expect(screen.getByTestId('queued-message')).toBeTruthy()
    expect(resend()).toBeNull()
  })
  it('with no stage at all the button is there (what the assertion above would see)', async () => {
    await after10Minutes()
    expect(resend()).not.toBeNull()
  })
})
