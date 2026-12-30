import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import './browser-cleanup'
import { applyConfirmedLayout, closePane, closeTab } from './tab-lifecycle'
import { collectLeaves } from './pane-tree'
import { useTabStore } from '../stores/useTabStore'
import { useEditorStore } from '../stores/useEditorStore'
import { bufferKey } from './editor-buffer-key'
import { clearAllFinds, findKey, readFind, requestFind } from './conversations/find-memory'
import { createTab } from '../types/tab'
import type { PaneContent } from '../types/tab'

const web = (url = 'https://a.example/'): PaneContent => ({ kind: 'browser', url })
const destroy = vi.fn()

beforeEach(() => {
  delete (window as unknown as Record<string, unknown>).electronAPI
  useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null, visitHistory: [], worldId: 'master' })
  useEditorStore.setState({ buffers: {} })
  destroy.mockClear()
  clearAllFinds()
  ;(window as unknown as Record<string, unknown>).electronAPI = { destroyBrowserView: destroy }
})

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).electronAPI
  vi.restoreAllMocks()
})

/** A tab split into `contents`, with the pane ids in the same order. */
function splitTab(...contents: PaneContent[]) {
  const tab = createTab(contents[0])
  useTabStore.getState().addTab(tab)
  for (const content of contents.slice(1)) {
    const last = collectLeaves(useTabStore.getState().tabs[tab.id].layout).at(-1)!
    useTabStore.getState().splitPane(tab.id, last.id, 'h', content)
  }
  return { id: tab.id, panes: collectLeaves(useTabStore.getState().tabs[tab.id].layout).map((p) => p.id) }
}

const destroyed = () => destroy.mock.calls.map((c) => c[0] as string).sort()

describe('a browser pane that leaves the tab world has its view destroyed', () => {
  it('closing a tab destroys every browser pane in it', () => {
    const { id, panes } = splitTab(web(), web('https://b.example/'))
    closeTab(id)
    expect(destroyed()).toEqual([...panes].sort())
  })

  it('closing one pane destroys only that one', () => {
    const { id, panes } = splitTab(web(), web())
    closePane(id, panes[1])
    expect(destroyed()).toEqual([panes[1]])
  })

  it('detaching a pane into its own tab destroys only the old pane', () => {
    const { id, panes } = splitTab(web(), web())
    useTabStore.getState().detachPane(id, panes[1])
    expect(destroyed()).toEqual([panes[1]])
  })

  it('applying a layout destroys only the panes it drops', () => {
    const { id, panes } = splitTab(web(), web())
    applyConfirmedLayout(id, 'single', [panes[0]])
    expect(destroyed()).toEqual([panes[1]])
  })

  it('replacing the content with New Tab destroys that view', () => {
    const { id, panes } = splitTab(web(), web())
    useTabStore.getState().setPaneContent(id, panes[0], { kind: 'new-tab' })
    expect(destroyed()).toEqual([panes[0]])
  })

  it.each([
    ['closing the pane', (id: string, paneId: string) => closePane(id, paneId)],
    ['new content', (id: string, paneId: string) => useTabStore.getState().setPaneContent(id, paneId, { kind: 'new-tab' })],
  ])('%s forgets its find in page, and no other search of the pane', (_name, leave) => {
    const { id, panes } = splitTab(web(), web())
    const page = findKey(panes[1], 'browser')
    const other = findKey(panes[1], 'session-1')
    requestFind(page)
    requestFind(other)
    leave(id, panes[1])
    expect(readFind(page).open).toBe(false)
    expect(readFind(other).open).toBe(true)
  })

  it('a declined unsaved-changes question destroys nothing', () => {
    const source = { type: 'daemon' as const, hostId: 'h1' }
    const { id } = splitTab(web(), { kind: 'editor', source, filePath: '/a.txt' })
    useEditorStore.setState({ buffers: { [bufferKey(source, '/a.txt')]: { isDirty: true } } } as never)
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    closeTab(id)
    expect(confirm).toHaveBeenCalled()
    expect(destroy).not.toHaveBeenCalled()
  })

  it('a new url, a resize and a tab switch destroy nothing', () => {
    const { id, panes } = splitTab(web(), web())
    const other = createTab({ kind: 'dashboard' })
    useTabStore.getState().addTab(other)
    const layout = useTabStore.getState().tabs[id].layout
    useTabStore.getState().setPaneContent(id, panes[0], web('https://c.example/'))
    useTabStore.getState().resizePanes(id, layout.type === 'split' ? layout.id : '', [30, 70])
    useTabStore.getState().setActiveTab(other.id)
    expect(destroy).not.toHaveBeenCalled()
  })

  // A profile switch: coming back should find the page where it was left, so the idle timer reclaims it instead.
  it('a change of world destroys nothing', () => {
    splitTab(web())
    useTabStore.setState({ tabs: {}, tabOrder: [], worldId: 'slave-1' })
    expect(destroy).not.toHaveBeenCalled()
  })

  it('an older App without destroyBrowserView does not throw', () => {
    ;(window as unknown as Record<string, unknown>).electronAPI = {}
    const { id } = splitTab(web())
    expect(() => closeTab(id)).not.toThrow()
  })
})
