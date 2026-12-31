// A send that has no result yet, across a tab switch (#4416): the dock really unmounts (the real TabContent, keepAliveCount 0), the
// question is still open when the reader comes back, and the answer already on its way is theirs.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { TabContent } from '../TabContent'
import { QuestionDock } from './QuestionDock'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../../lib/module-registry'
import type { AskDecideResult } from '../../lib/conversations/asks'
import { forgetDockDraftsOfPane } from '../../lib/conversations/dock-memory'
import type { ConversationApproval } from '../../lib/conversations/types'
import type { DeckFooterContext } from '../deck/footer-context'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { createTab, type Tab } from '../../types/tab'

const asks = vi.hoisted(() => ({ answerAsk: vi.fn() }))
vi.mock('../../lib/conversations/asks', async (orig) => ({ ...(await orig<typeof import('../../lib/conversations/asks')>()), answerAsk: asks.answerAsk }))

const open: ConversationApproval = {
  id: 'a1', kind: 'hook_ask', state: 'open',
  payload: { tool_use_id: 'toolu_a1', questions: [{ question: '先做哪個方案？', multiSelect: false, options: [{ label: '甲案' }, { label: '乙案' }] }] },
}
let approvals: ConversationApproval[] = [open]
const Dock = ({ pane }: PaneRendererProps) => (
  <QuestionDock ctx={{ paneKey: pane.id, hostId: 'h', sessionId: 's', items: [], idle: false, status: 'waiting', onSwitchToTerminal: () => {}, approvals, approvalsKnown: true, asking: true } as unknown as DeckFooterContext} />
)
const askTab: Tab = { ...createTab({ kind: 'execution', executionId: 'e', host: 'h', mode: 'deck' }), id: 't-ask' }
const otherTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-other' }
const draw = (tab: Tab) => <TabContent activeTab={tab} allTabs={[askTab, otherTab]} />

let finish: (r: AskDecideResult) => Promise<void>
beforeEach(() => {
  cleanup()
  approvals = [open]
  forgetDockDraftsOfPane((askTab.layout as { pane: { id: string } }).pane.id)
  asks.answerAsk.mockReset().mockImplementation(() => new Promise<AskDecideResult>((resolve) => { finish = (r) => act(async () => resolve(r)) }))
  clearModuleRegistry()
  registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: Dock }] })
  registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => <div data-testid="other-tab" /> }] })
  useUISettingsStore.setState({ keepAliveCount: 0 })
  useShownHostsStore.setState({ ids: ['h'] })
})
afterEach(() => cleanup())

/** Picks an answer, sends it, and goes to the other tab before it has a result. */
function sendAndLeave() {
  const view = render(draw(askTab))
  fireEvent.click(screen.getAllByTestId('dock-option')[0])
  fireEvent.click(screen.getByTestId('dock-submit'))
  view.rerender(draw(otherTab))
  expect(screen.queryByTestId('question-dock')).toBeNull() // really unmounted
  return view
}

describe('a send on its way, across a tab switch', () => {
  it('the card is still locked on return and cannot be sent twice; the failure then unlocks it and says so', async () => {
    const view = sendAndLeave()
    view.rerender(draw(askTab))
    expect(screen.getByTestId('dock-submit')).toBeDisabled()
    expect(screen.getAllByTestId('dock-option')[0]).toBeDisabled()
    fireEvent.click(screen.getByTestId('dock-submit'))
    expect(asks.answerAsk).toHaveBeenCalledTimes(1)
    await finish({ ok: false, reason: 'network' })
    expect(screen.getByTestId('dock-submit')).toBeEnabled()
    expect(screen.getByTestId('dock-failure')).toHaveTextContent('Connection lost')
  })

  it('a failure that lands while the reader is away is there on return', async () => {
    const view = sendAndLeave()
    await finish({ ok: false, reason: 'failed' })
    view.rerender(draw(askTab))
    expect(screen.getByTestId('dock-failure')).toBeInTheDocument()
    expect(screen.getByTestId('dock-submit')).toBeEnabled()
  })

  it('the question closing after the return is ours when the send went through: no lock', async () => {
    const view = sendAndLeave()
    view.rerender(draw(askTab))
    approvals = []
    view.rerender(draw(askTab))
    expect(screen.queryByTestId('dock-locked')).toBeNull()
    await finish({ ok: true })
    expect(screen.queryByTestId('question-dock')).toBeNull()
  })

  it('and is not when the send lost: the lock shows', async () => {
    const view = sendAndLeave()
    view.rerender(draw(askTab))
    approvals = []
    view.rerender(draw(askTab))
    await finish({ ok: false, reason: 'changed' })
    expect(screen.getByTestId('dock-locked')).toBeInTheDocument()
  })
})
