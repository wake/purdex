import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useTabStore } from '../stores/useTabStore'
import { useHistoryStore } from '../stores/useHistoryStore'
import { useWorkspaceStore } from '../features/workspace/store'
import { useEditorStore } from '../stores/useEditorStore'
import { createTab } from '../types/tab'
import type { PaneContent, PaneLayout } from '../types/tab'
import { bufferKey } from './editor-buffer-key'
import { closeTabForMove } from './tab-lifecycle'
import { handOverEditorDrafts, takeBackEditorDrafts } from './editor-draft-sync'

vi.mock('./editor-draft-sync', () => ({ handOverEditorDrafts: vi.fn(), takeBackEditorDrafts: vi.fn() }))
const handOver = vi.mocked(handOverEditorDrafts)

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
  vi.mocked(takeBackEditorDrafts).mockReset()
  confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => { confirmSpy.mockRestore() })

describe('closeTabForMove', () => {
  it('drafts not started, unsaved text: an ordinary close, the question included, answered at once', () => {
    handOver.mockReturnValue(undefined)
    seed(true)
    const tab = editorTab()
    expect(closeTabForMove(tab.id)).toBe(true)
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(useTabStore.getState().tabs[tab.id]).toBeUndefined()
    confirmSpy.mockReturnValue(false)
    seed(true) // the first close dropped the buffer
    const other = editorTab('p2')
    expect(closeTabForMove(other.id)).toBe(false)
  })

  it('drafts started, unsaved text: nothing is asked, the tab is gone at once, the buffer closes once the draft is written', async () => {
    let written!: () => void
    handOver.mockReturnValue(new Promise<void>((r) => { written = r }))
    seed(true)
    const tab = editorTab()
    const moving = closeTabForMove(tab.id)
    expect(moving).toBeInstanceOf(Promise)
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(handOver).toHaveBeenCalledWith([key])
    expect(useTabStore.getState().tabs[tab.id]).toBeUndefined()
    expect(useEditorStore.getState().buffers[key]).toBeDefined()
    written()
    await expect(moving).resolves.toBe(true)
    expect(useEditorStore.getState().buffers[key]).toBeUndefined()
    expect(takeBackEditorDrafts).not.toHaveBeenCalled()
  })

  it('the draft could not be written: the tab comes back, the buffer and its text untouched, what was written is taken back', async () => {
    handOver.mockReturnValue(Promise.reject(new Error('full')))
    seed(true)
    const other = addTab({ type: 'leaf', pane: { id: 'p0', content: { kind: 'new-tab' } } })
    const tab = editorTab()
    const moving = closeTabForMove(tab.id)
    expect(useTabStore.getState().activeTabId).toBe(other.id)
    await expect(moving).resolves.toBe(false)
    expect(useTabStore.getState().tabs[tab.id]).toEqual(tab)
    expect(useTabStore.getState().activeTabId).toBe(tab.id)
    expect(Object.values(useWorkspaceStore.getState().workspaces).some((w) => w.tabs.includes(tab.id))).toBe(true)
    expect(useEditorStore.getState().buffers[key]).toMatchObject({ isDirty: true, content: 'typed' })
    expect(takeBackEditorDrafts).toHaveBeenCalledWith([key])
  })

  it('a locked tab stays; a tab without unsaved text moves with no hand-over', () => {
    seed(true)
    const locked = editorTab()
    useTabStore.getState().toggleLock(locked.id)
    expect(closeTabForMove(locked.id)).toBe(false)
    expect(useTabStore.getState().tabs[locked.id]).toBeDefined()
    expect(handOver).not.toHaveBeenCalled()

    seed(false)
    const clean = editorTab('p2')
    expect(closeTabForMove(clean.id)).toBe(true)
    expect(handOver).not.toHaveBeenCalled()
    expect(useTabStore.getState().tabs[clean.id]).toBeUndefined()
  })

  it('the file also shown in another tab: nothing to hand over, the buffer stays', () => {
    handOver.mockReturnValue(Promise.resolve())
    seed(true)
    const tab = editorTab('p1')
    editorTab('p2')
    expect(closeTabForMove(tab.id)).toBe(true)
    expect(handOver).not.toHaveBeenCalled()
    expect(useEditorStore.getState().buffers[key]).toBeDefined()
  })
})
