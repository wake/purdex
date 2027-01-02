// deck-send-lingering P2b: what a message the terminal route did not send says and offers, on the real queue and the real typed port.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { TabContent } from '../TabContent'
import { PendingTail } from './PendingTail'
import { DeckView } from './DeckView'
import { ChatView } from './ChatView'
import { SessionInput } from './SessionInput'
import { usePendingEntries } from '../../hooks/usePending'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../../lib/module-registry'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { useNexHostStore } from '../../stores/useNexHostStore'
import { createTab, type Tab } from '../../types/tab'
import { draftKey } from '../../lib/conversations/draft-memory'
import { typedSendPort, outcomeMessage } from '../../lib/conversations/send'
import { UNDO_MS, clearAllSendQueues, sendQueueFor } from '../../lib/conversations/send-queue'
import { emptyDoc } from '../../lib/conversations/model'
import type { HeaderQueued, Turn } from '../../lib/conversations/types'
import { bindAdapter, clearAllAdapters } from '../../lib/conversations/deck-adapter'
import { terminalAdapter } from '../../lib/conversations/terminal-adapter'
import { HIDE_MS, canTakeBackAll, clearAllTakeBack } from '../../lib/conversations/take-back'
import { clearAllDrafts } from '../../lib/conversations/draft-memory'

HTMLElement.prototype.scrollTo = function () {} as never

const fetchMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/host-api', () => ({ pinnedHostFetch: fetchMock }))

const H = 'h', SID = '11111111-2222-4333-8444-555555555555'
const INPUT = '  zq-synthetic-draft\n  second line  '
const key = (pane: string) => draftKey(pane, H, SID)
const queueOf = (pane = 'p') => sendQueueFor(key(pane), () => typedSendPort(H, SID, () => ({ code: 'dev001', instance: 'g1' })))
const answer = (status: number, body: unknown) => () => Promise.resolve(new Response(JSON.stringify(body), { status }))
const refuse = (reason: string, over: object = {}) => answer(409, { outcome: 'refused', reason, ...over })
const host = (caps: string[]) => useNexHostStore.setState({ byHost: { [H]: { daemonCapabilities: caps } } } as never)
const tick = (ms = UNDO_MS) => act(() => vi.advanceTimersByTimeAsync(ms))
const buttons = () => [...screen.getByTestId('queued-message').querySelectorAll('button')].map((b) => b.textContent)
const box = () => screen.queryByTestId('refused-input')
const bubble = () => screen.getByTestId('queued-message')

const toTerminal = vi.fn()
function Tail({ layout = 'deck', terminal = true, pane = 'p' }: { layout?: 'deck' | 'chat'; terminal?: boolean; pane?: string }) {
  const entries = usePendingEntries(pane, H, SID)
  return <PendingTail paneKey={pane} hostId={H} sessionId={SID} entries={entries} queued={[]} layout={layout} onSwitchToTerminal={terminal ? toTerminal : undefined} />
}

async function send(reason: string, over: object = {}) {
  fetchMock.mockImplementation(refuse(reason, over))
  act(() => { queueOf().enqueue('hi') })
  await tick()
}

beforeEach(() => {
  vi.useFakeTimers()
  fetchMock.mockReset()
  toTerminal.mockReset()
  host(['sessions.submit_reset.v1'])
  queueOf() // on the typed port, before a render makes it on the unbound one
})
afterEach(() => { cleanup(); clearAllSendQueues(); clearAllAdapters(); clearAllTakeBack(); clearAllDrafts(); useNexHostStore.setState({ byHost: {} }); vi.useRealTimers() })

const RESET = ['Reset and send', 'Switch to terminal', 'Dismiss']
const TERM = ['Switch to terminal', 'Try again', 'Dismiss']
const PLAIN = ['Try again', 'Dismiss']

describe.each(['deck', 'chat'] as const)('a refused message (%s)', (layout) => {
  it.each([
    ['input_not_empty', { input: INPUT }, 'Not sent: the terminal input box still holds this text', RESET],
    ['input_not_empty', {}, 'Not sent: the terminal input box still has text', TERM],
    ['input_not_empty', { input: INPUT, input_truncated: true }, 'Not sent: the terminal input box still holds this text', TERM],
    ['input_has_attachment', { input: '[Image #1]' }, 'Not sent: the terminal input box has an image or pasted content; handle it in the terminal', TERM],
    ['pane_busy', {}, 'Not sent: the terminal is scrolled back', RESET],
    ['waiting', {}, 'Not sent: the terminal is waiting for your answer', TERM],
    ['dialog_open', {}, 'Not sent: the terminal is waiting for your answer', TERM],
    ['not_in_front', {}, "Not sent: this conversation is not in the terminal's foreground (it may be suspended)", TERM],
    ['not_claude', {}, 'Not sent: Claude Code is not running in this terminal', TERM],
    ['tmux_unavailable', {}, 'Not sent: the terminal did not respond; try again shortly', TERM],
    ['no_owner_yet', {}, "Not sent: the terminal's input box cannot be seen right now; try again shortly", TERM],
    ['generation', {}, 'Not sent: the terminal was rebuilt; reopen and try again', PLAIN],
    ['owner_changed', {}, 'Not sent: this tab now shows another conversation', PLAIN],
    ['busy', {}, 'Not sent: the terminal is busy; try again shortly', PLAIN],
    ['pane_mismatch', {}, 'Not sent; check the terminal', PLAIN],
  ])('%s %j', async (reason, over, words, want) => {
    render(<Tail layout={layout} />)
    await send(reason, over)
    if (reason === 'busy') await tick(10_000)
    expect(bubble()).toHaveTextContent(words)
    if (reason.includes('_')) expect(bubble()).not.toHaveTextContent(reason) // a code, not a word of the sentence
    expect(buttons()).toEqual(want)
    expect(screen.queryByTestId('stage-mark')).toBeNull()
  })
})

it('shows the whole composer text, newlines and spaces kept, in a box the keyboard can scroll', async () => {
  render(<Tail />)
  await send('input_not_empty', { input: INPUT })
  expect(box()!.textContent).toBe(INPUT)
  expect(box()).toHaveAttribute('tabindex', '0')
  expect(box()!.className).toMatch(/whitespace-pre-wrap/)
  expect(box()!.className).toMatch(/overflow-y-auto/)
  expect(box()).toHaveAccessibleName(/still holds this text/)
})

it.each(['input_not_empty', 'input_has_attachment'])('%s with only blank characters: nothing to show, nothing to reset', async (reason) => {
  render(<Tail />)
  await send(reason, { input: ' \n\t\u3000' })
  expect(bubble()).not.toHaveTextContent('this text')
  expect(box()).toBeNull()
  expect(buttons()).toEqual(TERM)
})

it('no capability, no reset button', async () => {
  host([])
  render(<Tail />)
  await send('input_not_empty', { input: INPUT })
  expect(buttons()).toEqual(TERM)
})

it('no terminal view (a worker): the switch button is not drawn', async () => {
  render(<Tail terminal={false} />)
  await send('dialog_open')
  expect(buttons()).toEqual(PLAIN)
})

it('Switch to terminal only switches', async () => {
  render(<Tail />)
  await send('dialog_open')
  fireEvent.click(screen.getByText('Switch to terminal'))
  expect(toTerminal).toHaveBeenCalledOnce()
  expect(fetchMock).toHaveBeenCalledOnce()
})

it('the text changed: the new one is shown and only the next press carries it', async () => {
  render(<Tail />)
  await send('input_not_empty', { input: INPUT })
  fetchMock.mockImplementation(refuse('input_not_empty', { input: 'typed meanwhile' }))
  fireEvent.click(screen.getByText('Reset and send'))
  await tick(0)
  expect(box()!.textContent).toBe('typed meanwhile')
  fireEvent.click(screen.getByText('Reset and send'))
  await tick(0)
  expect(JSON.parse(fetchMock.mock.calls[2][2].body).expected_input).toBe('typed meanwhile')
})

it('scrolled, reset, text found, reset again', async () => {
  render(<Tail />)
  await send('pane_busy')
  fetchMock.mockImplementationOnce(refuse('input_not_empty', { input: INPUT })).mockImplementation(answer(200, { outcome: 'handed' }))
  fireEvent.click(screen.getByText('Reset and send'))
  await tick(0)
  expect(box()!.textContent).toBe(INPUT)
  fireEvent.click(screen.getByText('Reset and send'))
  await tick(0)
  expect(fetchMock.mock.calls.map((c) => c[1])).toEqual(['/api/sessions/dev001/submit', '/api/sessions/dev001/submit-reset', '/api/sessions/dev001/submit-reset'])
  expect(JSON.parse(fetchMock.mock.calls[1][2].body)).not.toHaveProperty('expected_input')
  expect(JSON.parse(fetchMock.mock.calls[2][2].body).expected_input).toBe(INPUT)
})

describe('stage and answer in either order', () => {
  const stage = (reason: string) => { const q = queueOf(); const id = q.entries()[0].id; act(() => q.setStages({ [id]: { client_msg_id: id, stage: 'failed', at: 1, reason } })) }

  it('answer first: the later stage does not replace the reason or add a second line', async () => {
    render(<Tail />)
    await send('input_not_empty', { input: INPUT })
    stage('input_not_empty')
    expect(bubble()).toHaveTextContent('still holds this text')
    expect(screen.queryByTestId('stage-mark')).toBeNull()
    expect(buttons()).toEqual(RESET)
  })

  it('stage first, in words; then the answer takes over', async () => {
    render(<Tail />)
    let resolve!: (r: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((r) => { resolve = r }))
    act(() => { queueOf().enqueue('hi') })
    await tick()
    stage('waiting')
    expect(screen.getByTestId('stage-mark')).toHaveTextContent('Not sent: the terminal is waiting for your answer')
    await act(async () => { resolve(await refuse('pane_busy')()); await vi.advanceTimersByTimeAsync(0) })
    expect(bubble()).toHaveTextContent('scrolled back')
    expect(screen.queryByTestId('stage-mark')).toBeNull()
  })

  it.each([
    ['pane_busy', ['Switch to terminal', 'Send again (may duplicate)', 'Dismiss']],
    ['input_not_empty', ['Switch to terminal', 'Send again (may duplicate)', 'Dismiss']],
    ['generation', ['Send again (may duplicate)', 'Dismiss']],
  ])('only a stage %s: the way to the terminal by the same table, never a reset, still a confirmation', async (reason, want) => {
    render(<Tail />)
    fetchMock.mockImplementation(() => Promise.reject(new Error('down')))
    act(() => { queueOf().enqueue('hi') })
    await tick()
    stage(reason)
    expect(buttons()).toEqual(want)
    fireEvent.click(screen.getByText('Send again (may duplicate)'))
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('a stage reason with no words of its own shows no code, and offers no reset', async () => {
    render(<Tail />)
    fetchMock.mockImplementation(() => Promise.reject(new Error('down')))
    act(() => { queueOf().enqueue('hi') })
    await tick()
    stage('pane_mismatch')
    expect(bubble()).toHaveTextContent('Not sent; check the terminal')
    expect(bubble()).not.toHaveTextContent('pane_mismatch')
    expect(screen.queryByText('Reset and send')).toBeNull()
  })
})

it('a typed rejection shows no code; a worker\'s keeps it', async () => {
  render(<Tail />)
  fetchMock.mockImplementation(answer(500, { error: 'owner_lookup_failed' }))
  act(() => { queueOf().enqueue('hi') })
  await tick()
  expect(bubble()).toHaveTextContent('Not sent; check the terminal')
  expect(bubble()).not.toHaveTextContent('owner_lookup_failed')
  expect(outcomeMessage({ kind: 'rejected', status: 409, code: 'lease_held' })).toMatchObject({ key: 'deck.send.rejected', params: { code: 'lease_held' } })
})

it('writes the composer text to neither storage nor the console', async () => {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m))
  localStorage.clear(); sessionStorage.clear()
  render(<Tail />)
  await send('input_not_empty', { input: INPUT })
  expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }, spies.map((s) => s.mock.calls)])).not.toContain('zq-synthetic-draft')
  spies.forEach((s) => s.mockRestore())
})

// the deck and the chat hand their way to the terminal to the tail
const turn: Turn = { id: 't0', index: 0, started_at: 1, outcome: 'running', items: [{ type: 'user', id: 'u0', at: 1, index: 0, text: 'go', source: 'user' }] }
const entry = { doc: { ...emptyDoc(), turns: [turn], header: { title: 't', status: 'idle', backend: 'terminal', live: true } }, status: 'live' as const, reason: '', paging: false, subagents: {} }
describe.each([
  ['DeckView', <DeckView paneId="p" hostId={H} sessionId={SID} entry={entry} onSwitchToTerminal={toTerminal} />],
  ['ChatView', <ChatView paneKey="p" hostId={H} sessionId={SID} title="t" status="idle" turns={[turn]} onSwitchToTerminal={toTerminal} active visible />],
])('%s', (_n, view) => {
  it('offers the terminal on a refused message', async () => {
    render(view)
    await send('dialog_open')
    fireEvent.click(screen.getByText('Switch to terminal'))
    expect(toTerminal).toHaveBeenCalledOnce()
  })
})

// an empty chat draws no stream: the tail must still be there, since the pane's input leaves the queue to it
describe('a chat with no turns yet', () => {
  const chat = () => render(<ChatView paneKey="p" hostId={H} sessionId={SID} title="t" status="idle" turns={[]} onSwitchToTerminal={toTerminal} active visible
    input={<SessionInput paneKey="p" hostId={H} sessionId={SID} capabilities={{ send: 'keys' }} pendingInStream onSwitchToTerminal={toTerminal} />} />)

  it('shows the refused first message once, with its reason and buttons', async () => {
    chat()
    expect(screen.getByTestId('chat-view')).toHaveTextContent('Nothing')
    fetchMock.mockImplementation(refuse('dialog_open'))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hi' } })
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    await tick()
    expect(screen.getAllByTestId('queued-message')).toHaveLength(1)
    expect(bubble()).toHaveTextContent('waiting for your answer')
    expect(buttons()).toEqual(TERM)
    expect(screen.getByTestId('chat-view')).not.toHaveTextContent('Nothing')
  })
})

// the tail reports the header's rows to the take-back: it must still be there to report that none are left
it('an empty chat forgets a taken-back row once the header drops it: Up asks for nothing', async () => {
  bindAdapter(key('p'), terminalAdapter(H, SID, undefined, () => ({ code: 'dev001', instance: 'g1' })))
  const ui = (queued: HeaderQueued[]) => <ChatView paneKey="p" hostId={H} sessionId={SID} title="t" status="running" queued={queued} turns={[]} active visible
    input={<SessionInput paneKey="p" hostId={H} sessionId={SID} capabilities={{ send: 'keys' }} pendingInStream />} />
  const row: HeaderQueued = { text: 'queued', at: 4e12, source: 'user' }
  const { rerender } = render(ui([row]))
  fetchMock.mockImplementation(answer(200, { text: 'queued' }))
  fireEvent.click(screen.getByTestId('header-queued'))
  await tick(0)
  rerender(ui([]))
  await tick(HIDE_MS)
  expect(canTakeBackAll(key('p'), queueOf())).toBe(false)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } })
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'ArrowUp' })
  await tick(0)
  expect(fetchMock.mock.calls.map((c) => c[1])).toEqual(['/api/sessions/dev001/recall'])
})

// CLAUDE.md tab-hosted rule: the pane really unmounts (keepAliveCount 0); the reason, the text and the buttons live in the send queue
it('the reason, the text and the buttons are there after a tab switch', async () => {
  clearModuleRegistry()
  registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: ({ pane }: PaneRendererProps) => <Tail pane={pane.id} /> }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div /> }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: [H] })
  const session: Tab = { ...createTab({ kind: 'execution', executionId: 'exc_1', host: H }), id: 't-session' }
  const dash: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
  const pane = (session.layout as { pane: { id: string } }).pane.id
  queueOf(pane)
  const { rerender } = render(<TabContent activeTab={session} allTabs={[session, dash]} />)
  fetchMock.mockImplementation(refuse('input_not_empty', { input: INPUT }))
  act(() => { queueOf(pane).enqueue('hi') })
  await tick()
  rerender(<TabContent activeTab={dash} allTabs={[session, dash]} />)
  expect(box()).toBeNull()
  rerender(<TabContent activeTab={session} allTabs={[session, dash]} />)
  expect(bubble()).toHaveTextContent('still holds this text')
  expect(box()!.textContent).toBe(INPUT)
  expect(buttons()).toEqual(RESET)
})
