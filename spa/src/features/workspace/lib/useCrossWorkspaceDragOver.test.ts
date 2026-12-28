import { describe, it, expect, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import type { DragOverEvent } from '@dnd-kit/core'
import { useCrossWorkspaceDragOver } from './useCrossWorkspaceDragOver'
import { useWorkspaceStore } from '../store'
import { useTabStore } from '../../../stores/useTabStore'
import { createTab } from '../../../types/tab'

function mockOver(overTabId: string, overWsId: string | null, isPinned = false): DragOverEvent {
  return {
    active: {
      id: 'tA',
      data: { current: { type: 'tab', tabId: 'tA', sourceWsId: 'w1', isPinned } },
      rect: { current: { initial: null, translated: null } },
    } as never,
    over: {
      id: overTabId,
      data: { current: { type: 'tab', tabId: overTabId, sourceWsId: overWsId } },
      rect: {} as never,
      disabled: false,
    } as never,
    delta: { x: 0, y: 0 },
    collisions: null,
    activatorEvent: new Event('pointerdown'),
  } as never
}

beforeEach(() => {
  useWorkspaceStore.setState({
    workspaces: [
      { id: 'w1', name: 'A', tabs: ['tA', 'tB'], activeTabId: 'tA' },
      { id: 'w2', name: 'B', tabs: ['tC'], activeTabId: 'tC' },
    ],
    activeWorkspaceId: 'w1',
  } as never)
})

describe('useCrossWorkspaceDragOver', () => {
  it('moves tA into w2 when hovered over tC', () => {
    const { result } = renderHook(() => useCrossWorkspaceDragOver())
    act(() => result.current(mockOver('tC', 'w2')))
    const wsById = new Map(useWorkspaceStore.getState().workspaces.map((w) => [w.id, w]))
    expect(wsById.get('w1')!.tabs).toEqual(['tB'])
    expect(wsById.get('w2')!.tabs).toEqual(['tA', 'tC'])
  })

  it('does not move pinned tabs', () => {
    const { result } = renderHook(() => useCrossWorkspaceDragOver())
    act(() => result.current(mockOver('tC', 'w2', true)))
    const wsById = new Map(useWorkspaceStore.getState().workspaces.map((w) => [w.id, w]))
    expect(wsById.get('w1')!.tabs).toEqual(['tA', 'tB'])
    expect(wsById.get('w2')!.tabs).toEqual(['tC'])
  })

  it('is a no-op when same workspace', () => {
    const { result } = renderHook(() => useCrossWorkspaceDragOver())
    act(() => result.current(mockOver('tB', 'w1')))
    const wsById = new Map(useWorkspaceStore.getState().workspaces.map((w) => [w.id, w]))
    expect(wsById.get('w1')!.tabs).toEqual(['tA', 'tB'])
  })

  it('debounces: repeated same-target fires move only once', () => {
    const { result } = renderHook(() => useCrossWorkspaceDragOver())
    act(() => result.current(mockOver('tC', 'w2')))
    // After first call the active's sourceWsId is mutated to 'w2' so a second
    // call with the same target should be a same-workspace no-op.
    act(() => result.current(mockOver('tC', 'w2')))
    const w2 = useWorkspaceStore.getState().workspaces.find((w) => w.id === 'w2')!
    expect(w2.tabs.filter((id) => id === 'tA')).toHaveLength(1)
  })
  it('moves an execution tab to another workspace with its content unchanged', () => {
    const content = { kind: 'execution', executionId: 'ex-1', host: 'h1', mode: 'chat' } as const
    const tab = createTab(content)
    useTabStore.setState({ tabs: { [tab.id]: tab } } as never)
    useWorkspaceStore.setState({
      workspaces: [
        { id: 'w1', name: 'A', tabs: [tab.id, 'tB'], activeTabId: tab.id },
        { id: 'w2', name: 'B', tabs: ['tC'], activeTabId: 'tC' },
      ],
    } as never)
    const ev = mockOver('tC', 'w2')
    const data = ev.active.data.current as { tabId: string }
    data.tabId = tab.id
    const { result } = renderHook(() => useCrossWorkspaceDragOver())
    act(() => result.current(ev))
    const wsById = new Map(useWorkspaceStore.getState().workspaces.map((w) => [w.id, w]))
    expect(wsById.get('w2')!.tabs).toContain(tab.id)
    expect(wsById.get('w1')!.tabs).not.toContain(tab.id)
    expect(useTabStore.getState().tabs[tab.id].layout).toMatchObject({ pane: { content } })
    expect((ev.active.data.current as { sourceWsId: string }).sourceWsId).toBe('w2')
    expect(wsById.get('w2')!.tabs.filter((id) => id === tab.id)).toHaveLength(1)
    // The same hover again inserts nothing more.
    const before = [...wsById.get('w2')!.tabs]
    act(() => result.current(ev))
    expect(useWorkspaceStore.getState().workspaces.find((w) => w.id === 'w2')!.tabs).toEqual(before)
  })
})
