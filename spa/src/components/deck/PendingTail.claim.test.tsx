// spa/src/components/deck/PendingTail.claim.test.tsx — one bubble when the clocks disagree: the pane's driver reports the header line and the stages.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { PendingTail } from './PendingTail'
import { clearAllSendQueues, sendQueueFor, UNDO_MS } from '../../lib/conversations/send-queue'
import { draftKey } from '../../lib/conversations/draft-memory'
import { useSendQueueDriver } from '../../hooks/useSendQueueDriver'
import { useSyncExternalStore } from 'react'
import type { SendOutcome, SendPort } from '../../lib/conversations/send'
import type { HeaderQueued, Stage } from '../../lib/conversations/types'

const resolvers: Array<(o: SendOutcome) => void> = []
const port: SendPort = {
  submit: () => new Promise<SendOutcome>((resolve) => { resolvers.push(resolve) }),
  interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
}
const ROW: HeaderQueued = { text: 'hi', at: 990_000, source: 'user' } // 10 s behind the App's clock

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); resolvers.length = 0 })
afterEach(() => { cleanup(); vi.useRealTimers(); clearAllSendQueues() })

const q = () => sendQueueFor(draftKey('p', 'h', 's'), () => port)

function Pane({ queued, stages }: { queued: HeaderQueued[]; stages: Record<string, Stage> }) {
  useSendQueueDriver('p', 'h', 's', [], queued, stages)
  const entries = useSyncExternalStore(q().subscribe, q().entries)
  return <PendingTail paneKey="p" hostId="h" sessionId="s" entries={entries} queued={queued} />
}

describe.each(['sending', 'sent'])('%s, clocks 10 s apart', (when) => {
  it('one bubble, not the entry and the row', async () => {
    const id = q().enqueue('hi')
    await vi.advanceTimersByTimeAsync(UNDO_MS)
    if (when === 'sent') { resolvers[0]({ kind: 'handed', mode: 'fill' }); await vi.advanceTimersByTimeAsync(0) }
    const stages = { [id]: { client_msg_id: id, stage: 'queued', at: 1_003_000, queue_at: ROW.at } }
    await act(async () => { render(<Pane queued={[ROW]} stages={stages} />) })
    expect(screen.getAllByTestId('queued-message')).toHaveLength(1)
    expect(screen.queryByTestId('header-queued')).toBeNull()
  })
})
