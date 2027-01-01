// spa/src/components/deck/SessionInput.sendnow.test.tsx — the Deck input's send-now keys and Up on the first line (message-stages D8, plan L5/L6, MS2-4): Ctrl+Enter calls
// send-now and not submit; Ctrl+X then Ctrl+S inside 1.5 s does; Up on the first line takes Claude Code's queue back before the history. Gated by the live
// capability `send_now: "keys"`: without it Ctrl+Enter is today's Enter.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'
import { SessionInput } from './SessionInput'
import { clearAllUploads, startUploads } from '../../lib/conversations/attachment-upload'
import { clearAllDrafts, draftKey, readDraft } from '../../lib/conversations/draft-memory'
import { UNDO_MS, clearAllSendQueues, sendQueueFor } from '../../lib/conversations/send-queue'
import { bindAdapter, clearAllAdapters } from '../../lib/conversations/deck-adapter'
import { terminalAdapter } from '../../lib/conversations/terminal-adapter'
import { unboundSendPort } from '../../lib/conversations/send'
import { clearAllTakeBack } from '../../lib/conversations/take-back'
import { CHORD_MS } from '../../lib/conversations/send-now-keys'
import type { Capabilities } from '../../lib/conversations/types'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/host-api', () => ({ pinnedHostFetch: fetchMock }))

const H = 'h', SID = '11111111-2222-4333-8444-555555555555', PANE = 'pane-1'
const KEY = draftKey(PANE, H, SID)
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement
const calls = (verb: string) => fetchMock.mock.calls.filter((c) => String(c[1]).endsWith(`/${verb}`))
let sendNowAnswer: () => Promise<Response>

function mount(capabilities: Capabilities = { send: 'keys', send_now: 'keys' }) {
  bindAdapter(KEY, terminalAdapter(H, SID, undefined, () => ({ code: 'dev001', instance: 'g1' })))
  // a send now runs only while the pane reports that it is watching (the driver's job in the app)
  sendQueueFor(KEY, () => unboundSendPort(H, SID)).setEvidence({ items: [], stages: {}, shownRows: [], rawRows: [], queueCut: false, coveredFrom: Infinity, live: true, linked: true })
  return render(<SessionInput paneKey={PANE} hostId={H} sessionId={SID} capabilities={capabilities} onSwitchToTerminal={() => {}} />)
}
const ctrl = (key: string) => fireEvent.keyDown(box(), { key, ctrlKey: true })

beforeEach(() => {
  cleanup()
  vi.useFakeTimers()
  sendNowAnswer = () => Promise.resolve(new Response(JSON.stringify({ outcome: 'sent_now' })))
  fetchMock.mockReset().mockImplementation((_h: string, path: string) => {
    if (path.endsWith('/send-now')) return sendNowAnswer()
    if (path.endsWith('/recall')) return Promise.resolve(new Response(JSON.stringify({ text: 'queued by claude' })))
    return Promise.resolve(new Response(JSON.stringify({ outcome: 'handed', mode: 'fill' })))
  })
})
afterEach(() => { cleanup(); clearAllDrafts(); clearAllSendQueues(); clearAllAdapters(); clearAllTakeBack(); clearAllUploads(); vi.useRealTimers() })

describe('send now by key', () => {
  it('Ctrl+Enter calls send-now and not submit; the draft stays; the notice says the reply may be interrupted', async () => {
    mount()
    fireEvent.change(box(), { target: { value: 'draft stays' } })
    await act(async () => { ctrl('Enter'); await vi.advanceTimersByTimeAsync(UNDO_MS) })
    expect(calls('send-now')).toHaveLength(1)
    expect(calls('submit')).toHaveLength(0)
    expect(box().value).toBe('draft stays')
    expect(screen.getByText(/interrupt/i)).toBeTruthy()
  })

  it('Ctrl+X then Ctrl+S within 1.5 s sends now; after 1.5 s it does not; Ctrl+X alone keeps its normal cut', async () => {
    mount()
    const x = fireEvent.keyDown(box(), { key: 'x', ctrlKey: true })
    expect(x).toBe(true) // not default-prevented: the cut stays
    await act(async () => { ctrl('s'); await vi.advanceTimersByTimeAsync(0) })
    expect(calls('send-now')).toHaveLength(1)
    ctrl('x')
    await act(async () => { await vi.advanceTimersByTimeAsync(CHORD_MS + 1) })
    await act(async () => { ctrl('s'); await vi.advanceTimersByTimeAsync(0) })
    expect(calls('send-now')).toHaveLength(1)
  })

  it('a double press is one request while the first is out', async () => {
    let release!: (r: Response) => void
    sendNowAnswer = () => new Promise<Response>((resolve) => { release = resolve })
    mount()
    await act(async () => { ctrl('Enter'); ctrl('Enter'); await vi.advanceTimersByTimeAsync(0) })
    expect(calls('send-now')).toHaveLength(1)
    await act(async () => { release(new Response(JSON.stringify({ outcome: 'sent_now' }))); await vi.advanceTimersByTimeAsync(0) })
  })

  it('a held key (repeat) is one send now, even when the answer comes back before the next repeat', async () => {
    mount()
    await act(async () => { ctrl('Enter'); await vi.advanceTimersByTimeAsync(0) })
    expect(calls('send-now')).toHaveLength(1)
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true, repeat: true }); await vi.advanceTimersByTimeAsync(0) })
    expect(calls('send-now')).toHaveLength(1)
    expect(calls('submit')).toHaveLength(0) // and the repeat does not fall into the plain Enter either
  })

  it('Ctrl+X, then the box loses focus: a Ctrl+S that comes back inside 1.5 s is not a send now', async () => {
    mount()
    ctrl('x')
    fireEvent.blur(box())
    fireEvent.focus(box())
    await act(async () => { ctrl('s'); await vi.advanceTimersByTimeAsync(0) })
    expect(calls('send-now')).toHaveLength(0)
  })

  it.each([
    ['input_not_empty', 'Not sent: the terminal input box still has text'],
    ['waiting', 'Not sent: the terminal is waiting for your answer'],
  ])('a refusal (%s) shows its text', async (reason, text) => {
    sendNowAnswer = () => Promise.resolve(new Response(JSON.stringify({ outcome: 'refused', reason }), { status: 409 }))
    mount()
    await act(async () => { ctrl('Enter'); await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText(new RegExp(text))).toBeTruthy()
  })

  it('with nothing queued and an empty box says nothing', async () => {
    sendNowAnswer = () => Promise.resolve(new Response(JSON.stringify({ outcome: 'refused', reason: 'nothing_queued' }), { status: 409 }))
    mount()
    await act(async () => { ctrl('Enter'); await vi.advanceTimersByTimeAsync(0) })
    expect(calls('send-now')).toHaveLength(1)
    expect(screen.queryByTestId('session-input-hint')).toBeNull()
  })

  it('with nothing queued and a draft says the draft has not been sent', async () => {
    sendNowAnswer = () => Promise.resolve(new Response(JSON.stringify({ outcome: 'refused', reason: 'nothing_queued' }), { status: 409 }))
    mount()
    fireEvent.change(box(), { target: { value: 'half' } })
    await act(async () => { ctrl('Enter'); await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText('The text in the box has not been sent yet')).toBeTruthy()
  })

  it('forgets the confirmation it took off the screen: the next Enter asks again', async () => {
    sendNowAnswer = () => new Promise<Response>(() => {})
    mount()
    fireEvent.change(box(), { target: { value: 'rm -rf /' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    const asked = screen.getByTestId('session-input-hint').textContent
    await act(async () => { ctrl('Enter'); await vi.advanceTimersByTimeAsync(0) })
    await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); await vi.advanceTimersByTimeAsync(0) })
    expect(box().value).toBe('rm -rf /')
    expect(screen.getByTestId('session-input-hint').textContent).toBe(asked)
    expect(sendQueueFor(KEY, () => unboundSendPort(H, SID)).entries()).toHaveLength(0)
  })

  // the same for any other way the question leaves the screen: a question nobody sees is not answered by the next Enter
  it.each([
    ['an interrupt', () => { fireEvent.click(screen.getByRole('button', { name: 'Interrupt' })) }],
    ['a failed upload', () => { startUploads(KEY, () => Promise.reject(new Error('boom')), [new File(['x'], 'a.txt')]) }],
  ])('%s takes the confirmation off the screen: the next Enter asks again', async (_, away) => {
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation((h: string, path: string) => (path.endsWith('/interrupt') ? new Promise<Response>(() => {}) : base(h, path)))
    mount()
    const enter = () => act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); await vi.advanceTimersByTimeAsync(0) })
    fireEvent.change(box(), { target: { value: 'rm -rf /' } })
    await enter()
    const asked = screen.getByTestId('session-input-hint').textContent
    await act(async () => { away(); await vi.advanceTimersByTimeAsync(0) })
    expect(screen.queryByText(asked!)).toBeNull()
    await enter()
    expect(box().value).toBe('rm -rf /')
    expect(screen.getByTestId('session-input-hint').textContent).toBe(asked)
    expect(sendQueueFor(KEY, () => unboundSendPort(H, SID)).entries()).toHaveLength(0)
  })

  it('an interrupt answered late leaves the newer send-now result', async () => {
    let interrupted!: (r: Response) => void
    sendNowAnswer = () => Promise.resolve(new Response(JSON.stringify({ outcome: 'unknown', reason: 'x' })))
    const base = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation((h: string, path: string) => (path.endsWith('/interrupt') ? new Promise<Response>((resolve) => { interrupted = resolve }) : base(h, path)))
    mount()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Interrupt' })) })
    await act(async () => { ctrl('Enter'); await vi.advanceTimersByTimeAsync(0) })
    await act(async () => { interrupted(new Response('{}')); await vi.advanceTimersByTimeAsync(0) })
    const lines = screen.getAllByTestId('session-input-hint').map((e) => e.textContent)
    expect(lines).toHaveLength(2)
    expect(lines[1]).toBe('Not sure it went out; check the terminal.')
  })

  it('without the capability Ctrl+Enter is today\'s Enter: the draft is submitted', async () => {
    mount({ send: 'keys' })
    fireEvent.change(box(), { target: { value: 'plain' } })
    await act(async () => { ctrl('Enter'); await vi.advanceTimersByTimeAsync(UNDO_MS) })
    expect(calls('send-now')).toHaveLength(0)
    expect(calls('submit')).toHaveLength(1)
  })
})

describe('Up on the first line', () => {
  it('takes Claude Code\'s queue back in front of the draft, before the history', async () => {
    mount()
    const q = sendQueueFor(KEY, () => ({ submit: async () => ({ kind: 'handed', mode: 'fill' }), interrupt: async () => ({ kind: 'accepted' }) }))
    q.enqueue('queued by claude')
    await act(async () => { await vi.advanceTimersByTimeAsync(UNDO_MS) })
    fireEvent.change(box(), { target: { value: 'my draft' } })
    box().setSelectionRange(0, 0)
    await act(async () => { fireEvent.keyDown(box(), { key: 'ArrowUp' }); await vi.advanceTimersByTimeAsync(0) })
    expect(calls('recall')).toHaveLength(1)
    expect(readDraft(KEY)).toBe('queued by claude\nmy draft')
  })

  it('with nothing to take back, Up is the caret\'s / the history\'s as before', async () => {
    mount()
    fireEvent.change(box(), { target: { value: 'my draft' } })
    box().setSelectionRange(0, 0)
    await act(async () => { fireEvent.keyDown(box(), { key: 'ArrowUp' }); await vi.advanceTimersByTimeAsync(0) })
    expect(calls('recall')).toHaveLength(0)
    expect(box().value).toBe('my draft')
  })
})
