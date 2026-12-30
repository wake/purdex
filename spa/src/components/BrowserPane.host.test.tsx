// A host pane (content carries `hostId`): its localhost is that host's, so it never falls back to this Mac's.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { BrowserPane } from './BrowserPane'
import { TabContent } from './TabContent'
import { registerModule } from '../lib/module-registry'
import { resetAndRegisterBuiltinModules } from '../lib/__tests__/test-bootstrap-harness'
import { useBrowserLastUrlStore, lastUrlFor } from '../stores/useBrowserLastUrlStore'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { createTab, type Tab } from '../types/tab'

const URL0 = 'http://localhost:3000/'

beforeEach(() => useBrowserLastUrlStore.setState({ byPane: {} }))
afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).electronAPI
})

function install(api: Record<string, unknown>) {
  ;(window as unknown as Record<string, unknown>).electronAPI = api
}

function spies() {
  return { openBrowserView: vi.fn(), openHostBrowserView: vi.fn(), navigateBrowserView: vi.fn(), closeBrowserView: vi.fn() }
}

describe('which open the pane calls', () => {
  it('with a host: openHostBrowserView, and never openBrowserView', () => {
    const api = spies()
    install(api)
    render(<BrowserPane paneId="p" url={URL0} hostId="h1" />)
    expect(api.openHostBrowserView).toHaveBeenCalledWith(URL0, 'p', URL0, 'h1')
    expect(api.openBrowserView).not.toHaveBeenCalled()
  })

  it('without a host: openBrowserView with the same three arguments as before', () => {
    const api = spies()
    install(api)
    render(<BrowserPane paneId="p" url={URL0} />)
    expect(api.openBrowserView.mock.calls).toEqual([[URL0, 'p', URL0]])
    expect(api.openHostBrowserView).not.toHaveBeenCalled()
  })

  it('an App without openHostBrowserView: unsupported, and nothing is opened or navigated on this Mac', () => {
    const api: Partial<ReturnType<typeof spies>> = spies()
    delete api.openHostBrowserView
    install(api)
    const { rerender } = render(<BrowserPane paneId="p" url={URL0} hostId="h1" />)
    rerender(<BrowserPane paneId="p" url="http://localhost:3000/other" hostId="h1" />)
    expect(screen.getByText(/doesn't support the built-in browser/)).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(api.openBrowserView).not.toHaveBeenCalled()
    expect(api.navigateBrowserView).not.toHaveBeenCalled()
  })

  it('a host id no local host answers to still goes to main as a host pane, which says it is not found', () => {
    const listeners = new Set<(id: string, state: unknown) => void>()
    const api = { ...spies(), onBrowserViewStateUpdate: (cb: (id: string, state: unknown) => void) => { listeners.add(cb); return () => listeners.delete(cb) } }
    install(api)
    render(<BrowserPane paneId="p" url={URL0} hostId="d1_unknown" />)
    expect(api.openHostBrowserView).toHaveBeenCalledWith(URL0, 'p', URL0, 'd1_unknown')
    act(() => listeners.forEach((cb) => cb('p', { url: '', title: '', canGoBack: false, canGoForward: false, isLoading: false, error: { code: -2, url: URL0, reason: 'host-missing' } })))
    expect(screen.getByText('Host not found')).toBeInTheDocument()
    expect(api.openBrowserView).not.toHaveBeenCalled()
  })
})

describe('the same pane on another host, through the real tab', () => {
  it('remounts, opens the new host at the content url, and records nothing of the old host under it', () => {
    // A main process that keeps one view per pane and answers a state request with whatever it holds.
    const views = new Map<string, { hostId: string; at: string; from: string }>()
    const listeners = new Set<(id: string, state: unknown) => void>()
    const api = {
      openBrowserView: vi.fn(),
      openHostBrowserView: vi.fn((at: string, paneId: string, from: string, hostId: string) => {
        if (views.get(paneId)?.hostId !== hostId) views.set(paneId, { hostId, at, from })
      }),
      closeBrowserView: vi.fn(),
      onBrowserViewStateUpdate: (cb: (id: string, state: unknown) => void) => { listeners.add(cb); return () => listeners.delete(cb) },
      requestBrowserViewState: (paneId: string) => {
        const v = views.get(paneId)
        if (v) listeners.forEach((cb) => cb(paneId, { url: v.at, title: '', canGoBack: false, canGoForward: false, isLoading: false, loaded: { url: v.at, from: v.from } }))
      },
    }
    install(api)
    resetAndRegisterBuiltinModules()
    registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => null }] })
    useUISettingsStore.setState({ keepAliveCount: 0 })

    const web = createTab({ kind: 'browser', url: URL0, hostId: 'h1' })
    const paneId = web.layout.type === 'leaf' ? web.layout.pane.id : ''
    const moved: Tab = { ...web, layout: { type: 'leaf', pane: { id: paneId, content: { kind: 'browser', url: URL0, hostId: 'h2' } } } }

    // h1's page had moved on when this pane mounted.
    const H1_PAGE = 'http://localhost:3000/h1-page'
    useBrowserLastUrlStore.getState().record(paneId, URL0, H1_PAGE, 'h1')
    const { rerender } = render(<TabContent activeTab={web} allTabs={[web]} />)
    expect(api.openHostBrowserView).toHaveBeenLastCalledWith(H1_PAGE, paneId, URL0, 'h1')
    act(() => api.requestBrowserViewState(paneId))

    rerender(<TabContent activeTab={moved} allTabs={[moved]} />)
    expect(api.openHostBrowserView).toHaveBeenLastCalledWith(URL0, paneId, URL0, 'h2')
    expect(lastUrlFor(paneId, URL0, 'h2')).toBe(URL0)
    expect(api.openBrowserView).not.toHaveBeenCalled()
  })
})
