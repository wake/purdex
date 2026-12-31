// The dock (U3 spec §7, plan D8): one card per open hook_ask, bound to its approval.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { forgetDockDraftsOfPane } from '../../lib/conversations/dock-memory'
import type { ConversationApproval, ConversationItem } from '../../lib/conversations/types'
import { useNexHostStore } from '../../stores/useNexHostStore'
import type { DeckFooterContext } from '../deck/footer-context'
import { QuestionDock } from './QuestionDock'

const asks = vi.hoisted(() => ({ answerAsk: vi.fn(), replyToAsk: vi.fn() }))
vi.mock('../../lib/conversations/asks', async (orig) => ({ ...(await orig<typeof import('../../lib/conversations/asks')>()), answerAsk: asks.answerAsk, replyToAsk: asks.replyToAsk }))

const approval = (id: string, over: Record<string, unknown> = {}, payload: Record<string, unknown> = {}): ConversationApproval => ({
  id, kind: 'hook_ask', state: 'open',
  payload: {
    tool_use_id: `toolu_${id}`,
    questions: [
      { question: '先做哪個方案？', header: '方案', multiSelect: false, options: [{ label: '甲案', description: '先做甲' }, { label: '乙案' }] },
      { question: '要哪些顏色？', multiSelect: true, options: [{ label: '紅' }, { label: '綠' }] },
    ],
    ...payload,
  },
  ...over,
})
const ctxOf = (approvals: ConversationApproval[], over: Partial<DeckFooterContext> = {}): DeckFooterContext => ({
  paneKey: 'p1', hostId: 'h', sessionId: 's', capabilities: undefined, items: [], idle: false, status: 'waiting', usage: undefined,
  onSwitchToTerminal: vi.fn(), approvals, approvalsKnown: true, asking: approvals.length > 0, ...over,
})
const answered = (id: string, answers: string[][]): ConversationItem =>
  ({ type: 'step', id: `toolu_${id}`, at: 1, index: 0, kind: 'other', tool: 'AskUserQuestion', status: 'done', summary: 'q', started_at: 1, input: null, question: { questions: [], answers } }) as unknown as ConversationItem

const next = () => fireEvent.click(screen.getByTestId('dock-next'))
const prev = () => fireEvent.click(screen.getByTestId('dock-prev'))
const option = (i: number) => screen.getAllByTestId('dock-option')[i]
const pickAll = () => {
  fireEvent.click(option(0)) // 甲案
  next()
  fireEvent.click(option(0)) // 紅
  fireEvent.click(option(1)) // 綠
}

beforeEach(() => {
  cleanup()
  asks.answerAsk.mockReset()
  asks.replyToAsk.mockReset()
  forgetDockDraftsOfPane('p1')
  useNexHostStore.setState({ byHost: { h: { daemonCapabilities: ['team.ask_chat.v1'] } } } as never)
})
afterEach(() => { vi.useRealTimers() })

describe('the card', () => {
  it('shows nothing without an open question, and ignores other kinds', () => {
    const { container } = render(<QuestionDock ctx={ctxOf([approval('l', { kind: 'lead' })])} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('draws the question, its options, a 其他 field, and a 終端機 button', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    expect(screen.getAllByTestId('dock-question')).toHaveLength(1)
    expect(screen.getByTestId('dock-card')).toHaveTextContent('先做哪個方案？')
    expect(screen.getAllByTestId('dock-option')).toHaveLength(2)
    expect(screen.getAllByTestId('dock-other')).toHaveLength(1)
    expect(screen.getByTestId('dock-terminal')).toBeInTheDocument()
  })

  it('send stays off until every question has an answer, then sends approve + answers', async () => {
    asks.answerAsk.mockResolvedValue({ ok: true })
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    expect(screen.queryByTestId('dock-submit')).toBeNull()
    expect(screen.getByTestId('dock-next')).toBeDisabled()
    fireEvent.click(option(0))
    next()
    expect(screen.getByTestId('dock-submit')).toBeDisabled() // the second question is still open
    fireEvent.click(option(0))
    fireEvent.click(option(1))
    expect(screen.getByTestId('dock-submit')).toBeEnabled()
    await act(async () => { fireEvent.click(screen.getByTestId('dock-submit')) })
    expect(asks.answerAsk).toHaveBeenCalledWith('h', 'a1', { '先做哪個方案？': '甲案', '要哪些顏色？': '紅, 綠' })
  })

  it('a free-text 其他 answers a question, and picking an option drops it', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    const others = screen.getAllByTestId('dock-other')
    fireEvent.change(others[0], { target: { value: '兩個都不要' } })
    fireEvent.click(screen.getAllByTestId('dock-option')[1])
    expect((screen.getAllByTestId('dock-other')[0] as HTMLInputElement).value).toBe('')
    expect(screen.getAllByTestId('dock-option')[1]).toHaveAttribute('data-chosen', 'true')
  })

  it('the card has a way to the terminal that does not answer', () => {
    const ctx = ctxOf([approval('a1')])
    render(<QuestionDock ctx={ctx} />)
    fireEvent.click(screen.getByTestId('dock-terminal'))
    expect(ctx.onSwitchToTerminal).toHaveBeenCalledTimes(1)
    expect(asks.answerAsk).not.toHaveBeenCalled()
  })

  it('a network failure says so, sends nothing twice by itself, and lets the person try again', async () => {
    asks.answerAsk.mockResolvedValueOnce({ ok: false, reason: 'network' }).mockResolvedValueOnce({ ok: true })
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    await act(async () => { fireEvent.click(screen.getByTestId('dock-submit')) })
    expect(screen.getByTestId('dock-failure')).toHaveTextContent('Connection lost')
    expect(asks.answerAsk).toHaveBeenCalledTimes(1)
    await act(async () => { fireEvent.click(screen.getByTestId('dock-submit')) })
    expect(asks.answerAsk).toHaveBeenCalledTimes(2)
  })

  it('a second press while sending does nothing', async () => {
    let finish: (v: unknown) => void = () => {}
    asks.answerAsk.mockReturnValue(new Promise((r) => { finish = r }))
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    fireEvent.click(screen.getByTestId('dock-submit'))
    fireEvent.click(screen.getByTestId('dock-submit'))
    expect(asks.answerAsk).toHaveBeenCalledTimes(1)
    await act(async () => { finish({ ok: true }) })
  })
})

describe('bound to its question', () => {
  it('when the approval closes under it the card locks at once (題目已變更), with no options left to tap, then goes', () => {
    vi.useFakeTimers()
    const { rerender } = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    rerender(<QuestionDock ctx={ctxOf([])} />)
    expect(screen.getByTestId('dock-locked')).toHaveTextContent('The question has changed')
    expect(screen.queryByTestId('dock-option')).toBeNull()
    expect(screen.queryByTestId('dock-submit')).toBeNull()
    act(() => { vi.advanceTimersByTime(1499) })
    expect(screen.getByTestId('dock-locked')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(2) })
    expect(screen.queryByTestId('dock-card')).toBeNull()
  })

  it('when the terminal answered first the card says what it answered, for 3 s', () => {
    vi.useFakeTimers()
    const items = [answered('a1', [['甲案'], ['紅', '綠']])]
    const { rerender } = render(<QuestionDock ctx={ctxOf([approval('a1')], { items })} />)
    rerender(<QuestionDock ctx={ctxOf([], { items })} />)
    expect(screen.getByTestId('dock-answered-terminal')).toHaveTextContent('Answered in the terminal: 甲案 / 紅, 綠')
    act(() => { vi.advanceTimersByTime(2999) })
    expect(screen.getByTestId('dock-answered-terminal')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(2) })
    expect(screen.queryByTestId('dock-card')).toBeNull()
  })

  it('a card this dock answered itself goes without the lock', async () => {
    asks.answerAsk.mockResolvedValue({ ok: true })
    const { rerender } = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    await act(async () => { fireEvent.click(screen.getByTestId('dock-submit')) })
    rerender(<QuestionDock ctx={ctxOf([])} />)
    expect(screen.queryByTestId('dock-locked')).toBeNull()
    expect(screen.queryByTestId('dock-card')).toBeNull()
  })

  it('a send that fails because the question closed locks the card and offers no retry', async () => {
    asks.answerAsk.mockResolvedValue({ ok: false, reason: 'changed' })
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    await act(async () => { fireEvent.click(screen.getByTestId('dock-submit')) })
    expect(asks.answerAsk).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('dock-failure')).toBeNull() // the close lands through the stream, not as an error to retry
  })

  it('a different approval is a different card: nothing carries over', () => {
    const { rerender } = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    fireEvent.click(screen.getAllByTestId('dock-option')[0])
    rerender(<QuestionDock ctx={ctxOf([approval('a2')])} />)
    // a1 closed (locked card first), a2 open behind it; once the lock is gone a2 has no picks
    expect(screen.getByTestId('dock-more')).toBeInTheDocument()
  })

  it('shows the next question after the first, and says how many wait', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1'), approval('a2')])} />)
    expect(screen.getByTestId('dock-more')).toHaveTextContent('1 more')
  })
})

describe('the note 「已在終端機回答」 gets its own 3 s from when it first shows', () => {
  const said = () => [answered('a1', [['甲案'], ['紅', '綠']])]

  it('the approval closes first, the transcript answer lands 0.6 s later: the lock, then the note for a full 3 s', () => {
    vi.useFakeTimers()
    const { rerender } = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    rerender(<QuestionDock ctx={ctxOf([])} />) // closed, no answer in the transcript yet
    expect(screen.getByTestId('dock-locked')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(600) })
    rerender(<QuestionDock ctx={ctxOf([], { items: said() })} />) // the answer arrives
    expect(screen.getByTestId('dock-answered-terminal')).toHaveTextContent('甲案 / 紅, 綠')
    act(() => { vi.advanceTimersByTime(2999) })
    expect(screen.getByTestId('dock-answered-terminal')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(2) })
    expect(screen.queryByTestId('dock-card')).toBeNull()
  })

  it('the answer already there when the approval closes: the note for 3 s', () => {
    vi.useFakeTimers()
    const { rerender } = render(<QuestionDock ctx={ctxOf([approval('a1')], { items: said() })} />)
    rerender(<QuestionDock ctx={ctxOf([], { items: said() })} />)
    act(() => { vi.advanceTimersByTime(2999) })
    expect(screen.getByTestId('dock-answered-terminal')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(2) })
    expect(screen.queryByTestId('dock-card')).toBeNull()
  })

  it('the answer lands after the lock is gone (1.5 s): the card is gone and does not come back', () => {
    vi.useFakeTimers()
    const { rerender } = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    rerender(<QuestionDock ctx={ctxOf([])} />)
    act(() => { vi.advanceTimersByTime(1600) })
    expect(screen.queryByTestId('dock-card')).toBeNull()
    rerender(<QuestionDock ctx={ctxOf([], { items: said() })} />)
    expect(screen.queryByTestId('dock-card')).toBeNull()
    act(() => { vi.advanceTimersByTime(5000) })
    expect(screen.queryByTestId('dock-card')).toBeNull()
  })

  it('the 3 s is counted once: later items updates do not extend it', () => {
    vi.useFakeTimers()
    const { rerender } = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    rerender(<QuestionDock ctx={ctxOf([])} />)
    rerender(<QuestionDock ctx={ctxOf([], { items: said() })} />)
    act(() => { vi.advanceTimersByTime(2000) })
    rerender(<QuestionDock ctx={ctxOf([], { items: said() })} />) // a new items array, the same answer
    act(() => { vi.advanceTimersByTime(1001) })
    expect(screen.queryByTestId('dock-card')).toBeNull()
  })

  it('a send that lost to the terminal (hidden entry) shows the note for 3 s from when it is shown', async () => {
    vi.useFakeTimers()
    let finish: (v: unknown) => void = () => {}
    asks.answerAsk.mockReturnValue(new Promise((r) => { finish = r }))
    const { rerender } = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    fireEvent.click(screen.getByTestId('dock-submit'))
    rerender(<QuestionDock ctx={ctxOf([])} />) // closed under our send
    act(() => { vi.advanceTimersByTime(4000) }) // the send is slow; nothing shows meanwhile
    expect(screen.queryByTestId('dock-card')).toBeNull()
    rerender(<QuestionDock ctx={ctxOf([], { items: said() })} />)
    await act(async () => { finish({ ok: false, reason: 'changed' }) })
    expect(screen.getByTestId('dock-answered-terminal')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(2999) })
    expect(screen.getByTestId('dock-answered-terminal')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(2) })
    expect(screen.queryByTestId('dock-card')).toBeNull()
  })
})

describe('races and re-announcements', () => {
  it('our send loses to another client: the approval closes, the send says changed — the lock still shows', async () => {
    let finish: (v: unknown) => void = () => {}
    asks.answerAsk.mockReturnValue(new Promise((r) => { finish = r }))
    const { rerender } = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    fireEvent.click(screen.getByTestId('dock-submit')) // in flight
    rerender(<QuestionDock ctx={ctxOf([])} />) // the terminal answered first: the approval closes
    expect(screen.queryByTestId('dock-locked')).toBeNull() // not yet: our own answer may be the cause
    await act(async () => { finish({ ok: false, reason: 'changed' }) })
    expect(screen.getByTestId('dock-locked')).toHaveTextContent('The question has changed')
  })

  it('our send wins and the approval had already closed: no lock appears', async () => {
    let finish: (v: unknown) => void = () => {}
    asks.answerAsk.mockReturnValue(new Promise((r) => { finish = r }))
    const { rerender } = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    fireEvent.click(screen.getByTestId('dock-submit'))
    rerender(<QuestionDock ctx={ctxOf([])} />)
    await act(async () => { finish({ ok: true }) })
    expect(screen.queryByTestId('dock-locked')).toBeNull()
    expect(screen.queryByTestId('dock-card')).toBeNull()
  })

  it('the same id announced again with other questions is a fresh card, not a crash', () => {
    const one = approval('a1', {}, { questions: [{ question: '只有一題？', options: [{ label: '是' }] }] })
    const { rerender } = render(<QuestionDock ctx={ctxOf([one])} />)
    fireEvent.click(screen.getAllByTestId('dock-option')[0])
    rerender(<QuestionDock ctx={ctxOf([approval('a1')])} />) // two questions now
    expect(screen.getByTestId('dock-page')).toHaveTextContent('1/2')
    expect(screen.getAllByTestId('dock-option').every((el) => el.getAttribute('data-chosen') === 'false')).toBe(true)
  })

  it('another conversation (/clear): the old one\'s approvals leaving make no lock', () => {
    const { rerender } = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    rerender(<QuestionDock ctx={ctxOf([], { sessionId: 's-new' })} />)
    expect(screen.queryByTestId('dock-locked')).toBeNull()
    expect(screen.queryByTestId('dock-card')).toBeNull()
  })

  it('options with the same label are one option', () => {
    const dup = approval('a1', {}, { questions: [{ question: 'q?', options: [{ label: '甲' }, { label: '甲' }, { label: '乙' }] }] })
    render(<QuestionDock ctx={ctxOf([dup])} />)
    expect(screen.getAllByTestId('dock-option')).toHaveLength(2)
  })
})

describe('single and multiple choice look different', () => {
  it('a single choice is a round radio in a radiogroup; several are square checkboxes in a group', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    expect(screen.getByTestId('dock-question')).toHaveAttribute('role', 'radiogroup')
    expect(screen.getAllByTestId('dock-mark').every((m) => m.getAttribute('data-shape') === 'radio' && m.className.includes('rounded-full'))).toBe(true)
    expect(option(0)).toHaveAttribute('role', 'radio')
    fireEvent.click(option(0))
    next()
    expect(screen.getByTestId('dock-question')).toHaveAttribute('role', 'group')
    expect(screen.getAllByTestId('dock-mark').every((m) => m.getAttribute('data-shape') === 'check' && !m.className.includes('rounded-full'))).toBe(true)
    expect(option(0)).toHaveAttribute('role', 'checkbox')
  })

  it('choosing one radio clears the other; checkboxes add up', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    fireEvent.click(option(0))
    fireEvent.click(option(1))
    expect(option(0)).toHaveAttribute('aria-checked', 'false')
    expect(option(1)).toHaveAttribute('aria-checked', 'true')
    next()
    fireEvent.click(option(0))
    fireEvent.click(option(1))
    expect(option(0)).toHaveAttribute('aria-checked', 'true')
    expect(option(1)).toHaveAttribute('aria-checked', 'true')
  })
})

describe('the terminal-only card', () => {
  it('is read-only, says why, and offers 開終端機 instead of answering', () => {
    const ctx = ctxOf([approval('a1', {}, { terminal_only: true })])
    render(<QuestionDock ctx={ctx} />)
    expect(screen.queryByTestId('dock-submit')).toBeNull()
    expect(screen.queryByTestId('dock-option')).toBeNull()
    expect(screen.getByTestId('dock-terminal-only')).toHaveTextContent('only be answered in the terminal')
    fireEvent.click(screen.getByTestId('dock-open-terminal'))
    expect(ctx.onSwitchToTerminal).toHaveBeenCalled()
  })

  it('a question text the daemon cannot match is read-only from the start', () => {
    const ctx = ctxOf([approval('a1', {}, { questions: [{ question: 'bad \uFFFD', options: [{ label: 'o' }] }] })])
    render(<QuestionDock ctx={ctx} />)
    expect(screen.queryByTestId('dock-submit')).toBeNull()
    expect(screen.getByTestId('dock-terminal-only')).toBeInTheDocument()
  })

  it('a 400 bad_request shows the daemon\'s message and keeps the card open and editable', async () => {
    asks.answerAsk.mockResolvedValue({ ok: false, reason: 'rejected', message: 'hook.answers has an empty answer for the question "Q"' })
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    await act(async () => { fireEvent.click(screen.getByTestId('dock-submit')) })
    expect(screen.getByTestId('dock-rejected')).toHaveTextContent('hook.answers has an empty answer')
    expect(screen.getByTestId('dock-submit')).toBeEnabled()
    expect(screen.getAllByTestId('dock-option').length).toBeGreaterThan(0)
    fireEvent.click(screen.getAllByTestId('dock-option')[0])
    expect(screen.queryByTestId('dock-rejected')).toBeNull()
  })

  it('a card that turns out terminal_only at send time becomes read-only', async () => {
    asks.answerAsk.mockResolvedValue({ ok: false, reason: 'terminal_only' })
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    await act(async () => { fireEvent.click(screen.getByTestId('dock-submit')) })
    expect(screen.getByTestId('dock-open-terminal')).toBeInTheDocument()
    expect(screen.queryByTestId('dock-submit')).toBeNull()
  })
})

describe('改成跟 agent 聊聊', () => {
  it('is offered only when the host lists team.ask_chat.v1', () => {
    useNexHostStore.setState({ byHost: { h: { daemonCapabilities: [] } } } as never)
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    expect(screen.queryByTestId('dock-chat')).toBeNull()
  })

  it('swaps the options for a reply box, validates it, and sends deny + message', async () => {
    asks.replyToAsk.mockResolvedValue({ ok: true })
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    fireEvent.click(screen.getByTestId('dock-chat'))
    expect(screen.queryByTestId('dock-option')).toBeNull()
    fireEvent.click(screen.getByTestId('dock-send-reply'))
    expect(screen.getByTestId('dock-failure')).toHaveTextContent('Nothing to send')
    expect(asks.replyToAsk).not.toHaveBeenCalled()
    fireEvent.change(screen.getByTestId('dock-reply'), { target: { value: '  先別動，我想想  ' } })
    await act(async () => { fireEvent.click(screen.getByTestId('dock-send-reply')) })
    expect(asks.replyToAsk).toHaveBeenCalledWith('h', 'a1', '先別動，我想想')
  })

  it('refuses a reply with characters the daemon would refuse', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    fireEvent.click(screen.getByTestId('dock-chat'))
    fireEvent.change(screen.getByTestId('dock-reply'), { target: { value: 'a‮b' } })
    fireEvent.click(screen.getByTestId('dock-send-reply'))
    expect(screen.getByTestId('dock-failure')).toHaveTextContent('cannot be sent')
    expect(asks.replyToAsk).not.toHaveBeenCalled()
  })

  it('goes back to the options with what was picked kept', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    fireEvent.click(screen.getAllByTestId('dock-option')[0])
    fireEvent.click(screen.getByTestId('dock-chat'))
    fireEvent.click(screen.getByTestId('dock-back'))
    expect(screen.getAllByTestId('dock-option')[0]).toHaveAttribute('data-chosen', 'true')
  })
})

describe('across an unmount (the tab switch)', () => {
  it('the picks, the 其他 text and the page come back with the card', () => {
    const approvals = [approval('a1')]
    const first = render(<QuestionDock ctx={ctxOf(approvals)} />)
    fireEvent.click(option(1))
    next()
    fireEvent.change(screen.getByTestId('dock-other'), { target: { value: '紫' } })
    first.unmount()
    render(<QuestionDock ctx={ctxOf(approvals)} />)
    expect(screen.getByTestId('dock-page')).toHaveTextContent('2/2')
    expect((screen.getByTestId('dock-other') as HTMLInputElement).value).toBe('紫')
    prev()
    expect(option(1)).toHaveAttribute('data-chosen', 'true')
  })

  it.each([
    ['other question texts', [{ question: '新一？', options: [{ label: '甲案' }, { label: '乙案' }] }, { question: '新二？', options: [{ label: '紅' }] }]],
    ['one other option text', [
      { question: '先做哪個方案？', multiSelect: false, options: [{ label: '甲案' }, { label: '丙案' }] },
      { question: '要哪些顏色？', multiSelect: true, options: [{ label: '紅' }, { label: '綠' }] },
    ]],
  ])('the same id, as many questions, but %s: the first question, nothing picked', (_, questions) => {
    const first = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    fireEvent.click(option(0))
    next()
    first.unmount()
    render(<QuestionDock ctx={ctxOf([approval('a1', {}, { questions })])} />)
    expect(screen.getByTestId('dock-page')).toHaveTextContent('1/2')
    expect(screen.getAllByTestId('dock-option').every((el) => el.getAttribute('data-chosen') === 'false')).toBe(true)
  })

  it('a reply being written comes back too', () => {
    const approvals = [approval('a1')]
    const first = render(<QuestionDock ctx={ctxOf(approvals)} />)
    fireEvent.click(screen.getByTestId('dock-chat'))
    fireEvent.change(screen.getByTestId('dock-reply'), { target: { value: '寫到一半' } })
    first.unmount()
    render(<QuestionDock ctx={ctxOf(approvals)} />)
    expect((screen.getByTestId('dock-reply') as HTMLTextAreaElement).value).toBe('寫到一半')
  })
})

describe('one question at a time', () => {
  it('numbers the page, and says it in words', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    expect(screen.getByTestId('dock-page')).toHaveTextContent('1/2')
    expect(screen.getByTestId('dock-page')).toHaveAttribute('aria-label', 'Question 1 of 2')
    fireEvent.click(option(0))
    next()
    expect(screen.getByTestId('dock-page')).toHaveTextContent('2/2')
    expect(screen.getByTestId('dock-card')).not.toHaveTextContent('先做哪個方案？')
  })

  it('has 上一題 after the first, 下一題 before the last, and send only on the last', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    expect(screen.queryByTestId('dock-prev')).toBeNull()
    expect(screen.queryByTestId('dock-submit')).toBeNull()
    expect(screen.getByTestId('dock-next')).toBeDisabled()
    fireEvent.change(screen.getByTestId('dock-other'), { target: { value: '  ' } })
    expect(screen.getByTestId('dock-next')).toBeDisabled()
    fireEvent.change(screen.getByTestId('dock-other'), { target: { value: '都好' } })
    expect(screen.getByTestId('dock-next')).toBeEnabled()
    next()
    expect(screen.getByTestId('dock-prev')).toBeEnabled()
    expect(screen.queryByTestId('dock-next')).toBeNull()
    expect(screen.getByTestId('dock-submit')).toBeInTheDocument()
  })

  it('a card of one question has no page and no paging buttons', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1', {}, { questions: [{ question: 'q?', options: [{ label: 'o' }] }] })])} />)
    for (const id of ['dock-page', 'dock-prev', 'dock-next']) expect(screen.queryByTestId(id)).toBeNull()
    expect(screen.getByTestId('dock-submit')).toBeInTheDocument()
  })

  it('cannot turn the page while sending', () => {
    asks.answerAsk.mockReturnValue(new Promise(() => {}))
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    fireEvent.click(screen.getByTestId('dock-submit'))
    expect(screen.getByTestId('dock-prev')).toBeDisabled()
  })

  it.each([
    ['a network failure', { ok: false, reason: 'network' }, 'dock-failure'],
    ['a refusal', { ok: false, reason: 'rejected', message: 'no' }, 'dock-rejected'],
  ])('after %s the card stays on the last question with the answers', async (_, result, shown) => {
    asks.answerAsk.mockResolvedValue(result)
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    await act(async () => { fireEvent.click(screen.getByTestId('dock-submit')) })
    expect(screen.getByTestId(shown)).toBeInTheDocument()
    expect(screen.getByTestId('dock-page')).toHaveTextContent('2/2')
    expect(option(0)).toHaveAttribute('data-chosen', 'true')
    expect(option(1)).toHaveAttribute('data-chosen', 'true')
  })

  const listsAll = () => {
    expect(screen.getAllByTestId('dock-question')).toHaveLength(2)
    for (const id of ['dock-page', 'dock-prev', 'dock-next']) expect(screen.queryByTestId(id)).toBeNull()
  }

  it('a card read-only from the start lists every question', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1', {}, { terminal_only: true })])} />)
    listsAll()
  })

  it('a card that turns read-only at send time lists every question', async () => {
    asks.answerAsk.mockResolvedValue({ ok: false, reason: 'terminal_only' })
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    await act(async () => { fireEvent.click(screen.getByTestId('dock-submit')) })
    listsAll()
  })
})

describe('a question replaced and asked again', () => {
  it('A, then B untouched, then A: the card is blank', () => {
    const other = approval('a1', {}, { questions: [{ question: '新？', options: [{ label: 'o' }] }] })
    const view = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    fireEvent.click(option(0))
    next()
    view.rerender(<QuestionDock ctx={ctxOf([other])} />)
    view.rerender(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    expect(screen.getByTestId('dock-page')).toHaveTextContent('1/2')
    expect(screen.getAllByTestId('dock-option').every((el) => el.getAttribute('data-chosen') === 'false')).toBe(true)
  })
})

describe('the send lock follows the approval, not the card', () => {
  it('a card redrawn with other options while sending stays locked until the send has its result', async () => {
    let finish: (v: unknown) => void = () => {}
    asks.answerAsk.mockReturnValue(new Promise((r) => { finish = r }))
    const view = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    fireEvent.click(screen.getByTestId('dock-submit'))
    const redrawn = [
      { question: '先做哪個方案？', options: [{ label: '甲案' }, { label: '丙案' }] },
      { question: '要哪些顏色？', multiSelect: true, options: [{ label: '紅' }] },
    ]
    view.rerender(<QuestionDock ctx={ctxOf([approval('a1', {}, { questions: redrawn })])} />)
    expect(screen.getByTestId('dock-page')).toHaveTextContent('1/2')
    for (const el of screen.getAllByTestId('dock-option')) expect(el).toBeDisabled()
    expect(screen.getByTestId('dock-other')).toBeDisabled()
    expect(screen.getByTestId('dock-next')).toBeDisabled()
    expect(screen.getByTestId('dock-chat')).toBeDisabled()
    await act(async () => { finish({ ok: false, reason: 'network' }) })
    for (const el of screen.getAllByTestId('dock-option')) expect(el).toBeEnabled()
    fireEvent.click(option(0))
    expect(screen.getByTestId('dock-next')).toBeEnabled()
  })
})

// A dropped WebSocket empties the approvals (useConversationStore onClose); the next snapshot brings the open ones back.
describe('a connection lost during a send', () => {
  const lose = () => {
    let finish: (v: unknown) => void = () => {}
    asks.answerAsk.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const view = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    fireEvent.click(screen.getByTestId('dock-submit'))
    view.rerender(<QuestionDock ctx={ctxOf([], { approvalsKnown: false })} />)
    return { back: () => view.rerender(<QuestionDock ctx={ctxOf([approval('a1')])} />), fail: () => act(async () => finish({ ok: false, reason: 'network' })) }
  }
  const openWithFailure = () => {
    expect(screen.queryByTestId('dock-locked')).toBeNull()
    expect(screen.getByTestId('dock-failure')).toHaveTextContent('Connection lost')
    expect(option(0)).toBeEnabled()
  }

  it('the question is back before the send fails: its card says so, with no lock', async () => {
    const { back, fail } = lose()
    back()
    expect(option(0)).toBeDisabled()
    await fail()
    openWithFailure()
  })

  it('the send fails before the question is back: the card says so when it is', async () => {
    const { back, fail } = lose()
    await fail()
    back()
    openWithFailure()
  })
})

describe('a send that went through', () => {
  it('stays ours when the card is touched before the close arrives: no lock', async () => {
    asks.answerAsk.mockResolvedValue({ ok: true })
    const view = render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    await act(async () => { fireEvent.click(screen.getByTestId('dock-submit')) })
    fireEvent.click(option(0))
    view.rerender(<QuestionDock ctx={ctxOf([])} />)
    expect(screen.queryByTestId('question-dock')).toBeNull()
  })
})

describe('the result of a send whose questions were replaced meanwhile (#4416)', () => {
  const one = (question: string) => approval('a1', {}, { questions: [{ question, multiSelect: false, options: [{ label: '甲案' }, { label: '乙案' }] }] })
  /** Sends the first questions' answer, draws the second ones under the same id, then lets the send end with `r`. */
  const replaceWhileSending = async (r: unknown) => {
    let finish: (v: unknown) => void = () => {}
    asks.answerAsk.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const view = render(<QuestionDock ctx={ctxOf([one('舊題？')])} />)
    fireEvent.click(option(0))
    fireEvent.click(screen.getByTestId('dock-submit'))
    view.rerender(<QuestionDock ctx={ctxOf([one('新題？')])} />)
    await act(async () => finish(r))
    expect(screen.getByTestId('dock-card')).toHaveTextContent('新題？')
    return view
  }

  it('a failure is said on the new card, until the reader touches it', async () => {
    await replaceWhileSending({ ok: false, reason: 'network' })
    expect(screen.getByTestId('dock-failure')).toHaveTextContent('Connection lost')
    fireEvent.click(option(0))
    expect(screen.queryByTestId('dock-failure')).toBeNull()
  })

  it('a refusal is said on the new card in the daemon\'s words', async () => {
    await replaceWhileSending({ ok: false, reason: 'rejected', message: 'answers do not match' })
    expect(screen.getByTestId('dock-rejected')).toHaveTextContent('answers do not match')
  })

  it('terminal_only makes the new card read-only without another send', async () => {
    await replaceWhileSending({ ok: false, reason: 'terminal_only' })
    expect(screen.getByTestId('dock-terminal-only')).toBeInTheDocument()
    expect(screen.queryByTestId('dock-submit')).toBeNull()
  })

  it('a result already shown does not come back with its questions (A, B, A)', async () => {
    asks.answerAsk.mockResolvedValue({ ok: false, reason: 'terminal_only' })
    const view = render(<QuestionDock ctx={ctxOf([one('舊題？')])} />)
    fireEvent.click(option(0))
    await act(async () => { fireEvent.click(screen.getByTestId('dock-submit')) })
    expect(screen.getByTestId('dock-terminal-only')).toBeInTheDocument()
    view.rerender(<QuestionDock ctx={ctxOf([one('新題？')])} />)
    view.rerender(<QuestionDock ctx={ctxOf([one('舊題？')])} />)
    expect(screen.queryByTestId('dock-terminal-only')).toBeNull()
  })

  it.each([{ ok: false, reason: 'network' }, { ok: false, reason: 'terminal_only' }])('a result already shown ($reason) stays with its questions: the ones that come after start clean', async (r) => {
    asks.answerAsk.mockResolvedValue(r)
    const view = render(<QuestionDock ctx={ctxOf([one('舊題？')])} />)
    fireEvent.click(option(0))
    await act(async () => { fireEvent.click(screen.getByTestId('dock-submit')) })
    view.rerender(<QuestionDock ctx={ctxOf([one('新題？')])} />)
    expect(screen.queryByTestId('dock-failure')).toBeNull()
    expect(screen.queryByTestId('dock-terminal-only')).toBeNull()
    expect(screen.getByTestId('dock-submit')).toBeInTheDocument()
  })
})

describe('a tall card scrolls its content only (jsdom measures nothing: the structure)', () => {
  const inScroll = (id: string) => screen.getByTestId('dock-scroll').contains(screen.getAllByTestId(id)[0])
  const outside = (...ids: string[]) => { for (const id of ids) expect(inScroll(id)).toBe(false) }

  it('a question is inside; the title, the failure and the buttons are not', async () => {
    asks.answerAsk.mockResolvedValue({ ok: false, reason: 'network' })
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    await act(async () => { fireEvent.click(screen.getByTestId('dock-submit')) })
    expect(inScroll('dock-question')).toBe(true)
    outside('dock-page', 'dock-failure', 'dock-submit', 'dock-terminal')
  })

  it('the read-only list is inside', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1', {}, { terminal_only: true })])} />)
    expect(inScroll('dock-question')).toBe(true)
    outside('dock-open-terminal')
  })

  it('the reply box is inside', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    fireEvent.click(screen.getByTestId('dock-chat'))
    expect(inScroll('dock-reply')).toBe(true)
    outside('dock-send-reply', 'dock-back')
  })

  it('only the scroll box gives way: everything around it keeps its height', () => {
    asks.answerAsk.mockResolvedValue({ ok: true })
    render(<QuestionDock ctx={ctxOf([approval('a1'), approval('a2')])} />)
    expect(screen.getByTestId('question-dock').className).toContain('flex min-h-0 flex-col')
    expect(screen.getByTestId('dock-card').className).toContain('flex min-h-0 flex-col')
    expect(screen.getByTestId('dock-scroll').className).toContain('min-h-0 overflow-y-auto')
    for (const el of [...screen.getByTestId('dock-card').children, screen.getByTestId('dock-more')]) {
      if (el !== screen.getByTestId('dock-scroll')) expect(el.className).toContain('shrink-0')
    }
  })

  it('a long refusal is clamped, with the whole of it on hover', async () => {
    asks.answerAsk.mockResolvedValue({ ok: false, reason: 'rejected', message: 'the whole message' })
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    pickAll()
    await act(async () => { fireEvent.click(screen.getByTestId('dock-submit')) })
    outside('dock-rejected')
    expect(screen.getByTestId('dock-rejected')).toHaveAttribute('title', 'the whole message')
    expect(screen.getByTestId('dock-rejected').className).toContain('line-clamp-3')
  })
})

describe('focus after turning the page', () => {
  const withOutside = (approvals: ConversationApproval[]) => <><input data-testid="outside" /><QuestionDock ctx={ctxOf(approvals)} /></>
  const focusOutside = () => screen.getByTestId('outside').focus()

  it('goes to the first option of the question turned to, forth and back', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    fireEvent.click(option(0))
    next()
    expect(document.activeElement).toBe(option(0))
    prev()
    expect(document.activeElement).toBe(option(0))
    expect(option(0)).toHaveTextContent('甲案')
  })

  it('does not scroll the new question away from its top', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    fireEvent.click(option(0))
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    next()
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true })
    focus.mockRestore()
  })

  it('goes to the question itself when the first option is below what can be seen', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1')])} />)
    fireEvent.click(option(0))
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { bottom: this.dataset.testid === 'dock-option' ? 100 : 0 } as DOMRect
    })
    next()
    rect.mockRestore()
    expect(document.activeElement).toBe(screen.getByTestId('dock-question'))
  })

  it('goes to 其他 when the question has no option', () => {
    render(<QuestionDock ctx={ctxOf([approval('a1', {}, { questions: [{ question: '一？', options: [{ label: '是' }] }, { question: '二？', options: [] }] })])} />)
    fireEvent.click(option(0))
    next()
    expect(document.activeElement).toBe(screen.getByTestId('dock-other'))
  })

  it('is not taken by a card that comes back on a later question', () => {
    const first = render(withOutside([approval('a1')]))
    fireEvent.click(option(0))
    next()
    first.unmount()
    const view = render(<><input data-testid="outside" /></>)
    focusOutside()
    view.rerender(withOutside([approval('a1')]))
    expect(screen.getByTestId('dock-page')).toHaveTextContent('2/2')
    expect(document.activeElement).toBe(screen.getByTestId('outside'))
  })

  it('is not taken when the same id is asked anew', () => {
    const view = render(withOutside([approval('a1')]))
    fireEvent.click(option(0))
    next()
    focusOutside()
    view.rerender(withOutside([approval('a1', {}, { questions: [{ question: '新？', options: [{ label: 'o' }] }] })]))
    expect(document.activeElement).toBe(screen.getByTestId('outside'))
  })
})
