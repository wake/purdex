// spa/src/components/deck/SessionInput.sendnow-notice.test.tsx — deck-send-lingering P3: the input says how a remembered send-now ended, now or on
// its return, once; and what it says when there was nothing to send.
import { StrictMode } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { SessionInput } from './SessionInput'
import { clearAllDrafts, draftKey, writeDraft } from '../../lib/conversations/draft-memory'
import { clearAllAttachments } from '../../lib/conversations/attachment-memory'
import { clearAllUploads, startUploads } from '../../lib/conversations/attachment-upload'
import { clearAllSendQueues, sendQueueFor, UNDO_MS } from '../../lib/conversations/send-queue'
import { clearAllAdapters } from '../../lib/conversations/deck-adapter'
import type { SendNowOutcome, SendOutcome, SendPort } from '../../lib/conversations/send'

vi.mock('../../lib/host-api', () => ({ pinnedHostFetch: vi.fn() }))

const H = 'h', SID = '11111111-2222-4333-8444-555555555555', PANE = 'pane-1'
const KEY = draftKey(PANE, H, SID)
const port: SendPort = {
  submit: () => Promise.resolve<SendOutcome>({ kind: 'handed', mode: 'fill' }),
  interrupt: () => Promise.resolve<SendOutcome>({ kind: 'accepted' }),
}
const queue = () => sendQueueFor(KEY, () => port)
const live = { items: [], stages: {}, shownRows: [], rawRows: [], queueCut: false, coveredFrom: Infinity, live: true, linked: true }
const input = <SessionInput paneKey={PANE} hostId={H} sessionId={SID} capabilities={{ send: 'keys', send_now: 'keys' }} />
const hint = () => screen.queryByTestId('session-input-hint')?.textContent ?? null
const say = (o: SendNowOutcome) => act(async () => { queue().sendNow(() => Promise.resolve(o)); await vi.advanceTimersByTimeAsync(0) })
const refused: SendNowOutcome = { kind: 'refused', reason: 'no_owner' }
const empty: SendNowOutcome = { kind: 'refused', reason: 'nothing_queued' }

beforeEach(() => { cleanup(); vi.useFakeTimers(); queue().setEvidence(live) })
afterEach(() => { cleanup(); clearAllDrafts(); clearAllAttachments(); clearAllUploads(); clearAllSendQueues(); clearAllAdapters(); vi.useRealTimers() })

describe('the result of a send now', () => {
  it('that comes while the input is mounted shows at once, even when it was put off', async () => {
    queue().setStagesMode(true)
    render(input)
    let id = ''
    act(() => { id = queue().enqueue('hi') })
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS) })
    const run = vi.fn(() => Promise.resolve(refused))
    await act(async () => { queue().sendNow(run) })
    expect(hint()).toBeNull()
    await act(async () => { queue().setStages({ [id]: { client_msg_id: id, stage: 'queued', at: 1 } }); await vi.advanceTimersByTimeAsync(0) })
    expect(hint() ?? '').toMatch(/not ready/)
  })

  it('that came while the input was away shows on mount, once', async () => {
    await say(refused)
    const a = render(input)
    expect(hint() ?? '').toMatch(/not ready/)
    a.unmount()
    render(input)
    expect(hint()).toBeNull()
  })

  it('is not lost when StrictMode runs the effects twice', async () => {
    await say(refused)
    render(<StrictMode>{input}</StrictMode>)
    expect(hint() ?? '').toMatch(/not ready/)
  })

  it('and a failed attachment that both came while the input was away are both there, once', async () => {
    await act(async () => { startUploads(KEY, () => Promise.reject(new Error('boom')), [new File(['x'], 'a.txt')]); await vi.advanceTimersByTimeAsync(0) })
    await say(refused)
    const a = render(input)
    const lines = () => screen.queryAllByTestId('session-input-hint').map((e) => e.textContent)
    expect(lines()).toEqual([expect.stringContaining('a.txt'), expect.stringMatching(/not ready/)])
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'x' } })
    expect(lines()).toEqual([])
    a.unmount()
    render(input)
    expect(lines()).toEqual([])
  })

  it('of a press takes the older hint away: pressing is something the person did', async () => {
    render(input)
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'rm -rf /' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(hint()).toBeTruthy() // asks for a second Enter
    await act(async () => { fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true }); await vi.advanceTimersByTimeAsync(0) })
    expect(screen.queryAllByTestId('session-input-hint').map((e) => e.textContent)).toEqual(['This terminal was not found; nothing was sent'])
  })

  it('says the link is down when nothing could be asked', async () => {
    queue().setEvidence({ ...live, live: false, linked: false })
    render(input)
    await say(empty)
    expect(hint()).toBe('The link is down; nothing was sent')
  })
})

describe('nothing to send', () => {
  it('an empty queue answered after an upload failed leaves the failure on screen', async () => {
    render(input)
    await act(async () => { startUploads(KEY, () => Promise.reject(new Error('boom')), [new File(['x'], 'a.txt')]); await vi.advanceTimersByTimeAsync(0) })
    const failed = hint()
    expect(failed).toContain('a.txt')
    await say(empty)
    expect(hint()).toBe(failed)
  })

  const DRAFT = 'The text in the box has not been sent yet'

  it('with text in the box: says it has not been sent', async () => {
    writeDraft(KEY, 'half')
    render(input)
    await say(empty)
    expect(hint()).toBe(DRAFT)
  })

  it.each([['', 1], ['half', 2]])('the upload it was about fails (box %j): %i line(s) left', async (text, left) => {
    writeDraft(KEY, text)
    let fail!: (e: Error) => void
    startUploads(KEY, () => new Promise((_, reject) => { fail = reject }), [new File(['x'], 'a.txt')])
    render(input)
    await say(empty)
    expect(hint()).toBe(DRAFT)
    await act(async () => { fail(new Error('boom')); await vi.advanceTimersByTimeAsync(0) })
    const lines = screen.getAllByTestId('session-input-hint').map((e) => e.textContent)
    expect(lines).toHaveLength(left)
    expect(lines[0]).toContain('a.txt')
  })

  it('with an upload on its way: the same', async () => {
    startUploads(KEY, () => new Promise(() => {}), [new File(['x'], 'a.txt')])
    render(input)
    await say(empty)
    expect(hint()).toBe(DRAFT)
  })

  it('with an empty box: says nothing, and takes the last notice away', async () => {
    render(input)
    await say(refused)
    expect(hint()).not.toBeNull()
    await say(empty)
    expect(hint()).toBeNull()
  })

  it('a draft typed and wiped again is an empty box', async () => {
    render(input)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'x' } })
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } })
    await say(empty)
    expect(hint()).toBeNull()
  })
})
