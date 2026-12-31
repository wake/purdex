// A dropped connection is not a closed question (#4529): the real store (a fake socket under it), the real footer context and the real
// TabContent with keepAliveCount 0. While the connection is away the approvals are unknown; only the next `approvals.snapshot` tells.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { TabContent } from '../TabContent'
import { footerContext } from '../deck/footer-context'
import { QuestionDock } from './QuestionDock'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../../lib/module-registry'
import type { AskDecideResult } from '../../lib/conversations/asks'
import { forgetDockDraftsOfPane } from '../../lib/conversations/dock-memory'
import type { ConversationApproval, ConversationItem, Frame } from '../../lib/conversations/types'
import type { ConversationSocketOptions } from '../../lib/conversations/ws'
import { resetConversationStore, selectConversation, useConversationStore } from '../../stores/useConversationStore'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { createTab, type Tab } from '../../types/tab'

const asks = vi.hoisted(() => ({ answerAsk: vi.fn() }))
vi.mock('../../lib/conversations/asks', async (orig) => ({ ...(await orig<typeof import('../../lib/conversations/asks')>()), answerAsk: asks.answerAsk }))
const header = { title: 'T', status: 'waiting', backend: 'terminal', live: true }
vi.mock('../../lib/conversations/api', async (orig) => ({
  ...(await orig<typeof import('../../lib/conversations/api')>()),
  fetchConversationSnapshot: async () => ({
    conversation: { key: { host_id: 'h', provider: 'claude', session_id: 's' }, backend: 'terminal', provider: 'claude', title: 'T', status: 'waiting', capabilities: { source: 'transcript' }, turns: [] },
    header, window: { first_index: 0, last_index: 0, total_turns: 0, has_more_before: false }, cursor: 'e:1',
  }),
  fetchConversationIncrement: async () => ({ kind: 'changes', increment: { changes: [], header, cursor: 'e:2' } }),
}))
const socks = vi.hoisted(() => ({ list: [] as ConversationSocketOptions[] }))
vi.mock('../../lib/conversations/ws', () => ({ openConversationSocket: (o: ConversationSocketOptions) => { socks.list.push(o); return { close: () => {} } } }))

const question: ConversationApproval = {
  id: 'a1', kind: 'hook_ask', state: 'open',
  payload: { tool_use_id: 'toolu_a1', questions: [{ question: '先做哪個方案？', multiSelect: false, options: [{ label: '甲案' }, { label: '乙案' }] }] },
}
const terminalAnswer = { type: 'step', id: 'toolu_a1', at: 1, index: 0, kind: 'other', tool: 'AskUserQuestion', status: 'done', summary: 'q', started_at: 1, input: null, question: { questions: [], answers: [['乙案']] } } as unknown as ConversationItem

let items: ConversationItem[] = []
function Dock({ pane }: PaneRendererProps) {
  const doc = useConversationStore(selectConversation('h', 's'))?.doc
  return doc ? <QuestionDock ctx={footerContext(pane.id, 'h', 's', doc, items, () => {})} /> : null
}
const askTab: Tab = { ...createTab({ kind: 'execution', executionId: 'e', host: 'h', mode: 'deck' }), id: 't-ask' }
const otherTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-other' }
const draw = (tab: Tab) => <TabContent activeTab={tab} allTabs={[askTab, otherTab]} />

const frame = (type: string, value: unknown) => act(async () => { socks.list.at(-1)!.onFrame({ type, seq: 1, value } as Frame) })
const drop = () => act(async () => { socks.list.at(-1)!.onClose({ gap: false } as never) })
/** The next connection is up and says something, but not yet which questions are open. */
const reconnect = async () => {
  const before = socks.list.length
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
  expect(socks.list).toHaveLength(before + 1)
  await frame('conversation.header', { header, cursor: 'e:2' })
  expect(selectConversation('h', 's')(useConversationStore.getState())?.status).toBe('live')
}
const openQuestions = (list: ConversationApproval[]) => frame('approvals.snapshot', { approvals: list })
const other = () => screen.getByTestId('dock-other')

beforeEach(async () => {
  cleanup()
  vi.useFakeTimers()
  items = []
  socks.list = []
  asks.answerAsk.mockReset()
  forgetDockDraftsOfPane((askTab.layout as { pane: { id: string } }).pane.id)
  resetConversationStore()
  clearModuleRegistry()
  registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: Dock }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div data-testid="other-tab" /> }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: ['h'] })
  await act(async () => { useConversationStore.getState().acquire('h', 's'); await vi.advanceTimersByTimeAsync(0) })
  await openQuestions([question])
})
afterEach(() => { cleanup(); resetConversationStore(); vi.useRealTimers() })

describe('a question over a dropped connection', () => {
  it('nothing says it changed meanwhile, and what was typed is there when it is back', async () => {
    render(draw(askTab))
    fireEvent.change(other(), { target: { value: '丙案' } })
    await drop()
    expect(screen.queryByTestId('dock-locked')).toBeNull()
    await reconnect()
    expect(screen.queryByTestId('dock-locked')).toBeNull()
    await openQuestions([question])
    expect(screen.queryByTestId('dock-locked')).toBeNull()
    expect(other()).toHaveValue('丙案')
  })

  it('dropped, left, returned, reconnected: the picked option and the lock of the send are there', async () => {
    let finish: (r: AskDecideResult) => void = () => {}
    asks.answerAsk.mockReturnValue(new Promise<AskDecideResult>((resolve) => { finish = resolve }))
    const view = render(draw(askTab))
    fireEvent.click(screen.getAllByTestId('dock-option')[0])
    const picked = screen.getAllByTestId('dock-option')[0].outerHTML
    fireEvent.click(screen.getByTestId('dock-submit'))
    await drop()
    view.rerender(draw(otherTab))
    expect(screen.getByTestId('other-tab')).toBeInTheDocument()
    view.rerender(draw(askTab))
    await reconnect()
    await openQuestions([question])
    expect(screen.queryByTestId('dock-locked')).toBeNull()
    expect(screen.getByTestId('dock-submit')).toBeDisabled()
    await act(async () => finish({ ok: false, reason: 'network' }))
    expect(screen.getByTestId('dock-failure')).toBeInTheDocument()
    expect(screen.getByTestId('dock-submit')).toBeEnabled()
    expect(screen.getAllByTestId('dock-option')[0].outerHTML).toBe(picked)
  })

  it('a send that fails while the connection is away does not say the question changed', async () => {
    render(draw(askTab))
    fireEvent.click(screen.getAllByTestId('dock-option')[0])
    let finish: (r: AskDecideResult) => void = () => {}
    asks.answerAsk.mockReturnValue(new Promise<AskDecideResult>((resolve) => { finish = resolve }))
    fireEvent.click(screen.getByTestId('dock-submit'))
    await drop()
    await act(async () => finish({ ok: false, reason: 'network' }))
    expect(screen.queryByTestId('dock-locked')).toBeNull()
  })

  it('closed while the connection was away: the lock once the open questions are known', async () => {
    render(draw(askTab))
    await drop()
    await reconnect()
    expect(screen.queryByTestId('dock-locked')).toBeNull()
    await openQuestions([])
    expect(screen.getByTestId('dock-locked')).toBeInTheDocument()
  })

  it('answered in the terminal while the connection was away: the note', async () => {
    render(draw(askTab))
    await drop()
    await reconnect()
    items = [terminalAnswer]
    await openQuestions([])
    expect(screen.getByTestId('dock-answered-terminal')).toHaveTextContent('乙案')
  })
})
