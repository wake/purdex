// useWorkspaceWindowActions — a workspace torn off / merged to another window marks its tabs as moving (#2140), so the
// team lifecycle does not read the lead's departure as a close.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useWorkspaceWindowActions } from './useWorkspaceWindowActions'
import { isTabMoving, resetMovingTabs } from '../lib/team/moving-tabs'
import { useTabStore } from '../stores/useTabStore'
import { useWorkspaceStore } from '../stores/useWorkspaceStore'
import { resetTeamStores, seedScene } from '../lib/team/__tests__/team-fixture'
import { useEditorStore } from '../stores/useEditorStore'
import { bufferKey } from '../lib/editor-buffer-key'
import { handOverEditorDrafts, takeBackEditorDrafts } from '../lib/editor-draft-sync'

// Drafts count as not started unless a case says so.
vi.mock('../lib/editor-draft-sync', () => ({
  handOverEditorDrafts: vi.fn((): Promise<void> | undefined => undefined),
  takeBackEditorDrafts: vi.fn(),
}))

beforeEach(() => {
  resetTeamStores()
  resetMovingTabs()
  seedScene({
    members: [],
    tabs: [['lead', null], ['m', null]],
    workspaces: [{ id: 'w1', tabs: ['lead', 'm'] }, { id: 'w2', tabs: [] }],
    activeTabId: 'lead',
  })
})
afterEach(() => {
  vi.mocked(handOverEditorDrafts).mockReset().mockReturnValue(undefined)
  vi.mocked(takeBackEditorDrafts).mockReset()
  useEditorStore.setState({ buffers: {} })
  delete (window as unknown as Record<string, unknown>).electronAPI
})

describe('workspace tear-off / merge', () => {
  it('marks the workspace\'s tabs as moving when it tears off', async () => {
    ;(window as unknown as Record<string, unknown>).electronAPI = { tearOffWorkspace: vi.fn().mockResolvedValue(undefined) }
    const { result } = renderHook(() => useWorkspaceWindowActions())
    await act(async () => { await result.current.handleWsTearOff('w1') })
    expect(Object.keys(useTabStore.getState().tabs)).toEqual([])
    expect(isTabMoving('lead')).toBe(true)
    expect(isTabMoving('m')).toBe(true)
    expect(useWorkspaceStore.getState().workspaces.some((w) => w.id === 'w1')).toBe(false)
  })

  it('marks them when it merges to another window', async () => {
    ;(window as unknown as Record<string, unknown>).electronAPI = { mergeWorkspace: vi.fn().mockResolvedValue(undefined) }
    const { result } = renderHook(() => useWorkspaceWindowActions())
    await act(async () => { await result.current.handleWsMergeTo('w1', 'win-2') })
    expect(isTabMoving('lead')).toBe(true)
  })

  it('marks nothing when the IPC fails (the tabs stay)', async () => {
    ;(window as unknown as Record<string, unknown>).electronAPI = { tearOffWorkspace: vi.fn().mockRejectedValue(new Error('x')) }
    const { result } = renderHook(() => useWorkspaceWindowActions())
    await act(async () => { await result.current.handleWsTearOff('w1') })
    expect(isTabMoving('lead')).toBe(false)
    expect(Object.keys(useTabStore.getState().tabs).sort()).toEqual(['lead', 'm'])
  })
})

describe('workspace move with unsaved text', () => {
  const key = bufferKey({ type: 'inapp' }, '/a.md')
  const api = (over: Record<string, unknown>) => { ;(window as unknown as Record<string, unknown>).electronAPI = over }
  beforeEach(() => {
    const tabs = useTabStore.getState().tabs
    useTabStore.setState({ tabs: { ...tabs, m: { ...tabs.m, layout: { type: 'leaf', pane: { id: 'p1', content: { kind: 'editor', source: { type: 'inapp' }, filePath: '/a.md' } } } } as never } })
    useEditorStore.setState({ buffers: { [key]: { isDirty: true, content: 'typed' } as never } })
  })

  it('the draft is handed over before the IPC; the buffer closes after the move', async () => {
    const order: string[] = []
    vi.mocked(handOverEditorDrafts).mockImplementation((keys) => { order.push(`hand:${keys}`); return Promise.resolve() })
    api({ tearOffWorkspace: vi.fn(async () => { order.push('ipc') }) })
    const { result } = renderHook(() => useWorkspaceWindowActions())
    await act(async () => { await result.current.handleWsTearOff('w1') })
    expect(order).toEqual([`hand:${key}`, 'ipc'])
    expect(useEditorStore.getState().buffers[key]).toBeUndefined()
    expect(takeBackEditorDrafts).not.toHaveBeenCalled()
  })

  it('the IPC fails: the drafts are taken back, the tabs and the buffer stay', async () => {
    vi.mocked(handOverEditorDrafts).mockReturnValue(Promise.resolve())
    api({ mergeWorkspace: vi.fn().mockRejectedValue(new Error('x')) })
    const { result } = renderHook(() => useWorkspaceWindowActions())
    await act(async () => { await result.current.handleWsMergeTo('w1', 'win-2') })
    expect(takeBackEditorDrafts).toHaveBeenCalledWith([key])
    expect(Object.keys(useTabStore.getState().tabs).sort()).toEqual(['lead', 'm'])
    expect(useEditorStore.getState().buffers[key]).toBeDefined()
  })

  it('drafts not started: the move is as before, the buffer is left alone', async () => {
    api({ tearOffWorkspace: vi.fn().mockResolvedValue(undefined) })
    const { result } = renderHook(() => useWorkspaceWindowActions())
    await act(async () => { await result.current.handleWsTearOff('w1') })
    expect(Object.keys(useTabStore.getState().tabs)).toEqual([])
    expect(useEditorStore.getState().buffers[key]).toBeDefined()
    expect(takeBackEditorDrafts).not.toHaveBeenCalled()
  })
})
