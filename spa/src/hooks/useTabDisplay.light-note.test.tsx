// The light note reaches every place that draws a light.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, renderHook, screen, cleanup } from '@testing-library/react'
import { Robot } from '@phosphor-icons/react'
import { useAgentStore } from '../stores/useAgentStore'
import type { AgentStatus, NormalizedEvent } from '../stores/useAgentStore'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { useHostStore } from '../stores/useHostStore'
import { useSessionStore } from '../stores/useSessionStore'
import { useWorkspaceStore } from '../stores/useWorkspaceStore'
import { useI18nStore } from '../stores/useI18nStore'
import { compositeKey } from '../lib/composite-key'
import { useTabStore } from '../stores/useTabStore'
import { useExecutionStore, executionKey } from '../stores/useExecutionStore'
import { useExecutionListStore } from '../stores/useExecutionListStore'
import { useNexHostStore } from '../stores/useNexHostStore'
import { defaultExecutionState } from '../lib/nex/event-reducer'
import { emptyListCache } from '../lib/nex/execution-list-effects'
import type { ExecutionSummary } from '../lib/nex/types'
import { startWorkerAgentProjection } from './useWorkerAgentProjection'
import { execAgentCode } from '../lib/nex/worker-agent-status'
import type { PaneLayout, Tab } from '../types/tab'
import { TabIcon } from '../components/TabIcon'
import { renderInlineTabIcon } from '../features/workspace/lib/renderInlineTabIcon'
import { SortableTab } from '../components/SortableTab'
import { InlineTab } from '../features/workspace/components/InlineTab'
import { HostSessionSection } from '../components/SessionSection'
import { TeamSeatIcon } from '../components/team/TeamSeatIcon'
import { useTabDisplay } from './useTabDisplay'

vi.mock('@dnd-kit/sortable', () => ({
  useSortable: () => ({ attributes: {}, listeners: {}, setNodeRef: vi.fn(), transform: null, transition: null, isDragging: false }),
}))
vi.mock('./useSessionWatch', () => ({ useSessionWatch: vi.fn() }))
vi.mock('../lib/host-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/host-api')>()),
  listSessions: vi.fn().mockResolvedValue([]),
}))

const tmux = (id: string, sessionCode: string): PaneLayout =>
  ({ type: 'leaf', pane: { id, content: { kind: 'tmux-session', hostId: 'h1', sessionCode, mode: 'terminal', cachedName: sessionCode, tmuxInstance: '' } } })
const exec = (id: string, executionId: string): PaneLayout =>
  ({ type: 'leaf', pane: { id, content: { kind: 'execution', executionId, host: 'h1' } } })
const split = (children: PaneLayout[]): PaneLayout =>
  ({ type: 'split', id: 's', direction: 'h', children, sizes: children.map(() => 100 / children.length) })
const tab = (layout: PaneLayout, pinned = false): Tab => ({ id: 't1', pinned, locked: false, createdAt: 0, layout })

const event = (status: string): NormalizedEvent => ({ agent_type: 'cc', status, raw_event_name: 'x', broadcast_ts: 1, outcome: 'interrupted' })
const ck = (code: string) => compositeKey('h1', code)

/** Seeds the store: per session code, its status and whether its last turn was interrupted. */
function seed(seats: Record<string, { status: AgentStatus; interrupted?: boolean }>) {
  const entries = Object.entries(seats)
  useAgentStore.setState({
    statuses: Object.fromEntries(entries.map(([c, s]) => [ck(c), s.status])),
    lastEvents: Object.fromEntries(entries.filter(([, s]) => s.interrupted).map(([c, s]) => [ck(c), event(s.status)])),
    agentTypes: Object.fromEntries(entries.map(([c]) => [ck(c), 'cc'])),
  })
}

beforeEach(() => {
  useAgentStore.setState({ unread: {}, statuses: {}, subagents: {}, agentTypes: {}, oscTitles: {}, lastEvents: {} })
  useHostStore.setState({ runtime: {}, hostOrder: ['h1'], hosts: { h1: { id: 'h1', name: 'h1', ip: '127.0.0.1', port: 7860, order: 0 } } })
  useSessionStore.setState({ sessions: {}, activeHostId: null, activeCode: null })
  useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: null })
  useUISettingsStore.setState({ tabIndicatorStyle: 'badge' })
  useI18nStore.setState({ t: (k: string) => k })
})
let stop: (() => void) | undefined
afterEach(() => { cleanup(); stop?.(); stop = undefined })

describe('useTabDisplay — light note', () => {
  it('a running pane beats an interrupted one: no note', () => {
    seed({ a: { status: 'running' }, b: { status: 'idle', interrupted: true } })
    const { result } = renderHook(() => useTabDisplay(tab(split([tmux('p1', 'a'), tmux('p2', 'b')]))))
    expect(result.current.agentStatus).toBe('running')
    expect(result.current.lightNote).toBeUndefined()
  })

  it('both idle: the representative (primary) pane\'s note is the tab\'s', () => {
    seed({ a: { status: 'idle', interrupted: true }, b: { status: 'idle' } })
    const { result } = renderHook(() => useTabDisplay(tab(split([tmux('p1', 'a'), tmux('p2', 'b')]))))
    expect(result.current.lightNote?.kind).toBe('interrupted')
  })

  it('a secondary representative pane gives its own note, not the primary one\'s', () => {
    seed({ a: { status: 'idle', interrupted: true }, b: { status: 'error' } })
    useAgentStore.setState((s) => ({ lastEvents: { ...s.lastEvents, [ck('b')]: { ...event('error'), outcome: 'failed', failure: { kind: 'rate_limit', message: '' } } } }))
    const { result } = renderHook(() => useTabDisplay(tab(split([tmux('p1', 'a'), tmux('p2', 'b')]))))
    expect(result.current.lightNote).toEqual({ kind: 'failed', reason: 'rate_limit', message: '' })
  })

  // A worker's event is written by the real projection: a truncated list without its row, so the live entry
  // (whose last turn was interrupted) is the source.
  function projectInterruptedWorker(layout: PaneLayout) {
    useNexHostStore.setState({ ensure: async () => {} })
    useExecutionListStore.setState({
      subscribe: () => () => {},
      byHost: { h1: { ...emptyListCache(), phase: 'ready', truncated: true, complete: false, items: [] } },
    })
    useExecutionStore.setState({ executions: { [executionKey('h1', 'e1')]: {
      ...defaultExecutionState(),
      summary: { id: 'e1', state: 'idle', provider: 'claude', archived: false, updated_at: 5 } as ExecutionSummary,
      turnStarts: [0],
      turnMeta: [{ startAt: 1, endAt: 2, outcome: 'interrupted' }] as never,
    } } })
    useTabStore.setState({ tabs: { t1: tab(layout) } })
    stop = startWorkerAgentProjection()
  }

  it('a worker tab whose last turn was interrupted shows no square', () => {
    projectInterruptedWorker(exec('p1', 'e1'))
    const { result } = renderHook(() => useTabDisplay(tab(exec('p1', 'e1'))))
    expect(result.current.agentStatus).toBe('idle')
    expect(result.current.lightNote).toBeUndefined()
  })

  it('a worker representative pane takes no note from an interrupted tmux pane', () => {
    seed({ a: { status: 'idle', interrupted: true } })
    const layout = split([exec('p1', 'e1'), tmux('p2', 'a')])
    projectInterruptedWorker(layout)
    const workerKey = ck(execAgentCode('e1'))
    useAgentStore.setState({ subagents: { [workerKey]: [{ id: 'w', type: 'cc', started_at: 0, source_pid: 0, source_start_time: '' }] } })
    const { result } = renderHook(() => useTabDisplay(tab(layout)))
    expect(result.current.subagentRefs.map((r) => r.id)).toEqual(['w']) // the worker really is the representative
    expect(result.current.agentStatus).toBe('idle')
    expect(result.current.lightNote).toBeUndefined()
  })
})

describe('the square is drawn everywhere', () => {
  const icon = { IconComponent: Robot, agentStatus: 'idle' as const, isActive: false, subagentRefs: [], isUnread: false, lightNote: { kind: 'interrupted' } as const }
  const styles = ['dot', 'iconDot', 'badge'] as const

  it.each(styles)('TabIcon, %s', (style) => {
    render(<TabIcon {...icon} tabIndicatorStyle={style} iconSize={14} />)
    expect(screen.getByTestId('tab-status-interrupted')).toBeTruthy()
  })

  it.each(styles)('renderInlineTabIcon, %s', (style) => {
    render(<>{renderInlineTabIcon({ ...icon, tabIndicatorStyle: style })}</>)
    expect(screen.getByTestId('tab-status-interrupted')).toBeTruthy()
  })

  it('renderInlineTabIcon, avatar', () => {
    render(<>{renderInlineTabIcon({ ...icon, tabIndicatorStyle: 'badge', avatar: <span /> })}</>)
    expect(screen.getByTestId('tab-status-interrupted')).toBeTruthy()
  })

  const handlers = { isActive: false, onSelect: vi.fn(), onClose: vi.fn(), onMiddleClick: vi.fn(), onContextMenu: vi.fn() }

  it.each([false, true])('SortableTab (pinned: %s)', (pinned) => {
    seed({ a: { status: 'idle', interrupted: true } })
    render(<SortableTab tab={tab(tmux('p1', 'a'), pinned)} pinned={pinned} {...handlers} />)
    expect(screen.getByTestId('tab-status-interrupted')).toBeTruthy()
  })

  it('InlineTab', () => {
    seed({ a: { status: 'idle', interrupted: true } })
    render(<InlineTab tab={tab(tmux('p1', 'a'))} {...handlers} sourceWsId={null} />)
    expect(screen.getByTestId('tab-status-interrupted')).toBeTruthy()
  })

  it('SessionSection', () => {
    seed({ a: { status: 'idle', interrupted: true } })
    useSessionStore.setState({ sessions: { h1: [{ code: 'a', name: 'a', mode: 'terminal' }] } } as never)
    useHostStore.setState({ runtime: { h1: { status: 'connected' } } } as never)
    render(<HostSessionSection hostId="h1" onSelect={vi.fn()} />)
    expect(screen.getByTestId('tab-status-interrupted')).toBeTruthy()
  })

  it.each([['icon', undefined], ['avatar', <span key="a" />]] as const)('TeamSeatIcon, %s', (_name, avatar) => {
    seed({ a: { status: 'idle', interrupted: true } })
    render(<TeamSeatIcon hostId="h1" sessionCode="a" avatar={avatar} />)
    expect(screen.getByTestId('tab-status-interrupted')).toBeTruthy()
  })
})
