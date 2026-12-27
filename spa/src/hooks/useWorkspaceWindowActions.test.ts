// useWorkspaceWindowActions — a workspace torn off / merged to another window marks its tabs as moving (#2140), so the
// team lifecycle does not read the lead's departure as a close.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useWorkspaceWindowActions, resetMovingWorkspaces } from './useWorkspaceWindowActions'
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
  resetMovingWorkspaces()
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

  it('the workspace leaves at once and is not sent until its drafts are handed over; the buffer closes after the move', async () => {
    let written!: () => void
    vi.mocked(handOverEditorDrafts).mockReturnValue(new Promise<void>((r) => { written = r }))
    const tearOffWorkspace = vi.fn().mockResolvedValue(undefined)
    api({ tearOffWorkspace })
    const { result } = renderHook(() => useWorkspaceWindowActions())
    let moving!: Promise<void>
    await act(async () => { moving = result.current.handleWsTearOff('w1'); await Promise.resolve(); await Promise.resolve() })
    expect(handOverEditorDrafts).toHaveBeenCalledWith([key])
    expect(tearOffWorkspace).not.toHaveBeenCalled()
    expect(Object.keys(useTabStore.getState().tabs)).toEqual([]) // nothing more can be typed into it, and a second request finds nothing
    await act(async () => { await result.current.handleWsTearOff('w1') })
    expect(handOverEditorDrafts).toHaveBeenCalledTimes(1)
    expect(useEditorStore.getState().buffers[key]).toBeDefined()
    await act(async () => { written(); await moving })
    expect(tearOffWorkspace).toHaveBeenCalledTimes(1)
    expect(useEditorStore.getState().buffers[key]).toBeUndefined()
    expect(takeBackEditorDrafts).not.toHaveBeenCalled()
  })

  it.each<[string, () => Promise<void>, number]>([
    ['the IPC fails', () => Promise.resolve(), 1],
    ['the drafts cannot be written', () => Promise.reject(new Error('full')), 0],
  ])('%s: the drafts are taken back, the workspace is here again with its tabs and shown, the buffer untouched', async (_what, hand, sends) => {
    vi.mocked(handOverEditorDrafts).mockImplementation(hand)
    // another workspace with a tab of its own: what this window shows while the first is away
    useTabStore.getState().addTab({ ...useTabStore.getState().tabs.lead, id: 'x' })
    useWorkspaceStore.getState().addTabToWorkspace('w2', 'x')
    const mergeWorkspace = vi.fn().mockRejectedValue(new Error('x'))
    api({ mergeWorkspace })
    const order = { tabs: useTabStore.getState().tabOrder, workspaces: useWorkspaceStore.getState().workspaces.map((w) => w.id) }
    const { result } = renderHook(() => useWorkspaceWindowActions())
    await act(async () => { await result.current.handleWsMergeTo('w1', 'win-2') })
    expect(mergeWorkspace).toHaveBeenCalledTimes(sends)
    expect({ tabs: useTabStore.getState().tabOrder, workspaces: useWorkspaceStore.getState().workspaces.map((w) => w.id) }).toEqual(order)
    expect(takeBackEditorDrafts).toHaveBeenCalledWith([key])
    expect(Object.keys(useTabStore.getState().tabs).sort()).toEqual(['lead', 'm', 'x'])
    expect(useWorkspaceStore.getState().workspaces.find((w) => w.id === 'w1')?.tabs).toEqual(['lead', 'm'])
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe('w1')
    expect(useTabStore.getState().activeTabId).toBe('lead')
    expect(isTabMoving('lead') || isTabMoving('m')).toBe(false)
    expect(useEditorStore.getState().buffers[key]).toMatchObject({ isDirty: true, content: 'typed' })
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

describe('a workspace is sent once (#4091)', () => {
  const api = (over: Record<string, unknown>) => { ;(window as unknown as Record<string, unknown>).electronAPI = over }
  const pending = () => {
    let resolve!: () => void
    let reject!: (e: Error) => void
    const p = new Promise<void>((res, rej) => { resolve = res; reject = rej })
    return { p, resolve, reject }
  }
  const flush = async () => { await Promise.resolve(); await Promise.resolve() }
  const hasW1 = () => useWorkspaceStore.getState().workspaces.some((w) => w.id === 'w1')

  it('1. tear-off twice while the IPC is pending: sent once, workspace removed after', async () => {
    const d = pending()
    const tearOffWorkspace = vi.fn().mockReturnValue(d.p)
    api({ tearOffWorkspace })
    const { result } = renderHook(() => useWorkspaceWindowActions())
    let a!: Promise<void>, b!: Promise<void>
    await act(async () => { a = result.current.handleWsTearOff('w1'); b = result.current.handleWsTearOff('w1'); await flush() })
    expect(tearOffWorkspace).toHaveBeenCalledTimes(1)
    await act(async () => { d.resolve(); await a; await b })
    expect(tearOffWorkspace).toHaveBeenCalledTimes(1)
    expect(hasW1()).toBe(false)
  })

  it('2. tear-off and merge interleaved: sent once', async () => {
    const d = pending()
    const tearOffWorkspace = vi.fn().mockReturnValue(d.p)
    const mergeWorkspace = vi.fn().mockResolvedValue(undefined)
    api({ tearOffWorkspace, mergeWorkspace })
    const { result } = renderHook(() => useWorkspaceWindowActions())
    let a!: Promise<void>, b!: Promise<void>
    await act(async () => { a = result.current.handleWsTearOff('w1'); b = result.current.handleWsMergeTo('w1', 'win-2'); await flush() })
    await act(async () => { d.resolve(); await a; await b })
    expect(tearOffWorkspace).toHaveBeenCalledTimes(1)
    expect(mergeWorkspace).not.toHaveBeenCalled()
  })

  it('3. with unsaved text, two calls in one tick: sent once, drafts handed over once', async () => {
    const key = bufferKey({ type: 'inapp' }, '/a.md')
    const tabs = useTabStore.getState().tabs
    useTabStore.setState({ tabs: { ...tabs, m: { ...tabs.m, layout: { type: 'leaf', pane: { id: 'p1', content: { kind: 'editor', source: { type: 'inapp' }, filePath: '/a.md' } } } } as never } })
    useEditorStore.setState({ buffers: { [key]: { isDirty: true, content: 'typed' } as never } })
    vi.mocked(handOverEditorDrafts).mockResolvedValue(undefined)
    const tearOffWorkspace = vi.fn().mockResolvedValue(undefined)
    api({ tearOffWorkspace })
    const { result } = renderHook(() => useWorkspaceWindowActions())
    await act(async () => { await Promise.all([result.current.handleWsTearOff('w1'), result.current.handleWsTearOff('w1')]) })
    expect(handOverEditorDrafts).toHaveBeenCalledTimes(1)
    expect(tearOffWorkspace).toHaveBeenCalledTimes(1)
  })

  it('4. after the IPC rejects it can be sent again', async () => {
    const tearOffWorkspace = vi.fn().mockRejectedValue(new Error('x'))
    api({ tearOffWorkspace })
    const { result } = renderHook(() => useWorkspaceWindowActions())
    await act(async () => { await result.current.handleWsTearOff('w1') })
    await act(async () => { await result.current.handleWsTearOff('w1') })
    expect(tearOffWorkspace).toHaveBeenCalledTimes(2)
  })

  it('5. two different workspaces move together, once each', async () => {
    const a = pending(), b = pending()
    const tearOffWorkspace = vi.fn().mockReturnValueOnce(a.p).mockReturnValueOnce(b.p)
    api({ tearOffWorkspace })
    const { result } = renderHook(() => useWorkspaceWindowActions())
    useTabStore.getState().addTab({ ...useTabStore.getState().tabs.lead, id: 'y' })
    useWorkspaceStore.getState().addTabToWorkspace('w2', 'y')
    let p1!: Promise<void>, p2!: Promise<void>
    await act(async () => { p1 = result.current.handleWsTearOff('w1'); p2 = result.current.handleWsTearOff('w2'); await flush() })
    expect(tearOffWorkspace).toHaveBeenCalledTimes(2)
    await act(async () => { a.resolve(); b.resolve(); await p1; await p2 })
    expect(tearOffWorkspace).toHaveBeenCalledTimes(2)
  })

  it('6. reads the stores, not the render-time closure', async () => {
    const tearOffWorkspace = vi.fn().mockResolvedValue(undefined)
    api({ tearOffWorkspace })
    const { result } = renderHook(() => useWorkspaceWindowActions())
    const old = result.current.handleWsTearOff
    useTabStore.setState({ tabs: { ...useTabStore.getState().tabs, m: { ...useTabStore.getState().tabs.m, title: 'fresh-title' } as never } })
    await act(async () => { await old('w1') })
    expect(tearOffWorkspace).toHaveBeenCalledTimes(1)
    expect(tearOffWorkspace.mock.calls[0][0]).toContain('fresh-title')
  })

  it('6b. a workspace already gone from the store is not sent by a stale handler', async () => {
    const tearOffWorkspace = vi.fn().mockResolvedValue(undefined)
    api({ tearOffWorkspace })
    const { result } = renderHook(() => useWorkspaceWindowActions())
    const old = result.current.handleWsTearOff
    useWorkspaceStore.getState().removeWorkspace('w1')
    await act(async () => { await old('w1') })
    expect(tearOffWorkspace).not.toHaveBeenCalled()
  })

  it('7. two mounted hook instances: sent once', async () => {
    const d = pending()
    const tearOffWorkspace = vi.fn().mockReturnValue(d.p)
    api({ tearOffWorkspace })
    const h1 = renderHook(() => useWorkspaceWindowActions())
    const h2 = renderHook(() => useWorkspaceWindowActions())
    let a!: Promise<void>, b!: Promise<void>
    await act(async () => { a = h1.result.current.handleWsTearOff('w1'); b = h2.result.current.handleWsTearOff('w1'); await flush() })
    expect(tearOffWorkspace).toHaveBeenCalledTimes(1)
    await act(async () => { d.resolve(); await a; await b })
  })

  it('8. unmount mid-IPC then a new instance: not resent until the IPC is back', async () => {
    const d = pending()
    const tearOffWorkspace = vi.fn().mockReturnValueOnce(d.p).mockResolvedValue(undefined)
    api({ tearOffWorkspace })
    const h1 = renderHook(() => useWorkspaceWindowActions())
    let a!: Promise<void>
    await act(async () => { a = h1.result.current.handleWsTearOff('w1'); await flush() })
    h1.unmount()
    const h2 = renderHook(() => useWorkspaceWindowActions())
    await act(async () => { await h2.result.current.handleWsTearOff('w1') })
    expect(tearOffWorkspace).toHaveBeenCalledTimes(1)
    await act(async () => { d.reject(new Error('x')); await a })
    await act(async () => { await h2.result.current.handleWsTearOff('w1') })
    expect(tearOffWorkspace).toHaveBeenCalledTimes(2)
  })

  it('9. with unsaved text, a failed send (or failed handover) can be retried', async () => {
    const key = bufferKey({ type: 'inapp' }, '/a.md')
    const tabs = useTabStore.getState().tabs
    useTabStore.setState({ tabs: { ...tabs, m: { ...tabs.m, layout: { type: 'leaf', pane: { id: 'p1', content: { kind: 'editor', source: { type: 'inapp' }, filePath: '/a.md' } } } } as never } })
    useEditorStore.setState({ buffers: { [key]: { isDirty: true, content: 'typed' } as never } })
    vi.mocked(handOverEditorDrafts).mockResolvedValue(undefined)
    const mergeWorkspace = vi.fn().mockRejectedValue(new Error('x'))
    api({ mergeWorkspace })
    const { result } = renderHook(() => useWorkspaceWindowActions())
    await act(async () => { await result.current.handleWsMergeTo('w1', 'win-2') })
    await act(async () => { await result.current.handleWsMergeTo('w1', 'win-2') })
    expect(mergeWorkspace).toHaveBeenCalledTimes(2)
  })
})
