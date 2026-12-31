// A tab received from another window (tear-off / merge) is a tab producer: every tab belongs to exactly one
// workspace (Profile Sync spec §4.3), so the test says where it went in each of the three situations.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useTabStore } from '../stores/useTabStore'
import { UNSORTED_WORKSPACE_ID, useWorkspaceStore } from '../features/workspace/store'
import { createTab, type Tab } from '../types/tab'
import { useElectronIpc } from './useElectronIpc'

let receive: ((tabJson: string, replace: boolean) => void) | null = null

beforeEach(() => {
  useTabStore.setState({ tabs: {}, tabOrder: [], activeTabId: null })
  useWorkspaceStore.getState().reset()
  receive = null
  ;(window as unknown as Record<string, unknown>).electronAPI = {
    signalReady: () => {},
    onTabReceived: (cb: (tabJson: string, replace: boolean) => void) => {
      receive = cb
      return () => {}
    },
  }
})

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).electronAPI
})

function receiveTab(replace = false): string {
  renderHook(() => useElectronIpc())
  const tab = createTab({ kind: 'new-tab' })
  receive!(JSON.stringify(tab), replace)
  expect(useTabStore.getState().activeTabId).toBe(tab.id)
  return tab.id
}

describe('useElectronIpc — a received tab always lands in a workspace', () => {
  it('the active workspace', () => {
    useWorkspaceStore.getState().addWorkspace('A')
    const b = useWorkspaceStore.getState().addWorkspace('B')
    useWorkspaceStore.getState().setActiveWorkspace(b.id)
    expect(useWorkspaceStore.getState().findWorkspaceByTab(receiveTab())?.id).toBe(b.id)
  })

  it('no active workspace → the first workspace', () => {
    const a = useWorkspaceStore.getState().addWorkspace('A')
    useWorkspaceStore.getState().addWorkspace('B')
    useWorkspaceStore.getState().setActiveWorkspace(null)
    expect(useWorkspaceStore.getState().findWorkspaceByTab(receiveTab())?.id).toBe(a.id)
  })

  // Task groups spec §4.2: the tab's JSON is the transfer, so its placement and rank ride along between windows.
  it('a tab torn off to / merged into another window keeps its group and groupRank', () => {
    renderHook(() => useElectronIpc())
    const tab = { ...createTab({ kind: 'new-tab' }), group: 'team\u0000host1\u0000t1', groupRank: 'V' }
    receive!(JSON.stringify(tab), false)
    expect(useTabStore.getState().tabs[tab.id]).toMatchObject({ group: 'team\u0000host1\u0000t1', groupRank: 'V' })
  })

  it('a new window with no workspace (tear-off, replace) → Unsorted is created and gets the tab', () => {
    const tabId = receiveTab(true)
    const { workspaces, activeWorkspaceId } = useWorkspaceStore.getState()
    expect(workspaces.map((w) => w.id)).toEqual([UNSORTED_WORKSPACE_ID])
    expect(workspaces[0].tabs).toEqual([tabId])
    expect(activeWorkspaceId).toBe(UNSORTED_WORKSPACE_ID)
  })
})

// A download that was the pane's whole url leaves it with no page: main says so, and the pane goes back to New Tab.
// Only the hook is rendered here, so these also cover a pane that is not mounted.
describe('useElectronIpc — a pane that is only a download', () => {
  const FROM = 'https://example.com/file.zip'
  const leaf = (id: string, url: string) => ({ type: 'leaf' as const, pane: { id, content: { kind: 'browser' as const, url } } })
  const contents = (tabId: string) => {
    const { layout } = useTabStore.getState().tabs[tabId]
    return layout.type === 'leaf' ? [layout.pane.content] : layout.children.map((c) => (c.type === 'leaf' ? c.pane.content : null))
  }

  function listen(): (paneId: string, from: string) => void {
    let send: (paneId: string, from: string) => void = () => {}
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI
    api.onBrowserViewStateUpdate = (cb: (paneId: string, state: { downloadOnly?: string }) => void) => {
      send = (paneId, from) => cb(paneId, { downloadOnly: from })
      return () => {}
    }
    renderHook(() => useElectronIpc())
    return send
  }

  function split(): string {
    const tab: Tab = {
      ...createTab({ kind: 'browser', url: FROM }),
      layout: { type: 'split', id: 's', direction: 'h', children: [leaf('left', FROM), leaf('right', FROM)], sizes: [50, 50] },
    }
    useTabStore.getState().addTab(tab)
    return tab.id
  }

  it('puts New Tab in that pane and leaves the rest of the split', () => {
    const tabId = split()
    listen()('right', FROM)
    expect(contents(tabId)).toEqual([{ kind: 'browser', url: FROM }, { kind: 'new-tab' }])
  })

  it('does nothing once the pane shows something else', () => {
    const tabId = split()
    const send = listen()
    useTabStore.getState().setPaneContent(tabId, 'left', { kind: 'browser', url: 'https://example.org/' })
    useTabStore.getState().setPaneContent(tabId, 'right', { kind: 'dashboard' })
    send('left', FROM)
    send('right', FROM)
    send('gone', FROM)
    expect(contents(tabId)).toEqual([{ kind: 'browser', url: 'https://example.org/' }, { kind: 'dashboard' }])
  })

  it('a state that says nothing of it, as from an older App, changes nothing', () => {
    const tabId = split()
    let push: (paneId: string, state: object) => void = () => {}
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI
    api.onBrowserViewStateUpdate = (cb: typeof push) => { push = cb; return () => {} }
    renderHook(() => useElectronIpc())
    push('left', { url: FROM })
    expect(contents(tabId)).toEqual([{ kind: 'browser', url: FROM }, { kind: 'browser', url: FROM }])
  })

  it('an older App without the method does not throw', () => {
    expect(() => renderHook(() => useElectronIpc()).unmount()).not.toThrow()
  })
})

describe('useElectronIpc — a link from a page opens as the host it came from', () => {
  const open = (...args: [string, string?]) => {
    let send: ((url: string, hostId?: string) => void) | null = null
    Object.assign((window as unknown as Record<string, Record<string, unknown>>).electronAPI, {
      onBrowserViewOpenInTab: (cb: (url: string, hostId?: string) => void) => { send = cb; return () => {} },
    })
    renderHook(() => useElectronIpc())
    send!(...args)
    const { tabs, activeTabId } = useTabStore.getState()
    const layout = tabs[activeTabId!].layout
    return layout.type === 'leaf' ? layout.pane.content : null
  }

  it('with a hostId', () => {
    expect(open('http://localhost:3000/', 'h1')).toEqual({ kind: 'browser', url: 'http://localhost:3000/', hostId: 'h1' })
  })

  it('without one there is no hostId key', () => {
    expect(open('https://example.com/')).toStrictEqual({ kind: 'browser', url: 'https://example.com/' })
  })
})
