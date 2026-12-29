import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useNotificationDispatcher } from './useNotificationDispatcher'
import { __resetDebounceStateForTests } from '../lib/notification-gate'
import { STORAGE_KEYS } from '../lib/storage'
import { useAgentStore } from '../stores/useAgentStore'
import type { NormalizedEvent } from '../stores/useAgentStore'
import { useTabStore } from '../stores/useTabStore'
import { useSessionStore } from '../stores/useSessionStore'
import { useNotificationSettingsStore } from '../stores/useNotificationSettingsStore'

// The person pressed stop: the event of each agent's interrupt raises no desktop notification and no unread.

const H = 'host-a'
const CODE = 'aigora4'
const CK = `${H}:${CODE}`

function ev(over: Partial<NormalizedEvent>): NormalizedEvent {
  return { agent_type: 'codex', status: 'idle', raw_event_name: 'PdxStop', broadcast_ts: 2, ...over }
}

describe('an interrupted turn: no desktop notification, no unread', () => {
  let showNotification: ReturnType<typeof vi.fn>

  beforeEach(() => {
    __resetDebounceStateForTests()
    localStorage.setItem(STORAGE_KEYS.NOTIFICATION_SEEN, JSON.stringify({ [CK]: 1 }))
    useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null, visitHistory: [] })
    useAgentStore.setState({ lastEvents: {}, statuses: { [CK]: 'running' }, unread: {}, subagents: {}, models: {}, agentTypes: {} })
    useNotificationSettingsStore.setState({ agents: {} })
    for (const agent of ['cc', 'codex', 'opencode']) useNotificationSettingsStore.getState().setNotifyWithoutTab(agent, true)
    useSessionStore.setState({ sessions: {}, activeHostId: null, activeCode: null })
    showNotification = vi.fn()
    Object.defineProperty(window, 'electronAPI', { value: { showNotification }, writable: true, configurable: true })
  })

  afterEach(() => {
    Object.defineProperty(window, 'electronAPI', { value: undefined, writable: true, configurable: true })
  })

  function receive(event: NormalizedEvent) {
    const { unmount } = renderHook(() => useNotificationDispatcher())
    useAgentStore.getState().handleNormalizedEvent(H, CODE, event)
    unmount()
  }

  it('control: a plain Stop notifies and marks unread', () => {
    receive(ev({}))
    expect(showNotification).toHaveBeenCalledTimes(1)
    expect(useAgentStore.getState().unread[CK]).toBe(true)
  })

  it.each([
    ['Claude (mod)', { agent_type: 'cc', raw_event_name: 'mod' }],
    ['Codex', { agent_type: 'codex', raw_event_name: 'PdxInterrupt' }],
    ['OpenCode', { agent_type: 'opencode', raw_event_name: 'PdxStopFailure', detail: { notification_silent: true } }],
  ])('%s interrupt neither notifies nor marks unread', (_name, over) => {
    receive(ev({ ...over, outcome: 'interrupted' }))
    expect(showNotification).not.toHaveBeenCalled()
    expect(useAgentStore.getState().unread[CK]).toBeUndefined()
    expect(useAgentStore.getState().statuses[CK]).toBe('idle')
  })
})

describe('a stale running event (stale_ms)', () => {
  it('notifies nobody, marks nothing unread, keeps the local receive time, and the next event drops it', () => {
    localStorage.setItem(STORAGE_KEYS.NOTIFICATION_SEEN, JSON.stringify({ [CK]: 1 }))
    useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null, visitHistory: [] })
    useAgentStore.setState({ lastEvents: {}, statuses: { [CK]: 'running' }, unread: {} })
    const showNotification = vi.fn()
    Object.defineProperty(window, 'electronAPI', { value: { showNotification }, writable: true, configurable: true })
    vi.useFakeTimers({ now: 5000 })
    const { unmount } = renderHook(() => useNotificationDispatcher())
    const apply = useAgentStore.getState().applyAgentSnapshot
    apply(H, [{ session: CODE, event: ev({ status: 'running', raw_event_name: 'stale', stale_ms: 7 }) }])
    expect(useAgentStore.getState().lastEvents[CK].received_at).toBe(5000)
    expect(showNotification).not.toHaveBeenCalled()
    expect(useAgentStore.getState().unread[CK]).toBeUndefined()
    const fresh = ev({ status: 'running', raw_event_name: 'PdxPreToolUse', broadcast_ts: 3 })
    useAgentStore.getState().applyHookEvent(H, CODE, fresh)
    expect(useAgentStore.getState().lastEvents[CK]).toBe(fresh)
    unmount()
    vi.useRealTimers()
    Object.defineProperty(window, 'electronAPI', { value: undefined, writable: true, configurable: true })
  })
})
