import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useTabStore } from '../stores/useTabStore'
import { useHistoryStore } from '../stores/useHistoryStore'
import { useWorkspaceStore } from '../features/workspace/store'
import { useEditorStore } from '../stores/useEditorStore'
import { createTab } from '../types/tab'
import type { PaneContent, PaneLayout } from '../types/tab'
import { bufferKey } from './editor-buffer-key'
import { backInPlace, moveTabOut } from './tab-lifecycle'
import { handOverEditorDrafts, takeBackEditorDrafts } from './editor-draft-sync'

vi.mock('./editor-draft-sync', () => ({ handOverEditorDrafts: vi.fn(), takeBackEditorDrafts: vi.fn() }))
const handOver = vi.mocked(handOverEditorDrafts)
const takeBack = vi.mocked(takeBackEditorDrafts)

const source = { type: 'inapp' } as const
const key = bufferKey(source, '/a.md')
const editorContent = (): PaneContent => ({ kind: 'editor', source, filePath: '/a.md' })
const addTab = (layout: PaneLayout) => {
  const tab = { ...createTab({ kind: 'new-tab' }), layout }
  useTabStore.getState().addTab(tab)
  useTabStore.getState().setActiveTab(tab.id)
  useWorkspaceStore.getState().insertTab(tab.id)
  return tab
}
const editorTab = (paneId = 'p1') => addTab({ type: 'leaf', pane: { id: paneId, content: editorContent() } })
const seed = (isDirty: boolean) => useEditorStore.setState({ buffers: { [key]: { isDirty, content: 'typed' } as never } })

let confirmSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null, visitHistory: [] })
  useHistoryStore.setState({ browseHistory: [], closedTabs: [] })
  useWorkspaceStore.getState().reset()
  useEditorStore.setState({ buffers: {} })
  handOver.mockReset()
  takeBack.mockReset()
  confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => { confirmSpy.mockRestore() })

const plainTab = (paneId: string) => addTab({ type: 'leaf', pane: { id: paneId, content: { kind: 'new-tab' } } })
const tabsOf = (wsId: string) => useWorkspaceStore.getState().workspaces.find((w) => w.id === wsId)?.tabs
const flush = () => new Promise<void>((r) => setTimeout(r, 0))

describe('moveTabOut', () => {
  it('drafts not started, unsaved text: an ordinary close, the question included; the tab is sent at once', async () => {
    handOver.mockReturnValue(undefined)
    seed(true)
    const tab = editorTab()
    const send = vi.fn(() => Promise.resolve())
    const moving = moveTabOut(tab.id, send)
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(useTabStore.getState().tabs[tab.id]).toBeUndefined()
    expect(send.mock.calls).toEqual([[tab]])
    await expect(moving).resolves.toBe(true)
  })

  it('drafts not started, the question declined: the tab stays and is not sent', () => {
    handOver.mockReturnValue(undefined)
    confirmSpy.mockReturnValue(false)
    seed(true)
    const tab = editorTab()
    const send = vi.fn()
    expect(moveTabOut(tab.id, send)).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(useTabStore.getState().tabs[tab.id]).toBeDefined()
  })

  it.each<[string, () => unknown]>([
    ['is rejected', () => Promise.reject(new Error('gone'))],
    ['throws', () => { throw new Error('gone') }],
  ])('drafts not started, the send %s: the tab comes back', async (_how, send) => {
    handOver.mockReturnValue(undefined)
    seed(false)
    const tab = editorTab()
    await expect(moveTabOut(tab.id, send)).resolves.toBe(false)
    expect(useTabStore.getState().tabs[tab.id]).toEqual(tab)
    expect(takeBack).not.toHaveBeenCalled()
  })

  it('drafts started, unsaved text: nothing is asked, the tab is gone at once, sent once the draft is written, the buffer closed once it is sent', async () => {
    let written!: () => void
    let arrived!: () => void
    handOver.mockReturnValue(new Promise<void>((r) => { written = r }))
    const send = vi.fn(() => new Promise<void>((r) => { arrived = r }))
    seed(true)
    const tab = editorTab()
    const moving = moveTabOut(tab.id, send)
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(handOver).toHaveBeenCalledWith([key])
    expect(useTabStore.getState().tabs[tab.id]).toBeUndefined()
    await flush()
    expect(send).not.toHaveBeenCalled()
    written()
    await flush()
    expect(send.mock.calls).toEqual([[tab]])
    expect(useEditorStore.getState().buffers[key]).toBeDefined()
    arrived()
    await expect(moving).resolves.toBe(true)
    expect(useEditorStore.getState().buffers[key]).toBeUndefined()
    expect(takeBack).not.toHaveBeenCalled()
  })

  it.each<[string, () => Promise<void>, () => unknown, number]>([
    ['the draft could not be written', () => Promise.reject(new Error('full')), () => Promise.resolve(), 0],
    ['the send was rejected', () => Promise.resolve(), () => Promise.reject(new Error('gone')), 1],
    ['the send threw', () => Promise.resolve(), () => { throw new Error('gone') }, 1],
  ])('%s: the tab comes back where it was, the buffer and its text untouched, what was written is taken back', async (_what, hand, sending, sends) => {
    handOver.mockImplementation(hand)
    const send = vi.fn(sending)
    seed(true)
    const first = plainTab('p0')
    const tab = editorTab()
    const last = plainTab('p9')
    const home = useWorkspaceStore.getState().findWorkspaceByTab(tab.id)!
    const order = useTabStore.getState().tabOrder
    const moving = moveTabOut(tab.id, send)
    expect(useTabStore.getState().tabs[tab.id]).toBeUndefined()
    // the user looks at another workspace meanwhile: the tab still comes back to its own
    const elsewhere = useWorkspaceStore.getState().addWorkspace('B')
    useWorkspaceStore.getState().setActiveWorkspace(elsewhere.id)
    await expect(moving).resolves.toBe(false)
    expect(send).toHaveBeenCalledTimes(sends)
    expect(useTabStore.getState().tabs[tab.id]).toEqual(tab)
    expect(useTabStore.getState().activeTabId).toBe(tab.id)
    expect(tabsOf(home.id)).toEqual([first.id, tab.id, last.id])
    expect(tabsOf(elsewhere.id)).toEqual([])
    expect(useTabStore.getState().tabOrder).toEqual(order)
    expect(useEditorStore.getState().buffers[key]).toMatchObject({ isDirty: true, content: 'typed' })
    expect(takeBack).toHaveBeenCalledWith([key])
  })

  it('a first tab comes back to the front; one whose workspace is gone meanwhile comes back to another, not to nowhere', async () => {
    handOver.mockImplementation(() => Promise.reject(new Error('full')))
    seed(true)
    const tab = editorTab()
    const next = plainTab('p9')
    const home = useWorkspaceStore.getState().findWorkspaceByTab(tab.id)!
    await expect(moveTabOut(tab.id, vi.fn())).resolves.toBe(false)
    expect(tabsOf(home.id)).toEqual([tab.id, next.id])

    const moving = moveTabOut(tab.id, vi.fn())
    const elsewhere = useWorkspaceStore.getState().addWorkspace('B')
    useWorkspaceStore.getState().setActiveWorkspace(elsewhere.id)
    useWorkspaceStore.getState().removeWorkspace(home.id)
    await expect(moving).resolves.toBe(false)
    expect(useWorkspaceStore.getState().findWorkspaceByTab(tab.id)).not.toBeNull()
  })

  it.each<[string, string, string, string, string]>([
    ['the others were reordered meanwhile: their new order stays', 'a b c', 'c a b', 'b', 'c a b'],
    ['it was the first', 'b a c', 'c a b', 'b', 'b c a'],
    ['the one before it was closed meanwhile: after the nearest one still there', 'a p b c', 'c a b', 'b', 'c a b'],
    ['one opened meanwhile stays where it is', 'a b', 'a x b', 'b', 'a b x'],
    ['several come back: in the order they had', 'a m1 m2 z', 'z a m2 m1', 'm1 m2', 'z a m1 m2'],
    ['one that did not come back is not invented', 'a b c', 'a c', 'b', 'a c'],
  ])('back in place, %s', (_what, before, now, back, want) => {
    expect(backInPlace(before.split(' '), now.split(' '), back.split(' '))).toEqual(want.split(' '))
  })

  it('a locked tab stays; a tab without unsaved text moves with no hand-over', async () => {
    seed(true)
    const locked = editorTab()
    useTabStore.getState().toggleLock(locked.id)
    const send = vi.fn(() => Promise.resolve())
    expect(moveTabOut(locked.id, send)).toBe(false)
    expect(useTabStore.getState().tabs[locked.id]).toBeDefined()
    expect(handOver).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()

    seed(false)
    const clean = editorTab('p2')
    await expect(moveTabOut(clean.id, send)).resolves.toBe(true)
    expect(handOver).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledTimes(1)
    expect(useTabStore.getState().tabs[clean.id]).toBeUndefined()
  })

  it('the file also shown in another tab: nothing to hand over, the buffer stays', async () => {
    handOver.mockReturnValue(Promise.resolve())
    seed(true)
    const tab = editorTab('p1')
    editorTab('p2')
    await expect(moveTabOut(tab.id, () => Promise.resolve())).resolves.toBe(true)
    expect(handOver).not.toHaveBeenCalled()
    expect(useEditorStore.getState().buffers[key]).toBeDefined()
  })
})
