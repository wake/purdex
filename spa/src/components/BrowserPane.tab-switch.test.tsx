// Tab-hosted checklist (CLAUDE.md): a browser pane unmounts on tab switch, so its error page has to come back from the state main re-sends.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { act, render, screen, cleanup, fireEvent } from '@testing-library/react'
import { TabContent } from './TabContent'
import { registerModule } from '../lib/module-registry'
import { resetAndRegisterBuiltinModules } from '../lib/__tests__/test-bootstrap-harness'
import { clearAllFinds, findKey, requestFind } from '../lib/conversations/find-memory'
import { useUISettingsStore } from '../stores/useUISettingsStore'
import { useHostStore } from '../stores/useHostStore'
import { createTab, type Tab } from '../types/tab'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  cleanup()
  clearAllFinds()
  delete (window as unknown as Record<string, unknown>).electronAPI
})

describe('the browser error page across tab switches', () => {
  it('is back after the pane remounts and asks for the state again', () => {
    const listeners = new Set<(id: string, state: unknown) => void>()
    const api = {
      openBrowserView: vi.fn(),
      requestBrowserViewState: vi.fn(),
      onBrowserViewStateUpdate: (cb: (id: string, state: unknown) => void) => { listeners.add(cb); return () => listeners.delete(cb) },
    }
    ;(window as unknown as Record<string, unknown>).electronAPI = api
    resetAndRegisterBuiltinModules() // the real browser wrapper; only the other tab's pane is a stub
    registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => null }] })
    useUISettingsStore.setState({ keepAliveCount: 0 })

    const web = createTab({ kind: 'browser', url: 'http://localhost:1/' })
    const dash = createTab({ kind: 'dashboard' })
    const paneId = web.layout.type === 'leaf' ? web.layout.pane.id : ''
    const all = [web, dash]
    const send = () => act(() => listeners.forEach((cb) => cb(paneId, {
      url: 'http://localhost:1/', title: '', canGoBack: false, canGoForward: false, isLoading: false,
      error: { code: -102, url: 'http://localhost:1/' },
    })))

    const { rerender } = render(<TabContent activeTab={web} allTabs={all} />)
    send()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()

    rerender(<TabContent activeTab={dash} allTabs={all} />)
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(listeners.size).toBe(0) // really unmounted, not hidden

    rerender(<TabContent activeTab={web} allTabs={all} />)
    expect(api.requestBrowserViewState).toHaveBeenCalledTimes(2)
    send()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })
})

describe('an element pick across tab switches', () => {
  it('ends when the tab is left, though a tab that is kept alive stays mounted', () => {
    const api = { openBrowserView: vi.fn(), closeBrowserView: vi.fn(), browserViewPick: vi.fn(), browserViewPickTarget: vi.fn(), onBrowserViewPicked: () => () => {} }
    ;(window as unknown as Record<string, unknown>).electronAPI = api
    resetAndRegisterBuiltinModules()
    registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => null }] })
    useUISettingsStore.setState({ keepAliveCount: 1 })
    const web = createTab({ kind: 'browser', url: 'http://localhost:1/' })
    const dash = createTab({ kind: 'dashboard' })
    const paneId = web.layout.type === 'leaf' ? web.layout.pane.id : ''

    const { rerender } = render(<TabContent activeTab={web} allTabs={[web, dash]} />)
    expect(api.browserViewPick).not.toHaveBeenCalled()
    rerender(<TabContent activeTab={dash} allTabs={[web, dash]} />)
    expect(api.closeBrowserView).not.toHaveBeenCalled() // still mounted
    expect(api.browserViewPick.mock.calls).toEqual([[paneId, false]])
  })
})

describe('the find bar across tab switches', () => {
  it('keeps its text and open state, shows the count main re-sends, and searches nothing again', () => {
    const states = new Set<(id: string, state: unknown) => void>()
    const requests = new Set<(id: string) => void>()
    const api = {
      openBrowserView: vi.fn(),
      browserViewFind: vi.fn(),
      browserViewFindClose: vi.fn(),
      onBrowserViewFindRequested: (cb: (id: string) => void) => { requests.add(cb); return () => requests.delete(cb) },
      onBrowserViewStateUpdate: (cb: (id: string, state: unknown) => void) => { states.add(cb); return () => states.delete(cb) },
    }
    ;(window as unknown as Record<string, unknown>).electronAPI = api
    resetAndRegisterBuiltinModules() // the real browser wrapper; only the other tab's pane is a stub
    registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => null }] })
    useUISettingsStore.setState({ keepAliveCount: 0 })

    const web = createTab({ kind: 'browser', url: 'http://localhost:1/' })
    const dash = createTab({ kind: 'dashboard' })
    const paneId = web.layout.type === 'leaf' ? web.layout.pane.id : ''
    const all = [web, dash]
    const send = () => act(() => states.forEach((cb) => cb(paneId, {
      url: 'http://localhost:1/', title: '', canGoBack: false, canGoForward: false, isLoading: false,
      find: { active: 2, matches: 5 },
    })))

    const { rerender } = render(<TabContent activeTab={web} allTabs={all} />)
    act(() => requests.forEach((cb) => cb(paneId)))
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'abc' } })

    rerender(<TabContent activeTab={dash} allTabs={all} />)
    expect(screen.queryByTestId('find-bar')).toBeNull()
    expect(requests.size).toBe(0)

    rerender(<TabContent activeTab={web} allTabs={all} />)
    send()
    expect(screen.getByTestId('find-input')).toHaveValue('abc')
    expect(screen.getByTestId('find-count')).toHaveTextContent('2 / 5')
    expect(api.browserViewFind).toHaveBeenCalledTimes(1)
  })

  it('side by side, the pane used last has the focus back, whichever mounts last', () => {
    ;(window as unknown as Record<string, unknown>).electronAPI = {
      openBrowserView: vi.fn(), browserViewFind: vi.fn(), browserViewFindClose: vi.fn(), onBrowserViewFindRequested: () => () => {},
    }
    resetAndRegisterBuiltinModules() // the real browser wrapper; only the other tab's pane is a stub
    registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => null }] })
    useUISettingsStore.setState({ keepAliveCount: 0 })
    const leaf = (id: string) => ({ type: 'leaf' as const, pane: { id, content: { kind: 'browser' as const, url: 'http://localhost:1/' } } })
    const web: Tab = {
      ...createTab({ kind: 'browser', url: 'http://localhost:1/' }),
      layout: { type: 'split', id: 's', direction: 'h', children: [leaf('left'), leaf('right')], sizes: [50, 50] },
    }
    const dash = createTab({ kind: 'dashboard' })
    const all = [web, dash]
    const bar = (id: string) => document.querySelector(`[data-browser-pane="${id}"] [data-testid=find-input]`)

    const { rerender } = render(<TabContent activeTab={web} allTabs={all} />)
    act(() => { requestFind(findKey('left', 'browser')); requestFind(findKey('right', 'browser')) })
    for (const id of ['left', 'right']) {
      act(() => (bar(id) as HTMLElement).focus())
      rerender(<TabContent activeTab={dash} allTabs={all} />)
      expect(bar(id)).toBeNull()
      rerender(<TabContent activeTab={web} allTabs={all} />)
      expect(document.activeElement).toBe(bar(id))
    }
  })
})

describe('the download rows across tab switches', () => {
  it('are back after the pane remounts and asks for the state again', () => {
    const listeners = new Set<(id: string, state: unknown) => void>()
    const api = {
      openBrowserView: vi.fn(),
      requestBrowserViewState: vi.fn(),
      onBrowserViewStateUpdate: (cb: (id: string, state: unknown) => void) => { listeners.add(cb); return () => listeners.delete(cb) },
    }
    ;(window as unknown as Record<string, unknown>).electronAPI = api
    resetAndRegisterBuiltinModules() // the real browser wrapper; only the other tab's pane is a stub
    registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => null }] })
    useUISettingsStore.setState({ keepAliveCount: 0 })

    const web = createTab({ kind: 'browser', url: 'http://localhost:1/' })
    const dash = createTab({ kind: 'dashboard' })
    const paneId = web.layout.type === 'leaf' ? web.layout.pane.id : ''
    const all = [web, dash]
    const send = () => act(() => listeners.forEach((cb) => cb(paneId, {
      url: 'http://localhost:1/', title: '', canGoBack: false, canGoForward: false, isLoading: false,
      downloads: [{ id: 1, name: 'a.zip', state: 'active' }],
    })))

    const { rerender } = render(<TabContent activeTab={web} allTabs={all} />)
    send()
    expect(screen.getByText('a.zip')).toBeInTheDocument()

    rerender(<TabContent activeTab={dash} allTabs={all} />)
    expect(screen.queryByText('a.zip')).toBeNull()
    expect(listeners.size).toBe(0)

    rerender(<TabContent activeTab={web} allTabs={all} />)
    expect(api.requestBrowserViewState).toHaveBeenCalledTimes(2)
    send()
    expect(screen.getByText('a.zip')).toBeInTheDocument()
  })
})

describe('a host pane across tab switches', () => {
  it('opens on the same host after the remount, never on this Mac', () => {
    const api = { openBrowserView: vi.fn(), openHostBrowserView: vi.fn() }
    ;(window as unknown as Record<string, unknown>).electronAPI = api
    resetAndRegisterBuiltinModules()
    registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => null }] })
    useUISettingsStore.setState({ keepAliveCount: 0 })

    useHostStore.setState({ hosts: { h1: { id: 'h1', name: 'mlab', ip: '100.64.0.9', port: 7860, order: 0 } }, hostOrder: ['h1'] })

    const web = createTab({ kind: 'browser', url: 'http://localhost:1/', hostId: 'h1' })
    const dash = createTab({ kind: 'dashboard' })
    const all = [web, dash]
    const { rerender } = render(<TabContent activeTab={web} allTabs={all} />)
    rerender(<TabContent activeTab={dash} allTabs={all} />)
    rerender(<TabContent activeTab={web} allTabs={all} />)

    expect(screen.getByRole('textbox')).toHaveValue('http://localhost:1/')
    expect(screen.getByRole('img', { name: 'mlab' })).toBeInTheDocument()
    expect(api.openHostBrowserView).toHaveBeenCalledTimes(2)
    expect(api.openHostBrowserView.mock.calls[1]).toEqual(api.openHostBrowserView.mock.calls[0])
    expect(api.openHostBrowserView.mock.calls[1][3]).toBe('h1')
    expect(api.openBrowserView).not.toHaveBeenCalled()
  })
})

describe('the keyboard across tab switches', () => {
  it.each([['remounted', 0], ['kept alive', 1]])('goes to the page each time a %s browser tab is shown', (_name, keepAliveCount) => {
    const api = { openBrowserView: vi.fn(), closeBrowserView: vi.fn(), browserViewFocus: vi.fn() }
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => { run(0); return 0 })
    ;(window as unknown as Record<string, unknown>).electronAPI = api
    resetAndRegisterBuiltinModules()
    registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => null }] })
    useUISettingsStore.setState({ keepAliveCount })
    const web = createTab({ kind: 'browser', url: 'http://localhost:1/' })
    const dash = createTab({ kind: 'dashboard' })
    const paneId = web.layout.type === 'leaf' ? web.layout.pane.id : ''
    const all = [web, dash]

    const { rerender } = render(<TabContent activeTab={web} allTabs={all} />)
    rerender(<TabContent activeTab={dash} allTabs={all} />)
    expect(api.browserViewFocus.mock.calls).toEqual([[paneId, true], [paneId, false]])
    rerender(<TabContent activeTab={web} allTabs={all} />)
    expect(api.browserViewFocus.mock.calls.slice(2)).toEqual([[paneId, true]])
  })
})

// Its page is a native layer over the App: hidden with the tab's HTML alone it stays on show, over the next tab.
describe('a browser tab that is kept alive (#4648)', () => {
  const A = 'http://localhost:1/'
  const setup = (without?: 'browserViewFocus') => {
    let sizes: (() => void)[] = []
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => { run(0); return 0 })
    vi.stubGlobal('ResizeObserver', class {
      cb: () => void
      constructor(cb: () => void) { this.cb = cb }
      observe() { sizes.push(this.cb) }
      unobserve() {}
      disconnect() { sizes = sizes.filter((cb) => cb !== this.cb) }
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ x: 1, y: 2, width: 30, height: 40 } as DOMRect)
    const states = new Set<(id: string, state: unknown) => void>()
    const api = {
      openBrowserView: vi.fn(), closeBrowserView: vi.fn(), navigateBrowserView: vi.fn(), resizeBrowserView: vi.fn(), browserViewFocus: vi.fn(),
      onBrowserViewStateUpdate: (cb: (id: string, state: unknown) => void) => { states.add(cb); return () => states.delete(cb) },
    }
    if (without) delete (api as Partial<typeof api>)[without]
    ;(window as unknown as Record<string, unknown>).electronAPI = api
    resetAndRegisterBuiltinModules()
    registerModule({ id: 'dashboard', name: 'Dashboard', panes: [{ kind: 'dashboard', component: () => null }] })
    useUISettingsStore.setState({ keepAliveCount: 1 })
    const web = createTab({ kind: 'browser', url: A })
    const dash = createTab({ kind: 'dashboard' })
    const paneId = web.layout.type === 'leaf' ? web.layout.pane.id : ''
    const view = render(<TabContent activeTab={web} allTabs={[web, dash]} />)
    const show = (which: 'web' | 'dash', now: Tab = web) => view.rerender(<TabContent activeTab={which === 'web' ? now : dash} allTabs={[now, dash]} />)
    const send = (state: object) => act(() => states.forEach((cb) => cb(paneId, {
      url: A, title: '', canGoBack: false, canGoForward: false, isLoading: false, ...state,
    })))
    return { api, web, paneId, show, send, resized: () => act(() => sizes.forEach((cb) => cb())) }
  }

  it('moves its page off the screen, no smaller, when it is left, and no new size brings it back', () => {
    const { api, paneId, show, resized } = setup()
    resized()
    expect(api.resizeBrowserView.mock.calls).toEqual([[paneId, { x: 1, y: 2, width: 30, height: 40 }]])
    show('dash')
    resized()
    expect(api.resizeBrowserView.mock.calls.slice(1)).toEqual([[paneId, { x: -10000, y: 2, width: 30, height: 40 }]])
  })

  it('keeps the size its page has when the pane measures nothing by then', () => {
    const { api, paneId, show, resized } = setup()
    resized()
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({ x: 0, y: 0, width: 0, height: 0 } as DOMRect)
    show('dash')
    expect(api.resizeBrowserView.mock.calls.slice(1)).toEqual([[paneId, { x: -10000, y: 2, width: 30, height: 40 }]])
  })

  // After a reload of the App page main still shows the view where the page before it had put it.
  it('moves its page away even when it is left before its first size was sent', () => {
    const { api, paneId, show } = setup()
    show('dash')
    expect(api.resizeBrowserView.mock.calls).toEqual([[paneId, { x: -10000, y: 2, width: 30, height: 40 }]])
  })

  it('leaves its page where it is in an App that cannot take the keyboard back: typing would go on into a page nobody sees', () => {
    const { api, show } = setup('browserViewFocus')
    show('dash')
    expect(api.resizeBrowserView).not.toHaveBeenCalled()
  })

  it('comes back in its place to the very page it was on: nothing is opened, loaded or let go of', () => {
    const { api, paneId, show, send, resized } = setup()
    send({ url: `${A}deep`, loaded: { url: `${A}deep`, from: A } })
    show('dash')
    api.resizeBrowserView.mockClear()
    show('web')
    resized()
    expect(api.resizeBrowserView.mock.calls).toEqual([[paneId, { x: 1, y: 2, width: 30, height: 40 }]])
    expect(api.openBrowserView).toHaveBeenCalledTimes(1)
    expect(api.closeBrowserView).not.toHaveBeenCalled()
    expect(api.navigateBrowserView).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox')).toHaveValue(`${A}deep`)
  })

  it('goes to an address it is given while it is away, once', () => {
    const { api, web, paneId, show } = setup()
    const B = 'http://localhost:2/'
    const moved = { ...web, layout: { type: 'leaf', pane: { id: paneId, content: { kind: 'browser', url: B } } } } as Tab
    show('dash')
    show('dash', moved)
    show('web', moved)
    expect(api.navigateBrowserView.mock.calls).toEqual([[paneId, B, B]])
    expect(api.openBrowserView).toHaveBeenCalledTimes(1)
  })
})
