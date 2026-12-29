// The right panel (U3 plan D10) from the golden fixtures: a chain (not the whole turn), a full output, a subagent; Esc / ✕;
// the width rule; and the open panel + its scroll across a real tab switch (CLAUDE.md tab-hosted rule).
import type { ReactNode } from 'react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { TabContent } from '../TabContent'
import { FoldContext } from '../room/fold-context'
import { registerModule, clearModuleRegistry, type PaneRendererProps } from '../../lib/module-registry'
import { useUISettingsStore } from '../../stores/useUISettingsStore'
import { useShownHostsStore } from '../../stores/useShownHostsStore'
import { useHostConfigStore } from '../../stores/useHostConfigStore'
import { createTab } from '../../types/tab'
import type { Tab } from '../../types/tab'
import { conversationBinding, clearAllPanels, closePanel, openPanel, panelWidth, readPanel } from '../../lib/conversations/panel-memory'
import { forgetFolds, usePaneFoldStore } from '../../lib/conversations/fold-memory'
import { turnRows } from '../../lib/conversations/turn-row'
import type { ConversationItem, StepItem } from '../../lib/conversations/types'
import { SessionRightPanel } from './SessionRightPanel'
import { clearAllChanges } from '../../lib/git-review/changes-memory'
import { useI18nStore } from '../../stores/useI18nStore'
import pluginSubmit from '../../../../testdata/conversation/v1/cc-transcript/plugin-submit/expected.json'
import outputCaps from '../../../../testdata/conversation/v1/cc-transcript/output-caps/expected.json'
import subagent from '../../../../testdata/conversation/v1/cc-transcript/subagent/expected.json'
import subChild from '../../../../testdata/conversation/v1/cc-transcript/subagent/children/a7a639d97d57c6f43.expected.json'

const gitStatus = vi.hoisted(() => vi.fn())
vi.mock('../../lib/git-review/api', () => ({ fetchGitStatus: gitStatus }))

vi.mock('../file-tree/FileTreePane', () => ({
  FileTreePane: (p: { treeKey: string; paneId: string; hostId: string; sessionCode: string; tmuxInstance: string }) => <div data-testid="file-tree-stub">{`${p.treeKey}|${p.paneId}|${p.hostId}|${p.sessionCode}|${p.tmuxInstance}`}</div>,
}))

const PANE = 'panel-test'
const BIND = conversationBinding('h', 'session-1')
/** The turn of outputCaps that holds a step. */
const turnOf = (stepId: string) => turnsOf(outputCaps).find((t) => t.items.some((i) => i.id === stepId))!.id
type Fx = { conversation: { turns: Array<{ id: string; index: number; items: unknown[] }> } }
const turnsOf = (f: unknown) => (f as Fx).conversation.turns.map((t) => ({ ...t, items: t.items.map((it, index) => ({ ...(it as object), index }) as ConversationItem) }))
const Fold = ({ children }: { children: ReactNode }) => <FoldContext.Provider value={usePaneFoldStore(PANE)}>{children}</FoldContext.Provider>
const mount = (turns: ReturnType<typeof turnsOf>, active = true) => render(<Fold><SessionRightPanel paneKey={PANE} binding={BIND} turns={turns} active={active} visible status="idle" capabilities={undefined} /></Fold>)

// The turn of plugin-submit with two work chains (a step, then text, then another step).
const TWO = 'f3236e8d-7531-41bf-ac48-9950b41aa539'
const twoTurns = () => turnsOf(pluginSubmit)
const runsOfTwo = () => turnRows(twoTurns().find((t) => t.id === TWO)!).runs

const bigStep = (): StepItem & { output: NonNullable<StepItem['output']> } => {
  for (const t of turnsOf(outputCaps)) for (const i of t.items) {
    if (i.type === 'step' && (i as StepItem).output && (i as StepItem).output!.text.length > 500) return i as StepItem & { output: NonNullable<StepItem['output']> }
  }
  throw new Error('fixture step missing')
}

beforeEach(() => { cleanup(); clearAllPanels(); forgetFolds(PANE) })

describe('content', () => {
  it('a chain shows only that chain\'s steps, and its header names the turn and the position', () => {
    const runs = runsOfTwo()
    expect(runs.length).toBeGreaterThanOrEqual(2)
    openPanel(PANE, BIND, { kind: 'chain', turnId: TWO, firstStepId: runs[1].stepIds[0] })
    mount(twoTurns())
    const body = screen.getByTestId('panel-chain')
    const shown = within(body).getAllByTestId(/deck-step-(line|card)|deck-step-task/)
    expect(shown).toHaveLength(runs[1].steps.length)
    expect(screen.getByTestId('panel-title')).toHaveTextContent(`Turn ${twoTurns().find((t) => t.id === TWO)!.index + 1} · work 2 of ${runs.length}`)
  })

  it('a different chain of the same turn shows different steps (it is the chain, not the turn)', () => {
    const runs = runsOfTwo()
    openPanel(PANE, BIND, { kind: 'chain', turnId: TWO, firstStepId: runs[0].stepIds[0] })
    mount(twoTurns())
    expect(screen.getByTestId('panel-title')).toHaveTextContent(/work 1 of/)
    const first = within(screen.getByTestId('panel-chain')).getAllByTestId(/deck-step-(line|card)|deck-step-task/).length
    expect(first).toBe(runs[0].steps.length)
  })

  it('a full output shows every line the step has, not the deck\'s tail', () => {
    const step = bigStep()
    openPanel(PANE, BIND, { kind: 'output', turnId: turnOf(step.id), stepId: step.id })
    mount(turnsOf(outputCaps))
    expect(screen.getByTestId('panel-output-text').textContent).toBe(step.output!.text)
  })

  it('a subagent shows its own steps', () => {
    const turns = turnsOf(subagent)
    const step = turns[0].items.find((i): i is StepItem => i.type === 'step')!
    step.children = (subChild as { items: StepItem['children'] }).items
    openPanel(PANE, BIND, { kind: 'subagent', turnId: turns[0].id, stepId: step.id })
    mount(turns)
    expect(screen.getByTestId('panel-subagent')).toBeInTheDocument()
    expect(screen.getByTestId('panel-title')).toHaveTextContent('Subagent')
    expect(within(screen.getByTestId('panel-subagent')).getAllByTestId(/deck-step/).length).toBeGreaterThan(0)
  })

  it('says so when what it pointed at is gone', () => {
    openPanel(PANE, BIND, { kind: 'chain', turnId: 'no-such-turn', firstStepId: 'x' })
    mount(twoTurns())
    expect(screen.getByTestId('panel-gone')).toBeInTheDocument()
  })

  it('opening 「顯示全部」 from a chain keeps a way back', () => {
    const step = bigStep()
    const turn = turnsOf(outputCaps).find((t) => t.items.some((i) => i.id === step.id))!
    openPanel(PANE, BIND, { kind: 'chain', turnId: turn.id, firstStepId: turnRows(turn).runs.find((r) => r.stepIds.includes(step.id))!.stepIds[0] })
    mount(turnsOf(outputCaps))
    act(() => openPanel(PANE, BIND, { kind: 'output', turnId: turnOf(step.id), stepId: step.id }, { keepBack: true }))
    expect(screen.getByTestId('panel-output')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('panel-back'))
    expect(screen.getByTestId('panel-chain')).toBeInTheDocument()
  })
})

describe('a different conversation in the same pane (/clear, relay, rebuild)', () => {
  const runs = () => runsOfTwo()
  const openOn = () => openPanel(PANE, BIND, { kind: 'chain', turnId: TWO, firstStepId: runs()[0].stepIds[0] })
  const NEXT = conversationBinding('h', 'session-2')

  it('the panel opened under the old session is not shown under the new one, and is dropped from memory', () => {
    openOn()
    const { rerender } = render(<Fold><SessionRightPanel paneKey={PANE} binding={BIND} turns={twoTurns()} active visible status="idle" capabilities={undefined} /></Fold>)
    expect(screen.getByTestId('session-right-panel')).toBeInTheDocument()
    // /clear: the same pane, the same turn and step ids (a fixture replayed), a new session id
    rerender(<Fold><SessionRightPanel paneKey={PANE} binding={NEXT} turns={twoTurns()} active visible status="idle" capabilities={undefined} /></Fold>)
    expect(screen.queryByTestId('session-right-panel')).toBeNull()
    expect(readPanel(PANE)).toBeUndefined()
    // and it does not come back if the old binding returns
    rerender(<Fold><SessionRightPanel paneKey={PANE} binding={BIND} turns={twoTurns()} active visible status="idle" capabilities={undefined} /></Fold>)
    expect(screen.queryByTestId('session-right-panel')).toBeNull()
  })

  it('a panel opened later under the new session works', () => {
    openOn()
    const { rerender } = render(<Fold><SessionRightPanel paneKey={PANE} binding={BIND} turns={twoTurns()} active visible status="idle" capabilities={undefined} /></Fold>)
    rerender(<Fold><SessionRightPanel paneKey={PANE} binding={NEXT} turns={twoTurns()} active visible status="idle" capabilities={undefined} /></Fold>)
    act(() => openPanel(PANE, NEXT, { kind: 'chain', turnId: TWO, firstStepId: runs()[0].stepIds[0] }))
    expect(screen.getByTestId('session-right-panel')).toBeInTheDocument()
  })

  it('a ‹ back target from the old session is not carried into the new one', () => {
    openOn()
    openPanel(PANE, NEXT, { kind: 'output', turnId: TWO, stepId: 'x' }, { keepBack: true })
    expect(readPanel(PANE)?.back).toBeUndefined()
  })
})

describe('closing and width', () => {
  const open = () => openPanel(PANE, BIND, { kind: 'chain', turnId: TWO, firstStepId: runsOfTwo()[0].stepIds[0] })

  it('✕ closes it', () => {
    open(); mount(twoTurns())
    fireEvent.click(screen.getByTestId('panel-close'))
    expect(screen.queryByTestId('session-right-panel')).toBeNull()
    expect(readPanel(PANE)).toBeUndefined()
  })

  it('Esc closes it', () => {
    open(); mount(twoTurns())
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByTestId('session-right-panel')).toBeNull()
  })

  it('Esc typed in a text field is the field\'s, and another key does nothing', () => {
    open()
    render(<Fold><textarea data-testid="box" /><SessionRightPanel paneKey={PANE} binding={BIND} turns={twoTurns()} active visible status="idle" capabilities={undefined} /></Fold>)
    fireEvent.keyDown(screen.getByTestId('box'), { key: 'Escape' })
    fireEvent.keyDown(document.body, { key: 'a' })
    expect(screen.getByTestId('session-right-panel')).toBeInTheDocument()
  })

  it('a pane that is not in front does not close on Esc', () => {
    open(); mount(twoTurns(), false)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.getByTestId('session-right-panel')).toBeInTheDocument()
  })

  it('split view: two panes both have a panel open, Esc closes only the focused one', () => {
    const B = conversationBinding('h', 'session-b')
    openPanel('pane-left', BIND, { kind: 'chain', turnId: TWO, firstStepId: runsOfTwo()[0].stepIds[0] })
    openPanel('pane-right', B, { kind: 'chain', turnId: TWO, firstStepId: runsOfTwo()[0].stepIds[0] })
    const both = (focus: 'left' | 'right') => (
      <Fold>
        <SessionRightPanel paneKey="pane-left" binding={BIND} turns={twoTurns()} active={focus === 'left'} visible status="idle" capabilities={undefined} />
        <SessionRightPanel paneKey="pane-right" binding={B} turns={twoTurns()} active={focus === 'right'} visible status="idle" capabilities={undefined} />
      </Fold>
    )
    const { rerender } = render(both('right'))
    expect(screen.getAllByTestId('session-right-panel')).toHaveLength(2)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(readPanel('pane-right')).toBeUndefined()
    expect(readPanel('pane-left')).toBeDefined()
    expect(screen.getAllByTestId('session-right-panel')).toHaveLength(1)
    // focus moves: the next Esc is the left one's
    rerender(both('left'))
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(readPanel('pane-left')).toBeUndefined()
  })

  it('is 42 % of the pane, never under 320 nor over 640 px', () => {
    expect(panelWidth(1000)).toBe(420)
    expect(panelWidth(500)).toBe(320)
    expect(panelWidth(2000)).toBe(640)
    open(); mount(twoTurns())
    const el = screen.getByTestId('session-right-panel')
    expect([el.style.width, el.style.minWidth, el.style.maxWidth]).toEqual(['42%', '320px', '640px'])
  })

  it('the changes view is 60 % of the pane, never under 320 px, with no upper limit', () => {
    expect(panelWidth(1000, 'changes')).toBe(600)
    expect(panelWidth(400, 'changes')).toBe(320)
    expect(panelWidth(3000, 'changes')).toBe(1800)
    gitStatus.mockReturnValue(new Promise(() => {}))
    openPanel(PANE, BIND, { kind: 'changes' }); mount(twoTurns())
    const el = screen.getByTestId('session-right-panel')
    expect([el.style.width, el.style.minWidth, el.style.maxWidth]).toEqual(['60%', '320px', ''])
  })
})

// The real TabContent: the alive pool keeps nothing (keepAliveCount 0), so the pane unmounts when the tab is left.
const H = 'h'
function PanelPane({ pane }: PaneRendererProps) {
  return <Fold><SessionRightPanel paneKey={pane.id} binding={BIND} turns={twoTurns()} active visible status="idle" capabilities={undefined} /></Fold>
}
const Other = () => <div data-testid="other-tab" />
const paneTab: Tab = { ...createTab({ kind: 'execution', executionId: 'exc_1', host: H }), id: 't-panel' }
const dashTab: Tab = { ...createTab({ kind: 'dashboard' }), id: 't-dash' }
const paneIdOf = (paneTab.layout as { pane: { id: string } }).pane.id

describe('panel across tab switches', () => {
  beforeEach(() => {
    clearModuleRegistry()
    registerModule({ id: 'nex', name: 'Nex', panes: [{ kind: 'execution', component: PanelPane }] })
    registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: Other }] })
    useUISettingsStore.setState({ keepAliveCount: 0 })
    useShownHostsStore.setState({ ids: [H] })
    useHostConfigStore.setState({ byHost: {}, ensureLoaded: async () => {} })
    vi.restoreAllMocks()
  })

  it('is still open, on the same chain and at the same scroll when the reader comes back', () => {
    const all = [paneTab, dashTab]
    const runs = runsOfTwo()
    openPanel(paneIdOf, BIND, { kind: 'chain', turnId: TWO, firstStepId: runs[1].stepIds[0] })
    const { rerender } = render(<TabContent activeTab={paneTab} allTabs={all} />)
    const sc = screen.getByTestId('panel-scroll')
    sc.scrollTop = 123
    fireEvent.scroll(sc)

    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    expect(screen.queryByTestId('session-right-panel')).toBeNull() // really unmounted
    expect(screen.getByTestId('other-tab')).toBeInTheDocument()

    rerender(<TabContent activeTab={paneTab} allTabs={all} />)
    expect(screen.getByTestId('panel-title')).toHaveTextContent(`work 2 of ${runs.length}`)
    expect((screen.getByTestId('panel-scroll') as HTMLElement).scrollTop).toBe(123)
  })

  it('stays closed when it was closed', () => {
    const all = [paneTab, dashTab]
    openPanel(paneIdOf, BIND, { kind: 'chain', turnId: TWO, firstStepId: runsOfTwo()[0].stepIds[0] })
    const { rerender } = render(<TabContent activeTab={paneTab} allTabs={all} />)
    act(() => closePanel(paneIdOf))
    rerender(<TabContent activeTab={dashTab} allTabs={all} />)
    rerender(<TabContent activeTab={paneTab} allTabs={all} />)
    expect(screen.queryByTestId('session-right-panel')).toBeNull()
  })
})

describe('without an outer FoldContext (deck mode puts the panel outside DeckView)', () => {
  it('a chain with an execute output and an edit diff renders instead of throwing', () => {
    const base = { type: 'step', at: 1, started_at: 1, input: {}, status: 'done' } as const
    const items = [
      { ...base, id: 's1', index: 0, kind: 'execute', tool: 'Bash', summary: 'ls', command: { text: 'ls' }, output: { text: 'a\nb', total_lines: 2, total_bytes: 3, truncated: false } },
      { ...base, id: 's2', index: 1, kind: 'edit', tool: 'Edit', summary: '/a', diff: { path: '/a', added: 5, removed: 0, exact: true,
        hunks: [{ old_start: 1, old_lines: 0, new_start: 1, new_lines: 5, lines: ['+1', '+2', '+3', '+4', '+5'] }] } },
    ] as unknown as ConversationItem[]
    const turns = [{ id: 'T', index: 0, items }]
    openPanel(PANE, BIND, { kind: 'chain', turnId: 'T', firstStepId: 's1' })
    render(<SessionRightPanel paneKey={PANE} binding={BIND} turns={turns} active visible status="idle" capabilities={undefined} />)
    expect(screen.getByTestId('panel-chain')).toBeInTheDocument()
    expect(screen.getByTestId('output-toggle')).toBeInTheDocument()
    expect(screen.getByTestId('diff-expand')).toBeInTheDocument()
  })
})

describe('the changes content', () => {
  const CH = { kind: 'changes' } as const
  const step = () => ({ kind: 'chain', turnId: TWO, firstStepId: runsOfTwo()[0].stepIds[0] }) as const
  beforeEach(() => { cleanup(); clearAllPanels(); clearAllChanges(); gitStatus.mockReset().mockReturnValue(new Promise(() => {})) })

  it('is titled 變更 and asks for the status without resolving a step', () => {
    openPanel(PANE, BIND, CH)
    render(<Fold><SessionRightPanel paneKey={PANE} binding={BIND} turns={twoTurns()} active visible status="idle" capabilities={undefined} /></Fold>)
    expect(screen.getByTestId('panel-title')).toHaveTextContent(useI18nStore.getState().t('panel.changes'))
    expect(screen.getByTestId('changes-panel')).toBeInTheDocument()
    expect(gitStatus).toHaveBeenCalledTimes(1)
    expect(gitStatus.mock.calls[0].slice(0, 3)).toEqual(['h', 'session-1', 'uncommitted'])
  })

  it('a pane in front without the focus asks and keeps its panel on Esc; a pane behind does not ask', () => {
    const B = conversationBinding('h', 'session-b')
    openPanel('pane-left', BIND, CH)
    openPanel('pane-right', B, CH)
    render(<Fold>
      <SessionRightPanel paneKey="pane-left" binding={BIND} turns={twoTurns()} active={false} visible status="idle" capabilities={undefined} />
      <SessionRightPanel paneKey="pane-right" binding={B} turns={twoTurns()} active visible={false} status="idle" capabilities={undefined} />
    </Fold>)
    expect(gitStatus.mock.calls.map((c) => c[1])).toEqual(['session-1'])
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(readPanel('pane-left')).toBeDefined()
    expect(readPanel('pane-right')).toBeUndefined()
  })

  it('opened from a step it goes back to that step', () => {
    openPanel(PANE, BIND, step())
    openPanel(PANE, BIND, CH, { keepBack: true })
    render(<Fold><SessionRightPanel paneKey={PANE} binding={BIND} turns={twoTurns()} active visible status="idle" capabilities={undefined} /></Fold>)
    fireEvent.click(screen.getByTestId('panel-back'))
    expect(screen.getByTestId('panel-chain')).toBeInTheDocument()
  })

  it('is dropped when the conversation changes', () => {
    openPanel(PANE, BIND, CH)
    const { rerender } = render(<Fold><SessionRightPanel paneKey={PANE} binding={BIND} turns={twoTurns()} active visible status="idle" capabilities={undefined} /></Fold>)
    rerender(<Fold><SessionRightPanel paneKey={PANE} binding={conversationBinding('h', 'session-2')} turns={twoTurns()} active visible status="idle" capabilities={undefined} /></Fold>)
    expect(screen.queryByTestId('session-right-panel')).toBeNull()
    expect(readPanel(PANE)).toBeUndefined()
  })
})

describe('files', () => {
  it('draws the file tree of the host and session in the panel content, titled Files', () => {
    openPanel(PANE, BIND, { kind: 'files', hostId: 'h', sessionCode: 'code', tmuxInstance: 'i' })
    mount([])
    expect(screen.getByTestId('panel-title')).toHaveTextContent(useI18nStore.getState().t('file_tree.panel_title'))
    expect(screen.getByTestId('file-tree-stub')).toHaveTextContent(`${PANE}|${PANE}|h|code|i`)
  })
})
