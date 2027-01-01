import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SessionInput } from './SessionInput'
import { useSendQueueDriver } from '../../hooks/useSendQueueDriver'
import { clearAllDrafts, draftKey, readDraft } from '../../lib/conversations/draft-memory'
import { UNDO_MS, clearAllSendQueues } from '../../lib/conversations/send-queue'
import { bindAdapter, clearAllAdapters } from '../../lib/conversations/deck-adapter'
import { terminalAdapter } from '../../lib/conversations/terminal-adapter'
import type { Capabilities, ConversationItem, HeaderQueued } from '../../lib/conversations/types'

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/host-api', () => ({ pinnedHostFetch: fetchMock }))

const SID = '11111111-2222-4333-8444-555555555555'
const PROMPT: Capabilities = { send: 'prompt', interrupt: 'prompt' }
const answer = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }))
const sends = () => fetchMock.mock.calls.filter((c) => String(c[1]).endsWith('/submit')).map((c) => JSON.parse(c[2].body) as { text: string; client_msg_id: string })

interface Over { queued?: HeaderQueued[]; capabilities?: Capabilities; items?: ConversationItem[]; onSwitchToTerminal?: () => void }
// The input only types and shows; the pane drives the queue (echoes, the queue line). The pane's driver stands next to it here.
function Pane({ o }: { o: Over }) {
  // the pane binds its terminal adapter before any queue access (SessionPaneContent does the same), with a live target
  bindAdapter(draftKey('p1', 'h', SID), terminalAdapter('h', SID, undefined, () => ({ code: 'dev001', instance: 'g1' })))
  useSendQueueDriver('p1', 'h', SID, o.items ?? [], o.queued)
  return <SessionInput paneKey="p1" hostId="h" sessionId={SID} capabilities={o.capabilities ?? PROMPT} onSwitchToTerminal={o.onSwitchToTerminal ?? (() => {})} />
}
const ui = (o: Over = {}) => <Pane o={o} />
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement
const type = (v: string) => fireEvent.change(box(), { target: { value: v } })
const enter = () => fireEvent.keyDown(box(), { key: 'Enter' })
const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const userItem = (id: string, text: string, extra: object = {}): ConversationItem => ({ id, type: 'user', text, at: Date.now(), index: 0, source: 'user', ...extra }) as ConversationItem

beforeEach(() => {
  vi.useFakeTimers()
  fetchMock.mockReset()
  fetchMock.mockImplementation(() => answer(200, { outcome: 'handed', mode: 'fill' }))
})
afterEach(() => { cleanup(); clearAllDrafts(); clearAllSendQueues(); clearAllAdapters(); vi.useRealTimers() })

describe('SessionInput sending', () => {
  it('Enter queues the message (local echo, box cleared), and it goes out after the 1.5 s send buffer', async () => {
    render(ui())
    type('hello')
    enter()
    expect(box().value).toBe('')
    expect(screen.getByTestId('queued-message')).toHaveAttribute('data-state', 'undo')
    expect(sends()).toHaveLength(0)
    await tick(UNDO_MS)
    expect(sends()).toMatchObject([{ text: 'hello' }])
    expect(sends()[0].client_msg_id).toMatch(/\S+/)
    expect(screen.getByTestId('queued-message')).toHaveAttribute('data-state', 'sent')
  })

  it('Shift+Enter is a line break, not a send', async () => {
    render(ui())
    type('a')
    fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true })
    await tick(5000)
    expect(screen.queryByTestId('queued-message')).toBeNull()
    expect(sends()).toHaveLength(0)
  })

  it('a draft of only whitespace sends nothing and says nothing', async () => {
    render(ui())
    type('  \n \t ')
    enter()
    await tick(5000)
    expect(screen.queryByTestId('queued-message')).toBeNull()
    expect(screen.queryByTestId('session-input-hint')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['/model', '!ls -la'])('%s is blocked with the terminal message and the draft stays', async (text) => {
    render(ui())
    type(text)
    enter()
    await tick(5000)
    expect(screen.getByTestId('session-input-hint')).toHaveTextContent('terminal')
    expect(box().value).toBe(text)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  // Measured in Electron, not in jsdom: Enter on a focused button clicks on every keydown, auto-repeats included, unless the keydown is default-prevented.
  const press = (el: HTMLElement, key: string, repeat = false) => { if (fireEvent.keyDown(el, { key, repeat })) fireEvent.click(el) }
  const sendButton = () => screen.getByRole('button', { name: /^send$/i })

  it('a held Enter on the Send button is one press (#4612): it asks, and the next press sends once', async () => {
    render(ui())
    type('please run rm -rf build')
    press(sendButton(), 'Enter')
    for (let i = 0; i < 3; i++) press(sendButton(), 'Enter', true)
    await tick(UNDO_MS)
    expect(box().value).toBe('please run rm -rf build')
    expect(screen.getByTestId('session-input-hint')).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
    press(sendButton(), 'Enter')
    await tick(UNDO_MS)
    expect(sends().map((s) => s.text)).toEqual(['please run rm -rf build'])
  })

  it('a repeated Space on the Send button is left alone (#4612 guard)', () => {
    render(ui())
    expect(fireEvent.keyDown(sendButton(), { key: ' ', repeat: true })).toBe(true)
  })

  it('two quick sends: two ids, one at a time, in order', async () => {
    let first: ((r: Response) => void) | undefined
    fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => { first = r }))
    render(ui())
    type('one'); enter()
    type('two'); enter()
    await tick(UNDO_MS)
    expect(sends().map((s) => s.text)).toEqual(['one'])
    await act(async () => { first?.(new Response(JSON.stringify({ outcome: 'handed', mode: 'fill' }))) })
    await tick(0)
    expect(sends().map((s) => s.text)).toEqual(['one', 'two'])
    expect(new Set(sends().map((s) => s.client_msg_id)).size).toBe(2)
  })

  it('Undo takes the message back into the box', async () => {
    render(ui())
    type('take me back'); enter()
    await tick(1000)
    fireEvent.click(screen.getByText('Undo'))
    expect(box().value).toBe('take me back')
    await tick(5000)
    expect(sends()).toHaveLength(0)
  })

  it('a destructive draft needs a second press inside 5 s', async () => {
    render(ui())
    type('please run rm -rf build'); enter()
    expect(screen.getByTestId('session-input-hint')).toHaveTextContent('Really send')
    expect(screen.queryByTestId('queued-message')).toBeNull()
    enter()
    expect(screen.getByTestId('queued-message')).toBeInTheDocument()
  })

  it('a held Enter is one press: its repeats do not answer the confirmation', async () => {
    render(ui())
    const box = () => screen.getByRole('textbox') as HTMLTextAreaElement
    type('please run rm -rf build'); enter()
    for (let i = 0; i < 3; i++) expect(fireEvent.keyDown(box(), { key: 'Enter', repeat: true })).toBe(false) // still ours: no newline
    expect(box().value).toBe('please run rm -rf build')
    expect(screen.getByTestId('session-input-hint')).toHaveTextContent('Really send')
    expect(screen.queryByTestId('queued-message')).toBeNull()
    enter()
    expect(screen.getAllByTestId('queued-message')).toHaveLength(1)
  })

  // guard (green before the repeat check): a held Shift+Enter keeps making newlines
  it('a repeated Shift+Enter is left to the box', () => {
    render(ui())
    expect(fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', shiftKey: true, repeat: true })).toBe(true)
  })

  it('a second press after 5 s asks again', async () => {
    render(ui())
    type('git push --force'); enter()
    await tick(5500)
    enter()
    expect(screen.queryByTestId('queued-message')).toBeNull()
    expect(screen.getByTestId('session-input-hint')).toHaveTextContent('Really send')
  })
})

describe('SessionInput outcomes', () => {
  it('busy (429): retried after 1 s under a NEW client_msg_id, and it goes through', async () => {
    fetchMock.mockImplementationOnce(() => answer(429, { outcome: 'refused', reason: 'busy', error: 'busy' }))
    render(ui())
    type('later'); enter()
    await tick(UNDO_MS)
    expect(sends()).toHaveLength(1)
    expect(screen.getByTestId('queued-message')).toHaveAttribute('data-state', 'sending') // still pending, framed
    await tick(999)
    expect(sends()).toHaveLength(1)
    await tick(1)
    expect(sends()).toHaveLength(2)
    expect(sends()[1].text).toBe('later')
    expect(sends()[1].client_msg_id).not.toBe(sends()[0].client_msg_id)
    expect(screen.getByTestId('queued-message')).toHaveAttribute('data-state', 'sent')
  })

  it('unknown: shown as possibly sent, never resent by itself, settled by the transcript echo', async () => {
    fetchMock.mockImplementationOnce(() => answer(200, { outcome: 'unknown', mode: 'fill' }))
    const { rerender } = render(ui())
    type('did it go'); enter()
    await tick(UNDO_MS)
    expect(screen.getByTestId('queued-message')).toHaveAttribute('data-state', 'maybe')
    expect(screen.getByTestId('queued-message')).toHaveTextContent('May have been sent')
    rerender(ui())
    await tick(60_000)
    expect(sends()).toHaveLength(1)
    rerender(ui({ items: [userItem('u1', 'did it go', { client_msg_id: sends()[0].client_msg_id })] }))
    expect(screen.queryByTestId('queued-message')).toBeNull()
  })

  it('a refusal shows its reason and the draft is not resurrected', async () => {
    fetchMock.mockImplementationOnce(() => answer(409, { outcome: 'refused', reason: 'pane_busy', error: 'pane_busy' }))
    render(ui())
    type('x'); enter()
    await tick(UNDO_MS)
    expect(screen.getByTestId('queued-message')).toHaveTextContent('terminal is scrolled back')
  })

  it('a lost connection mid-submit: resending needs a second confirmation, then goes out as a new message', async () => {
    fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError('down')))
    render(ui())
    type('restart'); enter()
    await tick(UNDO_MS)
    expect(screen.getByTestId('queued-message')).toHaveAttribute('data-state', 'maybe')
    expect(screen.queryByText('Check again')).toBeNull()
    fireEvent.click(screen.getByText('Send again (may duplicate)'))
    await tick(0)
    expect(sends()).toHaveLength(1) // asked, not sent
    expect(screen.getByTestId('queued-message')).toHaveTextContent('may arrive twice')
    fireEvent.click(screen.getByText('Cancel'))
    await tick(5000)
    expect(sends()).toHaveLength(1)
    fireEvent.click(screen.getByText('Send again (may duplicate)'))
    fireEvent.click(screen.getByText('Send again'))
    await tick(0)
    expect(sends()).toHaveLength(2)
    expect(sends()[1].client_msg_id).not.toBe(sends()[0].client_msg_id)
    expect(screen.getAllByTestId('queued-message')).toHaveLength(1) // the superseded one is not drawn
    expect(screen.getByTestId('queued-message')).toHaveAttribute('data-state', 'sent')
  })

  it('a refused message: Try again is a new message that really calls submit', async () => {
    fetchMock.mockImplementationOnce(() => answer(409, { outcome: 'refused', reason: 'dialog_open', error: 'dialog_open' }))
    render(ui())
    type('x'); enter()
    await tick(UNDO_MS)
    fireEvent.click(screen.getByText('Try again'))
    await tick(0)
    expect(sends()).toHaveLength(2)
    expect(sends()[1].client_msg_id).not.toBe(sends()[0].client_msg_id)
  })

  it('a refusal fails that message with its text; the live capability alone decides whether the input is disabled', async () => {
    fetchMock.mockImplementationOnce(() => answer(409, { outcome: 'refused', reason: 'input_not_empty', error: 'input_not_empty' }))
    const { rerender } = render(ui())
    type('x'); enter()
    await tick(UNDO_MS)
    expect(screen.getByTestId('queued-message')).toHaveAttribute('data-state', 'failed')
    expect(screen.getByTestId('queued-message')).toHaveTextContent('input box still has text')
    expect(screen.getByRole('textbox')).toBeInTheDocument()
    rerender(ui({ capabilities: { send: 'not_wired' } }))
    expect(screen.getByTestId('session-input-disabled')).toBeInTheDocument()
    rerender(ui({ capabilities: PROMPT })) // the mod is back
    expect(screen.getByRole('textbox')).toBeInTheDocument()
  })

  // #4566
  it.each([['not_running', 'Nothing is running'], ['interrupt_failed', 'The interrupt failed; if it is still running, stop it in the terminal'], ['weird_code', 'The interrupt failed; if it is still running, stop it in the terminal']])('Stop dropped as %s is said in words, never the code', async (reason, words) => {
    fetchMock.mockImplementation(() => answer(200, { status: 'dropped', reason }))
    render(ui())
    fireEvent.click(screen.getByRole('button', { name: /^(stop|interrupt)$/i }))
    await tick(0)
    expect(screen.getByTestId('session-input-hint')).toHaveTextContent(words)
    expect(document.body.textContent).not.toContain(reason)
  })

  it('Interrupt posts to /interrupt and says so', async () => {
    fetchMock.mockImplementationOnce(() => answer(200, { status: 'accepted' })) // the mod route's own answer shape
    render(ui())
    await act(async () => { fireEvent.click(screen.getByLabelText('Interrupt')) })
    expect(String(fetchMock.mock.calls[0][1])).toBe(`/api/conversations/claude/${SID}/interrupt`)
    expect(screen.getByTestId('session-input-hint')).toHaveTextContent('Interrupt sent')
  })
})

describe('SessionInput capability', () => {
  it.each([{ send: 'not_wired' }, {}, { send: 'keystrokes' }, { send: 'none' }])('send=%j disables the input with the no-mod message and a terminal button', (caps) => {
    const onSwitch = vi.fn()
    render(ui({ capabilities: caps, onSwitchToTerminal: onSwitch }))
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByTestId('session-input-disabled')).toHaveTextContent('no Purdex mod')
    fireEvent.click(screen.getByText('Switch to terminal'))
    expect(onSwitch).toHaveBeenCalledTimes(1)
  })

  it('capabilities not read yet (undefined): no no-mod message, and the box takes typing', () => {
    render(<SessionInput paneKey="p1" hostId="h" sessionId={SID} capabilities={undefined} onSwitchToTerminal={() => {}} />)
    expect(screen.queryByTestId('session-input-disabled')).toBeNull()
    type('early')
    expect(box().value).toBe('early')
  })

  it('typing is remembered in the draft memory, per host and session', () => {
    render(ui())
    type('half')
    expect(readDraft(draftKey('p1', 'h', SID))).toBe('half')
  })

  it('the same pane rebound to another session does not show or send the old draft; switching back restores it', async () => {
    const other = '99999999-2222-4333-8444-555555555555'
    const bound = (sid: string, host = 'h') => <SessionInput paneKey="p1" hostId={host} sessionId={sid} capabilities={PROMPT} onSwitchToTerminal={() => {}} />
    const { rerender } = render(bound(SID))
    type('draft for A')
    rerender(bound(other))
    expect(box().value).toBe('')
    enter()
    await tick(5000)
    expect(fetchMock).not.toHaveBeenCalled()
    type('draft for B')
    rerender(bound(SID, 'h2'))
    expect(box().value).toBe('')
    rerender(bound(SID))
    expect(box().value).toBe('draft for A')
    rerender(bound(other))
    expect(box().value).toBe('draft for B')
  })
})
